//! 卡片 -> API JSON 的转换,以及 stats / next / queue 的聚合逻辑。
//! 字段与 Python `Card.to_api()` / `/api/stats` / `/api/next` 逐一对齐。
use std::collections::HashMap;

use serde_json::{Value as Json, json};
use serde_yaml::Value as Yaml;

use crate::model::{Card, DEFAULT_KIND, DEFAULT_ORIGIN, HUMAN_ORIGINS, VALID_KIND, VALID_ORIGIN};
use crate::store::{Snapshot, Store};

pub fn yaml_to_json(v: &Yaml) -> Json {
    match v {
        Yaml::Null => Json::Null,
        Yaml::Bool(b) => Json::Bool(*b),
        Yaml::Number(n) => {
            if let Some(i) = n.as_i64() {
                json!(i)
            } else if let Some(f) = n.as_f64() {
                json!(f)
            } else {
                Json::Null
            }
        }
        Yaml::String(s) => Json::String(s.clone()),
        Yaml::Sequence(seq) => Json::Array(seq.iter().map(yaml_to_json).collect()),
        Yaml::Mapping(m) => {
            let mut obj = serde_json::Map::new();
            for (k, v) in m.iter() {
                let key = match k {
                    Yaml::String(s) => s.clone(),
                    other => yaml_scalar_string(other),
                };
                obj.insert(key, yaml_to_json(v));
            }
            Json::Object(obj)
        }
        Yaml::Tagged(t) => yaml_to_json(&t.value),
    }
}

fn yaml_scalar_string(v: &Yaml) -> String {
    match v {
        Yaml::String(s) => s.clone(),
        Yaml::Number(n) => n.to_string(),
        Yaml::Bool(b) => b.to_string(),
        _ => String::new(),
    }
}

/// Python: `m.get(k, default)` —— 取到什么类型就输出什么类型。
fn mval(m: &serde_yaml::Mapping, k: &str, default: Json) -> Json {
    match m.get(k) {
        Some(Yaml::Null) | None => default,
        Some(v) => yaml_to_json(v),
    }
}

fn mopt(m: &serde_yaml::Mapping, k: &str) -> Json {
    match m.get(k) {
        Some(v) => yaml_to_json(v),
        None => Json::Null,
    }
}

fn truthy(v: Option<&Yaml>) -> bool {
    match v {
        None | Some(Yaml::Null) => false,
        Some(Yaml::Bool(b)) => *b,
        Some(Yaml::String(s)) => !s.is_empty(),
        Some(Yaml::Number(n)) => n.as_f64().map(|f| f != 0.0).unwrap_or(false),
        Some(Yaml::Sequence(s)) => !s.is_empty(),
        Some(Yaml::Mapping(m)) => !m.is_empty(),
        Some(Yaml::Tagged(t)) => truthy(Some(&t.value)),
    }
}

