//! 卡片检索 —— BM25(词法) + 向量(语义) + RRF 融合。
//!
//! 为什么不是"接一个全文搜索库": 卡片只有 500 张、1MB 出头,索引在内存里
//! 几十毫秒就能建完;而这个项目的检索有个绕不开的特点 —— 中英混排、中文没有
//! 空格分词。Tantivy 之类要额外配 tokenizer,收益抵不过依赖成本,所以 BM25
//! 直接手写:CJK 走 bigram(中文两字词),ASCII 走小写词元。
//!
//! 语义侧走本机 ollama 的 `bge-m3`(1024 维,中英同空间,8192 上下文),
//! 也用 `BOARD_EMBED_API=openai` 接任意 OpenAI 兼容 `/v1/embeddings`。
//! 向量是**精确暴力检索**: 500 张卡 × 1024 维 = 一次点积 0.5M 次乘加,
//! 几十微秒,比任何 ANN 库都简单且不会有召回损失;真到几万张卡再换 HNSW 不迟。
//!
//! 三个必须成立的工程性质:
//! 1. **磁盘是唯一事实源**: 索引跟着 `Store::snapshot()` 的 fingerprint 走,
//!    人/agent 改一张卡,下一次查询就能搜到,不需要手动重建。
//! 2. **向量可降级**: ollama 没起、模型没拉、超时,检索一律回落到 BM25,
//!    响应里 `mode` 字段说清楚当前用的是哪一路,绝不 500。
//! 3. **不重复烧算力**: 向量缓存按 chunk 文本的 sha256 落盘
//!    (`revision_plan/.board_index/`),改一段正文只重算那一段。
use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use serde_json::{Value as Json, json};
use sha2::{Digest, Sha256};

use crate::store::Snapshot;

/// BM25 参数: 取的是文献里最常用的默认值,没有在这个语料上调过。
const K1: f32 = 1.2;
const B: f32 = 0.75;
/// RRF 的平滑常数。60 是原论文的默认值: 让前几名之间的差距不被放大。
const RRF_K: f32 = 60.0;
/// 单张卡最多切几块送去向量化(长卡 34KB,不切会被截断,切太多又拖慢首建)。
const MAX_CHUNKS: usize = 12;
const CHUNK_CHARS: usize = 800;
const CHUNK_OVERLAP: usize = 120;
/// 语义分 = max * HI + mean * (1-HI)。纯 max 会被长卡里"偶然提到一句"的 chunk 带偏,
/// 纯 mean 又会让只讲了一半的相关卡掉下去,折中 0.75/0.25 在 500 张卡上实测最稳。
const SEM_MAX_WEIGHT: f32 = 0.75;
/// 两路名次之外的两个强先验: 查询串原样出现在标题里、查询词元覆盖标题。
/// RRF 的分值量级是 1/60≈0.017,所以这里的 0.02 / 0.006 足以把"标题就叫这个"
/// 的卡顶到前面,又不会盖掉"两路都排第一"的卡。
const TITLE_PHRASE_BONUS: f32 = 0.02;
const TITLE_COVER_BONUS: f32 = 0.006;
const RRF_W_SEM: f32 = 0.7;

// ---------------------------------------------------------------------------
// 分词
// ---------------------------------------------------------------------------

fn is_cjk(c: char) -> bool {
    matches!(
        c as u32,
        0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF | 0x3040..=0x30FF | 0xAC00..=0xD7AF
    )
}

/// 文本 -> 词元。
///
/// - ASCII 字母数字连成一串,转小写("LoRA" 与 "lora" 是同一个词);
/// - CJK 连成一串,吐 bigram("学习率审计" -> 学习/习率/率审/审计),另加低权重的
///   单字,保证单字查询(如"表")也能命中;
/// - 其余字符(标点、空白)是分隔符。
fn tokenize(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut latin = String::new();
    let mut cjk: Vec<char> = Vec::new();

    fn flush_latin(latin: &mut String, out: &mut Vec<String>) {
        if latin.len() > 1
            || latin
                .chars()
                .next()
                .map(|c| c.is_ascii_digit())
                .unwrap_or(false)
        {
            out.push(std::mem::take(latin));
        } else {
            latin.clear();
        }
    }
    fn flush_cjk(cjk: &mut Vec<char>, out: &mut Vec<String>) {
        if cjk.is_empty() {
            return;
        }
        if cjk.len() == 1 {
            out.push(cjk[0].to_string());
        } else {
            for w in cjk.windows(2) {
                out.push(w.iter().collect());
            }
            for c in cjk.iter() {
                out.push(c.to_string());
            }
        }
        cjk.clear();
    }

    for c in text.chars() {
        if is_cjk(c) {
            flush_latin(&mut latin, &mut out);
            cjk.push(c);
        } else if c.is_alphanumeric() || c == '_' {
            flush_cjk(&mut cjk, &mut out);
            for lc in c.to_lowercase() {
                latin.push(lc);
            }
        } else {
            flush_latin(&mut latin, &mut out);
            flush_cjk(&mut cjk, &mut out);
        }
    }
    flush_latin(&mut latin, &mut out);
    flush_cjk(&mut cjk, &mut out);
    out
}

/// 查询分词: 去重、限长。重复词元没有额外意义(BM25 里 qtf 只会让权重线性膨胀)。
fn query_tokens(q: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for t in tokenize(q) {
        if t.chars().count() > 40 {
            continue;
        }
        if seen.insert(t.clone()) {
            out.push(t);
        }
        if out.len() >= 64 {
            break;
        }
    }
    out
}

/// 卡片号直查: `524` / `#524` / `card 524` 都认。命中就置顶,不参与打分。
fn id_query(q: &str) -> Option<i64> {
    let t = q.trim().trim_start_matches('#').trim();
    if t.len() <= 5 && !t.is_empty() && t.chars().all(|c| c.is_ascii_digit()) {
        t.parse().ok()
    } else {
        None
    }
}

// ---------------------------------------------------------------------------
// BM25 索引
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub struct DocMeta {
    pub id: i64,
    pub title: String,
    pub status: String,
    pub kind: String,
    pub priority: String,
    pub group: String,
    pub section: String,
    pub milestone: String,
    pub origin: String,
    pub path: String,
    pub text: String,
    pub len: u32,
}

