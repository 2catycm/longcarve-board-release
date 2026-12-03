//! 论文 PDF 版本对比(仿 OpenReview 的 PDF diff), 全部在本地算。
//!
//! 目的: 「审稿人手里那版(reviewed manuscript)」与「rebuttal 期工作树那版」差在哪几页、
//! 哪几行, 本地就算出来并标注, 不必等远端 OpenReview 的 diff 工具, 也不必人肉比 50 页。
//!
//! 管线(无外网、无新依赖, 只用 poppler):
//! 1. `pdftotext -bbox-layout` 把 PDF 拆成「页 -> 行 -> 词 + 坐标」;
//! 2. 页级按相似度 DP 对齐 —— 改动导致的分页漂移不会让后面每页都判成"全变";
//! 3. 行级 LCS 找增删行; 配对的增删行再做词级 LCS, 精确到词;
//! 4. 输出归一化坐标(0..1), 前端叠在按页渲染的 PNG 上: 红=删、绿=增。
//!
//! 端点:
//! - `GET /api/papers/diff?a=<path>&b=<path>`         差异结果(JSON)
//!
//! 单页 PNG 由 `crate::papers::page_image` 提供(见 papers.rs), 这里不再重复实现。

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::process::Command;
use std::sync::{Arc, Mutex, OnceLock};

use axum::extract::{Query, State};
use axum::http::HeaderMap;
use axum::Json as AxJson;
use serde_json::{json, Value as Json};

use crate::handlers::{AppError, AppState};
use crate::papers;

// ---------------------------------------------------------------- 数据结构

#[derive(Debug, Clone)]
struct Word {
    t: String,
    x0: f64,
    y0: f64,
    x1: f64,
    y1: f64,
}

#[derive(Debug, Clone)]
struct Line {
    words: Vec<Word>,
    x0: f64,
    y0: f64,
    x1: f64,
    y1: f64,
}

#[derive(Debug, Clone)]
struct Page {
    w: f64,
    h: f64,
    lines: Vec<Line>,
}

/// 页级对齐后的一对; 任一侧为 None 即纯删页 / 纯增页。
type PagePair = (Option<usize>, Option<usize>);

// ---------------------------------------------------------------- 缓存

/// 抽文本约 1s/50 页, 没必要每次都抽。键含 mtime+size, 改文件自动失效。
static EXTRACT_CACHE: OnceLock<Mutex<HashMap<String, Vec<Page>>>> = OnceLock::new();

fn extract_cache() -> &'static Mutex<HashMap<String, Vec<Page>>> {
    EXTRACT_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn file_stamp(path: &Path) -> String {
    let meta = std::fs::metadata(path).ok();
    let mtime = meta
        .as_ref()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let size = meta.as_ref().map(std::fs::Metadata::len).unwrap_or(0);
    format!("{}|{}|{}", path.display(), mtime, size)
}

