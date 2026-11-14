//! 卡片的数据模型: 一个带 YAML frontmatter 的 markdown 文件。
//! 与 Python 版 `app/store.py` 一一对应(字段语义、默认值、校验集合都照搬)。
use std::path::{Path, PathBuf};

use serde_yaml::{Mapping, Value};

use crate::yamlutil::dump_mapping;

pub const VALID_MODES: [&str; 4] = ["experiment", "text_simple", "text_tradeoff", "mixed"];
pub const VALID_STATUS: [&str; 6] = ["todo", "doing", "done", "deferred", "rejected", "cancelled"];
pub const VALID_PRIORITY: [&str; 3] = ["P0", "P1", "P2"];
pub const VALID_GTD: [&str; 4] = ["inbox", "next", "waiting", "someday"];
/// 卡片的来源类型(origin)。它是**描述性事实**,不是优先级 —— 哪种来源更可信是
/// 项目策略,写在 `<cards_dir>/../BOARD.md` 的 `origin_priority` 里。
///
/// 两组取值并存:
/// - 前三档是本仓在跑的历史口径(`human_l1` / `human_l2` / `agent`),存量卡在用,不能删;
/// - 后六类与通用版 PROTOCOL.md 一致,新项目建议用后六类并在 BOARD.md 里排序。
pub const VALID_ORIGIN: [&str; 9] = [
    "human_l1",
    "human_l2",
    "agent",
    "human_direct",
    "human_agent_dialog",
    "human_meeting_ai_summary",
    "human_review_summary",
    "ai_review_bench",
    "agent_self_check",
];
pub const DEFAULT_ORIGIN: &str = "agent";
// kind 第三档 doc = 知识文档(算法定义等共享知识): 不进看板任务列/任务队列,
// 在前端「知识文档」视图按文档生命周期展示(done=定稿在任, rejected=已过期被新文档取代)
pub const VALID_KIND: [&str; 3] = ["paper", "dev", "doc"];
pub const DEFAULT_KIND: &str = "paper";
pub const VALID_SECTIONS: [&str; 10] = [
    "abstract",
    "intro",
    "related_work",
    "method",
    "experiments",
    "conclusion",
    "appendix",
    "figures",
    "global",
    "none",
];
pub const HUMAN_ORIGINS: [&str; 6] = [
    "human_l1",
    "human_l2",
    "human_direct",
    "human_agent_dialog",
    "human_meeting_ai_summary",
    "human_review_summary",
];

/// 没有在 BOARD.md 里配 `origin_priority` 时的排序。
/// 前三个沿用本仓历史口径(人类一级 > 人类二级 > agent),保证 BOARD.md 缺席时行为不变;
/// 其余来源按通用版的经验顺序接在后面。
pub const DEFAULT_ORIGIN_PRIORITY: [&str; 9] = [
    "human_l1",
    "human_l2",
    "human_direct",
    "human_agent_dialog",
    "human_meeting_ai_summary",
    "human_review_summary",
    "ai_review_bench",
    "agent_self_check",
    "agent",
];
pub const DEFAULT_GROUP: &str = "90_inbox";

/// frontmatter 字段写入顺序(与 Python META_ORDER 一致,纯为可读性)
// 注意是定长数组: 加字段要把上面的 24 一起改,否则编译不过
pub const META_ORDER: [&str; 24] = [
    "id",
    "title",
    "status",
    "priority",
    "kind",
    "origin",
    "mode",
    "section",
    "gtd",
    "order",
    "verdict",
    "requires_commit",
    "commit_pending",
    "milestone",
    "due",
    "due_at",
    "parent",
    "depends_on",
    "source",
    "creator",
    "created",
    "updated",
    "done",
    "commits",
];

/// 默认排序下的名次(BOARD.md 缺席时用)。
pub fn origin_rank(o: &str) -> i64 {
    DEFAULT_ORIGIN_PRIORITY
        .iter()
        .position(|p| *p == o)
        .map(|i| i as i64)
        .unwrap_or(DEFAULT_ORIGIN_PRIORITY.len() as i64)
}

/// 按 BOARD.md 配出来的排序取名次。没点名的来源排在末尾且相对顺序稳定,
/// 不会因为配置漏写一项就让整体排序随机。
pub fn origin_rank_with(o: &str, prio: &[String]) -> i64 {
    prio.iter()
        .position(|p| p == o)
        .map(|i| i as i64)
        .unwrap_or(prio.len() as i64)
}

pub fn now_iso() -> String {
    // Python: time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    chrono::DateTime::from_timestamp(secs as i64, 0)
        .map(|d| d.format("%Y-%m-%dT%H:%M:%SZ").to_string())
        .unwrap_or_else(|| "1970-01-01T00:00:00Z".to_string())
}

/// Python: `re.sub(r"[^\w一-鿿]+", "-", title).strip("-")[:40].rstrip("-")`
pub fn slugify(title: &str, max_len: usize) -> String {
    let mut out = String::new();
    let mut last_dash = false;
    for c in title.chars() {
        let keep = c == '_' || c.is_alphanumeric() || ('\u{4e00}'..='\u{9fff}').contains(&c);
        if keep {
            out.push(c);
            last_dash = false;
        } else if !last_dash {
            out.push('-');
            last_dash = true;
        }
    }
    let trimmed = out.trim_matches('-');
    let cut: String = trimmed.chars().take(max_len).collect();
    let cut = cut.trim_end_matches('-').to_string();
    if cut.is_empty() {
        "card".to_string()
    } else {
        cut
    }
}