pub struct Index {
    pub fingerprint: String,
    pub docs: Vec<DocMeta>,
    by_id: HashMap<i64, u32>,
    postings: HashMap<String, Vec<(u32, f32)>>,
    post_counts: HashMap<String, u32>,
    avgdl: f32,
    pub build_ms: f64,
    /// 每张卡切出来的 chunk 文本(建索引时就切好,后台向量化直接用)
    chunks: Vec<Vec<String>>,
    /// 每张卡的 chunk 向量(已 L2 归一化);None = 还没算/算不了
    vectors: RwLock<Option<Vec<Option<Vec<Vec<f32>>>>>>,
}

fn str_field(card: &crate::model::Card, key: &str, default: &str) -> String {
    card.meta
        .get(key)
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| default.to_string())
}

fn card_group(card: &crate::model::Card, cards_dir: &Path) -> String {
    card.path
        .strip_prefix(cards_dir)
        .ok()
        .and_then(|p| p.components().next())
        .map(|c| c.as_os_str().to_string_lossy().to_string())
        .unwrap_or_default()
}

/// 索引要喂给 BM25 的文本: 标题(权重高)、结构化字段(中)、正文(基础)。
fn index_text(card: &crate::model::Card) -> String {
    let title = str_field(card, "title", "");
    let verdict = str_field(card, "verdict", "");
    let mut s = String::with_capacity(title.len() * 2 + card.body.len() + 64);
    // 标题重复三次 ≈ 字段权重 3(比 BM25F 简单,但效果方向一致)
    for _ in 0..3 {
        s.push_str(&title);
        s.push('\n');
    }
    for k in [
        "kind",
        "priority",
        "section",
        "milestone",
        "status",
        "mode",
        "group",
    ] {
        let v = str_field(card, k, "");
        if !v.is_empty() && k != "group" {
            s.push_str(&v);
            s.push(' ');
        }
    }
    if !verdict.is_empty() {
        s.push_str(&verdict);
        s.push(' ');
    }
    s.push_str(&card.body);
    s
}

pub fn build_index(snap: &Snapshot, cards_dir: &Path) -> Index {
    let started = Instant::now();
    let n = snap.order.len();
    let mut docs: Vec<DocMeta> = Vec::with_capacity(n);
    let mut by_id: HashMap<i64, u32> = HashMap::with_capacity(n);
    let mut postings: HashMap<String, Vec<(u32, f32)>> = HashMap::new();
    let mut chunks: Vec<Vec<String>> = Vec::with_capacity(n);

    for id in snap.order.iter() {
        let Some(card) = snap.cards.get(id) else {
            continue;
        };
        let text = index_text(card);
        let toks = tokenize(&text);
        let mut tf: HashMap<&str, f32> = HashMap::new();
        for t in &toks {
            // CJK 单字在 tokenize 里与 bigram 同权吐出;这里把单字降到 0.25,
            // 免得"的""是"这种单字在长文档里把真正的词压过去。
            let w = if t.chars().count() == 1 && t.chars().next().map(is_cjk).unwrap_or(false) {
                0.25
            } else {
                1.0
            };
            *tf.entry(t.as_str()).or_insert(0.0) += w;
        }
        let dl: f32 = tf.values().sum::<f32>().max(1.0);
        let di32 = docs.len() as u32;
        for (t, w) in tf {
            postings.entry(t.to_string()).or_default().push((di32, w));
        }
        // 卡片号也进倒排: 搜 "#524" 与正文里出现 524 的卡都能被词法路看到
        postings
            .entry(format!("#{}", card.id))
            .or_default()
            .push((di32, 1.0));
        by_id.insert(card.id, di32);
        docs.push(DocMeta {
            id: card.id,
            title: str_field(card, "title", ""),
            status: str_field(card, "status", "todo"),
            kind: str_field(card, "kind", "paper"),
            priority: str_field(card, "priority", "P1"),
            group: card_group(card, cards_dir),
            section: str_field(card, "section", ""),
            milestone: str_field(card, "milestone", ""),
            origin: str_field(card, "origin", "agent"),
            path: card
                .path
                .strip_prefix(cards_dir)
                .unwrap_or(&card.path)
                .to_string_lossy()
                .to_string(),
            text: format!("{}\n{}", str_field(card, "title", ""), card.body),
            len: dl as u32,
        });
        chunks.push(chunk_text(&format!(
            "{}\n{}",
            str_field(card, "title", ""),
            card.body
        )));
    }

    let mut post_counts: HashMap<String, u32> = HashMap::with_capacity(postings.len());
    let mut total = 0f32;
    for (t, p) in postings.iter() {
        post_counts.insert(t.clone(), p.len() as u32);
    }
    for d in &docs {
        total += d.len as f32;
    }
    let avgdl = if docs.is_empty() {
        0.0
    } else {
        total / docs.len() as f32
    };
    Index {
        fingerprint: snap.fingerprint.clone(),
        docs,
        by_id,
        postings,
        post_counts,
        avgdl,
        build_ms: started.elapsed().as_secs_f64() * 1000.0,
        chunks,
        vectors: RwLock::new(None),
    }
}

/// 长卡切块。bge-m3 的上下文是 8192 token,1200 字符的中文大约 800~1200 token,
/// 留足余量;重叠 200 字符是为了不让一句话正好被切在边界上。
fn chunk_text(text: &str) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= CHUNK_CHARS {
        return vec![text.trim().to_string()];
    }
    let mut out = Vec::new();
    let mut start = 0usize;
    while start < chars.len() && out.len() < MAX_CHUNKS {
        let end = (start + CHUNK_CHARS).min(chars.len());
        let piece: String = chars[start..end].iter().collect();
        if !piece.trim().is_empty() {
            out.push(piece.trim().to_string());
        }
        if end == chars.len() {
            break;
        }
        start += CHUNK_CHARS - CHUNK_OVERLAP;
    }
    out
}

