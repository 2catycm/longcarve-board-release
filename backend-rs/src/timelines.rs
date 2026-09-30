//! 大会目标时间线(markdown 文件版) —— 对应 Python `app/timelines.py`。
use std::collections::HashMap;
use std::path::{Path, PathBuf};

use chrono::TimeZone;
use serde_json::{json, Value as Json};
use serde_yaml::{Mapping, Value as Yaml};
use walkdir::WalkDir;

use crate::api::yaml_to_json;
use crate::model::split_frontmatter;
use crate::yamlutil::dump_mapping;

pub const VALID_STATUS: [&str; 2] = ["active", "archived"];
pub const DEFAULT_STATUS: &str = "active";

const META_ORDER: [&str; 9] = ["id", "name", "venue", "goal", "status", "source", "created", "updated", "dates"];

#[derive(Debug, Clone)]
pub struct Timeline {
    pub id: i64,
    pub meta: Mapping,
    pub body: String,
    pub path: PathBuf,
}

pub struct TimelineStore {
    pub dir: PathBuf,
    pub archive_dir: PathBuf,
}

impl TimelineStore {
    pub fn new(dir: PathBuf) -> Self {
        let archive_dir = dir.join("_archive");
        Self { dir, archive_dir }
    }

    pub fn scan(&self) -> HashMap<i64, Timeline> {
        let mut out: HashMap<i64, Timeline> = HashMap::new();
        if !self.dir.exists() {
            return out;
        }
        let mut paths: Vec<PathBuf> = Vec::new();
        for e in WalkDir::new(&self.dir).into_iter().filter_map(|e| e.ok()) {
            if !e.file_type().is_file() {
                continue;
            }
            let p = e.path().to_path_buf();
            if !p.extension().map(|x| x == "md").unwrap_or(false) {
                continue;
            }
            let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if name.to_uppercase() == "README.MD" {
                continue;
            }
            if let Ok(rel) = p.strip_prefix(&self.dir) {
                if rel.components().next().map(|c| c.as_os_str() == "_archive").unwrap_or(false) {
                    continue;
                }
            }
            paths.push(p);
        }
        paths.sort();
        for p in paths {
            if let Some(t) = parse_timeline(&p) {
                if !out.contains_key(&t.id) {
                    out.insert(t.id, t);
                }
            }
        }
        out
    }

    pub fn next_id(&self, all: &HashMap<i64, Timeline>) -> i64 {
        let mut ids: Vec<i64> = all.keys().cloned().collect();
        if self.archive_dir.exists() {
            for e in WalkDir::new(&self.archive_dir).into_iter().filter_map(|e| e.ok()) {
                if e.file_type().is_file() {
                    if let Some(t) = parse_timeline(e.path()) {
                        ids.push(t.id);
                    }
                }
            }
        }
        ids.iter().cloned().max().map(|m| m + 1).unwrap_or(1)
    }

    pub fn write(&self, t: &Timeline) -> std::io::Result<()> {
        let text = dump_timeline(t);
        if let Some(parent) = t.path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(&t.path, text)
    }

    pub fn create(&self, mut meta: Mapping, body: &str) -> std::io::Result<Timeline> {
        let all = self.scan();
        let tid = self.next_id(&all);
        meta.insert(Yaml::String("id".into()), Yaml::Number(tid.into()));
        meta.insert(Yaml::String("created".into()), Yaml::String(crate::model::now_iso()));
        meta.insert(Yaml::String("updated".into()), Yaml::String(crate::model::now_iso()));
        let name = meta.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let path = self.dir.join(format!("{:02}_{}.md", tid, crate::model::slugify(&name, 40)));
        let t = Timeline { id: tid, meta, body: body.to_string(), path };
        self.write(&t)?;
        Ok(t)
    }

    pub fn archive(&self, t: &Timeline) -> std::io::Result<()> {
        let rel = t.path.strip_prefix(&self.dir).unwrap_or(&t.path);
        let mut dest = self.archive_dir.join(rel);
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut n = 1;
        while dest.exists() {
            let stem = t.path.file_stem().and_then(|s| s.to_str()).unwrap_or("timeline");
            dest = dest.with_file_name(format!("{}-{}.md", stem, n));
            n += 1;
        }
        std::fs::rename(&t.path, &dest)
    }
}

