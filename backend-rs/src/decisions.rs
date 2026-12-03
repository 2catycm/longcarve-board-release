//! 决策卡：短决策不进独立文件，而是 `kind: doc` + `doc_type: decision` 的卡片。
//!
//! 它和知识文档共用同一套存储、Git 历史与"拒绝/过时"生命周期，区别只有两点：
//! 1. 正文必须短（一句话结论 + 链接），细节放在被链接的卡片/代码/文档里；
//! 2. 多一个 `decision` frontmatter，把**三件不同的事**分开记：
//!    - `status`  ｜这张记录现在算什么（proposed/deferred/accepted/...）
//!    - `option`  ｜选了哪个方案（A/B/C/D，可以不止两个）
//!    - `consent` ｜拍板人有多认可（block/concern/abstain/approve/endorse）
//!
//! 设计依据（见 Core 的 `NORMS.md`「铁律四」）：
//! - ADR 的 proposed/accepted/rejected/deprecated/superseded 生命周期；
//! - 阶段门（stage-gate）的 go / kill / hold / recycle；
//! - 双向门与单向门（Bezos）：可逆决策快拍，不可逆决策才铺流程；
//! - consent-based decision making：反对也分「有保留」和「阻断」；
//! - 控制论：拍板同时写下可观测信号与复查日期，让决策有反馈回路。
use std::sync::Arc;