impl Index {
    /// 词法检索: BM25 打分,返回 (doc_index, score) 按分数降序。
    fn bm25(&self, toks: &[String]) -> Vec<(u32, f32)> {
        let n = self.docs.len();
        if n == 0 || toks.is_empty() {
            return Vec::new();
        }
        let mut scores = vec![0f32; n];
        for t in toks {
            let Some(post) = self.postings.get(t) else {
                continue;
            };
            let df = *self.post_counts.get(t).unwrap_or(&1) as f32;
            let idf = ((n as f32 - df + 0.5) / (df + 0.5) + 1.0).ln();
            for (d, w) in post {
                let dl = self.docs[*d as usize].len as f32;
                let denom = *w + K1 * (1.0 - B + B * dl / self.avgdl.max(1.0));
                scores[*d as usize] += idf * (*w * (K1 + 1.0)) / denom.max(1e-6);
            }
        }
        let mut out: Vec<(u32, f32)> = scores
            .iter()
            .enumerate()
            .filter(|(_, s)| **s > 0.0)
            .map(|(i, s)| (i as u32, *s))
            .collect();
        out.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
        out
    }

    pub fn doc_index(&self, id: i64) -> Option<u32> {
        self.by_id.get(&id).copied()
    }

    /// 一张卡的语义"质心": 各 chunk 向量取平均再归一化。
    /// 用于 `/api/issues/{id}/similar` —— 省掉一次把整篇正文送去 embedding 的开销。
    pub fn doc_mean_vector(&self, di: u32) -> Option<Vec<f32>> {
        let guard = self.vectors.read().ok()?;
        let vs = guard.as_ref()?.get(di as usize)?.as_ref()?;
        if vs.is_empty() {
            return None;
        }
        let mut acc = vec![0f32; vs[0].len()];
        for v in vs {
            for (a, b) in acc.iter_mut().zip(v.iter()) {
                *a += b;
            }
        }
        Some(normalize(acc))
    }

    fn vector_count(&self) -> usize {
        match self.vectors.read() {
            Ok(v) => v
                .as_ref()
                .map(|vs| vs.iter().filter(|x| x.is_some()).count())
                .unwrap_or(0),
            Err(_) => 0,
        }
    }

    fn has_any_vector(&self) -> bool {
        self.vector_count() > 0
    }

    /// 向量检索: 每张卡取各 chunk 的最大余弦相似度(长卡里只要有一段讲到了就算命中)。
    fn semantic(&self, qv: &[f32]) -> Vec<(u32, f32)> {
        let guard = match self.vectors.read() {
            Ok(g) => g,
            Err(_) => return Vec::new(),
        };
        let Some(vecs) = guard.as_ref() else {
            return Vec::new();
        };
        let mut out = Vec::with_capacity(self.docs.len());
        for (i, doc_vecs) in vecs.iter().enumerate() {
            let Some(chunks) = doc_vecs else { continue };
            let mut best = f32::MIN;
            let mut sum = 0f32;
            for v in chunks {
                let mut dot = 0f32;
                for (a, b) in v.iter().zip(qv.iter()) {
                    dot += a * b;
                }
                sum += dot;
                if dot > best {
                    best = dot;
                }
            }
            if best > f32::MIN {
                let mean = sum / chunks.len().max(1) as f32;
                out.push((
                    i as u32,
                    best * SEM_MAX_WEIGHT + mean * (1.0 - SEM_MAX_WEIGHT),
                ));
            }
        }
        out.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
        out
    }
}

// ---------------------------------------------------------------------------
// 向量化(ollama 本地模型 / OpenAI 兼容端点)
// ---------------------------------------------------------------------------

pub struct Embedder {
    pub kind: String,
    pub url: String,
    pub model: String,
    key: String,
    client: reqwest::Client,
    /// 熔断: 连不上 ollama 就 20 秒内不再试,免得每次搜索都白等一个超时。
    fail_until: Mutex<Option<Instant>>,
    last_error: Mutex<Option<String>>,
    query_cache: Mutex<HashMap<String, (Vec<f32>, Instant)>>,
    enabled: bool,
}