pub fn parse_timeline(path: &Path) -> Option<Timeline> {
    let text = std::fs::read_to_string(path).ok()?;
    let (fm, body) = split_frontmatter(&text)?;
    let meta: Mapping = serde_yaml::from_str(&fm).ok()?;
    let id = meta.get("id").and_then(|v| v.as_i64())?;
    Some(Timeline { id, meta, body, path: path.to_path_buf() })
}

pub fn dump_timeline(t: &Timeline) -> String {
    let mut ordered = Mapping::new();
    for k in META_ORDER {
        if let Some(v) = t.meta.get(k) {
            match v {
                Yaml::Null => {}
                Yaml::Sequence(s) if s.is_empty() => {}
                Yaml::String(s) if s.is_empty() => {}
                _ => {
                    ordered.insert(Yaml::String(k.to_string()), v.clone());
                }
            }
        }
    }
    let fm = dump_mapping(&ordered).trim_end().to_string();
    let body = t.body.trim_matches('\n');
    if body.is_empty() {
        format!("---\n{}\n---\n", fm)
    } else {
        format!("---\n{}\n---\n\n{}\n", fm, body)
    }
}

pub fn timeline_to_api(t: &Timeline, dir: &Path) -> Json {
    let m = &t.meta;
    let mut dates: Vec<Json> = m
        .get("dates")
        .and_then(|v| v.as_sequence())
        .map(|s| s.iter().filter(|x| x.is_mapping()).map(yaml_to_json).collect())
        .unwrap_or_else(Vec::new);
    dates.sort_by(|a, b| {
        let sa = a.get("date").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let sb = b.get("date").and_then(|v| v.as_str()).unwrap_or("").to_string();
        sa.cmp(&sb)
    });
    let now = chrono::Local::now();
    let mut next_id = None;
    for d in &dates {
        let raw = d.get("date").and_then(|v| v.as_str()).unwrap_or("");
        if let Some(when) = parse_dt(raw) {
            if when >= now {
                next_id = d.get("id").cloned();
                break;
            }
        }
    }
    json!({
        "id": t.id,
        "name": m.get("name").and_then(|v| v.as_str()).unwrap_or(""),
        "venue": m.get("venue").and_then(|v| v.as_str()).unwrap_or(""),
        "goal": m.get("goal").and_then(|v| v.as_str()).unwrap_or(""),
        "status": m.get("status").and_then(|v| v.as_str()).unwrap_or(DEFAULT_STATUS),
        "source": m.get("source").and_then(|v| v.as_str()).unwrap_or(""),
        "created": m.get("created").map(yaml_to_json).unwrap_or(Json::Null),
        "updated": m.get("updated").map(yaml_to_json).unwrap_or(Json::Null),
        "path": t.path.strip_prefix(dir).unwrap_or(&t.path).to_string_lossy(),
        "dates": dates,
        "next_date_id": next_id,
        "all_past": next_id.is_none() && !dates.is_empty(),
    })
}

/// Python `datetime.fromisoformat` 的常用子集: 带 Z 或 ±HH:MM 的 RFC3339,以及空格分隔。
fn parse_dt(s: &str) -> Option<chrono::DateTime<chrono::Local>> {
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(s) {
        return Some(dt.with_timezone(&chrono::Local));
    }
    let s2 = s.replace(" ", "T");
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(&s2) {
        return Some(dt.with_timezone(&chrono::Local));
    }
    if let Ok(dt) = chrono::DateTime::parse_from_str(&s2, "%Y-%m-%dT%H:%M:%S%:z") {
        return Some(dt.with_timezone(&chrono::Local));
    }
    if let Ok(naive) = chrono::NaiveDateTime::parse_from_str(&s2, "%Y-%m-%dT%H:%M:%S") {
        return Some(chrono::Local.from_local_datetime(&naive).single()?);
    }
    None
}
