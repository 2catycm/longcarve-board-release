//! Utterance（人类原话，tier-1）：入口即捕，逐字落盘，不可改写。
//!
//! 设计见仓库根 `design/agent-channels.md` §3.1 / §9（P0.5）。三条硬规则：
//!
//! 1. **捕获是系统的责任，不是 agent 的记性。** 人类往频道里说话时，消息落库路径
//!    在裁剪空白**之前**就把原始 body 写成一条 utterance；`POST /api/utterances`
//!    只是给「频道之外的口述」（终端/文件/stdin）留的第二个入口。
//! 2. **原话不改写。** 错别字、多余空行、末尾换行全部保留：原话的价值就在于
//!    没被任何人解释过。消息正文可以裁尾部空白，utterance 不行（#75 的 1 字节差）。
//! 3. **编码异常不猜。** 收到非法 UTF-8 时拒绝入库（422），但把原始字节按 sha256
//!    落到 `comms/utterances/raw/<sha256>.bin`，报错里给出路径——丢数据比报错更糟。
//!
//! 存储沿用"无数据库、文件即状态"：
//!
//! ```text
//! comms/
//!   utterances.jsonl        # 一行一条，追加写；id 形如 H-0001
//!   utterances/raw/*.bin    # 仅用于非法编码的原始字节（隔离区）
//! ```

use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use axum::extract::{Path as UrlPath, Query, State};
use axum::Json as AxJson;
use serde::{Deserialize, Serialize};
use serde_json::{Value as Json, json};
use sha2::{Digest, Sha256};

use crate::handlers::{AppError, AppState};

/// 一条原话的上限。口述一段需求够用；再长应该是文件，走 `--file`。
const MAX_BODY_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Utterance {
    pub id: String,
    pub speaker: String,
    pub channel: String,
    pub captured_at: String,
    /// 原始 UTF-8 字节数（不是字符数）
    pub bytes: usize,
    pub sha256: String,
    /// 逐字正文
    pub body: String,
    #[serde(default)]
    pub retracted_at: Option<String>,
    #[serde(default)]
    pub reason: Option<String>,
}

pub struct UtteranceStore {
    root: PathBuf,
    gate: Mutex<()>,
}

impl UtteranceStore {
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            gate: Mutex::new(()),
        }
    }

    fn log_path(&self) -> PathBuf {
        self.root.join("utterances.jsonl")
    }

    fn quarantine_dir(&self) -> PathBuf {
        self.root.join("utterances").join("raw")
    }

    pub fn read_all(&self) -> Result<Vec<Utterance>, AppError> {
        let text = match fs::read_to_string(self.log_path()) {
            Ok(t) => t,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
            Err(e) => return Err(io_err(e)),
        };
        let mut out = Vec::new();
        for line in text.lines() {
            if line.trim().is_empty() {
                continue;
            }
            // 与消息日志同样的原则：一行坏了不拖垮整个日志。
            if let Ok(u) = serde_json::from_str::<Utterance>(line) {
                out.push(u);
            }
        }
        Ok(out)
    }

    fn append(&self, u: &Utterance) -> Result<(), AppError> {
        if let Some(dir) = self.log_path().parent() {
            fs::create_dir_all(dir).map_err(io_err)?;
        }
        let line = serde_json::to_string(u).map_err(json_err)?;
        let mut f = OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.log_path())
            .map_err(io_err)?;
        writeln!(f, "{}", line).map_err(io_err)?;
        f.flush().map_err(io_err)?;
        Ok(())
    }

    fn next_id(existing: &[Utterance]) -> String {
        let max = existing
            .iter()
            .filter_map(|u| u.id.strip_prefix("H-").and_then(|s| s.parse::<u32>().ok()))
            .max()
            .unwrap_or(0);
        format!("H-{:04}", max + 1)
    }

    /// 按原始字节捕获。非法 UTF-8 → 隔离原始字节 + 422，绝不"尽力改写"。
    pub fn capture_bytes(
        &self,
        speaker: &str,
        channel: &str,
        raw: &[u8],
    ) -> Result<Utterance, AppError> {
        if raw.is_empty() {
            return Err(AppError::new(422, "原话是空的：空字符串不是一句话"));
        }
        if raw.len() > MAX_BODY_BYTES {
            return Err(AppError::new(
                422,
                format!(
                    "原话 {} 字节，超过上限 {}；长文本请走 `--file` 或拆分",
                    raw.len(),
                    MAX_BODY_BYTES
                ),
            ));
        }
        let body = match std::str::from_utf8(raw) {
            Ok(s) => s.to_string(),
            Err(_) => {
                let sha = sha256_hex(raw);
                fs::create_dir_all(self.quarantine_dir()).map_err(io_err)?;
                let p = self.quarantine_dir().join(format!("{}.bin", sha));
                fs::write(&p, raw).map_err(io_err)?;
                return Err(AppError::new(
                    422,
                    format!(
                        "原话不是合法 UTF-8，拒绝入库（未做任何改写）；原始字节已保留在 {}（sha256 {}）",
                        p.display(),
                        sha
                    ),
                ));
            }
        };
        self.capture_str(speaker, channel, &body)
    }

    pub fn capture_str(
        &self,
        speaker: &str,
        channel: &str,
        body: &str,
    ) -> Result<Utterance, AppError> {
        let _g = self.lock();
        let existing = self.read_all()?;
        let u = Utterance {
            id: Self::next_id(&existing),
            speaker: speaker.to_string(),
            channel: channel.to_string(),
            captured_at: now(),
            bytes: body.len(),
            sha256: sha256_hex(body.as_bytes()),
            body: body.to_string(),
            retracted_at: None,
            reason: None,
        };
        self.append(&u)?;
        Ok(u)
    }

    pub fn get(&self, id: &str) -> Result<Option<Utterance>, AppError> {
        let id = norm_id(id)?;
        Ok(self.read_all()?.into_iter().find(|u| u.id == id))
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, ()> {
        self.gate.lock().unwrap_or_else(|e| e.into_inner())
    }
}