impl Embedder {
    fn from_env() -> Self {
        let kind = std::env::var("BOARD_EMBED_API").unwrap_or_else(|_| "ollama".into());
        let url = std::env::var("BOARD_EMBED_URL").unwrap_or_else(|_| {
            if kind == "openai" {
                "http://127.0.0.1:11434/v1".to_string()
            } else {
                "http://127.0.0.1:11434".to_string()
            }
        });
        let model = std::env::var("BOARD_EMBED_MODEL").unwrap_or_else(|_| "bge-m3".into());
        let enabled = std::env::var("BOARD_SEARCH_SEMANTIC")
            .map(|v| !matches!(v.as_str(), "0" | "false" | "off" | "no"))
            .unwrap_or(true);
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(120))
            .build()
            .unwrap_or_default();
        Self {
            kind,
            url,
            model,
            key: std::env::var("BOARD_EMBED_KEY").unwrap_or_default(),
            client,
            fail_until: Mutex::new(None),
            last_error: Mutex::new(None),
            query_cache: Mutex::new(HashMap::new()),
            enabled,
        }
    }

    fn tripped(&self) -> bool {
        self.fail_until
            .lock()
            .ok()
            .and_then(|g| *g)
            .map(|t| Instant::now() < t)
            .unwrap_or(false)
    }

    fn note_fail(&self, msg: String) {
        if let Ok(mut g) = self.fail_until.lock() {
            *g = Some(Instant::now() + Duration::from_secs(20));
        }
        if let Ok(mut g) = self.last_error.lock() {
            *g = Some(msg);
        }
    }

    fn note_ok(&self) {
        if let Ok(mut g) = self.fail_until.lock() {
            *g = None;
        }
        if let Ok(mut g) = self.last_error.lock() {
            *g = None;
        }
    }

    async fn embed(&self, inputs: &[String], purpose: &str) -> Result<Vec<Vec<f32>>, String> {
        if !self.enabled {
            return Err("semantic search disabled (BOARD_SEARCH_SEMANTIC=0)".into());
        }
        if inputs.is_empty() {
            return Ok(Vec::new());
        }
        if self.kind == "openai" {
            let url = format!("{}/embeddings", self.url.trim_end_matches('/'));
            let mut rb = self.client.post(&url).json(&json!({
                "model": self.model,
                "input": inputs,
                "encoding_format": "float",
            }));
            if !self.key.is_empty() {
                rb = rb.bearer_auth(&self.key);
            }
            let resp = rb.send().await.map_err(|e| format!("embed http: {e}"))?;
            if !resp.status().is_success() {
                let code = resp.status();
                let body = resp.text().await.unwrap_or_default();
                return Err(format!(
                    "embed http {code}: {}",
                    body.chars().take(300).collect::<String>()
                ));
            }
            let v: Json = resp.json().await.map_err(|e| format!("embed json: {e}"))?;
            let arr = v["data"]
                .as_array()
                .ok_or_else(|| "embed response missing data".to_string())?;
            let mut out = Vec::with_capacity(arr.len());
            for item in arr {
                let e = item["embedding"]
                    .as_array()
                    .ok_or_else(|| "embedding not an array".to_string())?;
                out.push(normalize(
                    e.iter()
                        .filter_map(|x| x.as_f64())
                        .map(|f| f as f32)
                        .collect(),
                ));
            }
            return Ok(out);
        }
        // ollama /api/embed 支持一次传多条;老版本只有 /api/embeddings(单条)已经不再需要
        let url = format!("{}/api/embed", self.url.trim_end_matches('/'));
        let resp = self
            .client
            .post(&url)
            .json(&json!({"model": self.model, "input": inputs, "truncate": true}))
            .send()
            .await
            .map_err(|e| format!("embed http: {e}"))?;
        if !resp.status().is_success() {
            let code = resp.status();
            let body = resp.text().await.unwrap_or_default();
            return Err(format!(
                "embed http {code}: {}",
                body.chars().take(300).collect::<String>()
            ));
        }
        let v: Json = resp.json().await.map_err(|e| format!("embed json: {e}"))?;
        let arr = v["embeddings"]
            .as_array()
            .ok_or_else(|| "embed response missing embeddings".to_string())?;
        let _ = purpose;
        let mut out = Vec::with_capacity(arr.len());
        for item in arr {
            let e = item
                .as_array()
                .ok_or_else(|| "embedding not an array".to_string())?;
            out.push(normalize(
                e.iter()
                    .filter_map(|x| x.as_f64())
                    .map(|f| f as f32)
                    .collect(),
            ));
        }
        Ok(out)
    }

    async fn embed_query(&self, q: &str) -> Result<Vec<f32>, String> {
        if let Ok(g) = self.query_cache.lock() {
            if let Some((v, at)) = g.get(q) {
                if at.elapsed() < Duration::from_secs(600) {
                    return Ok(v.clone());
                }
            }
        }
        let mut vs = self.embed(&[q.to_string()], "query").await?;
        let v = vs.pop().ok_or_else(|| "empty embedding".to_string())?;
        if let Ok(mut g) = self.query_cache.lock() {
            if g.len() > 512 {
                g.clear();
            }
            g.insert(q.to_string(), (v.clone(), Instant::now()));
        }
        Ok(v)
    }
}

fn normalize(mut v: Vec<f32>) -> Vec<f32> {
    let norm = v.iter().map(|x| x * x).sum::<f32>().sqrt();
    if norm > 1e-9 {
        for x in v.iter_mut() {
            *x /= norm;
        }
    }
    v
}

// ---------------------------------------------------------------------------
// 向量缓存(落盘)
// ---------------------------------------------------------------------------

const VEC_MAGIC: &[u8; 8] = b"BDVEC1\0\0";

fn hash_text(s: &str) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(s.as_bytes());
    let d = h.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&d[..32]);
    out
}

struct VecCache {
    path: PathBuf,
    map: HashMap<[u8; 32], Vec<f32>>,
    dirty: bool,
}

impl VecCache {
    fn load(path: PathBuf) -> Self {
        let mut map = HashMap::new();
        if let Ok(mut f) = std::fs::File::open(&path) {
            let mut magic = [0u8; 8];
            if f.read_exact(&mut magic).is_ok() && &magic == VEC_MAGIC {
                let mut b4 = [0u8; 4];
                if f.read_exact(&mut b4).is_ok() {
                    let dim = u32::from_le_bytes(b4) as usize;
                    if f.read_exact(&mut b4).is_ok() {
                        let count = u32::from_le_bytes(b4) as usize;
                        if dim > 0 && dim < 8192 && count < 5_000_000 {
                            for _ in 0..count {
                                let mut key = [0u8; 32];
                                if f.read_exact(&mut key).is_err() {
                                    break;
                                }
                                let mut buf = vec![0u8; dim * 4];
                                if f.read_exact(&mut buf).is_err() {
                                    break;
                                }
                                let v: Vec<f32> = buf
                                    .chunks_exact(4)
                                    .map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]]))
                                    .collect();
                                map.insert(key, v);
                            }
                        }
                    }
                }
            }
        }
        Self {
            path,
            map,
            dirty: false,
        }
    }

    fn save(&mut self) {
        if !self.dirty {
            return;
        }
        let dim = self.map.values().next().map(|v| v.len()).unwrap_or(0);
        if dim == 0 {
            return;
        }
        if let Some(dir) = self.path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let tmp = self.path.with_extension("tmp");
        let write = || -> std::io::Result<()> {
            let mut f = std::io::BufWriter::new(std::fs::File::create(&tmp)?);
            f.write_all(VEC_MAGIC)?;
            f.write_all(&(dim as u32).to_le_bytes())?;
            f.write_all(&(self.map.len() as u32).to_le_bytes())?;
            for (k, v) in self.map.iter() {
                if v.len() != dim {
                    continue;
                }
                f.write_all(k)?;
                let mut buf = Vec::with_capacity(dim * 4);
                for x in v {
                    buf.extend_from_slice(&x.to_le_bytes());
                }
                f.write_all(&buf)?;
            }
            f.flush()?;
            Ok(())
        };
        if write().is_ok() {
            let _ = std::fs::rename(&tmp, &self.path);
            self.dirty = false;
        }
    }
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

