//! Card revisions + freshness (Agent Channels P2).
//!
//! Every write to a card appends one line to
//! `<repo>/revision_plan/comms/card_revisions.jsonl`:
//!
//! ```text
//! {card_id, rev, sha256, author, at, fields, validated_against:[{type,path,sha256}]}
//! ```
//!
//! `rev` is per-card and monotonic. `validated_against` records what the
//! revision asserted at the time it was written; reading it later yields
//! `fresh` / `stale` / `orphan`. This is what makes an outdated card visible:
//! the message says `#64@r3`, the head is r5, and the reader sees the drift
//! without anyone having to remember.

use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::{Value as Json, json};
use sha2::{Digest, Sha256};

use crate::handlers::AppError;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Assertion {
    #[serde(rename = "type", default = "kind_path")]
    pub kind: String,
    pub path: String,
    #[serde(default)]
    pub sha256: String,
}

fn kind_path() -> String {
    "path".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Revision {
    pub card_id: i64,
    pub rev: u64,
    pub sha256: String,
    #[serde(default)]
    pub author: String,
    pub at: String,
    #[serde(default)]
    pub fields: Vec<String>,
    #[serde(default)]
    pub validated_against: Vec<Assertion>,
}

pub struct RevisionStore {
    root: PathBuf,
    gate: Mutex<()>,
}

impl RevisionStore {
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            gate: Mutex::new(()),
        }
    }

    fn log_path(&self) -> PathBuf {
        self.root
            .join("revision_plan")
            .join("comms")
            .join("card_revisions.jsonl")
    }

    fn read_all(&self) -> Result<Vec<Revision>, AppError> {
        let path = self.log_path();
        if !path.exists() {
            return Ok(Vec::new());
        }
        let file = fs::File::open(&path)
            .map_err(|e| AppError::new(500, format!("读修订日志失败：{}", e)))?;
        let mut out = Vec::new();
        for line in BufReader::new(file).lines() {
            let line = line.map_err(|e| AppError::new(500, format!("读修订日志失败：{}", e)))?;
            if line.trim().is_empty() {
                continue;
            }
            if let Ok(rev) = serde_json::from_str::<Revision>(&line) {
                out.push(rev);
            }
        }
        Ok(out)
    }

    /// Append one revision. `card_path` is absolute; the log stores the path
    /// relative to the repository root so the record survives moves of the repo.
    pub fn record(
        &self,
        card_id: i64,
        card_path: &Path,
        author: &str,
        fields: &[String],
        validated_against: Vec<Assertion>,
    ) -> Result<Revision, AppError> {
        let _g = self.gate.lock().map_err(|_| AppError::new(500, "修订锁坏了"))?;
        let text = fs::read(card_path)
            .map_err(|e| AppError::new(500, format!("读卡失败：{}", e)))?;
        let sha256 = hex(&text);
        let all = self.read_all()?;
        let prev = all
            .iter()
            .filter(|r| r.card_id == card_id)
            .map(|r| r.rev)
            .max()
            .unwrap_or(0);
        let rec = Revision {
            card_id,
            rev: prev + 1,
            sha256,
            author: author.to_string(),
            at: now(),
            fields: fields.to_vec(),
            validated_against,
        };
        if let Some(dir) = self.log_path().parent() {
            fs::create_dir_all(dir).map_err(|e| AppError::new(500, format!("建修订目录失败：{}", e)))?;
        }
        let mut f = OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.log_path())
            .map_err(|e| AppError::new(500, format!("写修订日志失败：{}", e)))?;
        writeln!(f, "{}", serde_json::to_string(&rec).map_err(|e| AppError::new(500, e.to_string()))?)
            .map_err(|e| AppError::new(500, format!("写修订日志失败：{}", e)))?;
        Ok(rec)
    }

    pub fn current_rev(&self, card_id: i64) -> u64 {
        self.read_all()
            .ok()
            .and_then(|all| all.into_iter().filter(|r| r.card_id == card_id).map(|r| r.rev).max())
            .unwrap_or(0)
    }

    /// Revision history with each assertion's present-day status.
    pub fn context(&self, card_id: i64) -> Result<Json, AppError> {
        let all = self.read_all()?;
        let mut revs: Vec<&Revision> = all.iter().filter(|r| r.card_id == card_id).collect();
        revs.sort_by_key(|r| r.rev);
        let current = revs.last().map(|r| r.rev).unwrap_or(0);
        let mut out = Vec::new();
        for r in revs {
            let mut assertions = Vec::new();
            for a in &r.validated_against {
                assertions.push(json!({
                    "type": a.kind,
                    "path": a.path,
                    "sha256": a.sha256,
                    "status": self.assertion_status(a),
                }));
            }
            out.push(json!({
                "rev": r.rev,
                "sha256": r.sha256,
                "author": r.author,
                "at": r.at,
                "fields": r.fields,
                "validated_against": assertions,
            }));
        }
        Ok(json!({ "card_id": card_id, "current_rev": current, "revisions": out }))
    }

    fn assertion_status(&self, a: &Assertion) -> &'static str {
        if a.kind == "commit" {
            return if self.commit_exists(&a.path) { "fresh" } else { "orphan" };
        }
        let path = self.root.join(&a.path);
        if !path.is_file() {
            return "orphan";
        }
        match fs::read(&path) {
            Ok(bytes) if hex(&bytes) == a.sha256 => "fresh",
            Ok(_) => "stale",
            Err(_) => "orphan",
        }
    }

    fn commit_exists(&self, sha: &str) -> bool {
        std::process::Command::new("git")
            .arg("-C")
            .arg(&self.root)
            .args(["cat-file", "-e", &format!("{}^{{commit}}", sha)])
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }

    /// Annotate a message's card refs with the current revision and drift.
    /// Views only; the message log is never rewritten.
    pub fn annotate_message(&self, msg: &mut Json, current: &BTreeMap<i64, u64>) {
        let Some(refs) = msg.get_mut("refs").and_then(|r| r.as_array_mut()) else {
            return;
        };
        for r in refs {
            if r.get("type").and_then(|v| v.as_str()) != Some("card") {
                continue;
            }
            let id = r
                .get("id")
                .and_then(|v| v.as_str())
                .and_then(|s| s.parse::<i64>().ok());
            let Some(id) = id else { continue };
            let rev = r.get("rev").cloned().unwrap_or(Json::Null);
            let now = current.get(&id).copied().unwrap_or(0);
            let drift = match &rev {
                Json::Number(n) => n.as_u64().map(|v| v != now).unwrap_or(true),
                Json::String(s) => s.trim_start_matches('r').parse::<u64>().map(|v| v != now).unwrap_or(true),
                _ => true,
            };
            if let Some(obj) = r.as_object_mut() {
                obj.insert("rev_now".into(), json!(now));
                obj.insert("drift".into(), json!(drift));
            }
        }
    }
}