use axum::{
    extract::{Path, State},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::handlers::{AppError, AppState};
use crate::model::{Card, now_iso};

/// 决策的生命周期。`pending` 是旧卡片的历史写法，读取时归一到 `proposed`。
const STATUSES: [&str; 7] = [
    "proposed",
    "deferred",
    "accepted",
    "rejected",
    "obsolete",
    "moot",
    "superseded",
];
/// 同意程度，从阻断到强烈支持。滑块 0..4 与这个顺序一一对应。
const CONSENT: [&str; 5] = ["block", "concern", "abstain", "approve", "endorse"];
/// 单向门 = 做了很难回头；双向门 = 可以很容易改回来。
const REVERSE: [&str; 2] = ["one-way", "two-way"];

fn decision_of(card: &Card) -> Option<&serde_yaml::Mapping> {
    card.meta.get("decision").and_then(serde_yaml::Value::as_mapping)
}

fn is_decision(card: &Card) -> bool {
    decision_of(card).is_some()
        || card
            .meta
            .get("doc_type")
            .and_then(serde_yaml::Value::as_str)
            == Some("decision")
}

fn text(mapping: Option<&serde_yaml::Mapping>, key: &str) -> String {
    mapping
        .and_then(|m| m.get(key))
        .and_then(serde_yaml::Value::as_str)
        .unwrap_or_default()
        .to_string()
}

fn number(mapping: Option<&serde_yaml::Mapping>, key: &str) -> Value {
    match mapping.and_then(|m| m.get(key)) {
        Some(serde_yaml::Value::Number(n)) => json!(n),
        _ => Value::Null,
    }
}

fn normalize_status(raw: &str) -> String {
    match raw.trim() {
        "" | "pending" | "open" => "proposed".to_string(),
        other => other.to_string(),
    }
}

fn today() -> String {
    now_iso().chars().take(10).collect()
}

fn needs_review(status: &str, review_at: &str) -> bool {
    status == "accepted" && !review_at.is_empty() && review_at <= today().as_str()
}

fn summary(body: &str) -> String {
    body.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#') && !line.starts_with("<!--"))
        .take(3)
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(240)
        .collect()
}

/// frontmatter 里的 `decision.options` 优先，写法可以是
/// `[{id,label,tradeoff}]` 或 `["A 方案", "B 方案"]`；缺省时退回正文
/// 「## 选项」小节下的 A/B/C/D 列表。
fn options_of(decision: Option<&serde_yaml::Mapping>, body: &str) -> Vec<Value> {
    let declared = decision
        .and_then(|m| m.get("options"))
        .and_then(serde_yaml::Value::as_sequence);
    let mut options = Vec::new();
    if let Some(items) = declared {
        for (index, item) in items.iter().enumerate() {
            let fallback_id = char::from(b'A' + index as u8).to_string();
            match item {
                serde_yaml::Value::Mapping(map) => {
                    let id = map
                        .get("id")
                        .and_then(serde_yaml::Value::as_str)
                        .unwrap_or(&fallback_id)
                        .to_string();
                    let label = map
                        .get("label")
                        .and_then(serde_yaml::Value::as_str)
                        .unwrap_or_default()
                        .to_string();
                    let tradeoff = map
                        .get("tradeoff")
                        .and_then(serde_yaml::Value::as_str)
                        .unwrap_or_default()
                        .to_string();
                    if !label.is_empty() {
                        options.push(json!({ "id": id, "label": label, "tradeoff": tradeoff }));
                    }
                }
                serde_yaml::Value::String(line) => {
                    if let Some(option) = option_from_line(line) {
                        options.push(option);
                    }
                }
                _ => {}
            }
        }
    }
    if options.is_empty() {
        let mut in_section = false;
        for line in body.lines() {
            let trimmed = line.trim();
            if trimmed.starts_with('#') {
                let lower = trimmed.to_lowercase();
                in_section = lower.contains("选项")
                    || lower.contains("方案")
                    || lower.contains("option");
                continue;
            }
            if in_section {
                if let Some(option) = option_from_line(trimmed) {
                    options.push(option);
                }
            }
        }
    }
    // 旧卡片的写法是「备选：甲；乙；丙」一行，读成 A/B/C 三个选项，
    // 免得为了用新界面去重写一张已经拍过的卡。
    if options.is_empty() {
        for line in body.lines() {
            let trimmed = line.trim().trim_start_matches('-').trim();
            let Some(rest) = trimmed.strip_prefix("备选") else {
                continue;
            };
            let rest = rest.trim_start_matches([':', '：']).trim();
            for part in rest.split(['；', ';']) {
                let label = part.trim().trim_end_matches(['。', '.']);
                // 「备选：无。」不是方案，别给用户一个叫"无"的选项。
                if label.is_empty() || matches!(label, "无" | "暂无" | "没有" | "n/a" | "none") {
                    continue;
                }
                let id = char::from(b'A' + options.len() as u8).to_string();
                options.push(json!({ "id": id, "label": label, "tradeoff": "" }));
                if options.len() == 4 {
                    break;
                }
            }
            if !options.is_empty() {
                break;
            }
        }
    }
    options
}

fn option_from_line(line: &str) -> Option<Value> {
    let text = line
        .trim()
        .trim_start_matches(['-', '*', '+'])
        .trim()
        .trim_start_matches("**")
        .trim();
    let first = text.chars().next()?;
    let id = first.to_ascii_uppercase();
    if !('A'..='D').contains(&id) {
        return None;
    }
    let rest = text[first.len_utf8()..].trim_start_matches("**");
    let rest = rest
        .trim_start_matches(['.', '、', ':', '：', ')', '）', ' '])
        .trim();
    if rest.is_empty() {
        return None;
    }
    let (label, tradeoff) = match rest.split_once("——") {
        Some((label, tradeoff)) => (label.trim(), tradeoff.trim()),
        None => (rest, ""),
    };
    Some(json!({ "id": id.to_string(), "label": label, "tradeoff": tradeoff }))
}

/// 正文里出现的卡片路径 / 仓库路径 / URL，直接作为可跳转链接返回。
fn body_links(body: &str) -> Vec<String> {
    let mut links = Vec::new();
    for word in body.split(|c: char| c.is_whitespace() || matches!(c, '(' | ')' | '`' | '"')) {
        let word = word.trim_end_matches(|c: char| matches!(c, ',' | '.' | ';' | ':'));
        if word.starts_with("http://") || word.starts_with("https://") {
            links.push(word.to_string());
        } else if word.contains('/') {
            let file = [".md", ".tex", ".py", ".rs", ".json", ".yml", ".yaml"]
                .iter()
                .any(|ext| word.ends_with(ext));
            let known_dir = ["revision_plan/", "variants/", "longcarve/", "project_history/"]
                .iter()
                .any(|prefix| word.starts_with(prefix));
            if file || known_dir {
                links.push(word.to_string());
            }
        }
        if links.len() >= 8 {
            break;
        }
    }
    links
}

fn view(card: &Card) -> Value {
    let decision = decision_of(card);
    let status = normalize_status(&text(decision, "status"));
    let review_at = text(decision, "review_at");
    let mut links: Vec<String> = card
        .meta
        .get("links")
        .and_then(serde_yaml::Value::as_sequence)
        .map(|items| {
            items
                .iter()
                .filter_map(serde_yaml::Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    if links.is_empty() {
        links = body_links(&card.body);
    }
    json!({
        "id": card.id,
        "path": card.path.to_string_lossy(),
        "title": text(Some(&card.meta), "title"),
        "status": status,
        "options": options_of(decision, &card.body),
        "option": text(decision, "option"),
        "consent": text(decision, "consent"),
        "reverse": text(decision, "reverse"),
        "signal": text(decision, "signal"),
        "review_at": review_at,
        "needs_review": needs_review(&status, &review_at),
        "wake_when": text(decision, "wake_when"),
        "superseded_by": number(decision, "superseded_by"),
        "score": number(decision, "score"),
        "note": text(decision, "note"),
        "decided_at": text(decision, "decided_at"),
        "decided_by": text(decision, "decided_by"),
        "summary": summary(&card.body),
        "links": links,
        "updated": text(Some(&card.meta), "updated"),
    })
}

fn rank(status: &str) -> i64 {
    match status {
        "proposed" => 0,
        "deferred" => 1,
        "accepted" => 2,
        "superseded" => 3,
        "obsolete" => 4,
        "moot" => 5,
        "rejected" => 6,
        _ => 7,
    }
}

pub async fn list(State(state): State<Arc<AppState>>) -> Json<Value> {
    let snapshot = state.store.snapshot();
    let mut decisions: Vec<Value> = snapshot
        .cards
        .values()
        .filter(|card| is_decision(card))
        .map(|card| view(card))
        .collect();
    decisions.sort_by(|left, right| {
        let left_rank = rank(left["status"].as_str().unwrap_or_default());
        let right_rank = rank(right["status"].as_str().unwrap_or_default());
        left_rank.cmp(&right_rank).then_with(|| {
            right["updated"]
                .as_str()
                .unwrap_or("")
                .cmp(left["updated"].as_str().unwrap_or(""))
        })
    });
    Json(json!({ "decisions": decisions }))
}

#[derive(Deserialize)]
pub struct DecisionPatch {
    status: Option<String>,
    option: Option<String>,
    consent: Option<String>,
    reverse: Option<String>,
    score: Option<i64>,
    note: Option<String>,
    decided_by: Option<String>,
    review_at: Option<String>,
    signal: Option<String>,
    wake_when: Option<String>,
    superseded_by: Option<i64>,
}

fn card_status(status: &str) -> &'static str {
    match status {
        "accepted" => "done",
        "rejected" => "rejected",
        "obsolete" | "moot" | "superseded" => "cancelled",
        "deferred" => "deferred",
        _ => "todo",
    }
}

pub async fn patch(
    State(state): State<Arc<AppState>>,
    Path(id): Path<i64>,
    Json(request): Json<DecisionPatch>,
) -> Result<Json<Value>, AppError> {
    if let Some(status) = &request.status {
        let status = normalize_status(status);
        if !STATUSES.contains(&status.as_str()) {
            return Err(AppError::new(
                422,
                "status must be proposed|deferred|accepted|rejected|obsolete|moot|superseded",
            ));
        }
    }
    if let Some(consent) = &request.consent {
        if !consent.is_empty() && !CONSENT.contains(&consent.as_str()) {
            return Err(AppError::new(
                422,
                "consent must be block|concern|abstain|approve|endorse",
            ));
        }
    }
    if let Some(reverse) = &request.reverse {
        if !reverse.is_empty() && !REVERSE.contains(&reverse.as_str()) {
            return Err(AppError::new(422, "reverse must be one-way|two-way"));
        }
    }
    if let Some(score) = request.score {
        if !(0..=5).contains(&score) {
            return Err(AppError::new(422, "score must be 0-5 (0 = 未评分)"));
        }
    }
    if request.note.as_ref().is_some_and(|note| note.chars().count() > 2000) {
        return Err(AppError::new(422, "note is too long; put details in a linked card"));
    }
    let card = state.store.update_review(id, |card| {
        if !is_decision(card) {
            return Err(AppError::new(409, "not a decision card"));
        }
        let mut decision = decision_of(card).cloned().unwrap_or_default();
        let options = options_of(Some(&decision), &card.body);
        let ids: Vec<String> = options
            .iter()
            .filter_map(|item| item.get("id").and_then(Value::as_str).map(str::to_string))
            .collect();
        if let Some(status) = &request.status {
            let status = normalize_status(status);
            if status == "accepted" && !ids.is_empty() {
                let chosen = request.option.clone().unwrap_or_else(|| text(Some(&decision), "option"));
                if chosen.is_empty() {
                    return Err(AppError::new(422, "accepted 决策必须给出 option"));
                }
                if !ids.contains(&chosen) {
                    return Err(AppError::new(422, "option must be one of A|B|C|D declared on the card"));
                }
            }
            if status == "superseded" && request.superseded_by.unwrap_or(0) <= 0 {
                return Err(AppError::new(422, "superseded 必须给出 superseded_by 卡片编号"));
            }
            decision.insert("status".into(), status.clone().into());
            decision.insert("decided_at".into(), now_iso().into());
            card.meta.insert("status".into(), card_status(&status).into());
        }
        if let Some(option) = &request.option {
            decision.insert("option".into(), option.trim().to_string().into());
        }
        if let Some(consent) = &request.consent {
            decision.insert("consent".into(), consent.trim().to_string().into());
        }
        if let Some(reverse) = &request.reverse {
            decision.insert("reverse".into(), reverse.trim().to_string().into());
        }
        if let Some(review_at) = &request.review_at {
            decision.insert("review_at".into(), review_at.trim().to_string().into());
        }
        if let Some(signal) = &request.signal {
            decision.insert("signal".into(), signal.trim().to_string().into());
        }
        if let Some(wake_when) = &request.wake_when {
            decision.insert("wake_when".into(), wake_when.trim().to_string().into());
        }
        if let Some(superseded_by) = request.superseded_by {
            decision.insert("superseded_by".into(), superseded_by.into());
        }
        if let Some(score) = request.score {
            decision.insert("score".into(), if score == 0 { serde_yaml::Value::Null } else { score.into() });
        }
        if let Some(note) = &request.note {
            let note = note.trim().to_string();
            if text(Some(&decision), "consent") == "block" && note.is_empty() {
                return Err(AppError::new(422, "consent=block 必须写清理由"));
            }
            decision.insert("note".into(), note.into());
        }
        if let Some(by) = &request.decided_by {
            decision.insert("decided_by".into(), by.trim().to_string().into());
        }
        card.meta.insert("decision".into(), serde_yaml::Value::Mapping(decision));
        card.meta.insert("doc_type".into(), "decision".into());
        card.meta.insert("updated".into(), now_iso().into());
        Ok(())
    })?;
    Ok(Json(view(&card)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_pending_reads_as_proposed() {
        assert_eq!(normalize_status("pending"), "proposed");
        assert_eq!(normalize_status(""), "proposed");
        assert_eq!(normalize_status("moot"), "moot");
    }

    #[test]
    fn options_come_from_the_options_section() {
        let body = "一句话结论。\n\n## 选项\n- A 复用 variants.py —— 快，但多一层 HTTP\n- **B** 重写编译服务 —— 干净，但两周\n";
        let options = options_of(None, body);
        assert_eq!(options.len(), 2);
        assert_eq!(options[0]["id"], "A");
        assert_eq!(options[0]["tradeoff"], "快，但多一层 HTTP");
        assert_eq!(options[1]["id"], "B");
    }

    #[test]
    fn declared_options_win_over_body() {
        let mut decision = serde_yaml::Mapping::new();
        decision.insert(
            "options".into(),
            serde_yaml::Value::Sequence(vec!["A 只读看板".into(), "B 可写看板".into()]),
        );
        let options = options_of(Some(&decision), "## 选项\n- C 不该出现\n");
        assert_eq!(options.len(), 2);
        assert_eq!(options[0]["label"], "只读看板");
    }

    #[test]
    fn legacy_alternatives_line_becomes_abcd() {
        let body = "问题：报哪些结果？\n备选：只报已完成且可复现的结果；未完成部分写成计划。\n";
        let options = options_of(None, body);
        assert_eq!(options.len(), 2);
        assert_eq!(options[0]["id"], "A");
        assert_eq!(options[1]["label"], "未完成部分写成计划");
    }

    #[test]
    fn placeholder_alternatives_are_not_options() {
        let options = options_of(None, "备选：无。\n");
        assert!(options.is_empty());
    }

    #[test]
    fn obsolete_and_moot_are_first_class() {
        assert!(STATUSES.contains(&"obsolete"));
        assert!(STATUSES.contains(&"moot"));
        assert_eq!(card_status("moot"), "cancelled");
        assert_eq!(card_status("deferred"), "deferred");
    }
}