#[derive(Debug, Clone)]
pub struct Card {
    pub id: i64,
    pub meta: Mapping,
    pub body: String,
    pub path: PathBuf,
}

/// 拆 frontmatter。Python 正则: `\A---\s*\n(.*?)\n---\s*\n?`
pub fn split_frontmatter(text: &str) -> Option<(String, String)> {
    if !text.starts_with("---") {
        return None;
    }
    let b = text.as_bytes();
    let mut i = 3;
    while i < b.len() && (b[i] == b' ' || b[i] == b'\t' || b[i] == b'\r') {
        i += 1;
    }
    if i >= b.len() || b[i] != b'\n' {
        return None;
    }
    i += 1;
    let rest = &text[i..];
    let pos = rest.find("\n---")?;
    let fm = &rest[..pos];
    let mut j = i + pos + 4;
    // `\s*\n?`: 吃掉 `---` 之后的空白(含至多一个换行)
    while j < b.len() && (b[j] as char).is_whitespace() {
        j += 1;
    }
    let body = text[j..].trim_matches('\n').to_string();
    Some((fm.to_string(), body))
}

pub fn parse_card(path: &Path) -> Option<Card> {
    let text = std::fs::read_to_string(path).ok()?;
    let (fm, body) = split_frontmatter(&text)?;
    let meta: Mapping = serde_yaml::from_str(&fm).ok()?;
    let id = meta.get("id").and_then(|v| as_i64(v))?;
    Some(Card {
        id,
        meta,
        body,
        path: path.to_path_buf(),
    })
}

pub fn dump_card(card: &Card) -> String {
    let mut ordered = Mapping::new();
    for k in META_ORDER {
        if let Some(v) = card.meta.get(k) {
            // Python: 默认值字段即使为空也写出来,其余空值不写
            let is_defaulted = matches!(k, "status" | "priority" | "mode" | "gtd" | "order");
            if is_defaulted {
                ordered.insert(Value::String(k.to_string()), v.clone());
            } else if !is_empty_value(v) {
                ordered.insert(Value::String(k.to_string()), v.clone());
            }
        } else if matches!(k, "status" | "priority" | "mode" | "gtd" | "order") {
            let d = match k {
                "status" => Value::String("todo".into()),
                "priority" => Value::String("P1".into()),
                "mode" => Value::String("text_simple".into()),
                "gtd" => Value::String("next".into()),
                _ => Value::Number(0.into()),
            };
            ordered.insert(Value::String(k.to_string()), d);
        }
    }
    // Python 的 DEFAULTS 保证这五个字段一定在;其余字段若不在 META_ORDER 里也不应丢,
    // 这里补一遍(正常流程不会有,防御性)
    for (k, v) in card.meta.iter() {
        let ks = k.as_str().unwrap_or("").to_string();
        if !META_ORDER.contains(&ks.as_str()) && !is_empty_value(v) {
            ordered.insert(k.clone(), v.clone());
        }
    }
    let fm = dump_mapping(&ordered).trim_end().to_string();
    let body = card.body.trim_matches('\n');
    if body.is_empty() {
        format!("---\n{}\n---\n", fm)
    } else {
        format!("---\n{}\n---\n\n{}\n", fm, body)
    }
}

pub fn is_empty_value(v: &Value) -> bool {
    match v {
        Value::Null => true,
        Value::Sequence(s) => s.is_empty(),
        Value::String(s) => s.is_empty(),
        _ => false,
    }
}

pub fn as_i64(v: &Value) -> Option<i64> {
    match v {
        Value::Number(n) => n.as_i64(),
        Value::String(s) => s.parse::<i64>().ok(),
        _ => None,
    }
}

pub fn as_str(v: &Value) -> Option<&str> {
    v.as_str()
}

/// Python `m.get(k)` 后原样进 JSON: 非字符串类型(如 date)由序列化层转字符串,
/// 这里对 Rust 侧同样只取字符串,缺失给默认。
pub fn meta_str(m: &Mapping, k: &str, default: &str) -> String {
    match m.get(k) {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Null) | None => default.to_string(),
        Some(other) => serde_json::to_string(other)
            .unwrap_or_default()
            .trim_matches('"')
            .to_string(),
    }
}

pub fn meta_opt_str(m: &Mapping, k: &str) -> Option<String> {
    let v = m.get(k)?;
    match v {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        Value::Null => None,
        _ => Some(serde_json::to_string(&crate::api::yaml_to_json(v)).unwrap_or_default()),
    }
}

pub fn meta_bool(m: &Mapping, k: &str) -> Option<bool> {
    match m.get(k) {
        Some(Value::Bool(b)) => Some(*b),
        Some(Value::String(s)) => match s.as_str() {
            "true" | "True" => Some(true),
            "false" | "False" => Some(false),
            _ => None,
        },
        Some(Value::Number(n)) => n.as_i64().map(|i| i != 0),
        _ => None,
    }
}

pub fn meta_i64(m: &Mapping, k: &str) -> Option<i64> {
    m.get(k).and_then(as_i64)
}

pub fn meta_ids(m: &Mapping, k: &str) -> Vec<i64> {
    match m.get(k) {
        Some(Value::Sequence(seq)) => seq.iter().filter_map(as_i64).collect(),
        _ => vec![],
    }
}

pub fn card_filename(id: i64, title: &str) -> String {
    format!("{:03}_{}.md", id, slugify(title, 40))
}