pub fn card_to_api(card: &Card, snap: &Snapshot, cards_dir: &std::path::Path) -> Json {
    let m = &card.meta;
    let rel = card
        .path
        .strip_prefix(cards_dir)
        .unwrap_or(&card.path)
        .to_string_lossy()
        .to_string();
    let group = match rel.find('/') {
        Some(i) => rel[..i].to_string(),
        None => String::new(),
    };
    let kind = m
        .get("kind")
        .and_then(|v| v.as_str())
        .filter(|s| VALID_KIND.contains(s))
        .unwrap_or(DEFAULT_KIND);
    let origin = m
        .get("origin")
        .and_then(|v| v.as_str())
        .filter(|s| VALID_ORIGIN.contains(s))
        .unwrap_or(DEFAULT_ORIGIN);
    // 严格照搬 Python: 只有布尔 False 才算豁免,字符串 "false" 不算
    let requires_commit = !matches!(m.get("requires_commit"), Some(Yaml::Bool(false)));
    let commit_pending = truthy(m.get("commit_pending"));
    let children = snap.children.get(&card.id).cloned().unwrap_or_default();
    let blocks = snap.blocks.get(&card.id).cloned().unwrap_or_default();
    let depends_on: Vec<i64> = m
        .get("depends_on")
        .and_then(|v| v.as_sequence())
        .map(|s| s.iter().filter_map(|x| x.as_i64()).collect())
        .unwrap_or_default();
    let commits = match m.get("commits") {
        Some(Yaml::Sequence(s)) => Json::Array(s.iter().map(yaml_to_json).collect()),
        _ => Json::Array(vec![]),
    };
    // 原话回链：`derived_from: H-0001`（也接受列表）。UI 用它回答「这句话从哪来」。
    let derived_from: Vec<String> = crate::utterances::derived_from(card);

    json!({
        "id": card.id,
        "derived_from": derived_from,
        "title": mval(m, "title", json!("")),
        "status": mval(m, "status", json!("todo")),
        "priority": mval(m, "priority", json!("P1")),
        "kind": kind,
        "origin": origin,
        "mode": mval(m, "mode", json!("text_simple")),
        "section": mopt(m, "section"),
        "gtd": mval(m, "gtd", json!("next")),
        "order": mval(m, "order", json!(0)),
        "verdict": mopt(m, "verdict"),
        "requires_commit": requires_commit,
        "commit_pending": commit_pending,
        "milestone": mopt(m, "milestone"),
        "due": mopt(m, "due"),
        "due_at": mopt(m, "due_at"),
        "parent": mopt(m, "parent"),
        "depends_on": depends_on,
        "source": mval(m, "source", json!("")),
        "creator": mval(m, "creator", json!("")),
        "created": mopt(m, "created"),
        "updated": mopt(m, "updated"),
        "done": mopt(m, "done"),
        "commits": commits,
        "body": card.body,
        "path": rel,
        "group": group,
        "blocks": blocks,
        "children": children,
    })
}

pub fn cards_to_api(snap: &Snapshot, cards_dir: &std::path::Path) -> Vec<Json> {
    snap.order
        .iter()
        .filter_map(|id| snap.cards.get(id))
        .map(|c| card_to_api(c, snap, cards_dir))
        .collect()
}

// ---------- stats ----------

fn jstr(v: &Json) -> Option<&str> {
    v.as_str()
}

