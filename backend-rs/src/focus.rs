//! 番茄钟 / 聚焦模式 —— 状态存在 `revision_plan/.board_focus.json`(与 Python 版同文件)。
use std::path::PathBuf;

use serde_json::{Value as Json, json};

const CHEERS: [&str; 9] = [
    "删掉一段比写一段更能提分。",
    "现在这一格 25 分钟,只碰这一张卡。",
    "页数是硬约束,措辞是送分题,别去修理论。",
    "写不顺就先写中文白话,翻译是机械劳动。",
    "师兄要看的是收敛的版本,不是完整的版本。",
    "每个新术语都是一个新的攻击面。",
    "一格只推一张卡,推完就落一句进度。",
    "先让它编译通过,再让它好看。",
    "困了就去睡,凌晨写的句子明天要重写两遍。",
];

pub struct Focus {
    pub path: PathBuf,
}

impl Focus {
    pub fn new(path: PathBuf) -> Self {
        Self { path }
    }

    pub fn empty() -> Json {
        json!({
            "issue_id": null, "phase": "idle", "minutes": 25, "started_at": null,
            "goal": "", "assignment": "", "pomodoros": 0, "log": [],
        })
    }

    pub fn load(&self) -> Json {
        let text = match std::fs::read_to_string(&self.path) {
            Ok(t) => t,
            Err(_) => return Self::empty(),
        };
        let data: Json = match serde_json::from_str(&text) {
            Ok(d) => d,
            Err(_) => return Self::empty(),
        };
        let base = Self::empty();
        let mut out = base;
        if let (Some(a), Some(b)) = (out.as_object_mut(), data.as_object()) {
            for (k, v) in b {
                a.insert(k.clone(), v.clone());
            }
        }
        out
    }

    pub fn save(&self, state: &Json) -> std::io::Result<Json> {
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let text = serde_json::to_string_pretty(state).unwrap_or_default() + "\n";
        std::fs::write(&self.path, text)?;
        Ok(state.clone())
    }

    pub fn remaining_seconds(state: &Json) -> Option<i64> {
        let phase = state
            .get("phase")
            .and_then(|v| v.as_str())
            .unwrap_or("idle");
        let started = state.get("started_at").and_then(|v| v.as_str())?;
        if phase == "idle" || started.is_empty() || started == "null" {
            return None;
        }
        let t = parse_started(started)?;
        let elapsed = (chrono::Utc::now() - t).num_seconds();
        let minutes = state
            .get("minutes")
            .and_then(|v| v.as_f64())
            .unwrap_or(25.0);
        Some((minutes * 60.0 - elapsed as f64) as i64)
    }

    pub fn append_log(state: &mut Json, kind: &str, text: &str, issue_id: Option<i64>) {
        let mut log = state
            .get("log")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        if log.len() > 49 {
            log = log[log.len() - 49..].to_vec();
        }
        log.push(json!({
            "at": crate::model::now_iso(),
            "kind": kind,
            "issue_id": issue_id,
            "text": text,
        }));
        if let Some(o) = state.as_object_mut() {
            o.insert("log".into(), Json::Array(log));
        }
    }

    pub fn cheer() -> String {
        let now = chrono::Utc::now().timestamp();
        let idx = ((now / 60) % CHEERS.len() as i64) as usize;
        CHEERS[idx].to_string()
    }
}

fn parse_started(s: &str) -> Option<chrono::DateTime<chrono::Utc>> {
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(s) {
        return Some(dt.with_timezone(&chrono::Utc));
    }
    let s2 = s.replace(" ", "T");
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(&s2) {
        return Some(dt.with_timezone(&chrono::Utc));
    }
    if let Ok(naive) = chrono::NaiveDateTime::parse_from_str(&s2, "%Y-%m-%dT%H:%M:%S") {
        return Some(chrono::DateTime::from_naive_utc_and_offset(
            naive,
            chrono::Utc,
        ));
    }
    // Python 写的是 `focus._now().isoformat()` -> "+00:00" 结尾,上面已覆盖;
    // 老数据可能是不带时区的本地时间,按 UTC 兜底。
    if let Ok(naive) = chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%dT%H:%M:%S%.f") {
        return Some(chrono::DateTime::from_naive_utc_and_offset(
            naive,
            chrono::Utc,
        ));
    }
    None
}