fn norm_id(id: &str) -> Result<String, AppError> {
    let t = id.trim();
    let num = t
        .strip_prefix("H-")
        .and_then(|s| s.parse::<u32>().ok())
        .ok_or_else(|| AppError::new(422, format!("原话 id 形如 H-0001，收到 '{}'", t)))?;
    Ok(format!("H-{:04}", num))
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    format!("{:x}", h.finalize())
}

fn now() -> String {
    chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.6fZ").to_string()
}

fn io_err(e: std::io::Error) -> AppError {
    AppError::new(500, format!("io: {}", e))
}

fn json_err(e: serde_json::Error) -> AppError {
    AppError::new(500, format!("json: {}", e))
}

fn hex_decode(s: &str) -> Result<Vec<u8>, AppError> {
    let b = s.trim().as_bytes();
    if b.len() % 2 != 0 {
        return Err(AppError::new(422, "body_hex 长度必须是偶数"));
    }
    let mut out = Vec::with_capacity(b.len() / 2);
    for chunk in b.chunks(2) {
        let pair = std::str::from_utf8(chunk)
            .map_err(|_| AppError::new(422, "body_hex 含非 ASCII 字符"))?;
        out.push(
            u8::from_str_radix(pair, 16)
                .map_err(|_| AppError::new(422, "body_hex 含非十六进制字符"))?,
        );
    }
    Ok(out)
}

// ---------- HTTP ----------

/// POST /api/utterances
/// body: `{speaker, channel?, body | body_hex, reason?}`
/// `body_hex` 用于逐字节保真（含非法编码的拒绝路径）；`body` 就是普通 JSON 字符串。
pub async fn create_utterance(
    State(st): State<Arc<AppState>>,
    AxJson(body): AxJson<Json>,
) -> Result<AxJson<Json>, AppError> {
    let speaker = body
        .get("speaker")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::new(422, "缺少 speaker（说话的人类身份 handle）"))?;
    let channel = body
        .get("channel")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "manual".to_string());

    // 原话只能来自人类身份：agent 的产出是卡/提交，不是"原话"。
    let ids = st.comms.list_identities()?;
    let ident = ids
        .iter()
        .find(|i| i.handle == speaker)
        .ok_or_else(|| AppError::new(404, format!("身份 '{}' 未注册；先 POST /api/chat/identities", speaker)))?;
    if ident.kind != "human" {
        return Err(AppError::new(
            422,
            format!("'{}' 是 {} 身份；原话只能来自 human 身份（agent 的话该落卡）", speaker, ident.kind),
        ));
    }

    let u = if let Some(hex) = body.get("body_hex").and_then(|v| v.as_str()) {
        let raw = hex_decode(hex)?;
        st.comms.utterances().capture_bytes(&speaker, &channel, &raw)?
    } else if let Some(text) = body.get("body").and_then(|v| v.as_str()) {
        st.comms
            .utterances()
            .capture_str(&speaker, &channel, text)?
    } else {
        return Err(AppError::new(422, "缺少 body 或 body_hex"));
    };

    Ok(AxJson(json!({ "utterance": u, "derived": derived_cards(&st, &u.id) })))
}

/// GET /api/utterances/{id} → 原话 + 它派生了哪些卡（双向可追的一半）。
pub async fn get_utterance(
    State(st): State<Arc<AppState>>,
    UrlPath(id): UrlPath<String>,
) -> Result<AxJson<Json>, AppError> {
    let u = st
        .comms
        .utterances()
        .get(&id)?
        .ok_or_else(|| AppError::new(404, format!("原话 '{}' 不存在", id)))?;
    Ok(AxJson(json!({
        "utterance": u,
        "derived": derived_cards(&st, &u.id),
    })))
}