pub struct Engine {
    pub index_dir: PathBuf,
    pub embedder: Embedder,
    idxs: RwLock<Vec<Arc<Index>>>,
    /// 重建闸门(single-flight)。**必须存在**:
    /// 索引重建是"检测到新 fingerprint 就在查询路径上现建",没有闸门时
    /// 一批卡被改(git pull / 看板批量写)后并发的 N 个查询会各建一遍 ——
    /// 2026-11-15 实测 2200 卡时 10 个并发查询分别耗 319/320/359/376/381/
    /// 401/401/417/421/511 ms,而稳态单发只要 16 ms。有闸门后只有第一个真建,
    /// 其余等它建完直接命中缓存(卡 #567)。
    ///
    /// 用 `tokio::sync::Mutex` 而不是 std 的: 等锁期间要让出线程,
    /// 否则一次 320ms 的重建会把整个 worker 线程连同一串排队请求一起卡住。
    build_gate: tokio::sync::Mutex<()>,
    /// 真正建过几次索引 / 有几次是等在闸门外面的。`/api/search/status` 暴露,
    /// 让"改一张卡却重建了 N 遍"这种退化不必再靠压测才能发现(卡 #567)。
    builds: AtomicU64,
    build_waits: AtomicU64,
    warming: Mutex<HashSet<String>>,
    cache: Mutex<VecCache>,
    vectors_ready: AtomicBool,
}

