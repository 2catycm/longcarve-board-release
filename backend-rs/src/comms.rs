//! Agent Channels · P0：身份 / 频道 / 消息 / 游标 inbox；P1：席位租约 + fencing + brief。
//!
//! 设计稿见仓库根 `design/agent-channels.md` §3 / §8 / §9。
//!
//! 存储刻意沿用看板自己的"无数据库"原则：`<repo_root>/revision_plan/comms/` 下全是
//! 纯文本，消息就是日志，日志要能被 grep、被 git diff、被人直接读：
//!
//! ```text
//! comms/
//!   identities.json          # 身份（席位）列表
//!   channels.json            # 频道 + 成员 + last_read_seq
//!   messages/<slug>.jsonl    # 每个频道一个追加写日志，一行一条消息
//!   acks.json                # 每个身份每个频道读到哪了
//! ```
//!
//! 设计稿 §8 写的是 SQLite。P0 不用它，理由（也写进 design 文档的 §13）：
//! 这个仓的全部论证前提是"仓即接口、文件即状态"，而消息天然是 append-only 日志；
//! 频道内 `seq` 由本进程内的单写者 Mutex 分配（看板后端是唯一写入者），
//! 语义等价于"事务内分配 seq"，却不引入 C 依赖、不破坏可 diff 性。
//!
//! P1 再叠一层：身份一旦领过租约（fencing > 0），写入必须带当前 fencing；
//! 过期/被抢占/释放后的旧持有者一律 409（`lease` 字样，CLI 映射 exit 20）。
//!
//! 三条 P0 就生效的硬约束（服务端拒绝，不靠 agent 自觉）：
//! - `card` 引用必须带 `rev`（`#64@r3`），引用 head 会静默过时；
//! - `kind=decide` 必须带一个带 rev 的 card 引用；
//! - `kind=report` 必须至少带一个 ref（commit / artifact），"我觉得写完了"不算报告。

use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use axum::extract::{Path as UrlPath, Query, State};
use axum::Json as AxJson;
use serde::{Deserialize, Serialize};
use serde_json::{Value as Json, json};

use crate::handlers::{AppError, AppState};

pub const VALID_IDENTITY_KINDS: [&str; 2] = ["human", "agent"];
pub const VALID_CHANNEL_KINDS: [&str; 2] = ["group", "dm"];
pub const VALID_MESSAGE_KINDS: [&str; 10] = [
    "say", "ask", "report", "claim", "propose", "object", "decide", "handoff", "presence",
    "digest",
];
pub const VALID_REF_TYPES: [&str; 5] = ["card", "commit", "path", "message", "artifact"];
pub const LOBBY: &str = "lobby";
const MAX_BODY: usize = 20_000;