pub fn compute_stats(apis: &Vec<Json>, all_apis: &Vec<Json>) -> Json {
    let kind_count = json!({
        "paper": all_apis.iter().filter(|a| a["kind"] == json!("paper")).count(),
        "dev": all_apis.iter().filter(|a| a["kind"] == json!("dev")).count(),
        "doc": all_apis.iter().filter(|a| a["kind"] == json!("doc")).count(),
    });
    let today = chrono::Local::now().format("%Y-%m-%d").to_string();
    let now = chrono::Local::now();
    let mut by_status: HashMap<String, i64> = HashMap::new();
    let mut by_mode: HashMap<String, i64> = HashMap::new();
    let mut by_priority: HashMap<String, i64> = HashMap::new();
    let mut by_group: HashMap<String, i64> = HashMap::new();
    let mut by_section: HashMap<String, i64> = HashMap::new();
    let mut by_origin: HashMap<String, i64> = HashMap::new();
    let mut by_milestone: HashMap<String, Json> = HashMap::new();
    let mut overdue = 0i64;
    let mut commit_pending = 0i64;
    for a in apis {
        let status = jstr(&a["status"]).unwrap_or("").to_string();
        let mode = jstr(&a["mode"]).unwrap_or("").to_string();
        let prio = jstr(&a["priority"]).unwrap_or("").to_string();
        let group = jstr(&a["group"]).unwrap_or("").to_string();
        let origin = jstr(&a["origin"]).unwrap_or("").to_string();
        *by_status.entry(status.clone()).or_insert(0) += 1;
        *by_mode.entry(mode).or_insert(0) += 1;
        *by_priority.entry(prio).or_insert(0) += 1;
        *by_group.entry(group).or_insert(0) += 1;
        *by_origin.entry(origin).or_insert(0) += 1;
        if a["commit_pending"] == json!(true) {
            commit_pending += 1;
        }
        let sec = match jstr(&a["section"]) {
            Some(s) => s.to_string(),
            None => "none".to_string(),
        };
        *by_section.entry(sec).or_insert(0) += 1;
        let milestone = match jstr(&a["milestone"]) {
            Some(s) => s.to_string(),
            None => "none".to_string(),
        };
        let bucket = by_milestone
            .entry(milestone)
            .or_insert_with(|| json!({"total":0,"done":0,"open":0}));
        bucket["total"] = json!(bucket["total"].as_i64().unwrap_or(0) + 1);
        if status == "done" {
            bucket["done"] = json!(bucket["done"].as_i64().unwrap_or(0) + 1);
        }
        if status == "todo" || status == "doing" {
            bucket["open"] = json!(bucket["open"].as_i64().unwrap_or(0) + 1);
        }
        let mut deadline_passed = false;
        if let Some(due_at) = jstr(&a["due_at"]) {
            if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(due_at) {
                deadline_passed = dt.with_timezone(&chrono::Local) < now;
            }
        } else if let Some(due) = jstr(&a["due"]) {
            deadline_passed = due.to_string() < today;
        }
        if deadline_passed
            && !matches!(
                status.as_str(),
                "done" | "deferred" | "rejected" | "cancelled"
            )
        {
            overdue += 1;
        }
    }
    let total = apis.len() as i64;
    let done = *by_status.get("done").unwrap_or(&0);
    let cancelled = *by_status.get("cancelled").unwrap_or(&0);
    let deferred = *by_status.get("deferred").unwrap_or(&0);
    let rejected = *by_status.get("rejected").unwrap_or(&0);
    let active = total - cancelled - deferred - rejected;
    let open = by_status.get("todo").unwrap_or(&0) + by_status.get("doing").unwrap_or(&0);
    let human_open = apis
        .iter()
        .filter(|a| {
            let o = jstr(&a["origin"]).unwrap_or("");
            let s = jstr(&a["status"]).unwrap_or("");
            HUMAN_ORIGINS.contains(&o) && (s == "todo" || s == "doing")
        })
        .count() as i64;
    let ai_open = apis
        .iter()
        .filter(|a| {
            let o = jstr(&a["origin"]).unwrap_or("");
            let s = jstr(&a["status"]).unwrap_or("");
            !HUMAN_ORIGINS.contains(&o) && (s == "todo" || s == "doing")
        })
        .count() as i64;
    json!({
        "total": total,
        "done": done,
        "active": active,
        "open": open,
        "progress": if active > 0 { round4(done as f64 / active as f64) } else { 0.0 },
        "by_status": by_status,
        "by_mode": by_mode,
        "by_priority": by_priority,
        "by_group": by_group,
        "by_section": by_section,
        "by_origin": by_origin,
        "by_kind": kind_count,
        "by_milestone": by_milestone,
        "overdue": overdue,
        "commit_pending": commit_pending,
        "human_open": human_open,
        "ai_open": ai_open,
        "today": today,
    })
}

/// Python round(x, 4): 四舍五入到 4 位(Rust 的 {:.4} 同为 round-half-to-even)
pub fn round4(x: f64) -> f64 {
    let s = format!("{:.4}", x);
    s.parse::<f64>().unwrap_or(0.0)
}

// ---------- /api/next ----------