impl Engine {
    pub fn new(cards_dir: &Path) -> Self {
        let index_dir = std::env::var("BOARD_INDEX_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| cards_dir.parent().unwrap_or(cards_dir).join(".board_index"));
        let _ = std::fs::create_dir_all(&index_dir);
        let model = std::env::var("BOARD_EMBED_MODEL").unwrap_or_else(|_| "bge-m3".into());
        let cache = VecCache::load(index_dir.join(format!("vectors-{}.bin", sanitize(&model))));
        Self {
            index_dir,
            embedder: Embedder::from_env(),
            idxs: RwLock::new(Vec::new()),
            build_gate: tokio::sync::Mutex::new(()),
            builds: AtomicU64::new(0),
            build_waits: AtomicU64::new(0),
            warming: Mutex::new(HashSet::new()),
            cache: Mutex::new(cache),
            vectors_ready: AtomicBool::new(false),
        }
    }

    /// 从索引缓存里找这个 fingerprint 的索引(纯内存查找,不建)。
    fn cached(&self, fingerprint: &str) -> Option<Arc<Index>> {
        let g = self.idxs.read().ok()?;
        g.iter().find(|i| i.fingerprint == fingerprint).cloned()
    }

    /// 取当前 fingerprint 的索引;没有就现建。
    ///
    /// **single-flight**: 并发查询撞上同一份新 fingerprint 时只有第一个真建,
    /// 其余等它建完直接命中缓存。慢路径走 `spawn_blocking`,不占 async worker。
    pub async fn index(&self, snap: Arc<Snapshot>, cards_dir: &Path) -> Arc<Index> {
        if let Some(i) = self.cached(&snap.fingerprint) {
            return i;
        }
        self.build_waits.fetch_add(1, Ordering::Relaxed);
        let _gate = self.build_gate.lock().await;
        // 排队期间可能已经有人建好了同一版
        if let Some(i) = self.cached(&snap.fingerprint) {
            return i;
        }
        self.builds.fetch_add(1, Ordering::Relaxed);
        let snap2 = snap.clone();
        let dir = cards_dir.to_path_buf();
        let built = match tokio::task::spawn_blocking(move || build_index(&snap2, &dir)).await {
            Ok(i) => i,
            // spawn_blocking 只会在 panic 时返回 Err;此时退回同步建,保证查询不失败
            Err(_) => build_index(&snap, cards_dir),
        };
        let idx = Arc::new(built);
        // 立刻用内容寻址的向量池把已经算过的 chunk 填进去。
        // 这一步让"改一张卡"之后语义路**不断档**: 只有那一张卡暂时没有向量,
        // 而不是整个索引 503(2026-11-15 实测: 改卡后 mode=semantic 直接 503,
        // hybrid 掉回纯 BM25,直到 warm 跑完)。
        self.seed_vectors_from_cache(&idx);
        if let Ok(mut w) = self.idxs.write() {
            w.retain(|i| i.fingerprint != idx.fingerprint);
            w.insert(0, idx.clone());
            w.truncate(2); // 只留最近两份,改一张卡就重建,不需要留一长串
        }
        idx
    }

    /// 用内容寻址的向量池(`chunk sha256 -> 向量`)把能填的 chunk 向量填进新索引。
    ///
    /// 只填"这张卡的**每个** chunk 都命中缓存"的卡: 缺一块就整张留空,
    /// 交给 `warm()` 补齐 —— 半张卡的向量会让相似度静默偏低,比没有更糟。
    fn seed_vectors_from_cache(&self, idx: &Arc<Index>) {
        if !self.embedder.enabled {
            return;
        }
        let Ok(cache) = self.cache.lock() else { return };
        let mut out: Vec<Option<Vec<Vec<f32>>>> = Vec::with_capacity(idx.chunks.len());
        let mut filled = 0usize;
        for chunks in idx.chunks.iter() {
            let mut vs = Vec::with_capacity(chunks.len());
            let mut complete = true;
            for c in chunks {
                match cache.map.get(&hash_text(c)) {
                    Some(v) => vs.push(v.clone()),
                    None => {
                        complete = false;
                        break;
                    }
                }
            }
            if complete && !vs.is_empty() {
                filled += 1;
                out.push(Some(vs));
            } else {
                out.push(None);
            }
        }
        if filled == 0 {
            return;
        }
        if let Ok(mut g) = idx.vectors.write() {
            *g = Some(out);
        }
        self.vectors_ready.store(true, Ordering::Relaxed);
    }

    /// 后台把缺失的 chunk 向量补齐(幂等: 同一 fingerprint 同时只跑一个)。
    ///
    /// 冷启动时调用一次,索引重建后调用一次;查询路径**不等待**它,
    /// 所以第一次搜索会是纯 BM25,几秒后自动升级成混合检索。
    pub fn kick_vectors(self: &Arc<Self>, snap: Arc<Snapshot>, idx: Arc<Index>) {
        if !self.embedder.enabled {
            return;
        }
        let fp = idx.fingerprint.clone();
        {
            let Ok(mut w) = self.warming.lock() else {
                return;
            };
            if !w.insert(fp.clone()) {
                return; // 已经在跑
            }
        }
        let me = self.clone();
        tokio::spawn(async move {
            let result = me.warm(snap, idx.clone()).await;
            if let Err(e) = &result {
                me.embedder.note_fail(e.clone());
            }
            if result.is_ok() {
                me.embedder.note_ok();
            }
            if let Ok(mut w) = me.warming.lock() {
                w.remove(&fp);
            }
        });
    }

    async fn warm(&self, snap: Arc<Snapshot>, idx: Arc<Index>) -> Result<(), String> {
        // 全都算过了才直接返回。**不能只判 Some** —— `seed_vectors_from_cache`
        // 会把命中缓存的卡先填进去(改一张卡时这就是 99% 的卡),这时
        // `vectors` 已经是 Some 但仍有缺失,提前返回会让那张改过的卡永远没有向量。
        {
            let guard = idx
                .vectors
                .read()
                .map_err(|_| "vectors poisoned".to_string())?;
            if let Some(vs) = guard.as_ref() {
                if vs.len() == idx.chunks.len() && vs.iter().all(|x| x.is_some()) {
                    return Ok(());
                }
            }
        }
        // 1) 收集每张卡缺的 chunk
        let mut missing: Vec<(u32, usize, [u8; 32], String)> = Vec::new();
        let mut hashes: Vec<Vec<[u8; 32]>> = Vec::with_capacity(idx.chunks.len());
        {
            let cache = self
                .cache
                .lock()
                .map_err(|_| "cache poisoned".to_string())?;
            for (di, chunks) in idx.chunks.iter().enumerate() {
                let mut ds = Vec::with_capacity(chunks.len());
                for (ci, c) in chunks.iter().enumerate() {
                    let h = hash_text(c);
                    if !cache.map.contains_key(&h) {
                        missing.push((di as u32, ci, h, c.clone()));
                    }
                    ds.push(h);
                }
                hashes.push(ds);
            }
        }
        // 2) 分批向量化
        let mut computed: Vec<([u8; 32], Vec<f32>)> = Vec::new();
        for batch in missing.chunks(16) {
            let inputs: Vec<String> = batch.iter().map(|x| x.3.clone()).collect();
            let vs = self.embedder.embed(&inputs, "doc").await?;
            if vs.len() != batch.len() {
                return Err(format!(
                    "embed returned {} vectors for {} inputs",
                    vs.len(),
                    batch.len()
                ));
            }
            for (b, v) in batch.iter().zip(vs) {
                computed.push((b.2, v));
            }
            // 每批落一次盘: 中途被杀也不用从头再来
            if let Ok(mut cache) = self.cache.lock() {
                for (h, v) in computed.drain(..) {
                    cache.map.insert(h, v);
                }
                cache.dirty = true;
                cache.save();
            }
        }
        // 3) 组装 doc -> chunk 向量
        let mut out: Vec<Option<Vec<Vec<f32>>>> = Vec::with_capacity(hashes.len());
        {
            let cache = self
                .cache
                .lock()
                .map_err(|_| "cache poisoned".to_string())?;
            for ds in &hashes {
                let mut vs = Vec::with_capacity(ds.len());
                for h in ds {
                    match cache.map.get(h) {
                        Some(v) => vs.push(v.clone()),
                        None => {
                            vs.clear();
                            break;
                        }
                    }
                }
                out.push(if vs.is_empty() { None } else { Some(vs) });
            }
        }
        let ok = out.iter().filter(|x| x.is_some()).count();
        if ok == 0 {
            return Err("no vectors produced".into());
        }
        if let Ok(mut guard) = idx.vectors.write() {
            *guard = Some(out);
        }
        self.vectors_ready.store(true, Ordering::Relaxed);
        let _ = snap;
        Ok(())
    }

    pub fn semantic_available(&self, idx: &Index) -> bool {
        self.embedder.enabled && idx.has_any_vector()
    }

    pub fn status(&self, idx: &Index) -> Json {
        let docs = idx.docs.len();
        let with_vec = idx.vector_count();
        let state = if !self.embedder.enabled {
            "disabled"
        } else if self.embedder.tripped() {
            "unavailable"
        } else if with_vec == 0 {
            "building"
        } else if with_vec < docs {
            "partial"
        } else {
            "ready"
        };
        let err = self.embedder.last_error.lock().ok().and_then(|g| g.clone());
        json!({
            "docs": docs,
            "tokens": idx.postings.len(),
            "avgdl": idx.avgdl,
            "bm25": {"build_ms": (idx.build_ms * 10.0).round() / 10.0, "k1": K1, "b": B},
            "semantic": {
                "api": self.embedder.kind,
                "model": self.embedder.model,
                "url": self.embedder.url,
                "docs_with_vectors": with_vec,
                "coverage": if docs == 0 { 0.0 } else { (with_vec as f64 / docs as f64 * 1000.0).round() / 1000.0 },
                "state": state,
                "last_error": err,
            },
            "index_dir": self.index_dir.to_string_lossy(),
            "fingerprint": idx.fingerprint,
            // 重建统计: 这是"索引有没有反复重算"的唯一证据。改一张卡只该 +1;
            // 若并发查询把它顶成 +N,说明 single-flight 失效(卡 #567 的病根)。
            "builds": self.builds.load(Ordering::Relaxed),
            "build_waits": self.build_waits.load(Ordering::Relaxed),
        })
    }

    pub async fn embed_query(&self, q: &str) -> Result<Vec<f32>, String> {
        if self.embedder.tripped() {
            return Err("embedder unavailable (circuit open)".into());
        }
        self.embedder.embed_query(q).await
    }
}

fn sanitize(s: &str) -> String {
    s.chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

// ---------------------------------------------------------------------------
// 查询 + 融合
// ---------------------------------------------------------------------------

pub struct SearchOpts<'a> {
    pub q: &'a str,
    /// auto / bm25 / semantic / hybrid
    pub mode: &'a str,
    pub k: usize,
    /// 过滤: 每项支持逗号分隔多值;空 = 不限
    pub status: &'a str,
    pub kind: &'a str,
    pub group: &'a str,
    pub priority: &'a str,
    pub section: &'a str,
    pub milestone: &'a str,
    pub origin: &'a str,
    pub exclude: Option<i64>,
}

impl<'a> SearchOpts<'a> {
    pub fn new(q: &'a str) -> Self {
        Self {
            q,
            mode: "auto",
            k: 20,
            status: "",
            kind: "",
            group: "",
            priority: "",
            section: "",
            milestone: "",
            origin: "",
            exclude: None,
        }
    }
}

fn multi_match(want: &str, val: &str) -> bool {
    want.is_empty()
        || want
            .split(',')
            .map(|s| s.trim())
            .any(|s| !s.is_empty() && (s == val || (s == "none" && val.is_empty())))
}

fn allowed(idx: &Index, di: u32, o: &SearchOpts<'_>) -> bool {
    let d = &idx.docs[di as usize];
    if Some(d.id) == o.exclude {
        return false;
    }
    multi_match(o.status, &d.status)
        && multi_match(o.kind, &d.kind)
        && multi_match(o.group, &d.group)
        && multi_match(o.priority, &d.priority)
        && multi_match(o.section, &d.section)
        && multi_match(o.milestone, &d.milestone)
        && multi_match(o.origin, &d.origin)
}

pub struct Hit {
    pub di: u32,
    pub score: f32,
    pub bm25_rank: Option<usize>,
    pub sem_rank: Option<usize>,
    pub bm25: f32,
    pub sem: f32,
}

pub struct SearchOutcome {
    pub hits: Vec<Hit>,
    pub mode: String,
    pub took_ms: f64,
    pub note: Option<String>,
}

/// 一次检索 = 词法 + 语义 各取前 N,再用 RRF 融合。
///
/// RRF 的好处是不用关心两路分数量纲(BM25 是无界正数,余弦在 0~1 之间),
/// 只看名次;实测比"归一化后加权求和"稳,不用为每路调一个系数。
pub async fn search(
    engine: &Engine,
    idx: &Index,
    o: &SearchOpts<'_>,
    query_vector: Option<Vec<f32>>,
) -> SearchOutcome {
    let started = Instant::now();
    let tokens = query_tokens(o.q);
    let want_sem = matches!(o.mode, "auto" | "hybrid" | "semantic");
    let want_bm25 = matches!(o.mode, "auto" | "hybrid" | "bm25");

    let mut note: Option<String> = None;
    let qv = if want_sem && engine.semantic_available(idx) {
        match query_vector {
            Some(v) => Some(v),
            None => match engine.embed_query(o.q).await {
                Ok(v) => Some(v),
                Err(e) => {
                    note = Some(format!("semantic unavailable, fell back to BM25: {e}"));
                    None
                }
            },
        }
    } else if want_sem && o.mode == "semantic" {
        note = Some("semantic index not ready".into());
        None
    } else {
        None
    };

    let pool = (o.k * 8).max(60).min(idx.docs.len());
    let lex: Vec<(u32, f32)> = if want_bm25 {
        idx.bm25(&tokens)
            .into_iter()
            .filter(|(d, _)| allowed(idx, *d, o))
            .take(pool)
            .collect()
    } else {
        Vec::new()
    };
    let sem: Vec<(u32, f32)> = match &qv {
        Some(v) if want_sem => idx
            .semantic(v)
            .into_iter()
            .filter(|(d, _)| allowed(idx, *d, o))
            .take(pool)
            .collect(),
        _ => Vec::new(),
    };

    let bm25_rank: HashMap<u32, usize> =
        lex.iter().enumerate().map(|(i, (d, _))| (*d, i)).collect();
    let sem_rank: HashMap<u32, usize> = sem.iter().enumerate().map(|(i, (d, _))| (*d, i)).collect();
    let bm25_score: HashMap<u32, f32> = lex.iter().copied().collect();
    let sem_score: HashMap<u32, f32> = sem.iter().copied().collect();

    let mut ids: Vec<u32> = Vec::new();
    let mut seen = HashSet::new();
    for (d, _) in lex.iter().chain(sem.iter()) {
        if seen.insert(*d) {
            ids.push(*d);
        }
    }

    let mut hits: Vec<Hit> = ids
        .into_iter()
        .map(|d| {
            let rb = bm25_rank.get(&d).copied();
            let rs = sem_rank.get(&d).copied();
            let mut score = 0.0;
            if let Some(r) = rb {
                score += 1.0 / (RRF_K + r as f32 + 1.0);
            }
            if let Some(r) = rs {
                score += RRF_W_SEM / (RRF_K + r as f32 + 1.0);
            }
            // 标题先验: 卡片标题就是这个查询串 / 覆盖了查询词元,通常就是人要找的那张
            let title_lc = idx.docs[d as usize].title.to_lowercase();
            let q_lc = o.q.trim().to_lowercase();
            if q_lc.chars().count() >= 2 && title_lc.contains(&q_lc) {
                score += TITLE_PHRASE_BONUS;
            } else if !tokens.is_empty() {
                let hits = tokens
                    .iter()
                    .filter(|t| title_lc.contains(t.as_str()))
                    .count();
                score += TITLE_COVER_BONUS * (hits as f32 / tokens.len() as f32);
            }
            Hit {
                di: d,
                score,
                bm25_rank: rb,
                sem_rank: rs,
                bm25: bm25_score.get(&d).copied().unwrap_or(0.0),
                sem: sem_score.get(&d).copied().unwrap_or(0.0),
            }
        })
        .collect();

    // 卡片号直查: 用户输入 "524" 时，那张卡就该是第一张，而不是"碰巧正文提到 524"的那些。
    let id_hit = id_query(o.q);
    if let Some(id) = id_hit {
        if let Some(di) = idx.doc_index(id) {
            if allowed(idx, di, o) {
                if let Some(h) = hits.iter_mut().find(|h| h.di == di) {
                    h.score += 10.0;
                } else {
                    hits.push(Hit {
                        di,
                        score: 10.0,
                        bm25_rank: None,
                        sem_rank: None,
                        bm25: 0.0,
                        sem: 0.0,
                    });
                }
            }
        }
    }

    hits.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| idx.docs[a.di as usize].id.cmp(&idx.docs[b.di as usize].id))
    });
    hits.truncate(o.k);

    let mode = if !sem.is_empty() && !lex.is_empty() {
        "hybrid"
    } else if !sem.is_empty() {
        "semantic"
    } else {
        "bm25"
    }
    .to_string();

    SearchOutcome {
        hits,
        mode,
        took_ms: started.elapsed().as_secs_f64() * 1000.0,
        note,
    }
}

