//! 决策卡：短决策不进独立文件，而是 `kind: doc` + `doc_type: decision` 的卡片。
//!
//! 这样它和知识文档共用同一套存储、Git 历史、拒绝/过时生命周期；区别只有两点：
//! 1. 正文必须短（一句话结论 + 链接），细节放在被链接的卡片/代码/文档里；
//! 2. 多一个 `decision` frontmatter：status / score / note / decided_at。
use std::sync::Arc;

use axum::{
    extract::{Path, State},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::handlers::{AppError, AppState};
use crate::model::{Card, now_iso};

const STATUSES: [&str; 4] = ["pending", "accepted", "rejected", "superseded"];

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

fn view(card: &Card) -> Value {
    let decision = decision_of(card);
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
        "status": text(decision, "status"),
        "score": number(decision, "score"),
        "note": text(decision, "note"),
        "decided_at": text(decision, "decided_at"),
        "decided_by": text(decision, "decided_by"),
        "summary": summary(&card.body),
        "links": links,
        "updated": text(Some(&card.meta), "updated"),
    })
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

pub async fn list(State(state): State<Arc<AppState>>) -> Json<Value> {
    let snapshot = state.store.snapshot();
    let mut decisions: Vec<Value> = snapshot
        .cards
        .values()
        .filter(|card| is_decision(card))
        .map(|card| view(card))
        .collect();
    decisions.sort_by(|left, right| {
        let rank = |value: &Value| match value["status"].as_str() {
            Some("pending") => 0,
            Some("accepted") => 1,
            Some("rejected") => 2,
            _ => 3,
        };
        rank(left).cmp(&rank(right)).then_with(|| {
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
    score: Option<i64>,
    note: Option<String>,
    decided_by: Option<String>,
}

pub async fn patch(
    State(state): State<Arc<AppState>>,
    Path(id): Path<i64>,
    Json(request): Json<DecisionPatch>,
) -> Result<Json<Value>, AppError> {
    if let Some(status) = &request.status {
        if !STATUSES.contains(&status.as_str()) {
            return Err(AppError::new(422, "status must be pending|accepted|rejected|superseded"));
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
        if let Some(status) = &request.status {
            decision.insert("status".into(), status.clone().into());
            decision.insert("decided_at".into(), now_iso().into());
            let card_status = match status.as_str() {
                "accepted" => "done",
                "rejected" => "rejected",
                "superseded" => "cancelled",
                _ => "doing",
            };
            card.meta.insert("status".into(), card_status.into());
        }
        if let Some(score) = request.score {
            decision.insert("score".into(), if score == 0 { serde_yaml::Value::Null } else { score.into() });
        }
        if let Some(note) = &request.note {
            decision.insert("note".into(), note.trim().to_string().into());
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