/// `origin_priority`: BOARD.md 里配的来源排序,用于**同优先级同截止**时的并列打破。
pub fn compute_next(
    snap: &Snapshot,
    cards_dir: &std::path::Path,
    limit: usize,
    wip_limit: i64,
    include_dev: bool,
    origin_priority: &[String],
) -> Json {
    let mut candidates: Vec<Json> = Vec::new();
    let mut blocked_count = 0i64;
    let mut dev_available = 0i64;
    for id in &snap.order {
        let a = card_to_api(snap.cards[id].as_ref(), snap, cards_dir);
        if jstr(&a["status"]).unwrap_or("") != "todo" {
            continue;
        }
        // 知识文档(kind=doc)不是任务,永不进入待办队列
        if a["kind"] == json!("doc") {
            continue;
        }
        let blockers: Vec<i64> = a["depends_on"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_i64())
                    .filter(|d| !snap.cards.contains_key(d) || status_of(snap, *d) != "done")
                    .collect()
            })
            .unwrap_or_default();
        if !blockers.is_empty() {
            blocked_count += 1;
            continue;
        }
        // 非论文卡(dev/decide/experiment 等)默认进队列:这个看板本来就是给自己
        // 开发用的,把主要产出藏在一个要显式开关才可见的视图里是错误默认值。
        // include_dev=0 时只隐藏展示,仍把它计入 dev_available(可领的 dev 卡数),
        // 避免调用方把 0 读成"没活干"。被依赖挡住的不算可领,不计入。
        let is_dev = a["kind"] != json!("paper");
        if is_dev {
            dev_available += 1;
            if !include_dev {
                continue;
            }
        }
        candidates.push(json!({
            "id": a["id"], "title": a["title"], "status": a["status"],
            "priority": a["priority"], "origin": a["origin"], "kind": a["kind"],
            "mode": a["mode"], "section": a["section"], "group": a["group"],
            "order": a["order"], "milestone": a["milestone"], "due": a["due"],
            "due_at": a["due_at"], "depends_on": a["depends_on"], "blockers": [],
        }));
    }
    candidates.sort_by(|a, b| {
        let ka = (
            crate::model::origin_rank_with(jstr(&a["origin"]).unwrap_or(""), origin_priority),
            jstr(&a["due_at"]).is_none() && jstr(&a["due"]).is_none(),
            due_key(a),
            jstr(&a["group"]).unwrap_or("").to_string(),
            jstr(&a["priority"]).unwrap_or("").to_string(),
            a["order"].as_i64().unwrap_or(0),
            a["id"].as_i64().unwrap_or(0),
        );
        let kb = (
            crate::model::origin_rank_with(jstr(&b["origin"]).unwrap_or(""), origin_priority),
            jstr(&b["due_at"]).is_none() && jstr(&b["due"]).is_none(),
            due_key(b),
            jstr(&b["group"]).unwrap_or("").to_string(),
            jstr(&b["priority"]).unwrap_or("").to_string(),
            b["order"].as_i64().unwrap_or(0),
            b["id"].as_i64().unwrap_or(0),
        );
        ka.cmp(&kb)
    });
    let doing = snap
        .cards
        .values()
        .filter(|c| status_of_card(c) == "doing")
        .count() as i64;
    let total_available = candidates.len();
    let items: Vec<Json> = candidates.into_iter().take(limit).collect();
    json!({
        "items": items,
        "total_available": total_available,
        "dev_available": dev_available,
        "blocked_todo": blocked_count,
        "wip": {"doing": doing, "limit": wip_limit, "exceeded": doing > wip_limit},
    })
}

fn due_key(a: &Json) -> String {
    jstr(&a["due_at"])
        .or_else(|| jstr(&a["due"]))
        .unwrap_or("")
        .to_string()
}

fn status_of(snap: &Snapshot, id: i64) -> String {
    snap.cards
        .get(&id)
        .map(|c| status_of_card(c))
        .unwrap_or_else(|| String::new())
}

fn status_of_card(c: &Card) -> String {
    c.meta
        .get("status")
        .and_then(|v| v.as_str())
        .unwrap_or("todo")
        .to_string()
}

// ---------- focus queue ----------