// ---------- 记录 ----------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Lease {
    pub lease_id: String,
    pub runtime_id: String,
    pub fencing: i64,
    pub acquired_at: String,
    pub heartbeat_at: String,
    pub expires_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Identity {
    pub handle: String,
    pub display: String,
    pub kind: String,
    #[serde(default)]
    pub parent: Option<String>,
    #[serde(default)]
    pub signature_md: String,
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub prompt_path: Option<String>,
    #[serde(default)]
    pub prompt_sha: Option<String>,
    pub created_at: String,
    /// 最近一次签发过的 fencing。释放/过期后也不回退，旧租约永远失效。
    #[serde(default)]
    pub fencing: i64,
    #[serde(default)]
    pub lease: Option<Lease>,
    /// 归档时间。归档不是删除：历史消息里的作者仍然指得到，但不再出现在身份切换器里。
    #[serde(default)]
    pub archived_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Member {
    pub identity: String,
    #[serde(default = "role_member")]
    pub role: String,
    pub joined_at: String,
    #[serde(default)]
    pub last_read_seq: u64,
}

fn role_member() -> String {
    "member".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Channel {
    pub slug: String,
    pub kind: String,
    pub topic: String,
    pub created_by: String,
    pub created_at: String,
    #[serde(default)]
    pub archived_at: Option<String>,
    #[serde(default)]
    pub members: Vec<Member>,
    #[serde(default)]
    pub retention: Json,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MsgRef {
    #[serde(rename = "type")]
    pub ref_type: String,
    pub id: String,
    /// 卡片引用必须给修订号（`#64@r3` 的 3）。commit/path 天然不可变，可省。
    #[serde(default)]
    pub rev: Option<Json>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Message {
    pub id: String,
    pub channel: String,
    pub seq: u64,
    pub from: String,
    pub kind: String,
    pub body_md: String,
    #[serde(default)]
    pub refs: Vec<MsgRef>,
    #[serde(default)]
    pub reply_to: Option<String>,
    #[serde(default)]
    pub supersedes: Option<String>,
    #[serde(default)]
    pub prompt_sha: Option<String>,
    #[serde(default)]
    pub fencing: Option<i64>,
    /// 人类发言自动捕获的原话 id（H-xxxx）。agent 的消息为 None。
    #[serde(default)]
    pub utterance: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Deserialize)]
pub struct PostMessageReq {
    pub from: String,
    pub kind: String,
    pub body_md: String,
    #[serde(default)]
    pub refs: Vec<MsgRef>,
    #[serde(default)]
    pub reply_to: Option<String>,
    #[serde(default)]
    pub supersedes: Option<String>,
    #[serde(default)]
    pub prompt_sha: Option<String>,
    #[serde(default)]
    pub fencing: Option<i64>,
}

// ---------- 存储 ----------

pub struct CommsStore {
    root: PathBuf,
    /// 单写者闸门：seq 分配、成员变更、ack 都在这把锁里读-改-写。
    gate: Mutex<()>,
    /// 原话存储（同一个 comms 目录下的 utterances.jsonl）。见 src/utterances.rs。
    utterances: crate::utterances::UtteranceStore,
}

impl CommsStore {
    pub fn new(root: PathBuf) -> Self {
        Self {
            utterances: crate::utterances::UtteranceStore::new(root.clone()),
            root,
            gate: Mutex::new(()),
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn utterances(&self) -> &crate::utterances::UtteranceStore {
        &self.utterances
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, ()> {
        self.gate.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn identities_path(&self) -> PathBuf {
        self.root.join("identities.json")
    }
    fn channels_path(&self) -> PathBuf {
        self.root.join("channels.json")
    }
    fn acks_path(&self) -> PathBuf {
        self.root.join("acks.json")
    }
    fn messages_path(&self, slug: &str) -> PathBuf {
        self.root.join("messages").join(format!("{}.jsonl", slug))
    }

    fn ensure_dirs(&self) -> Result<(), AppError> {
        fs::create_dir_all(self.root.join("messages")).map_err(io_err)?;
        Ok(())
    }

    fn read_identities(&self) -> Result<Vec<Identity>, AppError> {
        read_json(&self.identities_path(), Vec::<Identity>::new())
    }

    fn write_identities(&self, v: &[Identity]) -> Result<(), AppError> {
        write_json(&self.identities_path(), v)
    }

    fn read_channels(&self) -> Result<Vec<Channel>, AppError> {
        read_json(&self.channels_path(), Vec::<Channel>::new())
    }

    fn write_channels(&self, v: &[Channel]) -> Result<(), AppError> {
        write_json(&self.channels_path(), v)
    }

    /// 读一个频道的全部消息。行尾被截断（进程在追加中途死掉）时只跳过坏行并计数，
    /// 不因为一行坏了就丢掉整个日志 —— 日志的第一美德是"能读回来多少算多少"。
    fn read_messages(&self, slug: &str) -> Result<(Vec<Message>, usize), AppError> {
        let path = self.messages_path(slug);
        let text = match fs::read_to_string(&path) {
            Ok(t) => t,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok((vec![], 0)),
            Err(e) => return Err(io_err(e)),
        };
        let mut out = Vec::new();
        let mut skipped = 0usize;
        for line in text.lines() {
            if line.trim().is_empty() {
                continue;
            }
            match serde_json::from_str::<Message>(line) {
                Ok(m) => out.push(m),
                Err(_) => skipped += 1,
            }
        }
        Ok((out, skipped))
    }

    fn append_message(&self, m: &Message) -> Result<(), AppError> {
        self.ensure_dirs()?;
        let path = self.messages_path(&m.channel);
        let line = serde_json::to_string(m).map_err(json_err)?;
        let mut f = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .map_err(io_err)?;
        writeln!(f, "{}", line).map_err(io_err)?;
        f.flush().map_err(io_err)?;
        Ok(())
    }

    fn read_acks(&self) -> Result<HashMap<String, HashMap<String, u64>>, AppError> {
        read_json(&self.acks_path(), HashMap::new())
    }

    fn write_acks(&self, v: &HashMap<String, HashMap<String, u64>>) -> Result<(), AppError> {
        write_json(&self.acks_path(), v)
    }

    // ---------- 身份 ----------

    pub fn create_identity(&self, body: &Json) -> Result<Identity, AppError> {
        let _g = self.lock();
        self.ensure_dirs()?;
        let handle = norm_handle(
            body.get("handle")
                .and_then(|v| v.as_str())
                .ok_or_else(|| AppError::new(422, "缺少 handle"))?,
        )?;
        let display = body
            .get("display")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&handle)
            .to_string();
        let kind = body
            .get("kind")
            .and_then(|v| v.as_str())
            .unwrap_or("agent")
            .to_string();
        validate("kind", &kind, &VALID_IDENTITY_KINDS)?;
        let parent = body
            .get("parent")
            .and_then(|v| v.as_str())
            .map(|s| norm_handle(s))
            .transpose()?;
        let signature_md = body
            .get("signature_md")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let capabilities = body
            .get("capabilities")
            .and_then(|v| v.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(|s| s.to_string()))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let (prompt_path, prompt_sha) = body
            .get("prompt")
            .map(|p| {
                (
                    p.get("path").and_then(|v| v.as_str()).map(|s| s.to_string()),
                    p.get("sha256")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string()),
                )
            })
            .unwrap_or((None, None));

        let mut all = self.read_identities()?;
        if all.iter().any(|i| i.handle == handle) {
            return Err(AppError::new(
                409,
                format!("身份 '{}' 已存在；一个身份同一时刻只该有一个持有者", handle),
            ));
        }
        if let Some(p) = &parent
            && !all.iter().any(|i| &i.handle == p)
        {
            return Err(AppError::new(422, format!("parent 身份 '{}' 不存在", p)));
        }
        let rec = Identity {
            handle: handle.clone(),
            display,
            kind,
            parent,
            signature_md,
            capabilities,
            prompt_path,
            prompt_sha,
            created_at: now(),
            fencing: 0,
            lease: None,
            archived_at: None,
        };
        all.push(rec.clone());
        self.write_identities(&all)?;
        Ok(rec)
    }

    pub fn list_identities(&self) -> Result<Vec<Identity>, AppError> {
        self.read_identities()
    }

    /// `POST /api/chat/identities/{h}/archive`：验收脚本跑完把自己造的身份收走。
    /// 归档不是删除——历史消息的作者仍指得到，租约先释放，之后该身份不能再发言。
    pub fn archive_identity(&self, handle: &str) -> Result<Identity, AppError> {
        let _g = self.lock();
        let handle = norm_handle(handle)?;
        let mut all = self.read_identities()?;
        let idx = all
            .iter()
            .position(|i| i.handle == handle)
            .ok_or_else(|| AppError::new(404, format!("身份 '{}' 未知", handle)))?;
        all[idx].lease = None;
        if all[idx].archived_at.is_none() {
            all[idx].archived_at = Some(now());
        }
        let rec = all[idx].clone();
        self.write_identities(&all)?;
        // 成员表也收干净：归档的身份不该继续出现在频道成员列表里（人一眼看到的就是那个列表）。
        let mut channels = self.read_channels()?;
        let mut touched = false;
        for c in channels.iter_mut() {
            let n = c.members.len();
            c.members.retain(|m| m.identity != rec.handle);
            touched |= c.members.len() != n;
        }
        if touched {
            self.write_channels(&channels)?;
        }
        Ok(rec)
    }

    pub fn patch_identity(&self, handle: &str, body: &Json) -> Result<Identity, AppError> {
        let _g = self.lock();
        let handle = norm_handle(handle)?;
        let mut all = self.read_identities()?;
        let idx = all
            .iter()
            .position(|i| i.handle == handle)
            .ok_or_else(|| AppError::new(404, format!("身份 '{}' 未知", handle)))?;
        let mut presence: Option<String> = None;
        if let Some(sig) = body.get("signature_md").and_then(|v| v.as_str()) {
            if all[idx].signature_md != sig {
                presence = Some(format!(
                    "签名更新：{} → {}",
                    clip(&all[idx].signature_md, 80),
                    clip(sig, 80)
                ));
            }
            all[idx].signature_md = sig.to_string();
        }
        if let Some(caps) = body.get("capabilities").and_then(|v| v.as_array()) {
            all[idx].capabilities = caps
                .iter()
                .filter_map(|x| x.as_str().map(|s| s.to_string()))
                .collect();
        }
        if let Some(p) = body.get("prompt") {
            if let Some(s) = p.get("path").and_then(|v| v.as_str()) {
                all[idx].prompt_path = Some(s.to_string());
            }
            if let Some(s) = p.get("sha256").and_then(|v| v.as_str()) {
                all[idx].prompt_sha = Some(s.to_string());
            }
        }
        let rec = all[idx].clone();
        let fencing = rec.lease.clone().filter(lease_is_active).map(|l| l.fencing);
        self.write_identities(&all)?;
        // 身份漂移要可见：签名变了就发一条 presence（设计稿 §3.2）。
        if let Some(text) = presence {
            let req = PostMessageReq {
                from: handle.clone(),
                kind: "presence".into(),
                body_md: text,
                refs: vec![],
                reply_to: None,
                supersedes: None,
                prompt_sha: None,
                fencing,
            };
            let _ = self.accept_locked(LOBBY, req);
        }
        Ok(rec)
    }

    // ---------- 席位租约（P1） ----------

    /// `POST /api/chat/identities/{h}/claim {runtime_id, ttl_s, force}`。
    ///
    /// 无活跃租约直接拿；同一 runtime 重试是幂等的；另一个 runtime 要抢占必须
    /// 显式 `force: true`，且 fencing 单调递增。旧持有者的 lease_id 立刻失效。
    pub fn claim_lease(&self, handle: &str, body: &Json) -> Result<Json, AppError> {
        let _g = self.lock();
        let handle = norm_handle(handle)?;
        let runtime_id = body
            .get("runtime_id")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| AppError::new(422, "缺少 runtime_id（谁在持有这个席位）"))?
            .to_string();
        let ttl = ttl_seconds(body)?;
        let force = body
            .get("force")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let mut all = self.read_identities()?;
        let idx = all
            .iter()
            .position(|i| i.handle == handle)
            .ok_or_else(|| AppError::new(404, format!("身份 '{}' 未知", handle)))?;
        if let Some(current) = all[idx].lease.clone().filter(lease_is_active) {
            if current.runtime_id == runtime_id {
                return Ok(json!({ "identity": all[idx], "lease": current, "reclaimed": true }));
            }
            if !force {
                return Err(AppError::new(
                    409,
                    format!(
                        "身份 '{}' 被 {} 持有（lease {}，到 {}）；要抢占请带 force=true",
                        handle, current.runtime_id, current.lease_id, current.expires_at
                    ),
                ));
            }
        }
        let fencing = all[idx].fencing + 1;
        let at = now();
        let lease = Lease {
            lease_id: format!("lease-{}-{}", handle, fencing),
            runtime_id,
            fencing,
            acquired_at: at.clone(),
            heartbeat_at: at,
            expires_at: iso_in(ttl),
        };
        all[idx].fencing = fencing;
        all[idx].lease = Some(lease.clone());
        self.write_identities(&all)?;
        Ok(json!({ "identity": all[idx], "lease": lease, "reclaimed": false }))
    }

    /// `POST .../heartbeat {lease_id, ttl_s}`。只续自己的租约；过期就 409。
    pub fn heartbeat(&self, handle: &str, body: &Json) -> Result<Json, AppError> {
        let _g = self.lock();
        let handle = norm_handle(handle)?;
        let lease_id = required_str(body, "lease_id")?;
        let ttl = ttl_seconds(body)?;
        let mut all = self.read_identities()?;
        let idx = all
            .iter()
            .position(|i| i.handle == handle)
            .ok_or_else(|| AppError::new(404, format!("身份 '{}' 未知", handle)))?;
        let current = all[idx]
            .lease
            .clone()
            .ok_or_else(|| AppError::new(409, format!("身份 '{}' 没有有效租约", handle)))?;
        if current.lease_id != lease_id {
            return Err(AppError::new(
                409,
                format!("lease_id 不是当前租约（当前 {}）", current.lease_id),
            ));
        }
        if !lease_is_active(&current) {
            return Err(AppError::new(
                409,
                format!("租约 {} 已过期；重新 claim 会拿到更大的 fencing", current.lease_id),
            ));
        }
        let mut next = current.clone();
        next.heartbeat_at = now();
        next.expires_at = iso_in(ttl);
        all[idx].lease = Some(next.clone());
        self.write_identities(&all)?;
        Ok(json!({ "identity": handle, "lease": next }))
    }

    /// `POST .../release {lease_id}`。释放后 fencing 不回退。
    pub fn release_lease(&self, handle: &str, body: &Json) -> Result<Json, AppError> {
        let _g = self.lock();
        let handle = norm_handle(handle)?;
        let lease_id = required_str(body, "lease_id")?;
        let mut all = self.read_identities()?;
        let idx = all
            .iter()
            .position(|i| i.handle == handle)
            .ok_or_else(|| AppError::new(404, format!("身份 '{}' 未知", handle)))?;
        if let Some(current) = &all[idx].lease {
            if current.lease_id != lease_id {
                return Err(AppError::new(
                    409,
                    format!("lease_id 不是当前租约（当前 {}）", current.lease_id),
                ));
            }
        }
        all[idx].lease = None;
        self.write_identities(&all)?;
        Ok(json!({ "identity": handle, "released": true, "fencing": all[idx].fencing }))
    }

    /// `GET /api/chat/identities/{h}/brief`：接管者先看什么。
    pub fn brief(&self, handle: &str) -> Result<Json, AppError> {
        let handle = norm_handle(handle)?;
        let all = self.read_identities()?;
        let identity = all
            .iter()
            .find(|i| i.handle == handle)
            .ok_or_else(|| AppError::new(404, format!("身份 '{}' 未知", handle)))?
            .clone();
        let lease = identity.lease.clone();
        let lease_valid = lease.as_ref().map(lease_is_active).unwrap_or(false);
        let channels = self.read_channels()?;
        let mut views = Vec::new();
        for c in channels {
            let Some(member) = c.members.iter().find(|m| m.identity == handle) else {
                continue;
            };
            let (msgs, _) = self.read_messages(&c.slug)?;
            let tail = msgs.iter().filter(|m| m.seq > member.last_read_seq).count();
            let last = msgs.last().map(|m| json!({
                "seq": m.seq, "from": m.from, "kind": m.kind,
                "body": clip(&m.body_md, 160), "at": m.created_at,
            }));
            views.push(json!({
                "slug": c.slug, "topic": c.topic, "unread": tail,
                "last": last, "last_read_seq": member.last_read_seq,
            }));
        }
        Ok(json!({
            "identity": identity,
            "lease": lease,
            "lease_valid": lease_valid,
            "channels": views,
        }))
    }

    /// 卡片写操作的租约检查（P2）：有租约的身份改卡也必须带当前 fencing。
    pub fn check_writer(&self, handle: &str, fencing: Option<i64>) -> Result<(), AppError> {
        let handle = norm_handle(handle)?;
        let ids = self.read_identities()?;
        let identity = ids
            .iter()
            .find(|i| i.handle == handle)
            .ok_or_else(|| AppError::new(404, format!("身份 '{}' 未知", handle)))?;
        if identity.fencing > 0 {
            let lease = identity
                .lease
                .as_ref()
                .ok_or_else(|| AppError::new(409, format!(" lease：身份 '{}' 没有有效租约", handle)))?;
            if !lease_is_active(lease) {
                return Err(AppError::new(409, format!(" lease {} 已过期", lease.lease_id)));
            }
            if fencing != Some(lease.fencing) {
                return Err(AppError::new(
                    409,
                    format!(" lease fencing 不匹配：当前 {}", lease.fencing),
                ));
            }
        }
        Ok(())
    }

    // ---------- 频道 ----------

    pub fn create_channel(&self, body: &Json) -> Result<Channel, AppError> {
        let _g = self.lock();
        self.ensure_dirs()?;
        let kind = body
            .get("kind")
            .and_then(|v| v.as_str())
            .unwrap_or("group")
            .to_string();
        validate("kind", &kind, &VALID_CHANNEL_KINDS)?;
        let members: Vec<String> = body
            .get("members")
            .and_then(|v| v.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        let topic = body
            .get("topic")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        if kind == "group" && topic.is_empty() {
            return Err(AppError::new(
                422,
                "group 频道必须有 topic：无主题的群会退化成第二个全局聊天室",
            ));
        }
        if kind == "dm" && members.len() != 2 {
            return Err(AppError::new(422, "dm 频道必须恰好有 2 个成员"));
        }
        let slug = match body.get("slug").and_then(|v| v.as_str()) {
            Some(s) => norm_slug(s)?,
            None if kind == "dm" => {
                let mut hs = members.clone();
                hs.sort();
                format!("dm-{}-{}", hs[0], hs[1])
            }
            None => {
                return Err(AppError::new(
                    422,
                    "缺少 slug（dm 可省略，按成员自动生成）",
                ));
            }
        };
        let created_by = body
            .get("created_by")
            .and_then(|v| v.as_str())
            .unwrap_or("system")
            .to_string();

        let mut channels = self.read_channels()?;
        let ids = self.read_identities()?;
        for m in &members {
            if !ids.iter().any(|i| &i.handle == m) {
                return Err(AppError::new(422, format!("成员身份 '{}' 未知", m)));
            }
        }
        if channels.iter().any(|c| c.slug == slug) {
            return Err(AppError::new(409, format!("频道 '{}' 已存在", slug)));
        }
        let rec = Channel {
            slug: slug.clone(),
            kind,
            topic,
            created_by,
            created_at: now(),
            archived_at: None,
            members: members
                .iter()
                .map(|m| Member {
                    identity: m.clone(),
                    role: role_member(),
                    joined_at: now(),
                    last_read_seq: 0,
                })
                .collect(),
            retention: json!({}),
        };
        channels.push(rec.clone());
        self.write_channels(&channels)?;
        Ok(rec)
    }

    pub fn list_channels(&self) -> Result<Vec<Channel>, AppError> {
        self.read_channels()
    }

    /// `POST /api/chat/channels/{slug}/archive`：验收频道跑完收走。
    /// 归档后仍可读历史（`list_messages` 不受影响），只是不能再发言、默认不出现在频道栏。
    pub fn archive_channel(&self, slug: &str) -> Result<Channel, AppError> {
        let _g = self.lock();
        let slug = norm_slug(slug)?;
        let mut channels = self.read_channels()?;
        let rec = {
            let c = find_channel(&mut channels, &slug)?;
            if c.archived_at.is_none() {
                c.archived_at = Some(now());
            }
            c.clone()
        };
        self.write_channels(&channels)?;
        Ok(rec)
    }

    pub fn join_channel(&self, slug: &str, handle: &str) -> Result<Channel, AppError> {
        let _g = self.lock();
        let slug = norm_slug(slug)?;
        let handle = norm_handle(handle)?;
        let ids = self.read_identities()?;
        if !ids.iter().any(|i| i.handle == handle) {
            return Err(AppError::new(404, format!("身份 '{}' 未知", handle)));
        }
        let mut channels = self.read_channels()?;
        let c = find_channel(&mut channels, &slug)?;
        if c.kind == "dm" && c.members.len() >= 2 {
            return Err(AppError::new(409, "私信人数已满（dm 恰好两人）"));
        }
        if !c.members.iter().any(|m| m.identity == handle) {
            c.members.push(Member {
                identity: handle,
                role: role_member(),
                joined_at: now(),
                last_read_seq: 0,
            });
        }
        let rec = c.clone();
        self.write_channels(&channels)?;
        Ok(rec)
    }

    // ---------- 消息 ----------

    pub fn post_message(&self, slug: &str, req: &Json) -> Result<Json, AppError> {
        let _g = self.lock();
        self.ensure_dirs()?;
        let req: PostMessageReq = serde_json::from_value(req.clone())
            .map_err(|e| AppError::new(422, format!("消息字段不合法：{}", e)))?;
        let msg = self.accept_locked(slug, req)?;
        Ok(json!({ "channel": msg.channel, "seq": msg.seq, "message": msg }))
    }

    /// 校验 + 落库。调用方必须持有 `gate`。
    fn accept_locked(&self, slug: &str, req: PostMessageReq) -> Result<Message, AppError> {
        let slug = norm_slug(slug)?;
        let from = norm_handle(&req.from)?;
        validate_message(&req.kind, &req.body_md, &req.refs)?;

        let ids = self.read_identities()?;
        let identity = ids.iter().find(|i| i.handle == from).ok_or_else(|| {
            AppError::new(
                404,
                format!("身份 '{}' 未知，先 POST /api/chat/identities 建身份", from),
            )
        })?;
        if identity.archived_at.is_some() {
            return Err(AppError::new(
                409,
                format!("身份 '{}' 已归档，不能再发言；要复用请换一个 handle", from),
            ));
        }
        // P1：身份一旦领过租约（fencing > 0），写入必须带当前 fencing。
        // 没有领过租约的身份保持 P0 兼容（fencing = 0）。
        if identity.fencing > 0 {
            let lease = identity.lease.as_ref().ok_or_else(|| {
                AppError::new(
                    409,
                    format!(" 身份 '{}' 没有有效 lease；先 claim 再写", from),
                )
            })?;
            if !lease_is_active(lease) {
                return Err(AppError::new(
                    409,
                    format!(
                        " lease {} 已过期（{}）；重新 claim 后再写",
                        lease.lease_id, lease.expires_at
                    ),
                ));
            }
            if req.fencing != Some(lease.fencing) {
                return Err(AppError::new(
                    409,
                    format!(
                        " lease fencing 不匹配：当前 {}，收到 {:?}；旧持有者不能继续写",
                        lease.fencing, req.fencing
                    ),
                ));
            }
        }

        let mut channels = self.read_channels()?;
        if !channels.iter().any(|c| c.slug == slug) {
            if slug == LOBBY {
                channels.push(Channel {
                    slug: LOBBY.to_string(),
                    kind: "group".into(),
                    topic: "项目在场：谁在、谁刚做了什么。聊天不 binding，决定要落卡。".into(),
                    created_by: "system".into(),
                    created_at: now(),
                    archived_at: None,
                    members: vec![],
                    retention: json!({}),
                });
            } else {
                return Err(AppError::new(
                    404,
                    format!("频道 '{}' 不存在，先 POST /api/chat/channels", slug),
                ));
            }
        }
        let joined_now = {
            let c = find_channel(&mut channels, &slug)?;
            if c.archived_at.is_some() {
                return Err(AppError::new(409, format!("频道 '{}' 已归档，只读", slug)));
            }
            if c.kind == "dm" && !c.members.iter().any(|m| m.identity == from) {
                return Err(AppError::new(403, "私信只对成员开放"));
            }
            // 群频道是开放的：发言即入群。公开频道不该要求"先填表再说话"。
            if !c.members.iter().any(|m| m.identity == from) {
                c.members.push(Member {
                    identity: from.clone(),
                    role: role_member(),
                    joined_at: now(),
                    last_read_seq: 0,
                });
                true
            } else {
                false
            }
        };

        // 人类的话入口即捕：消息正文随后会 trim 尾部空白，原话不能——
        // 那 1 个字节的差别足以让 sha256 对不上（#75）。捕获失败就不发这条消息：
        // 「未捕获视为未收到」是硬规则，不能因为捕获出错而悄悄放过一句话。
        let utterance = if identity.kind == "human" {
            Some(self.utterances.capture_str(&from, &slug, &req.body_md)?.id)
        } else {
            None
        };

        let (existing, _skipped) = self.read_messages(&slug)?;
        let seq = existing.iter().map(|m| m.seq).max().unwrap_or(0) + 1;
        let created_at = now();
        let msg = Message {
            id: new_id(&created_at),
            channel: slug.clone(),
            seq,
            from: from.clone(),
            kind: req.kind,
            body_md: req.body_md.trim_end().to_string(),
            refs: req.refs,
            reply_to: req.reply_to,
            supersedes: req.supersedes,
            prompt_sha: req.prompt_sha,
            fencing: req.fencing,
            utterance,
            created_at,
        };
        self.append_message(&msg)?;
        if joined_now {
            self.write_channels(&channels)?;
        }
        Ok(msg)
    }

    pub fn list_messages(
        &self,
        slug: &str,
        after: u64,
        limit: usize,
    ) -> Result<Json, AppError> {
        let slug = norm_slug(slug)?;
        let channels = self.read_channels()?;
        if !channels.iter().any(|c| c.slug == slug) && slug != LOBBY {
            return Err(AppError::new(404, format!("频道 '{}' 不存在", slug)));
        }
        let (all, skipped) = self.read_messages(&slug)?;
        let picked: Vec<&Message> = all
            .iter()
            .filter(|m| m.seq > after)
            .take(limit)
            .collect();
        let next_after = picked.last().map(|m| m.seq).unwrap_or(after);
        let has_more = all.iter().any(|m| m.seq > next_after);
        Ok(json!({
            "channel": slug,
            "messages": picked,
            "next_after": next_after,
            "has_more": has_more,
            "skipped_lines": skipped,
        }))
    }

    // ---------- 游标 inbox ----------

    /// `GET /api/chat/inbox?identity=X&cursor=C&limit=N`。
    ///
    /// 语义是 **at-least-once**：消息 id 稳定，客户端按 id 去重；`next_cursor`
    /// 不透明，客户端只保存回传，服务端换实现不破坏客户端。
    pub fn inbox(&self, q: &HashMap<String, String>) -> Result<Json, AppError> {
        let identity = q
            .get("identity")
            .ok_or_else(|| AppError::new(422, "缺少 identity"))?;
        let identity = norm_handle(identity)?;
        let ids = self.read_identities()?;
        if !ids.iter().any(|i| i.handle == identity) {
            return Err(AppError::new(
                404,
                format!("身份 '{}' 未知", identity),
            ));
        }
        let limit = q
            .get("limit")
            .and_then(|s| s.parse::<usize>().ok())
            .unwrap_or(50);
        if limit == 0 || limit > 200 {
            return Err(AppError::new(422, "limit must be within 1..200"));
        }
        let cursor = match q.get("cursor") {
            Some(c) if !c.trim().is_empty() => Some(parse_cursor(c).ok_or_else(|| {
                AppError::new(
                    400,
                    "cursor 不可解析：请把上次返回的 next_cursor 原样回传，不要自己构造",
                )
            })?),
            _ => None,
        };

        let channels = self.read_channels()?;
        let mut picked: Vec<Message> = Vec::new();
        for c in &channels {
            if !c.members.iter().any(|m| m.identity == identity) {
                continue;
            }
            let (all, _) = self.read_messages(&c.slug)?;
            for m in all {
                if let Some((ts, id)) = &cursor
                    && (&m.created_at, &m.id) <= (ts, id)
                {
                    continue;
                }
                picked.push(m);
            }
        }
        picked.sort_by(|a, b| (&a.created_at, &a.id).cmp(&(&b.created_at, &b.id)));
        let has_more = picked.len() > limit;
        picked.truncate(limit);
        // 没有新消息时把进来的游标原样还回去；一条都没有且没给游标时是 null。
        let next_cursor = picked
            .last()
            .map(|m| to_cursor(&m.created_at, &m.id))
            .or_else(|| cursor.as_ref().map(|(ts, id)| to_cursor(ts, id)));
        let acks = self.read_acks().ok();
        let read_marks = acks
            .as_ref()
            .and_then(|a| a.get(&identity).cloned())
            .unwrap_or_default();
        Ok(json!({
            "identity": identity,
            "messages": picked,
            "next_cursor": next_cursor,
            "has_more": has_more,
            "reads": read_marks,
        }))
    }

    pub fn ack(&self, body: &Json) -> Result<Json, AppError> {
        let _g = self.lock();
        let identity = norm_handle(
            body.get("identity")
                .and_then(|v| v.as_str())
                .ok_or_else(|| AppError::new(422, "缺少 identity"))?,
        )?;
        let slug = norm_slug(
            body.get("channel")
                .and_then(|v| v.as_str())
                .ok_or_else(|| AppError::new(422, "缺少 channel"))?,
        )?;
        let seq = body
            .get("seq")
            .and_then(|v| v.as_u64())
            .ok_or_else(|| AppError::new(422, "缺少 seq（整数）"))?;
        let ids = self.read_identities()?;
        if !ids.iter().any(|i| i.handle == identity) {
            return Err(AppError::new(404, format!("身份 '{}' 未知", identity)));
        }
        let mut channels = self.read_channels()?;
        let c = find_channel(&mut channels, &slug)?;
        let total = self.read_messages(&slug)?.0.iter().map(|m| m.seq).max().unwrap_or(0);
        if seq > total {
            return Err(AppError::new(
                422,
                format!("seq {} 超过频道末尾 {}，你没读到过这条消息", seq, total),
            ));
        }
        if let Some(m) = c.members.iter_mut().find(|m| m.identity == identity) {
            m.last_read_seq = m.last_read_seq.max(seq);
        }
        self.write_channels(&channels)?;
        let mut acks = self.read_acks()?;
        let e = acks.entry(identity.clone()).or_default();
        let v = e.get(&slug).copied().unwrap_or(0).max(seq);
        e.insert(slug.clone(), v);
        self.write_acks(&acks)?;
        Ok(json!({ "identity": identity, "channel": slug, "read": v }))
    }
}

// ---------- 校验 ----------

fn validate_message(kind: &str, body: &str, refs: &[MsgRef]) -> Result<(), AppError> {
    validate("kind", kind, &VALID_MESSAGE_KINDS)?;
    if body.trim().is_empty() {
        return Err(AppError::new(422, "body_md 不能为空"));
    }
    if body.chars().count() > MAX_BODY {
        return Err(AppError::new(
            422,
            format!("body_md 过长（上限 {} 字符）", MAX_BODY),
        ));
    }
    for r in refs {
        validate("ref.type", &r.ref_type, &VALID_REF_TYPES)?;
        if r.id.trim().is_empty() {
            return Err(AppError::new(422, "ref.id 不能为空"));
        }
        if r.ref_type == "card" && r.rev.is_none() {
            return Err(AppError::new(
                422,
                format!(
                    "card ref '{}' 缺 rev：卡片引用必须写 #{}@r3，引用 head 会在卡片修订后静默过时",
                    r.id, r.id
                ),
            ));
        }
    }
    if kind == "decide" && !refs.iter().any(|r| r.ref_type == "card" && r.rev.is_some()) {
        return Err(AppError::new(
            422,
            "kind=decide 必须带一个带 rev 的 card 引用（聊天不 binding，决定要落卡）",
        ));
    }
    if kind == "report" && refs.is_empty() {
        return Err(AppError::new(
            422,
            "kind=report 至少要带一个 ref（commit / artifact）；「我觉得写完了」不算报告",
        ));
    }
    Ok(())
}

fn norm_handle(s: &str) -> Result<String, AppError> {
    let h = s.trim().trim_start_matches('@').to_lowercase();
    if h.is_empty() || h.len() > 48 {
        return Err(AppError::new(422, format!("身份名 '{}' 长度不合法", s)));
    }
    if !h
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-')
    {
        return Err(AppError::new(
            422,
            format!("身份名 '{}' 只能用字母数字与 ._-", s),
        ));
    }
    Ok(h)
}

fn norm_slug(s: &str) -> Result<String, AppError> {
    let slug = s.trim().trim_start_matches('#').to_lowercase();
    if slug.is_empty() || slug.len() > 64 {
        return Err(AppError::new(422, format!("频道名 '{}' 长度不合法", s)));
    }
    if !slug
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-' || c == '/')
    {
        return Err(AppError::new(
            422,
            format!("频道名 '{}' 只能用字母数字与 ._-/", s),
        ));
    }
    Ok(slug)
}

fn find_channel<'a>(
    channels: &'a mut [Channel],
    slug: &str,
) -> Result<&'a mut Channel, AppError> {
    channels
        .iter_mut()
        .find(|c| c.slug == slug)
        .ok_or_else(|| AppError::new(404, format!("频道 '{}' 不存在", slug)))
}

fn validate(field: &str, value: &str, allowed: &[&str]) -> Result<(), AppError> {
    if allowed.contains(&value) {
        return Ok(());
    }
    let list: Vec<String> = allowed.iter().map(|s| format!("'{}'", s)).collect();
    Err(AppError::new(
        422,
        format!(
            "invalid {}: '{}'; allowed: [{}]",
            field,
            value,
            list.join(", ")
        ),
    ))
}

fn clip(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

// ---------- 时间 / id / 游标 ----------

fn now() -> String {
    // 固定 6 位微秒、UTC、定长：字符串序 == 时间序，grep 与 sort 都靠它。
    chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.6fZ").to_string()
}

fn iso_in(seconds: i64) -> String {
    (chrono::Utc::now() + chrono::Duration::seconds(seconds))
        .format("%Y-%m-%dT%H:%M:%S%.6fZ")
        .to_string()
}

fn lease_is_active(lease: &Lease) -> bool {
    chrono::DateTime::parse_from_rfc3339(&lease.expires_at)
        .map(|d| d.with_timezone(&chrono::Utc) > chrono::Utc::now())
        .unwrap_or(false)
}

fn ttl_seconds(body: &Json) -> Result<i64, AppError> {
    let ttl = body.get("ttl_s").and_then(|v| v.as_i64()).unwrap_or(300);
    if !(5..=86_400).contains(&ttl) {
        return Err(AppError::new(422, "ttl_s 必须在 5..86400 秒之间"));
    }
    Ok(ttl)
}

fn required_str(body: &Json, name: &str) -> Result<String, AppError> {
    body.get(name)
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .ok_or_else(|| AppError::new(422, format!("缺少 {}", name)))
}

fn new_id(created_at: &str) -> String {
    let micros = chrono::DateTime::parse_from_rfc3339(created_at)
        .map(|d| d.timestamp_micros() as u128)
        .unwrap_or(0);
    let tail = uuid::Uuid::new_v4().simple().to_string();
    format!("m{:032x}{}", micros, &tail[..8])
}

fn to_cursor(ts: &str, id: &str) -> String {
    to_hex(format!("v1|{}|{}", ts, id).as_bytes())
}

fn parse_cursor(s: &str) -> Option<(String, String)> {
    let raw = String::from_utf8(from_hex(s.trim())?).ok()?;
    let rest = raw.strip_prefix("v1|")?;
    let (ts, id) = rest.split_once('|')?;
    if ts.is_empty() || id.is_empty() {
        return None;
    }
    Some((ts.to_string(), id.to_string()))
}

fn to_hex(b: &[u8]) -> String {
    b.iter().map(|c| format!("{:02x}", c)).collect()
}

fn from_hex(s: &str) -> Option<Vec<u8>> {
    if s.len() % 2 != 0 {
        return None;
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).ok())
        .collect()
}

// ---------- 文件 ----------

fn read_json<T: for<'de> Deserialize<'de>>(path: &Path, default: T) -> Result<T, AppError> {
    match fs::read_to_string(path) {
        Ok(t) if t.trim().is_empty() => Ok(default),
        Ok(t) => serde_json::from_str(&t).map_err(json_err),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(default),
        Err(e) => Err(io_err(e)),
    }
}

fn write_json<T: Serialize + ?Sized>(path: &Path, v: &T) -> Result<(), AppError> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(io_err)?;
    }
    let text = serde_json::to_string_pretty(v).map_err(json_err)?;
    fs::write(path, text + "\n").map_err(io_err)
}

fn io_err(e: std::io::Error) -> AppError {
    AppError::new(500, format!("comms 存储失败：{}", e))
}

fn json_err(e: serde_json::Error) -> AppError {
    AppError::new(500, format!("comms 存储格式坏了：{}", e))
}

/// 读取时给 card ref 补 `rev_now`/`drift`。日志本身不重写（消息不可编辑）。
fn annotate_refs(st: &AppState, out: &mut Json) {
    let Some(msgs) = out.get_mut("messages").and_then(|v| v.as_array_mut()) else {
        return;
    };
    let mut current = std::collections::BTreeMap::new();
    for m in msgs.iter() {
        if let Some(refs) = m.get("refs").and_then(|r| r.as_array()) {
            for r in refs {
                if r.get("type").and_then(|v| v.as_str()) != Some("card") {
                    continue;
                }
                if let Some(id) = r.get("id").and_then(|v| v.as_str()).and_then(|s| s.parse::<i64>().ok()) {
                    current.entry(id).or_insert_with(|| st.revisions.current_rev(id));
                }
            }
        }
    }
    for m in msgs.iter_mut() {
        st.revisions.annotate_message(m, &current);
    }
}

// ---------- HTTP ----------

pub async fn create_identity(
    State(st): State<std::sync::Arc<AppState>>,
    AxJson(body): AxJson<Json>,
) -> Result<AxJson<Json>, AppError> {
    let rec = st.comms.create_identity(&body)?;
    Ok(AxJson(json!(rec)))
}

pub async fn list_identities(
    State(st): State<std::sync::Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Result<AxJson<Json>, AppError> {
    let include_archived = q.get("include_archived").map(|v| v == "1").unwrap_or(false);
    let mut out = st.comms.list_identities()?;
    if !include_archived {
        out.retain(|i| i.archived_at.is_none());
    }
    Ok(AxJson(json!(out)))
}

pub async fn patch_identity(
    State(st): State<std::sync::Arc<AppState>>,
    UrlPath(handle): UrlPath<String>,
    AxJson(body): AxJson<Json>,
) -> Result<AxJson<Json>, AppError> {
    let rec = st.comms.patch_identity(&handle, &body)?;
    Ok(AxJson(json!(rec)))
}

pub async fn claim_lease(
    State(st): State<std::sync::Arc<AppState>>,
    UrlPath(handle): UrlPath<String>,
    AxJson(body): AxJson<Json>,
) -> Result<AxJson<Json>, AppError> {
    Ok(AxJson(st.comms.claim_lease(&handle, &body)?))
}

pub async fn heartbeat(
    State(st): State<std::sync::Arc<AppState>>,
    UrlPath(handle): UrlPath<String>,
    AxJson(body): AxJson<Json>,
) -> Result<AxJson<Json>, AppError> {
    Ok(AxJson(st.comms.heartbeat(&handle, &body)?))
}

pub async fn release_lease(
    State(st): State<std::sync::Arc<AppState>>,
    UrlPath(handle): UrlPath<String>,
    AxJson(body): AxJson<Json>,
) -> Result<AxJson<Json>, AppError> {
    Ok(AxJson(st.comms.release_lease(&handle, &body)?))
}

pub async fn brief(
    State(st): State<std::sync::Arc<AppState>>,
    UrlPath(handle): UrlPath<String>,
) -> Result<AxJson<Json>, AppError> {
    Ok(AxJson(st.comms.brief(&handle)?))
}

pub async fn create_channel(
    State(st): State<std::sync::Arc<AppState>>,
    AxJson(body): AxJson<Json>,
) -> Result<AxJson<Json>, AppError> {
    let rec = st.comms.create_channel(&body)?;
    Ok(AxJson(json!(rec)))
}

pub async fn list_channels(
    State(st): State<std::sync::Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Result<AxJson<Json>, AppError> {
    let include_archived = q.get("include_archived").map(|v| v == "1").unwrap_or(false);
    let mut out = st.comms.list_channels()?;
    if !include_archived {
        out.retain(|c| c.archived_at.is_none());
    }
    Ok(AxJson(json!(out)))
}

pub async fn archive_channel(
    State(st): State<std::sync::Arc<AppState>>,
    UrlPath(slug): UrlPath<String>,
) -> Result<AxJson<Json>, AppError> {
    Ok(AxJson(json!(st.comms.archive_channel(&slug)?)))
}

pub async fn archive_identity(
    State(st): State<std::sync::Arc<AppState>>,
    UrlPath(handle): UrlPath<String>,
) -> Result<AxJson<Json>, AppError> {
    Ok(AxJson(json!(st.comms.archive_identity(&handle)?)))
}

pub async fn join_channel(
    State(st): State<std::sync::Arc<AppState>>,
    UrlPath(slug): UrlPath<String>,
    AxJson(body): AxJson<Json>,
) -> Result<AxJson<Json>, AppError> {
    let handle = body
        .get("identity")
        .and_then(|v| v.as_str())
        .ok_or_else(|| AppError::new(422, "缺少 identity"))?
        .to_string();
    Ok(AxJson(json!(st.comms.join_channel(&slug, &handle)?)))
}

pub async fn list_messages(
    State(st): State<std::sync::Arc<AppState>>,
    UrlPath(slug): UrlPath<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Result<AxJson<Json>, AppError> {
    let after = q
        .get("after")
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);
    let limit = q
        .get("limit")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(50);
    if limit == 0 || limit > 500 {
        return Err(AppError::new(422, "limit must be within 1..500"));
    }
    let mut out = st.comms.list_messages(&slug, after, limit)?;
    annotate_refs(&st, &mut out);
    Ok(AxJson(out))
}

pub async fn post_message(
    State(st): State<std::sync::Arc<AppState>>,
    UrlPath(slug): UrlPath<String>,
    AxJson(body): AxJson<Json>,
) -> Result<AxJson<Json>, AppError> {
    Ok(AxJson(st.comms.post_message(&slug, &body)?))
}

pub async fn inbox(
    State(st): State<std::sync::Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Result<AxJson<Json>, AppError> {
    let mut out = st.comms.inbox(&q)?;
    annotate_refs(&st, &mut out);
    Ok(AxJson(out))
}

pub async fn ack(
    State(st): State<std::sync::Arc<AppState>>,
    AxJson(body): AxJson<Json>,
) -> Result<AxJson<Json>, AppError> {
    Ok(AxJson(st.comms.ack(&body)?))
}

// ---------- 单测 ----------

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> (CommsStore, PathBuf) {
        let dir = std::env::temp_dir().join(format!("comms-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        (CommsStore::new(dir.clone()), dir)
    }

    fn ident(s: &CommsStore, h: &str) {
        s.create_identity(&json!({"handle": h, "kind": "agent", "signature_md": "写作"}))
            .unwrap();
    }

    /// 归档频道：不能再发言（409），但历史仍可读——归档是收场，不是删除。
    #[test]
    fn archived_channel_is_read_only_but_history_survives() {
        let (s, _dir) = store();
        ident(&s, "a");
        s.create_channel(&json!({"slug": "accept-1", "kind": "group",
                                 "topic": "验收临时频道", "members": ["a"]}))
            .unwrap();
        s.post_message("accept-1", &json!({"from": "a", "kind": "say", "body_md": "第一条"}))
            .unwrap();
        s.archive_channel("accept-1").unwrap();
        let err = s
            .post_message("accept-1", &json!({"from": "a", "kind": "say", "body_md": "归档后"}))
            .err()
            .expect("归档频道必须拒写");
        assert_eq!(err.status(), 409);
        let msgs = s.list_messages("accept-1", 0, 50).unwrap();
        assert_eq!(msgs["messages"].as_array().unwrap().len(), 1);
        // 幂等：重复归档不更新时间戳、也不报错
        let c = s.archive_channel("accept-1").unwrap();
        assert!(c.archived_at.is_some());
    }

    /// 归档身份：租约被释放，之后发言 409——验收造的身份不能再当协作者出现。
    #[test]
    fn archived_identity_cannot_post_and_drops_lease() {
        let (s, _dir) = store();
        ident(&s, "probe-a");
        post(&s, "probe-a", "say", "归档前还能说话");
        s.claim_lease("probe-a", &json!({"runtime_id": "r1", "ttl_s": 60}))
            .unwrap();
        let rec = s.archive_identity("probe-a").unwrap();
        assert!(rec.archived_at.is_some());
        assert!(rec.lease.is_none());
        // 成员表也要清干净：人不该在频道成员列表里再看到它
        let chs = s.list_channels().unwrap();
        assert!(chs.iter().all(|c| !c.members.iter().any(|m| m.identity == "probe-a")));
        let err = s
            .post_message(LOBBY, &json!({"from": "probe-a", "kind": "say", "body_md": "还在吗"}))
            .err()
            .expect("归档身份必须拒写");
        assert_eq!(err.status(), 409);
    }

    fn post(s: &CommsStore, from: &str, kind: &str, body: &str) -> Message {
        let req = json!({"from": from, "kind": kind, "body_md": body});
        let v = s.post_message(LOBBY, &req).unwrap();
        serde_json::from_value(v["message"].clone()).unwrap()
    }

    /// seq 单调：两身份交替发言，seq 必须是 1..n 无空洞；重启（新实例）后继续接上。
    #[test]
    fn seq_is_monotonic_and_survives_restart() {
        let (s, dir) = store();
        ident(&s, "writer");
        ident(&s, "reviewer");
        let mut seqs = vec![];
        for i in 0..3 {
            let from = if i % 2 == 0 { "writer" } else { "reviewer" };
            seqs.push(post(&s, from, "say", "第一条").seq);
        }
        assert_eq!(seqs, vec![1, 2, 3]);

        // 模拟 kill -9 后重启：同一个目录、新实例、新进程内无任何缓存。
        let s2 = CommsStore::new(dir.clone());
        assert_eq!(post(&s2, "writer", "say", "重启之后").seq, 4);
        let (all, skipped) = s2.read_messages(LOBBY).unwrap();
        assert_eq!(skipped, 0);
        assert_eq!(all.len(), 4);
        fs::remove_dir_all(&dir).ok();
    }

    /// 游标不透明：客户端只透传。自己拼一个坏游标必须 400，而不是被"尽力理解"。
    #[test]
    fn cursor_must_round_trip_verbatim() {
        let (s, dir) = store();
        ident(&s, "writer");
        ident(&s, "reviewer");
        for i in 0..4 {
            post(&s, if i % 2 == 0 { "writer" } else { "reviewer" }, "say", "hi");
        }
        let mut q = HashMap::new();
        q.insert("identity".to_string(), "reviewer".to_string());
        let page1 = s.inbox(&q).unwrap();
        let cursor = page1["next_cursor"].as_str().unwrap().to_string();
        assert_eq!(page1["messages"].as_array().unwrap().len(), 4);

        q.insert("cursor".to_string(), cursor.clone());
        let page2 = s.inbox(&q).unwrap();
        assert_eq!(page2["messages"].as_array().unwrap().len(), 0);

        // 新消息出现在下一段，且不重复旧消息
        post(&s, "writer", "say", "第五条");
        let page3 = s.inbox(&q).unwrap();
        assert_eq!(page3["messages"].as_array().unwrap().len(), 1);

        // 坏游标：400
        q.insert("cursor".to_string(), "not-a-cursor".to_string());
        let err = s.inbox(&q).unwrap_err();
        assert_eq!(err.status(), 400);
        fs::remove_dir_all(&dir).ok();
    }

    /// card 引用不带 rev 直接 422；decide 不带 card 也 422；report 不带 ref 也 422。
    #[test]
    fn message_schema_is_enforced_server_side() {
        let (s, dir) = store();
        ident(&s, "writer");
        let bad = json!({"from": "writer", "kind": "say", "body_md": "看这张卡",
                         "refs": [{"type": "card", "id": "64"}]});
        assert_eq!(s.post_message(LOBBY, &bad).unwrap_err().status(), 422);
        let ok = json!({"from": "writer", "kind": "say", "body_md": "看这张卡",
                        "refs": [{"type": "card", "id": "64", "rev": 3}]});
        assert!(s.post_message(LOBBY, &ok).is_ok());
        let decide = json!({"from": "writer", "kind": "decide", "body_md": "定 acmart"});
        assert_eq!(s.post_message(LOBBY, &decide).unwrap_err().status(), 422);
        let report = json!({"from": "writer", "kind": "report", "body_md": "我写完了"});
        assert_eq!(s.post_message(LOBBY, &report).unwrap_err().status(), 422);

        // 未知身份：404（CLI 用它判 exit 30）
        let ghost = json!({"from": "ghost", "kind": "say", "body_md": "hi"});
        assert_eq!(s.post_message(LOBBY, &ghost).unwrap_err().status(), 404);
        fs::remove_dir_all(&dir).ok();
    }

    /// DM 是成员恰好两人的频道；非成员发言 403；跨频道收件箱按时间合并。
    #[test]
    fn dm_is_a_two_member_channel() {
        let (s, dir) = store();
        ident(&s, "a");
        ident(&s, "b");
        let dm = s
            .create_channel(&json!({"kind": "dm", "members": ["b", "a"], "topic": "私信"}))
            .unwrap();
        assert_eq!(dm.slug, "dm-a-b");
        let req = json!({"from": "a", "kind": "say", "body_md": "私聊一句"});
        let v = s.post_message(&dm.slug, &req).unwrap();
        assert_eq!(v["seq"], 1);

        let mut q = HashMap::new();
        q.insert("identity".to_string(), "b".to_string());
        let ib = s.inbox(&q).unwrap();
        assert_eq!(ib["messages"].as_array().unwrap().len(), 1);
        let mut q2 = HashMap::new();
        q2.insert("identity".to_string(), "a".to_string());
        assert_eq!(s.inbox(&q2).unwrap()["messages"].as_array().unwrap().len(), 1);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn group_needs_topic() {
        let (s, dir) = store();
        ident(&s, "a");
        let err = s
            .create_channel(&json!({"slug": "paper", "topic": ""}))
            .unwrap_err();
        assert_eq!(err.status(), 422);
        fs::remove_dir_all(&dir).ok();
    }

    /// 租约是席位：没有 force 不能抢；force 抢走后旧 fencing 立刻被 409。
    #[test]
    fn lease_fencing_blocks_the_old_holder() {
        let (s, dir) = store();
        ident(&s, "writer");
        let a = s
            .claim_lease("writer", &json!({"runtime_id": "runA", "ttl_s": 60}))
            .unwrap();
        assert_eq!(a["lease"]["fencing"], 1);
        let send = |fencing: i64| {
            json!({"from": "writer", "kind": "say", "body_md": "写一节", "fencing": fencing})
        };
        assert!(s.post_message(LOBBY, &send(1)).is_ok());

        // 没有 force，另一个 runtime 抢不走。
        let err = s
            .claim_lease("writer", &json!({"runtime_id": "runB", "ttl_s": 60}))
            .unwrap_err();
        assert_eq!(err.status(), 409);

        // force 抢占：fencing 单调 +1，旧租约立即失效。
        let b = s
            .claim_lease("writer", &json!({"runtime_id": "runB", "ttl_s": 60, "force": true}))
            .unwrap();
        assert_eq!(b["lease"]["fencing"], 2);
        let stale = s.post_message(LOBBY, &send(1)).unwrap_err();
        assert_eq!(stale.status(), 409);
        assert!(s.post_message(LOBBY, &send(2)).is_ok());

        // 同一 runtime 重试是幂等的，不递增 fencing。
        let again = s
            .claim_lease("writer", &json!({"runtime_id": "runB", "ttl_s": 60}))
            .unwrap();
        assert_eq!(again["lease"]["fencing"], 2);
        assert_eq!(again["reclaimed"], true);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn expired_or_released_lease_cannot_write() {
        let (s, dir) = store();
        ident(&s, "writer");
        s.claim_lease("writer", &json!({"runtime_id": "runA", "ttl_s": 60}))
            .unwrap();

        // 把过期时间改成过去：写入 409，重新 claim 拿到更大 fencing。
        {
            let mut all = s.read_identities().unwrap();
            all[0].lease.as_mut().unwrap().expires_at = iso_in(-1);
            s.write_identities(&all).unwrap();
        }
        let send = json!({"from": "writer", "kind": "say", "body_md": "过期后", "fencing": 1});
        assert_eq!(s.post_message(LOBBY, &send).unwrap_err().status(), 409);
        let next = s
            .claim_lease("writer", &json!({"runtime_id": "runB", "ttl_s": 60}))
            .unwrap();
        assert_eq!(next["lease"]["fencing"], 2);

        // release 之后，旧 fencing 也不能再写；必须重新 claim。
        let lease_id = next["lease"]["lease_id"].as_str().unwrap().to_string();
        s.release_lease("writer", &json!({"lease_id": lease_id})).unwrap();
        let after = json!({"from": "writer", "kind": "say", "body_md": "释放后", "fencing": 2});
        assert_eq!(s.post_message(LOBBY, &after).unwrap_err().status(), 409);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn heartbeat_extends_only_the_owning_lease() {
        let (s, dir) = store();
        ident(&s, "writer");
        let lease = s
            .claim_lease("writer", &json!({"runtime_id": "runA", "ttl_s": 30}))
            .unwrap();
        let lease_id = lease["lease"]["lease_id"].as_str().unwrap().to_string();
        let before = lease["lease"]["expires_at"].as_str().unwrap().to_string();
        let hb = s
            .heartbeat("writer", &json!({"lease_id": lease_id, "ttl_s": 120}))
            .unwrap();
        assert!(hb["lease"]["expires_at"].as_str().unwrap() > before.as_str());

        let wrong = s
            .heartbeat("writer", &json!({"lease_id": "lease-writer-0", "ttl_s": 120}))
            .unwrap_err();
        assert_eq!(wrong.status(), 409);
        fs::remove_dir_all(&dir).ok();
    }
}