fn hex(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    format!("{:x}", h.finalize())
}

fn now() -> String {
    chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.6fZ").to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_repo() -> (RevisionStore, PathBuf) {
        let dir = std::env::temp_dir().join(format!("rev-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("revision_plan/comms")).unwrap();
        fs::create_dir_all(dir.join("data")).unwrap();
        fs::write(dir.join("data/a.txt"), "one").unwrap();
        (RevisionStore::new(dir.clone()), dir)
    }

    #[test]
    fn revisions_increment_and_flags_turn_stale_or_orphan() {
        let (s, dir) = tmp_repo();
        let card = dir.join("card.md");
        fs::write(&card, "v1").unwrap();
        let a = Assertion { kind: "path".into(), path: "data/a.txt".into(), sha256: hex(b"one") };
        let r1 = s.record(7, &card, "writer", &["body".into()], vec![a]).unwrap();
        assert_eq!(r1.rev, 1);
        fs::write(&card, "v2").unwrap();
        let r2 = s.record(7, &card, "writer", &["body".into()], vec![]).unwrap();
        assert_eq!(r2.rev, 2);
        assert_ne!(r1.sha256, r2.sha256);
        assert_eq!(s.current_rev(7), 2);

        let ctx = s.context(7).unwrap();
        assert_eq!(ctx["revisions"][0]["validated_against"][0]["status"], "fresh");
        fs::write(dir.join("data/a.txt"), "two").unwrap();
        let ctx = s.context(7).unwrap();
        assert_eq!(ctx["revisions"][0]["validated_against"][0]["status"], "stale");
        fs::remove_file(dir.join("data/a.txt")).unwrap();
        let ctx = s.context(7).unwrap();
        assert_eq!(ctx["revisions"][0]["validated_against"][0]["status"], "orphan");
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn annotation_marks_drift_without_touching_the_log() {
        let (s, _dir) = tmp_repo();
        let mut current = BTreeMap::new();
        current.insert(7, 5);
        let mut msg = json!({"refs": [
            {"type": "card", "id": "7", "rev": 3},
            {"type": "commit", "id": "abc"}
        ]});
        s.annotate_message(&mut msg, &current);
        assert_eq!(msg["refs"][0]["rev_now"], 5);
        assert_eq!(msg["refs"][0]["drift"], true);
        assert!(msg["refs"][1].get("rev_now").is_none());
    }
}