pub fn focus_queue(snap: &Snapshot, cards_dir: &std::path::Path, limit: usize) -> Vec<Json> {
    let mut out: Vec<Json> = Vec::new();
    for id in &snap.order {
        let a = card_to_api(snap.cards[id].as_ref(), snap, cards_dir);
        let status = jstr(&a["status"]).unwrap_or("").to_string();
        if status != "doing" && status != "todo" {
            continue;
        }
        if a["kind"] != json!("paper") {
            continue;
        }
        let blocked = a["depends_on"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_i64())
                    .any(|d| snap.cards.contains_key(&d) && status_of(snap, d) != "done")
            })
            .unwrap_or(false);
        out.push(json!({
            "id": a["id"], "title": a["title"], "status": status,
            "priority": a["priority"], "group": a["group"], "mode": a["mode"],
            "section": a["section"], "blocked": blocked, "origin": a["origin"],
        }));
    }
    out.sort_by(|a, b| {
        let ka = (
            a["blocked"] == json!(true),
            crate::model::origin_rank(jstr(&a["origin"]).unwrap_or("")),
            jstr(&a["status"]).unwrap_or("") != "doing",
            jstr(&a["priority"]).unwrap_or("").to_string(),
            jstr(&a["group"]).unwrap_or("").to_string(),
            a["id"].as_i64().unwrap_or(0),
        );
        let kb = (
            b["blocked"] == json!(true),
            crate::model::origin_rank(jstr(&b["origin"]).unwrap_or("")),
            jstr(&b["status"]).unwrap_or("") != "doing",
            jstr(&b["priority"]).unwrap_or("").to_string(),
            jstr(&b["group"]).unwrap_or("").to_string(),
            b["id"].as_i64().unwrap_or(0),
        );
        ka.cmp(&kb)
    });
    out.truncate(limit);
    out
}

/// 列表接口的通用过滤 + 排序(Python `list_issues` 的语义)。
pub fn filter_issues(apis: Vec<Json>, q: &HashMap<String, String>) -> Vec<Json> {
    let mut out: Vec<Json> = apis;
    if flag(q, "commit_pending") {
        out.retain(|a| a["commit_pending"] == json!(true));
    }
    if let Some(kind) = q.get("kind") {
        out.retain(|a| jstr(&a["kind"]).unwrap_or("") == kind.as_str());
    }
    if let Some(v) = q.get("status") {
        out.retain(|a| jstr(&a["status"]).unwrap_or("") == v.as_str());
    }
    if let Some(v) = q.get("mode") {
        out.retain(|a| jstr(&a["mode"]).unwrap_or("") == v.as_str());
    }
    if let Some(v) = q.get("priority") {
        out.retain(|a| jstr(&a["priority"]).unwrap_or("") == v.as_str());
    }
    if let Some(v) = q.get("origin") {
        out.retain(|a| jstr(&a["origin"]).unwrap_or("") == v.as_str());
    }
    if let Some(v) = q.get("gtd") {
        out.retain(|a| jstr(&a["gtd"]).unwrap_or("") == v.as_str());
    }
    if let Some(v) = q.get("group") {
        out.retain(|a| jstr(&a["group"]).unwrap_or("") == v.as_str());
    }
    if let Some(v) = q.get("section") {
        let want = if v == "none" { "" } else { v.as_str() };
        out.retain(|a| jstr(&a["section"]).unwrap_or("") == want);
    }
    if let Some(v) = q.get("milestone") {
        let want = if v == "none" { "" } else { v.as_str() };
        out.retain(|a| jstr(&a["milestone"]).unwrap_or("") == want);
    }
    if let Some(v) = q.get("parent") {
        if let Ok(p) = v.parse::<i64>() {
            out.retain(|a| a["parent"] == json!(p));
        }
    }
    if flag(q, "top_level") {
        out.retain(|a| a["parent"].is_null());
    }
    out.sort_by(|a, b| {
        let ka = (
            crate::model::origin_rank(jstr(&a["origin"]).unwrap_or("")),
            jstr(&a["priority"]).unwrap_or("").to_string(),
            jstr(&a["group"]).unwrap_or("").to_string(),
            a["order"].as_i64().unwrap_or(0),
            a["id"].as_i64().unwrap_or(0),
        );
        let kb = (
            crate::model::origin_rank(jstr(&b["origin"]).unwrap_or("")),
            jstr(&b["priority"]).unwrap_or("").to_string(),
            jstr(&b["group"]).unwrap_or("").to_string(),
            b["order"].as_i64().unwrap_or(0),
            b["id"].as_i64().unwrap_or(0),
        );
        ka.cmp(&kb)
    });
    out
}