// ---------------------------------------------------------------------------
// 片段与高亮
// ---------------------------------------------------------------------------

fn is_wordlike(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

/// 从正文里截一段能看见命中词的窗口,并把命中位置标出来。
///
/// 返回的 `highlights` 是**相对片段的字符区间**(不是字节),前端按这个下标包 <mark>。
pub fn snippet(text: &str, q: &str, max_chars: usize) -> (String, Vec<[usize; 2]>) {
    let toks = {
        let t = query_tokens(q);
        let mut v: Vec<String> = t
            .into_iter()
            .filter(|x| x.chars().count() >= 2 || x.starts_with('#'))
            .collect();
        v.truncate(12);
        v
    };
    // 清掉 markdown 记号的视觉噪声,保留文字
    let cleaned: String = text
        .lines()
        .map(|l| l.trim_start_matches('#').trim_start_matches('>').trim())
        .collect::<Vec<_>>()
        .join(" ");
    let flat = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let chars: Vec<char> = flat.chars().collect();
    if chars.is_empty() {
        return (String::new(), Vec::new());
    }
    let lower = flat.to_lowercase();
    let lower_chars: Vec<char> = lower.chars().collect();

    let find = |tok: &str| -> Option<usize> {
        let tc: Vec<char> = tok.to_lowercase().chars().collect();
        if tc.is_empty() || tc.len() > chars.len() {
            return None;
        }
        let first = tc[0];
        let mut i = 0;
        while i + tc.len() <= chars.len() {
            if lower_chars[i] == first && lower_chars[i..i + tc.len()] == tc[..] {
                return Some(i);
            }
            i += 1;
        }
        None
    };
    let mut at = toks.iter().filter_map(|t| find(t)).min().unwrap_or(0);
    // 命中点前面留一点上下文,但不能让窗口起点落在词中间
    at = at.saturating_sub(max_chars / 4);
    let mut start = 0usize;
    if at > max_chars {
        start = at - max_chars / 2;
    }
    let end = (start + max_chars).min(chars.len());
    let piece: String = chars[start..end].iter().collect();
    let prefix = if start > 0 { "…" } else { "" };
    let suffix = if end < chars.len() { "…" } else { "" };
    let body = format!("{prefix}{}{suffix}", piece.trim());
    let shift = prefix.chars().count();

    // 高亮: 在片段里找每个查询词元,拉丁词元要求词边界,中文 bigram 直接找
    let pchars: Vec<char> = body.chars().collect();
    let plower: Vec<char> = body.to_lowercase().chars().collect();
    let mut spans: Vec<[usize; 2]> = Vec::new();
    for t in &toks {
        let tc: Vec<char> = t.to_lowercase().chars().collect();
        if tc.is_empty() || tc.len() > pchars.len() {
            continue;
        }
        let latin = tc.iter().all(|c| c.is_ascii_alphanumeric());
        let mut i = 0;
        let mut found = 0;
        while i + tc.len() <= plower.len() && found < 4 {
            let hit = plower[i..i + tc.len()] == tc[..];
            let boundary = !latin
                || ((i == 0 || !is_wordlike(plower[i - 1]))
                    && (i + tc.len() >= plower.len() || !is_wordlike(plower[i + tc.len()])));
            if hit && boundary {
                spans.push([i, i + tc.len()]);
                found += 1;
                i += tc.len();
            } else {
                i += 1;
            }
        }
    }
    let _ = shift;
    // 先按起点排序再把相邻/重叠的合成一段(中文 bigram 天然互相重叠:
    // "学习率" 会同时命中 学习/习率,不合并会画出两个相叠的 <mark>)
    spans.sort_by_key(|s| s[0]);
    let mut merged: Vec<[usize; 2]> = Vec::with_capacity(spans.len());
    for sp in spans {
        match merged.last_mut() {
            Some(last) if sp[0] <= last[1] => last[1] = last[1].max(sp[1]),
            _ => merged.push(sp),
        }
        if merged.len() >= 12 {
            break;
        }
    }
    (body, merged)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cjk_bigrams() {
        let t = tokenize("学习率审计");
        assert!(t.contains(&"学习".to_string()));
        assert!(t.contains(&"审计".to_string()));
        assert!(t.contains(&"习".to_string())); // 单字也会进来(低权重)
    }

    #[test]
    fn latin_case_folded() {
        let t = tokenize("LoRA and BERT-base");
        assert!(t.contains(&"lora".to_string()));
        assert!(t.contains(&"bert".to_string()));
        assert!(t.contains(&"base".to_string()));
    }

    #[test]
    fn id_query_forms() {
        assert_eq!(id_query("#524"), Some(524));
        assert_eq!(id_query(" 524 "), Some(524));
        assert_eq!(id_query("lr 1e-3"), None);
    }

    #[test]
    fn snippet_marks_hits() {
        let text = "我们在这里讨论学习率审计的问题，以及它为什么重要。";
        let (s, spans) = snippet(text, "学习率", 200);
        assert!(matches!(s.chars().count(), 1..));
        assert!(!spans.is_empty());
        let p: Vec<char> = s.chars().collect();
        let got: String = p[spans[0][0]..spans[0][1]].iter().collect();
        assert!(got.starts_with("学习"), "highlight = {got}");
    }
}