fn modified_seconds(path: &Path) -> u64 {
    std::fs::metadata(path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

// ---------------------------------------------------------------- 抽取

fn extract_pages(path: &Path) -> Result<Vec<Page>, AppError> {
    let key = file_stamp(path);
    if let Some(hit) = extract_cache().lock().unwrap().get(&key) {
        return Ok(hit.clone());
    }
    let out = Command::new("pdftotext")
        .arg("-bbox-layout")
        .arg(path)
        .arg("-")
        .output()
        .map_err(|e| {
            AppError::new(
                503,
                format!("PDF 对比需要 poppler 的 pdftotext, 本机没找到: {e}"),
            )
        })?;
    if !out.status.success() {
        return Err(AppError::new(
            500,
            format!(
                "pdftotext 解析失败: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            ),
        ));
    }
    let pages = parse_bbox(&String::from_utf8_lossy(&out.stdout));
    if pages.is_empty() {
        return Err(AppError::new(
            422,
            "这份 PDF 没有可抽取的文本层(可能是扫描件), 无法做文本级对比",
        ));
    }
    extract_cache().lock().unwrap().insert(key, pages.clone());
    Ok(pages)
}

fn attr(tag: &str, name: &str) -> Option<f64> {
    let pat = format!("{name}=\"");
    let start = tag.find(&pat)? + pat.len();
    let end = tag[start..].find('"')? + start;
    tag[start..end].trim().parse().ok()
}

fn unescape(s: &str) -> String {
    if !s.contains('&') {
        return s.to_string();
    }
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find('&') {
        out.push_str(&rest[..i]);
        let tail = &rest[i..];
        let decoded = tail.find(';').filter(|p| *p <= 10).and_then(|semi| {
            let ent = &tail[1..semi];
            let ch = match ent {
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                "nbsp" => Some(' '),
                _ if ent.starts_with("#x") || ent.starts_with("#X") => {
                    u32::from_str_radix(&ent[2..], 16).ok().and_then(char::from_u32)
                }
                _ if ent.starts_with('#') => ent[1..].parse::<u32>().ok().and_then(char::from_u32),
                _ => None,
            };
            ch.map(|c| (c, semi))
        });
        match decoded {
            Some((c, semi)) => {
                out.push(c);
                rest = &tail[semi + 1..];
            }
            None => {
                out.push('&');
                rest = &tail[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

/// 附录用了 LaTeX 的 lineno(每行左侧一个递增行号), 抽出来是"一行只有一个纯数字"。
/// 这些行没有语义, 而且插入一段就会让后面所有行号都变 —— 留在 diff 里会把整页判成
/// "全变", 还会虚高页间相似度。解析阶段直接丢掉。
fn is_lineno_line(line: &Line) -> bool {
    line.words.len() == 1
        && !line.words[0].t.is_empty()
        && line.words[0].t.len() <= 4
        && line.words[0].t.chars().all(|c| c.is_ascii_digit())
}

/// 解析 `pdftotext -bbox-layout` 的 XHTML。只认 page / line / word 三种标签,
/// block / flow / meta 一律跳过 —— 行框已经够做差异了。
fn parse_bbox(html: &str) -> Vec<Page> {
    let mut pages: Vec<Page> = Vec::new();
    let mut cur_page: Option<Page> = None;
    let mut cur_line: Option<Line> = None;
    let mut idx = 0usize;

    while let Some(off) = html[idx..].find('<') {
        let start = idx + off;
        let Some(gt_off) = html[start..].find('>') else {
            break;
        };
        let tag_end = start + gt_off;
        let tag = &html[start + 1..tag_end];
        let raw_name: String = tag
            .chars()
            .take_while(|c| c.is_ascii_alphabetic() || *c == '/')
            .collect();
        let is_close = raw_name.starts_with('/');
        let name = raw_name.trim_start_matches('/');

        match (name, is_close) {
            ("page", false) => {
                cur_page = Some(Page {
                    w: attr(tag, "width").unwrap_or(612.0),
                    h: attr(tag, "height").unwrap_or(792.0),
                    lines: Vec::new(),
                });
            }
            ("page", true) => {
                if let Some(p) = cur_page.take() {
                    pages.push(p);
                }
            }
            ("line", false) => {
                cur_line = Some(Line {
                    words: Vec::new(),
                    x0: attr(tag, "xMin").unwrap_or(0.0),
                    y0: attr(tag, "yMin").unwrap_or(0.0),
                    x1: attr(tag, "xMax").unwrap_or(0.0),
                    y1: attr(tag, "yMax").unwrap_or(0.0),
                });
            }
            ("line", true) => {
                if let (Some(l), Some(p)) = (cur_line.take(), cur_page.as_mut()) {
                    if !l.words.is_empty() && !is_lineno_line(&l) {
                        p.lines.push(l);
                    }
                }
            }
            ("word", false) => {
                let close = html[tag_end..]
                    .find("</word>")
                    .map(|o| tag_end + o)
                    .unwrap_or(html.len());
                let text = unescape(&html[tag_end + 1..close]);
                if let Some(l) = cur_line.as_mut() {
                    if !text.trim().is_empty() {
                        l.words.push(Word {
                            t: text,
                            x0: attr(tag, "xMin").unwrap_or(0.0),
                            y0: attr(tag, "yMin").unwrap_or(0.0),
                            x1: attr(tag, "xMax").unwrap_or(0.0),
                            y1: attr(tag, "yMax").unwrap_or(0.0),
                        });
                    }
                }
                idx = (close + "</word>".len()).min(html.len());
                continue;
            }
            _ => {}
        }
        idx = tag_end + 1;
    }
    if let Some(p) = cur_page.take() {
        pages.push(p);
    }
    pages
}

// ---------------------------------------------------------------- 归一化

/// 比较用的词形: 小写 + 去掉首尾标点。`Table.` 与 `table` 视为同一个词,
/// 免得改个句号就报"整行变了"。纯符号词归一成空串(互相匹配)。
fn norm_word(w: &str) -> String {
    let lower: String = w.chars().flat_map(|c| c.to_lowercase()).collect();
    lower
        .trim_matches(|c: char| !c.is_alphanumeric())
        .to_string()
}

fn line_key(line: &Line) -> String {
    let mut s = String::new();
    for w in &line.words {
        let n = norm_word(&w.t);
        if n.is_empty() {
            continue;
        }
        if !s.is_empty() {
            s.push(' ');
        }
        s.push_str(&n);
    }
    s
}

// ---------------------------------------------------------------- LCS

/// 通用 LCS 对齐。返回按顺序的 (a 下标, b 下标), 任一侧 None 即增/删。
fn lcs_ops<T: PartialEq>(a: &[T], b: &[T]) -> Vec<(Option<usize>, Option<usize>)> {
    let (n, m) = (a.len(), b.len());
    if n == 0 {
        return (0..m).map(|j| (None, Some(j))).collect();
    }
    if m == 0 {
        return (0..n).map(|i| (Some(i), None)).collect();
    }
    // 单页行数、行内词数都在百以内; 这个上限只是防病态输入吃穿内存。
    if n.saturating_mul(m) > 4_000_000 {
        let mut ops = Vec::with_capacity(n + m);
        ops.extend((0..n).map(|i| (Some(i), None)));
        ops.extend((0..m).map(|j| (None, Some(j))));
        return ops;
    }
    let stride = m + 1;
    let mut dp = vec![0u32; (n + 1) * stride];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            dp[i * stride + j] = if a[i] == b[j] {
                dp[(i + 1) * stride + j + 1] + 1
            } else {
                dp[(i + 1) * stride + j].max(dp[i * stride + j + 1])
            };
        }
    }
    let mut ops = Vec::with_capacity(n + m);
    let (mut i, mut j) = (0usize, 0usize);
    while i < n && j < m {
        if a[i] == b[j] {
            ops.push((Some(i), Some(j)));
            i += 1;
            j += 1;
        } else if dp[(i + 1) * stride + j] >= dp[i * stride + j + 1] {
            ops.push((Some(i), None));
            i += 1;
        } else {
            ops.push((None, Some(j)));
            j += 1;
        }
    }
    while i < n {
        ops.push((Some(i), None));
        i += 1;
    }
    while j < m {
        ops.push((None, Some(j)));
        j += 1;
    }
    ops
}

// ---------------------------------------------------------------- 页对齐

/// 页的指纹: 词级 unigram + bigram 集合。
///
/// 不能拿"整行文本"当指纹 —— 一行里改一个词, 整行就不再相等, 一页只有十行的短页
/// 会直接掉到相似度 0, 于是被误判成"整页删 + 整页增"。降到词级后, 改几个词只让
/// 指纹少几个元素, 相似度仍然很高; bigram 则保证"同样一堆虚词"不会让无关页虚高。
fn page_keys(page: &Page) -> HashSet<String> {
    let mut keys: HashSet<String> = HashSet::new();
    for line in &page.lines {
        let toks: Vec<String> = line
            .words
            .iter()
            .map(|w| norm_word(&w.t))
            .filter(|t| !t.is_empty())
            .collect();
        for (i, t) in toks.iter().enumerate() {
            keys.insert(t.clone());
            if i + 1 < toks.len() {
                keys.insert(format!("{t}\u{1}{}", toks[i + 1]));
            }
        }
    }
    keys
}

fn jaccard(a: &HashSet<String>, b: &HashSet<String>) -> f64 {
    if a.is_empty() && b.is_empty() {
        return 1.0;
    }
    let inter = a.intersection(b).count() as f64;
    let uni = a.union(b).count() as f64;
    if uni == 0.0 { 0.0 } else { inter / uni }
}

/// 页级单调对齐。按相似度做 DP, 而不是"第 N 页配第 N 页":
/// 正文某处多了半页, 后续页号就全部错位, 逐号硬配会把整本判成全变。
///
/// 光看内容相似度还不够: 某一页被大改(整段重写 + 后文顺推)时, 它跟自己的对应页
/// 相似度可能只有 0.4, 而跟隔壁页有 0.38 —— 纯内容打分就会把它判成"整页删 + 整页增",
/// 虚报页数变化。所以再叠一层位置先验: 页号越接近先验越高, 衰减很宽(sigma=6 页),
/// 允许真的整体挪页, 只用来在"内容分接近"时择优。
fn align_pages(a: &[Page], b: &[Page]) -> Vec<PagePair> {
    /// 内容相似度低于此值一律不配对(避免把无关页按位置硬凑成"改了一点")。
    const PAIR_MIN: f64 = 0.16;
    /// 位置先验的最大加权。
    const POS_BONUS: f64 = 0.22;
    /// 先验衰减尺度(页)。
    const POS_SIGMA: f64 = 6.0;

    let (n, m) = (a.len(), b.len());
    if n == 0 {
        return (0..m).map(|j| (None, Some(j))).collect();
    }
    if m == 0 {
        return (0..n).map(|i| (Some(i), None)).collect();
    }
    let ka: Vec<HashSet<String>> = a.iter().map(page_keys).collect();
    let kb: Vec<HashSet<String>> = b.iter().map(page_keys).collect();
    let mut sim = vec![vec![0f64; m]; n];
    let mut score = vec![vec![0f64; m]; n];
    for i in 0..n {
        // 页数不同时把 a 的页号按比例映射到 b 的坐标系, 再算漂移。
        let expect = (i as f64) * (m as f64) / (n as f64);
        for j in 0..m {
            let s = jaccard(&ka[i], &kb[j]);
            sim[i][j] = s;
            let drift = (j as f64 - expect).abs();
            score[i][j] = s + POS_BONUS * (-drift / POS_SIGMA).exp();
        }
    }
    // 配对必须过 PAIR_MIN 这条线, 否则允许直接走空隙。这样"真多了一页"时
    // 最不相似的那一对会自然落成增/删页, 而不是被位置先验硬凑成"改了一点"。
    let mut dp = vec![vec![0f64; m + 1]; n + 1];
    for i in 1..=n {
        for j in 1..=m {
            let mut best = dp[i - 1][j].max(dp[i][j - 1]);
            if sim[i - 1][j - 1] >= PAIR_MIN {
                best = best.max(dp[i - 1][j - 1] + score[i - 1][j - 1]);
            }
            dp[i][j] = best;
        }
    }
    let mut pairs: Vec<PagePair> = Vec::new();
    let (mut i, mut j) = (n, m);
    while i > 0 && j > 0 {
        let diag_score = dp[i - 1][j - 1] + score[i - 1][j - 1];
        if sim[i - 1][j - 1] >= PAIR_MIN && (dp[i][j] - diag_score).abs() < 1e-9 {
            pairs.push((Some(i - 1), Some(j - 1)));
            i -= 1;
            j -= 1;
        } else if dp[i - 1][j] >= dp[i][j - 1] {
            pairs.push((Some(i - 1), None));
            i -= 1;
        } else {
            pairs.push((None, Some(j - 1)));
            j -= 1;
        }
    }
    while i > 0 {
        pairs.push((Some(i - 1), None));
        i -= 1;
    }
    while j > 0 {
        pairs.push((None, Some(j - 1)));
        j -= 1;
    }
    pairs.reverse();
    pairs
}

// ---------------------------------------------------------------- 矩形

fn norm_rect(x0: f64, y0: f64, x1: f64, y1: f64, pw: f64, ph: f64) -> [f64; 4] {
    let pw = if pw > 0.0 { pw } else { 1.0 };
    let ph = if ph > 0.0 { ph } else { 1.0 };
    [
        (x0 / pw).clamp(0.0, 1.0),
        (y0 / ph).clamp(0.0, 1.0),
        ((x1 - x0) / pw).clamp(0.0, 1.0),
        ((y1 - y0) / ph).clamp(0.0, 1.0),
    ]
}

fn line_rect(line: &Line, pw: f64, ph: f64) -> [f64; 4] {
    norm_rect(line.x0, line.y0, line.x1, line.y1, pw, ph)
}

/// 同一行里相邻的词并成较少的框: 词间空隙 < 2.5pt 视为连续片段。
/// 前端因此少画几百个小方块, 视觉上更像"标出一段话"。
fn merge_word_rects(words: &[&Word], pw: f64, ph: f64) -> Vec<[f64; 4]> {
    if words.is_empty() {
        return Vec::new();
    }
    let mut sorted: Vec<&Word> = words.to_vec();
    sorted.sort_by(|a, b| a.x0.partial_cmp(&b.x0).unwrap_or(std::cmp::Ordering::Equal));
    let mut out: Vec<[f64; 4]> = Vec::new();
    let mut cur = (sorted[0].x0, sorted[0].y0, sorted[0].x1, sorted[0].y1);
    for w in sorted.iter().skip(1) {
        if w.x0 - cur.2 < 2.5 {
            cur.2 = cur.2.max(w.x1);
            cur.1 = cur.1.min(w.y0);
            cur.3 = cur.3.max(w.y1);
        } else {
            out.push(norm_rect(cur.0, cur.1, cur.2, cur.3, pw, ph));
            cur = (w.x0, w.y0, w.x1, w.y1);
        }
    }
    out.push(norm_rect(cur.0, cur.1, cur.2, cur.3, pw, ph));
    out
}

// ---------------------------------------------------------------- 页内 diff

#[derive(Default)]
struct PageDiff {
    del_rects: Vec<[f64; 4]>,
    ins_rects: Vec<[f64; 4]>,
    del_words: usize,
    ins_words: usize,
    del_text: String,
    ins_text: String,
}

fn push_text(buf: &mut String, line: &Line) {
    let joined: Vec<&str> = line.words.iter().map(|w| w.t.as_str()).collect();
    let text = joined.join(" ");
    let text = text.trim();
    if text.is_empty() {
        return;
    }
    if !buf.is_empty() {
        buf.push_str(" \u{23ce} ");
    }
    buf.push_str(text);
}

fn word_count(page: &Page) -> usize {
    page.lines.iter().map(|l| l.words.len()).sum()
}

fn diff_page(a: &Page, b: &Page) -> PageDiff {
    let mut out = PageDiff::default();
    let ak: Vec<String> = a.lines.iter().map(line_key).collect();
    let bk: Vec<String> = b.lines.iter().map(line_key).collect();
    let ops = lcs_ops(&ak, &bk);

    let mut k = 0usize;
    while k < ops.len() {
        if ops[k].0.is_some() && ops[k].1.is_some() {
            k += 1;
            continue;
        }
        let start = k;
        while k < ops.len() && !(ops[k].0.is_some() && ops[k].1.is_some()) {
            k += 1;
        }
        let group = &ops[start..k];
        let dels: Vec<usize> = group.iter().filter_map(|o| o.0).collect();
        let inss: Vec<usize> = group.iter().filter_map(|o| o.1).collect();

        // 配对的增删行做词级 LCS, 得到精确到词的框; 配不上的整行标红/绿。
        let paired = dels.len().min(inss.len());
        for idx in 0..paired {
            let la = &a.lines[dels[idx]];
            let lb = &b.lines[inss[idx]];
            let aw: Vec<String> = la.words.iter().map(|w| norm_word(&w.t)).collect();
            let bw: Vec<String> = lb.words.iter().map(|w| norm_word(&w.t)).collect();
            let wops = lcs_ops(&aw, &bw);
            let del_idx: Vec<usize> = wops
                .iter()
                .filter_map(|o| if o.1.is_none() { o.0 } else { None })
                .collect();
            let ins_idx: Vec<usize> = wops
                .iter()
                .filter_map(|o| if o.0.is_none() { o.1 } else { None })
                .collect();
            if !del_idx.is_empty() {
                let ws: Vec<&Word> = del_idx.iter().map(|i| &la.words[*i]).collect();
                out.del_rects.extend(merge_word_rects(&ws, a.w, a.h));
                out.del_words += del_idx.len();
            }
            if !ins_idx.is_empty() {
                let ws: Vec<&Word> = ins_idx.iter().map(|i| &lb.words[*i]).collect();
                out.ins_rects.extend(merge_word_rects(&ws, b.w, b.h));
                out.ins_words += ins_idx.len();
            }
            push_text(&mut out.del_text, la);
            push_text(&mut out.ins_text, lb);
        }
        for idx in paired..dels.len() {
            let la = &a.lines[dels[idx]];
            out.del_rects.push(line_rect(la, a.w, a.h));
            out.del_words += la.words.len();
            push_text(&mut out.del_text, la);
        }
        for idx in paired..inss.len() {
            let lb = &b.lines[inss[idx]];
            out.ins_rects.push(line_rect(lb, b.w, b.h));
            out.ins_words += lb.words.len();
            push_text(&mut out.ins_text, lb);
        }
    }
    out
}

// ---------------------------------------------------------------- 端点

fn truncate(s: &mut String, max: usize) {
    if s.chars().count() > max {
        let cut: String = s.chars().take(max).collect();
        *s = format!("{cut}\u{2026}");
    }
}

fn paper_meta(path: &Path, pages: usize) -> Json {
    let size = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    json!({
        "path": path.to_string_lossy(),
        "pages": pages,
        "size": size,
        "mtime": modified_seconds(path),
    })
}

/// GET /api/papers/diff?a=<path>&b=<path>
///
/// a = 基线(通常是 reviewed manuscript), b = 新稿(工作树)。
/// 语义与 OpenReview 一致: 相对 a, b 里删了什么、加了什么。
pub async fn diff(
    State(state): State<Arc<AppState>>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> Result<AxJson<Json>, AppError> {
    papers::ensure_same_origin(&headers)?;
    let a_path = query.get("a").map(|s| s.trim()).unwrap_or("");
    let b_path = query.get("b").map(|s| s.trim()).unwrap_or("");
    if a_path.is_empty() || b_path.is_empty() {
        return Err(AppError::new(422, "缺少 a / b 参数(两份 PDF 的仓库相对路径)"));
    }
    if a_path == b_path {
        return Err(AppError::new(422, "a 与 b 是同一份文件, 无需对比"));
    }
    let abs_a = papers::resolve_declared(&state, a_path)?;
    let abs_b = papers::resolve_declared(&state, b_path)?;

    let (probe_a, probe_b) = (abs_a.clone(), abs_b.clone());
    let (pa, pb) = tokio::task::spawn_blocking(move || {
        (extract_pages(&probe_a), extract_pages(&probe_b))
    })
    .await
    .map_err(|e| AppError::new(500, format!("PDF 解析任务失败: {e}")))?;
    let pages_a = pa?;
    let pages_b = pb?;

    let pairs = align_pages(&pages_a, &pages_b);
    let mut pages_json: Vec<Json> = Vec::new();
    let (mut total_del, mut total_ins) = (0usize, 0usize);
    let (mut changed_pages, mut added_pages, mut removed_pages) = (0usize, 0usize, 0usize);

    for (ai, bi) in pairs {
        match (ai, bi) {
            (Some(i), Some(j)) => {
                let d = diff_page(&pages_a[i], &pages_b[j]);
                let changed = d.del_words > 0 || d.ins_words > 0;
                if changed {
                    changed_pages += 1;
                }
                total_del += d.del_words;
                total_ins += d.ins_words;
                let mut del_text = d.del_text;
                let mut ins_text = d.ins_text;
                truncate(&mut del_text, 2400);
                truncate(&mut ins_text, 2400);
                pages_json.push(json!({
                    "a_page": i + 1,
                    "b_page": j + 1,
                    "kind": if changed { "changed" } else { "same" },
                    "width": pages_b[j].w,
                    "height": pages_b[j].h,
                    "del_words": d.del_words,
                    "ins_words": d.ins_words,
                    "del": d.del_rects,
                    "ins": d.ins_rects,
                    "del_text": del_text,
                    "ins_text": ins_text,
                }));
            }
            (Some(i), None) => {
                let words = word_count(&pages_a[i]);
                removed_pages += 1;
                total_del += words;
                pages_json.push(json!({
                    "a_page": i + 1,
                    "b_page": Json::Null,
                    "kind": "removed",
                    "width": pages_a[i].w,
                    "height": pages_a[i].h,
                    "del_words": words,
                    "ins_words": 0,
                    "del": pages_a[i].lines.iter()
                        .map(|l| line_rect(l, pages_a[i].w, pages_a[i].h))
                        .collect::<Vec<_>>(),
                    "ins": Vec::<[f64; 4]>::new(),
                }));
            }
            (None, Some(j)) => {
                let words = word_count(&pages_b[j]);
                added_pages += 1;
                total_ins += words;
                pages_json.push(json!({
                    "a_page": Json::Null,
                    "b_page": j + 1,
                    "kind": "added",
                    "width": pages_b[j].w,
                    "height": pages_b[j].h,
                    "del_words": 0,
                    "ins_words": words,
                    "del": Vec::<[f64; 4]>::new(),
                    "ins": pages_b[j].lines.iter()
                        .map(|l| line_rect(l, pages_b[j].w, pages_b[j].h))
                        .collect::<Vec<_>>(),
                }));
            }
            (None, None) => {}
        }
    }

    let identical = total_del == 0 && total_ins == 0 && added_pages == 0 && removed_pages == 0;
    Ok(AxJson(json!({
        "a": paper_meta(&abs_a, pages_a.len()),
        "b": paper_meta(&abs_b, pages_b.len()),
        "a_path": a_path,
        "b_path": b_path,
        "identical": identical,
        "summary": {
            "del_words": total_del,
            "ins_words": total_ins,
            "changed_pages": changed_pages,
            "added_pages": added_pages,
            "removed_pages": removed_pages,
            "compared_pages": pages_json.len(),
        },
        "pages": pages_json,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(words: &[(&str, f64)], y: f64) -> Line {
        let ws: Vec<Word> = words
            .iter()
            .map(|(t, x)| Word {
                t: (*t).to_string(),
                x0: *x,
                y0: y,
                x1: x + 20.0,
                y1: y + 9.0,
            })
            .collect();
        let x0 = ws.first().map(|w| w.x0).unwrap_or(0.0);
        let x1 = ws.last().map(|w| w.x1).unwrap_or(0.0);
        Line { words: ws, x0, y0: y, x1, y1: y + 9.0 }
    }

    fn page(lines: Vec<Line>) -> Page {
        Page { w: 612.0, h: 792.0, lines }
    }

    #[test]
    fn normalizes_case_and_punctuation() {
        assert_eq!(norm_word("Table."), "table");
        assert_eq!(norm_word("(LoRA)"), "lora");
        assert_eq!(norm_word("---"), "");
        assert_eq!(norm_word("SST-2"), "sst-2");
    }

    #[test]
    fn drops_line_number_rows() {
        let digits = line(&[("2106", 40.0)], 100.0);
        let text = line(&[("Figure", 40.0), ("10:", 70.0)], 100.0);
        assert!(is_lineno_line(&digits));
        assert!(!is_lineno_line(&text));
    }

    #[test]
    fn lcs_marks_insert_and_delete() {
        let a = vec!["x", "y", "z"];
        let b = vec!["x", "q", "z"];
        let ops = lcs_ops(&a, &b);
        let dels: Vec<_> = ops.iter().filter_map(|o| o.0).collect();
        let inss: Vec<_> = ops.iter().filter_map(|o| o.1).collect();
        // 首尾的 x / z 配上, 中间 y->q 记成一删一增, 所以是 4 个 op。
        assert_eq!(ops.len(), 4);
        assert_eq!(dels, vec![0, 1, 2]);
        assert_eq!(inss, vec![0, 1, 2]);
        let only_del: Vec<_> = ops.iter().filter(|(a, b)| a.is_some() && b.is_none()).collect();
        let only_ins: Vec<_> = ops.iter().filter(|(a, b)| a.is_none() && b.is_some()).collect();
        assert_eq!(only_del.len(), 1);
        assert_eq!(only_ins.len(), 1);
    }

    #[test]
    fn identical_lines_produce_no_marks() {
        let a = page(vec![line(&[("hello", 40.0), ("world", 70.0)], 100.0)]);
        let b = a.clone();
        let d = diff_page(&a, &b);
        assert_eq!(d.del_words, 0);
        assert_eq!(d.ins_words, 0);
        assert!(d.del_rects.is_empty());
        assert!(d.ins_rects.is_empty());
    }

    #[test]
    fn single_word_change_is_localized() {
        let a = page(vec![line(&[("the", 40.0), ("cat", 70.0), ("sat", 100.0)], 100.0)]);
        let b = page(vec![line(&[("the", 40.0), ("dog", 70.0), ("sat", 100.0)], 100.0)]);
        let d = diff_page(&a, &b);
        assert_eq!(d.del_words, 1, "只应标出被换掉的 cat");
        assert_eq!(d.ins_words, 1, "只应标出新写入的 dog");
        assert_eq!(d.del_rects.len(), 1);
        assert_eq!(d.ins_rects.len(), 1);
    }

    #[test]
    fn page_alignment_survives_shifted_content() {
        // 三页里只有第 2 页换了内容, 页数不变 -> 不该出现增/删页。
        let p1 = page(vec![line(&[("alpha", 40.0), ("beta", 70.0)], 100.0)]);
        let p2a = page(vec![line(&[("gamma", 40.0), ("delta", 70.0)], 100.0)]);
        let p2b = page(vec![line(&[("gamma", 40.0), ("omega", 70.0)], 100.0)]);
        let p3 = page(vec![line(&[("epsilon", 40.0), ("zeta", 70.0)], 100.0)]);
        let pairs = align_pages(&[p1.clone(), p2a, p3.clone()], &[p1, p2b, p3]);
        assert_eq!(pairs.len(), 3);
        assert!(pairs.iter().all(|(a, b)| a.is_some() && b.is_some()));
    }

    #[test]
    fn extra_page_is_reported_as_added() {
        let p1 = page(vec![line(&[("alpha", 40.0), ("beta", 70.0)], 100.0)]);
        let p2 = page(vec![line(&[("gamma", 40.0), ("delta", 70.0)], 100.0)]);
        let extra = page(vec![line(&[("wholly", 40.0), ("unrelated", 70.0)], 100.0)]);
        let pairs = align_pages(&[p1.clone(), p2.clone()], &[p1, extra, p2]);
        let added = pairs.iter().filter(|(a, b)| a.is_none() && b.is_some()).count();
        assert_eq!(added, 1, "多出来的那页应报成新增页");
    }

    #[test]
    fn parses_bbox_words_and_rects() {
        let html = r#"<doc><page width="612" height="792">
          <line xMin="40" yMin="100" xMax="120" yMax="109">
            <word xMin="40" yMin="100" xMax="70" yMax="109">Under</word>
            <word xMin="75" yMin="100" xMax="120" yMax="109">review&amp;more</word>
          </line>
        </page></doc>"#;
        let pages = parse_bbox(html);
        assert_eq!(pages.len(), 1);
        assert_eq!(pages[0].lines.len(), 1);
        assert_eq!(pages[0].lines[0].words.len(), 2);
        assert_eq!(pages[0].lines[0].words[1].t, "review&more");
        assert_eq!(pages[0].w, 612.0);
    }

    #[test]
    fn merges_adjacent_words_into_one_box() {
        let words = [
            Word { t: "a".into(), x0: 10.0, y0: 10.0, x1: 20.0, y1: 20.0 },
            Word { t: "b".into(), x0: 21.0, y0: 10.0, x1: 30.0, y1: 20.0 },
            Word { t: "c".into(), x0: 90.0, y0: 10.0, x1: 100.0, y1: 20.0 },
        ];
        let refs: Vec<&Word> = words.iter().collect();
        let boxes = merge_word_rects(&refs, 100.0, 100.0);
        assert_eq!(boxes.len(), 2, "相邻两词并一框, 远处那个单独一框");
        assert!(boxes[0][2] > 0.19, "并起来的框应覆盖到 30pt");
    }
}