/// FastAPI 的 bool 查询参数接受 1/true/yes/on 等。
pub fn flag(q: &HashMap<String, String>, k: &str) -> bool {
    match q.get(k) {
        None => false,
        Some(v) => matches!(v.to_lowercase().as_str(), "1" | "true" | "yes" | "on"),
    }
}

/// 同上,但**没传**时用调用方给的默认值:布尔开关不该一律 default false。
pub fn flag_default(q: &HashMap<String, String>, k: &str, def: bool) -> bool {
    match q.get(k) {
        None => def,
        Some(v) => matches!(v.to_lowercase().as_str(), "1" | "true" | "yes" | "on"),
    }
}

pub fn groups_of(apis: &[Json]) -> Vec<String> {
    let mut set: Vec<String> = apis
        .iter()
        .filter_map(|a| jstr(&a["group"]).map(|s| s.to_string()))
        .collect();
    set.sort();
    set.dedup();
    set
}

pub fn _unused(_s: &Store) {}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::Arc;

    fn card(id: i64, kind: &str, status: &str, deps: &[i64]) -> Arc<Card> {
        let mut meta = serde_yaml::Mapping::new();
        meta.insert(Yaml::String("kind".into()), Yaml::String(kind.into()));
        meta.insert(Yaml::String("status".into()), Yaml::String(status.into()));
        meta.insert(Yaml::String("title".into()), Yaml::String(format!("card {id}")));
        meta.insert(Yaml::String("priority".into()), Yaml::String("P2".into()));
        if !deps.is_empty() {
            meta.insert(
                Yaml::String("depends_on".into()),
                Yaml::Sequence(deps.iter().map(|d| Yaml::Number((*d).into())).collect()),
            );
        }
        Arc::new(Card {
            id,
            meta,
            body: String::new(),
            path: PathBuf::from(format!("/tmp/cards/{id}.md")),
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

    /// 卡 #100:默认视图必须把 dev 卡推出来;显式 include_dev=0 时仍要报 dev_available,
    /// 不能用一个 0 让调用方以为"没活干"。
    #[test]
    fn next_includes_dev_by_default_and_reports_hidden_count() {
        let s = snap(vec![
            card(1, "paper", "todo", &[]),
            card(2, "dev", "todo", &[]),
            card(3, "dev", "todo", &[4]),
            card(4, "dev", "todo", &[]),
        ]);
        let dir = std::path::Path::new("/tmp/cards");

        let on = compute_next(&s, dir, 10, 2, true, &[]);
        assert_eq!(on["dev_available"], json!(2), "被依赖挡住的 dev 卡不算可领");
        let ids: Vec<i64> = on["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| i["id"].as_i64().unwrap())
            .collect();
        assert!(ids.contains(&2) && ids.contains(&4) && ids.contains(&1));
        assert!(!ids.contains(&3), "被依赖挡住的卡不该进队列: {ids:?}");

        let off = compute_next(&s, dir, 10, 2, false, &[]);
        assert_eq!(off["dev_available"], json!(2));
        assert_eq!(off["total_available"], json!(1), "include_dev=0 只剩论文卡");
        let ids: Vec<i64> = off["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| i["id"].as_i64().unwrap())
            .collect();
        assert_eq!(ids, vec![1]);
    }
}