/// GET /api/utterances?limit=50 → 最近的原话（给原话页）。
pub async fn list_utterances(
    State(st): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Result<AxJson<Json>, AppError> {
    let limit = q.get("limit").and_then(|s| s.parse::<usize>().ok()).unwrap_or(50);
    if limit == 0 || limit > 500 {
        return Err(AppError::new(422, "limit must be within 1..500"));
    }
    let all = st.comms.utterances().read_all()?;
    let total = all.len();
    let items: Vec<Json> = all
        .iter()
        .rev()
        .take(limit)
        .map(|u| {
            json!({
                "id": u.id, "speaker": u.speaker, "channel": u.channel,
                "captured_at": u.captured_at, "bytes": u.bytes, "sha256": u.sha256,
                "body": u.body, "retracted_at": u.retracted_at,
                "derived": derived_cards(&st, &u.id),
            })
        })
        .collect();
    Ok(AxJson(json!({ "items": items, "total": total })))
}

/// 原话侧维护的 `derived: [...]` 不落盘，而是每次从卡片 frontmatter 重算——
/// 单一真相源在卡上（`derived_from: H-xxxx`），查询侧不复制、就不会漂移。
fn derived_cards(st: &AppState, id: &str) -> Vec<Json> {
    let snap = st.store.snapshot();
    let mut out: Vec<(i64, Json)> = Vec::new();
    for (cid, card) in snap.cards.iter() {
        if derived_from(card).iter().any(|x| x == id) {
            let title = card
                .meta
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let status = card
                .meta
                .get("status")
                .and_then(|v| v.as_str())
                .unwrap_or("todo")
                .to_string();
            out.push((*cid, json!({ "card": cid, "title": title, "status": status })));
        }
    }
    out.sort_by_key(|(cid, _)| *cid);
    out.into_iter().map(|(_, v)| v).collect()
}

/// 卡片 frontmatter 的 `derived_from`：接受单值或列表，一律按列表返回。
pub fn derived_from(card: &crate::model::Card) -> Vec<String> {
    match card.meta.get("derived_from") {
        Some(serde_yaml::Value::String(s)) => vec![s.clone()],
        Some(serde_yaml::Value::Sequence(seq)) => seq
            .iter()
            .filter_map(|v| v.as_str().map(|s| s.to_string()))
            .collect(),
        _ => vec![],
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Card;
    use crate::store::Snapshot;
    use std::collections::HashMap;
    use std::sync::Arc;

    fn card_with(id: i64, derived: serde_yaml::Value) -> Arc<Card> {
        let mut meta = serde_yaml::Mapping::new();
        meta.insert("kind".into(), serde_yaml::Value::String("dev".into()));
        meta.insert("status".into(), serde_yaml::Value::String("todo".into()));
        meta.insert("title".into(), serde_yaml::Value::String("t".into()));
        meta.insert("derived_from".into(), derived);
        Arc::new(Card {
            id,
            meta,
            body: String::new(),
            path: std::path::PathBuf::from(format!("/tmp/cards/{id}.md")),
        })
    }

    fn snap(cards: Vec<Arc<Card>>) -> Snapshot {
        let mut map = HashMap::new();
        for c in cards {
            map.insert(c.id, c);
        }
        let order = map.keys().copied().collect();
        Snapshot {
            cards: map,
            order,
            children: HashMap::new(),
            blocks: HashMap::new(),
            problems: vec![],
            conflicts: HashMap::new(),
            fingerprint: String::new(),
        }
    }

    #[test]
    fn derived_from_accepts_string_and_list() {
        let one = card_with(1, serde_yaml::Value::String("H-0001".into()));
        assert_eq!(derived_from(&one), vec!["H-0001"]);
        let many = card_with(
            2,
            serde_yaml::Value::Sequence(vec![
                serde_yaml::Value::String("H-0001".into()),
                serde_yaml::Value::String("H-0007".into()),
            ]),
        );
        assert_eq!(derived_from(&many), vec!["H-0001", "H-0007"]);
        let none = card_with(3, serde_yaml::Value::Null);
        assert!(derived_from(&none).is_empty());
    }

    #[test]
    fn card_api_exposes_derived_from() {
        let c = card_with(1, serde_yaml::Value::String("H-0001".into()));
        let s = snap(vec![c.clone()]);
        let j = crate::api::card_to_api(&c, &s, std::path::Path::new("/tmp/cards"));
        assert_eq!(j["derived_from"], serde_json::json!(["H-0001"]));
    }
}
