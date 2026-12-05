//! HTTP 端点 —— 与 Python `app/main.py` 逐一对齐(路径/参数/响应/422 文案),
//! 前端不需要改一行代码;回滚时把端口切回 Python 版即可。
use std::collections::HashMap;
use std::sync::Arc;

use axum::Json as AxJson;
use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::sse::{Event, Sse};
use axum::response::{IntoResponse, Response};
use futures_util::stream::Stream;
use serde_json::{Value as Json, json};
use serde_yaml::{Mapping, Value as Yaml};

use crate::ai_fill;
use crate::api;
use crate::board;
use crate::focus::Focus;
use crate::model::{
    Card, DEFAULT_KIND, VALID_GTD, VALID_KIND, VALID_MODES, VALID_PRIORITY, VALID_SECTIONS,
    VALID_STATUS, now_iso,
};
use crate::store::Store;
use crate::timelines;

pub struct AppState {
    pub store: Arc<Store>,
    pub timelines: Arc<timelines::TimelineStore>,
    pub focus_path: std::path::PathBuf,
    pub ai_commit: Arc<crate::ai_commit::AiCommit>,
    /// 卡片检索(BM25 + 向量)。见 src/search.rs。
    pub search: Arc<crate::search::Engine>,
    /// Agent Channels 的日志存储。见 src/comms.rs。
    pub comms: Arc<crate::comms::CommsStore>,
    /// 卡片修订史与 freshness。见 src/revisions.rs。
    pub revisions: Arc<crate::revisions::RevisionStore>,
}

#[derive(Debug)]
pub struct AppError {
    status: StatusCode,
    msg: String,
}

impl AppError {
    pub fn new(status: u16, msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_REQUEST),
            msg: msg.into(),
        }
    }

    /// 状态码。单测与需要按码分支的调用方（如 comms 的游标校验）用。
    pub fn status(&self) -> StatusCode {
        self.status
    }

    pub fn message(&self) -> &str {
        &self.msg
    }
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        let mut resp = AxJson(json!({"detail": self.msg})).into_response();
        *resp.status_mut() = self.status;
        resp
    }
}

type R<T> = Result<T, AppError>;

fn with_status(status: StatusCode, body: Json) -> Response {
    let mut resp = AxJson(body).into_response();
    *resp.status_mut() = status;
    resp
}

fn invalid(field: &str, value: &str, allowed: &[&str]) -> AppError {
    let mut a = allowed.to_vec();
    a.sort_unstable();
    let list: Vec<String> = a.iter().map(|s| format!("'{}'", s)).collect();
    AppError::new(
        422,
        format!(
            "invalid {}: '{}'; allowed: [{}]",
            field,
            value,
            list.join(", ")
        ),
    )
}

fn validate(field: &str, value: &str, allowed: &[&str]) -> R<()> {
    if allowed.contains(&value) {
        Ok(())
    } else {
        Err(invalid(field, value, allowed))
    }
}

// ---------- 小工具 ----------

fn jstr(v: &Json) -> Option<&str> {
    v.as_str()
}

fn body_str(b: &Json, k: &str) -> Option<String> {
    b.get(k).and_then(|v| v.as_str()).map(|s| s.to_string())
}

fn body_bool(b: &Json, k: &str) -> Option<bool> {
    match b.get(k) {
        Some(Json::Bool(x)) => Some(*x),
        Some(Json::Number(n)) => Some(n.as_i64().unwrap_or(0) != 0),
        Some(Json::String(s)) => Some(matches!(
            s.to_lowercase().as_str(),
            "1" | "true" | "yes" | "on"
        )),
        _ => None,
    }
}

fn parse_assertions(b: &Json) -> R<Vec<crate::revisions::Assertion>> {
    let mut out = Vec::new();
    let Some(items) = b.get("validated_against").and_then(|v| v.as_array()) else {
        return Ok(out);
    };
    for item in items {
        let kind = item
            .get("type")
            .and_then(|v| v.as_str())
            .unwrap_or("path")
            .to_string();
        if kind != "path" && kind != "commit" {
            return Err(AppError::new(422, "validated_against.type 只能是 path/commit"));
        }
        let value = item
            .get("path")
            .or_else(|| item.get("id"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| AppError::new(422, "validated_against 缺少 path"))?
            .to_string();
        if kind == "path" {
            if value.starts_with('/') || value.split('/').any(|p| p == "..") {
                return Err(AppError::new(422, "validated_against.path 必须留在仓库内"));
            }
            let sha = item
                .get("sha256")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if sha.len() != 64 {
                return Err(AppError::new(422, "validated_against.sha256 必须是 64 位十六进制"));
            }
            out.push(crate::revisions::Assertion { kind, path: value, sha256: sha });
        } else {
            out.push(crate::revisions::Assertion { kind, path: value, sha256: String::new() });
        }
    }
    Ok(out)
}

fn body_i64(b: &Json, k: &str) -> Option<i64> {
    match b.get(k) {
        Some(Json::Number(n)) => n.as_i64(),
        Some(Json::String(s)) => s.parse().ok(),
        _ => None,
    }
}

fn validate_due(v: &str) -> R<()> {
    if chrono::NaiveDate::parse_from_str(v, "%Y-%m-%d").is_ok() {
        Ok(())
    } else {
        Err(AppError::new(422, "due must be an ISO date (YYYY-MM-DD)"))
    }
}

fn validate_due_at(v: &str) -> R<()> {
    if chrono::DateTime::parse_from_rfc3339(v).is_ok() {
        Ok(())
    } else if chrono::NaiveDateTime::parse_from_str(&v.replace(' ', "T"), "%Y-%m-%dT%H:%M:%S")
        .is_ok()
    {
        Err(AppError::new(422, "due_at must include a timezone offset"))
    } else {
        Err(AppError::new(422, "due_at must be an ISO datetime"))
    }
}

/// 给 AI 用的一行项目上下文:BOARD.md 的标题 + 副标。
/// 让模型知道自己在给哪篇论文建卡,又不把任何项目名写死进代码。
fn project_label(state: &AppState) -> String {
    let c = board::load(&state.store.cards_dir);
    if c.subtitle.is_empty() {
        c.title
    } else {
        format!("{}({})", c.title, c.subtitle)
    }
}

fn get_card(state: &AppState, id: i64) -> R<Arc<Card>> {
    let snap = state.store.snapshot();
    snap.cards
        .get(&id)
        .cloned()
        .ok_or_else(|| AppError::new(404, format!("issue {} not found", id)))
}

fn reload(state: &AppState, id: i64) -> R<Json> {
    let snap = state.store.snapshot();
    let card = snap
        .cards
        .get(&id)
        .ok_or_else(|| AppError::new(404, format!("issue {} not found", id)))?;
    Ok(api::card_to_api(card, &snap, &state.store.cards_dir))
}

fn validate_completion(card: &Card) -> R<()> {
    let mode = card.meta.get("mode").and_then(|v| v.as_str()).unwrap_or("");
    if mode == "experiment"
        && card
            .meta
            .get("verdict")
            .map(|v| v.is_null())
            .unwrap_or(true)
    {
        return Err(AppError::new(422, "实验卡要先填 verdict 才能标完成"));
    }
    if matches!(card.meta.get("requires_commit"), Some(Yaml::Bool(false))) {
        return Ok(());
    }
    if matches!(card.meta.get("commit_pending"), Some(Yaml::Bool(true))) {
        return Ok(());
    }
    let has_commits = card
        .meta
        .get("commits")
        .and_then(|v| v.as_sequence())
        .map(|s| !s.is_empty())
        .unwrap_or(false);
    if !has_commits {
        return Err(AppError::new(422, "这张卡还没有回链 commit,还不能标完成"));
    }
    Ok(())
}

fn save_card(state: &AppState, card: &mut Card) -> R<()> {
    card.meta
        .insert(Yaml::String("updated".into()), Yaml::String(now_iso()));
    state
        .store
        .write_card(card)
        .map_err(|e| AppError::new(500, format!("写卡失败: {}", e)))
}

fn set_status(state: &AppState, card: &mut Card, status: &str) -> R<()> {
    if status == "done" {
        validate_completion(card)?;
        card.meta
            .insert(Yaml::String("done".into()), Yaml::String(now_iso()));
    } else {
        card.meta.remove("done");
    }
    card.meta.insert(
        Yaml::String("status".into()),
        Yaml::String(status.to_string()),
    );
    let _ = state;
    Ok(())
}

fn would_cycle(state: &AppState, issue_id: i64, depends_on: i64) -> bool {
    let snap = state.store.snapshot();
    let mut stack = vec![depends_on];
    let mut seen = std::collections::HashSet::new();
    while let Some(cur) = stack.pop() {
        if cur == issue_id {
            return true;
        }
        if seen.contains(&cur) {
            continue;
        }
        seen.insert(cur);
        if let Some(c) = snap.cards.get(&cur) {
            if let Some(seq) = c.meta.get("depends_on").and_then(|v| v.as_sequence()) {
                for d in seq.iter().filter_map(|x| x.as_i64()) {
                    stack.push(d);
                }
            }
        }
    }
    false
}

// ---------- /api/issues ----------

pub async fn list_issues(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> R<Response> {
    let snap = state.store.snapshot();
    let etag = format!("\"{}\"", snap.fingerprint);
    if let Some(v) = headers.get(header::IF_NONE_MATCH) {
        if v.to_str().unwrap_or("").trim() == etag {
            let mut res = Response::new(Body::empty());
            *res.status_mut() = StatusCode::NOT_MODIFIED;
            res.headers_mut()
                .insert(header::ETAG, etag.parse().unwrap());
            return Ok(res);
        }
    }
    let apis = api::cards_to_api(&snap, &state.store.cards_dir);
    let mut out = api::filter_issues(apis, &q);
    // 可选瘦身: ?lean=1 去掉正文(889KB -> ~390KB),前端列表页用不到 body
    if api::flag(&q, "lean") {
        for a in out.iter_mut() {
            if let Some(o) = a.as_object_mut() {
                o.insert("body".into(), Json::String(String::new()));
            }
        }
    }
    let body = Body::from(serde_json::to_vec(&out).unwrap_or_default());
    let mut res = Response::new(body);
    res.headers_mut()
        .insert(header::CONTENT_TYPE, "application/json".parse().unwrap());
    res.headers_mut()
        .insert(header::ETAG, etag.parse().unwrap());
    Ok(res)
}

/// 把一段 markdown(可带 YAML frontmatter)并进建卡请求体。
///
/// 规则:frontmatter 里的字段作为**默认值**,请求体 `b` 里显式给的同名字段优先
/// (让"文件里写一半、API 调用补另一半"成立);markdown 的正文落到 `body`,
/// 若标题缺失则从正文第一个 `# 一级标题`(退而求其次:第一行非空文本)推断。
fn merge_markdown(b: &mut Json, md: &str) {
    let obj = match b.as_object_mut() {
        Some(o) => o,
        None => return,
    };
    // 1) 拆 frontmatter;拆不出就整段当正文
    let (fm, body) = match crate::model::split_frontmatter(md) {
        Some((fm, body)) => (Some(fm), body),
        None => (None, md.trim_matches('\n').to_string()),
    };
    // 2) frontmatter 字段作为默认值并入(不覆盖请求体已给的)
    if let Some(fm) = fm {
        if let Ok(Yaml::Mapping(m)) = serde_yaml::from_str::<Yaml>(&fm) {
            for (k, v) in m.iter() {
                if let Some(ks) = k.as_str() {
                    // id 不接受外部指定(由后端分配);其余缺省才补
                    if ks == "id" {
                        continue;
                    }
                    if !obj.contains_key(ks) {
                        obj.insert(ks.to_string(), api::yaml_to_json(v));
                    }
                }
            }
        }
    }
    // 3) 正文:请求体没显式给 body 才用 markdown 的正文
    if obj
        .get("body")
        .and_then(|v| v.as_str())
        .map(|s| s.is_empty())
        .unwrap_or(true)
    {
        obj.insert("body".into(), Json::String(body.clone()));
    }
    // 4) 标题推断:请求体与 frontmatter 都没有标题时,从正文抠
    let has_title = obj
        .get("title")
        .and_then(|v| v.as_str())
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);
    if !has_title {
        if let Some(t) = infer_title(&body) {
            obj.insert("title".into(), Json::String(t));
        }
    }
}

/// 从 markdown 正文推断标题:优先第一个 `# 一级标题`,否则第一行非空文本(截断)。
fn infer_title(body: &str) -> Option<String> {
    for line in body.lines() {
        let t = line.trim();
        if let Some(h) = t.strip_prefix("# ") {
            let h = h.trim();
            if !h.is_empty() {
                return Some(h.chars().take(120).collect());
            }
        }
    }
    for line in body.lines() {
        let t = line.trim().trim_start_matches('#').trim();
        if !t.is_empty() {
            return Some(t.chars().take(120).collect());
        }
    }
    None
}

/// 建卡后给出"建议补充的元信息"提示,供 CLI/前端提醒用户。缺这些不阻止建卡。
fn meta_warnings(b: &Json) -> Vec<String> {
    let mut w = Vec::new();
    let origin = body_str(b, "origin").unwrap_or_default();
    if origin.is_empty() || origin == "agent" {
        w.push("未指定 origin(来源),默认按 agent 处理;人工建卡建议标 human_direct / human_agent_dialog 等".into());
    }
    if body_str(b, "priority").is_none() {
        w.push("未指定 priority,默认 P1".into());
    }
    if body_str(b, "mode").is_none() {
        w.push("未指定 mode,默认 text_simple;实验卡请标 experiment(完成时需 verdict)".into());
    }
    if body_str(b, "group")
        .map(|g| g.trim().is_empty())
        .unwrap_or(true)
    {
        w.push("未指定 group,卡片落到默认目录 90_inbox".into());
    }
    if body_str(b, "source")
        .map(|s| s.trim().is_empty())
        .unwrap_or(true)
    {
        w.push("未指定 source(来源出处),建议补充便于回溯".into());
    }
    w
}

pub async fn create_issue(
    State(state): State<Arc<AppState>>,
    AxJson(mut b): AxJson<Json>,
) -> R<Response> {
    // 从 markdown 文件建卡:支持服务端文件路径 `path`,或直接内联 `markdown` 文本。
    // 两者都没有时,走原来的"逐字段 JSON 建卡"流程,行为完全不变。
    if let Some(p) = body_str(&b, "path") {
        let p = p.trim();
        if !p.is_empty() {
            let text = std::fs::read_to_string(p)
                .map_err(|e| AppError::new(422, format!("读不到 markdown 文件 {}: {}", p, e)))?;
            if body_str(&b, "source")
                .map(|s| s.trim().is_empty())
                .unwrap_or(true)
            {
                if let Some(o) = b.as_object_mut() {
                    o.insert("source".into(), Json::String(format!("markdown: {}", p)));
                }
            }
            merge_markdown(&mut b, &text);
        }
    } else if let Some(md) = body_str(&b, "markdown") {
        merge_markdown(&mut b, &md);
    }
    let warnings = meta_warnings(&b);
    let mode = body_str(&b, "mode").unwrap_or_else(|| "text_simple".into());
    let status = body_str(&b, "status").unwrap_or_else(|| "todo".into());
    let priority = body_str(&b, "priority").unwrap_or_else(|| "P1".into());
    let gtd = body_str(&b, "gtd").unwrap_or_else(|| "next".into());
    let kind = body_str(&b, "kind").unwrap_or_else(|| DEFAULT_KIND.to_string());
    let origin = body_str(&b, "origin").unwrap_or_else(|| "agent".into());
    let verdict = body_str(&b, "verdict");
    let section = body_str(&b, "section");
    validate("mode", &mode, &VALID_MODES)?;
    validate("status", &status, &VALID_STATUS)?;
    validate("priority", &priority, &VALID_PRIORITY)?;
    if let Some(v) = &verdict {
        validate(
            "verdict",
            v,
            &["positive", "negative_writable", "negative_unwritable"],
        )?;
    }
    if let Some(v) = &section {
        validate("section", v, &VALID_SECTIONS)?;
    }
    validate("gtd", &gtd, &VALID_GTD)?;
    validate("kind", &kind, &VALID_KIND)?;
    // origin 的可用取值也是项目策略: BOARD.md 里配 `origins:` 就等于本项目自己的词表
    let origins_cfg = board::load(&state.store.cards_dir).origins;
    let origins: Vec<&str> = origins_cfg.iter().map(String::as_str).collect();
    validate("origin", &origin, &origins)?;
    let due = body_str(&b, "due");
    let due_at = body_str(&b, "due_at");
    if let Some(v) = &due {
        validate_due(v)?;
    }
    if let Some(v) = &due_at {
        validate_due_at(v)?;
    }
    let milestone = body_str(&b, "milestone");
    if let Some(v) = &milestone {
        if v.trim().is_empty() {
            return Err(AppError::new(422, "milestone cannot be empty"));
        }
    }
    if status == "done" {
        return Err(AppError::new(
            422,
            "create the card first, link a commit, then set status=done",
        ));
    }
    let title = body_str(&b, "title").unwrap_or_default();
    let body_text = body_str(&b, "body").unwrap_or_default();
    let mut group = body_str(&b, "group");
    let parent = body_i64(&b, "parent");
    if let Some(p) = parent {
        let snap = state.store.snapshot();
        let pc = snap
            .cards
            .get(&p)
            .ok_or_else(|| AppError::new(404, format!("issue {} not found", p)))?;
        if group.is_none() {
            let rel = pc
                .path
                .strip_prefix(&state.store.cards_dir)
                .unwrap_or(&pc.path)
                .to_string_lossy()
                .to_string();
            group = rel
                .find('/')
                .map(|i| rel[..i].to_string())
                .filter(|s| !s.is_empty());
        }
    }
    let mut meta = Mapping::new();
    meta.insert(Yaml::String("title".into()), Yaml::String(title));
    meta.insert(Yaml::String("status".into()), Yaml::String(status));
    meta.insert(Yaml::String("priority".into()), Yaml::String(priority));
    meta.insert(Yaml::String("origin".into()), Yaml::String(origin));
    meta.insert(Yaml::String("mode".into()), Yaml::String(mode));
    if let Some(v) = section {
        meta.insert(Yaml::String("section".into()), Yaml::String(v));
    }
    meta.insert(Yaml::String("gtd".into()), Yaml::String(gtd));
    meta.insert(
        Yaml::String("order".into()),
        Yaml::Number(body_i64(&b, "order").unwrap_or(0).into()),
    );
    if let Some(v) = verdict {
        meta.insert(Yaml::String("verdict".into()), Yaml::String(v));
    }
    if let Some(v) = milestone {
        meta.insert(
            Yaml::String("milestone".into()),
            Yaml::String(v.trim().to_string()),
        );
    }
    if let Some(v) = due {
        meta.insert(Yaml::String("due".into()), Yaml::String(v));
    }
    if let Some(v) = due_at {
        meta.insert(Yaml::String("due_at".into()), Yaml::String(v));
    }
    if let Some(v) = parent {
        meta.insert(Yaml::String("parent".into()), Yaml::Number(v.into()));
    }
    meta.insert(
        Yaml::String("source".into()),
        Yaml::String(body_str(&b, "source").unwrap_or_default()),
    );
    // 建卡人: 前端登录了才传,游客是空串 —— 空串会被 dump_card 当成空值丢掉,
    // 所以游客建卡的文件跟以前一个字节都不差(见 model.rs 的 is_empty_value)。
    meta.insert(
        Yaml::String("creator".into()),
        Yaml::String(body_str(&b, "creator").unwrap_or_default()),
    );
    if kind != DEFAULT_KIND {
        meta.insert(Yaml::String("kind".into()), Yaml::String(kind));
    }
    let card = state
        .store
        .create_card(meta, &body_text, group.as_deref())
        .map_err(|e| AppError::new(500, format!("建卡失败: {}", e)))?;
    let author = body_str(&b, "creator")
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "board".into());
    let _ = state
        .revisions
        .record(card.id, &card.path, &author, &["create".to_string()], vec![]);
    let mut out = reload(&state, card.id)?;
    // 把"建议补充的元信息"附在响应里(不阻止建卡),供 CLI/前端提示用户。
    if !warnings.is_empty() {
        if let Some(o) = out.as_object_mut() {
            o.insert(
                "meta_warnings".into(),
                Json::Array(warnings.into_iter().map(Json::String).collect()),
            );
        }
    }
    Ok(with_status(StatusCode::CREATED, out))
}

pub async fn get_issue(State(state): State<Arc<AppState>>, Path(id): Path<i64>) -> R<AxJson<Json>> {
    Ok(AxJson(reload(&state, id)?))
}

pub async fn issue_revisions(
    State(state): State<Arc<AppState>>,
    Path(id): Path<i64>,
) -> R<AxJson<Json>> {
    // 卡被删了，修订史仍然可查：orphan 是合法状态，不是 404。
    let snap = state.store.snapshot();
    let card = snap.cards.get(&id).cloned();
    let mut out = state.revisions.context(id)?;
    if let Some(o) = out.as_object_mut() {
        match &card {
            Some(card) => {
                o.insert("status".into(), json!(crate::model::meta_str(&card.meta, "status", "")));
                o.insert("title".into(), json!(crate::model::meta_str(&card.meta, "title", "")));
            }
            None => {
                o.insert("status".into(), json!("missing"));
                o.insert("title".into(), json!(""));
            }
        }
    }
    Ok(AxJson(out))
}

pub async fn get_issue_raw(
    State(state): State<Arc<AppState>>,
    Path(id): Path<i64>,
) -> R<AxJson<Json>> {
    let card = get_card(&state, id)?;
    let raw = std::fs::read_to_string(&card.path)
        .map_err(|e| AppError::new(500, format!("读文件失败: {}", e)))?;
    let rel = card
        .path
        .strip_prefix(&state.store.cards_dir)
        .unwrap_or(&card.path)
        .to_string_lossy()
        .to_string();
    Ok(AxJson(json!({"id": id, "path": rel, "raw": raw})))
}

pub async fn patch_issue(
    State(state): State<Arc<AppState>>,
    Path(id): Path<i64>,
    AxJson(b): AxJson<Json>,
) -> R<AxJson<Json>> {
    let mut card = (*get_card(&state, id)?).clone();
    let mut changed = false;
    let origins_cfg = board::load(&state.store.cards_dir).origins;
    let allowed_origins: Vec<&str> = origins_cfg.iter().map(String::as_str).collect();

    // 「拒绝/取消」是人类的终态判决: 这类卡记录了"现实已变、别再按它干活"的信息。
    // agent 批处理(如 ai-commit、自动领卡)不该把它们悄悄拉回 todo/doing,否则新 agent
    // 会拿过时的卡当有效任务,正是本卡(#147)要防的事。
    // 规则: 当前是 rejected/cancelled,想改 status 成别的,必须显式带 force_revive=true
    //       (人类在前端"复活"时带这个标志;agent 默认不带,于是被 409 挡下)。
    let cur_status = crate::model::meta_str(&card.meta, "status", "todo");
    let is_terminal_reject = matches!(cur_status.as_str(), "rejected" | "cancelled");
    if is_terminal_reject {
        if let Some(new_status) = body_str(&b, "status") {
            if new_status != cur_status && !body_bool(&b, "force_revive").unwrap_or(false) {
                return Err(AppError::new(
                    409,
                    format!(
                        "#{} 当前是「{}」(人类终态判决)。拒绝/取消的卡不应被自动改回「{}」—— \
                         这会让新 agent 误用过时信息。确要复活请显式带 force_revive=true(前端「复活」按钮会带),\
                         并先确认拒绝原因是否仍成立。",
                        id, cur_status, new_status
                    ),
                ));
            }
        }
    }

    for (field, allowed) in [
        ("mode", &VALID_MODES[..]),
        ("status", &VALID_STATUS[..]),
        ("priority", &VALID_PRIORITY[..]),
        ("gtd", &VALID_GTD[..]),
        ("kind", &VALID_KIND[..]),
    ] {
        if let Some(v) = body_str(&b, field) {
            validate(field, &v, allowed)?;
            card.meta
                .insert(Yaml::String(field.to_string()), Yaml::String(v));
            changed = true;
        }
    }
    if let Some(v) = body_str(&b, "origin") {
        validate("origin", &v, &allowed_origins)?;
        card.meta
            .insert(Yaml::String("origin".into()), Yaml::String(v));
        changed = true;
    }
    if let Some(v) = body_str(&b, "title") {
        card.meta
            .insert(Yaml::String("title".into()), Yaml::String(v));
        changed = true;
    }
    if let Some(v) = body_str(&b, "body") {
        card.body = v;
        changed = true;
    }
    if let Some(v) = body_i64(&b, "order") {
        card.meta
            .insert(Yaml::String("order".into()), Yaml::Number(v.into()));
        changed = true;
    }
    if let Some(v) = body_str(&b, "verdict") {
        validate(
            "verdict",
            &v,
            &["positive", "negative_writable", "negative_unwritable"],
        )?;
        card.meta
            .insert(Yaml::String("verdict".into()), Yaml::String(v));
        changed = true;
    }
    if body_bool(&b, "clear_verdict").unwrap_or(false) {
        card.meta.remove("verdict");
        changed = true;
    }
    if let Some(v) = body_bool(&b, "requires_commit") {
        if v {
            card.meta.remove("requires_commit");
        } else {
            card.meta
                .insert(Yaml::String("requires_commit".into()), Yaml::Bool(false));
        }
        changed = true;
    }
    if body_bool(&b, "clear_requires_commit").unwrap_or(false) {
        card.meta.remove("requires_commit");
        changed = true;
    }
    if let Some(v) = body_bool(&b, "commit_pending") {
        if v {
            card.meta
                .insert(Yaml::String("commit_pending".into()), Yaml::Bool(true));
        } else {
            card.meta.remove("commit_pending");
        }
        changed = true;
    }
    if body_bool(&b, "clear_commit_pending").unwrap_or(false) {
        card.meta.remove("commit_pending");
        changed = true;
    }
    if let Some(v) = body_str(&b, "milestone") {
        if v.trim().is_empty() {
            return Err(AppError::new(422, "milestone cannot be empty"));
        }
        card.meta.insert(
            Yaml::String("milestone".into()),
            Yaml::String(v.trim().to_string()),
        );
        changed = true;
    }
    if body_bool(&b, "clear_milestone").unwrap_or(false) {
        card.meta.remove("milestone");
        changed = true;
    }
    if let Some(v) = body_str(&b, "due") {
        validate_due(&v)?;
        card.meta
            .insert(Yaml::String("due".into()), Yaml::String(v));
        changed = true;
    }
    if body_bool(&b, "clear_due").unwrap_or(false) {
        card.meta.remove("due");
        changed = true;
    }
    if let Some(v) = body_str(&b, "due_at") {
        validate_due_at(&v)?;
        card.meta
            .insert(Yaml::String("due_at".into()), Yaml::String(v));
        changed = true;
    }
    if body_bool(&b, "clear_due_at").unwrap_or(false) {
        card.meta.remove("due_at");
        changed = true;
    }
    if let Some(v) = body_str(&b, "section") {
        validate("section", &v, &VALID_SECTIONS)?;
        card.meta
            .insert(Yaml::String("section".into()), Yaml::String(v));
        changed = true;
    }
    if body_bool(&b, "clear_section").unwrap_or(false) {
        card.meta.remove("section");
        changed = true;
    }
    if let Some(v) = body_i64(&b, "parent") {
        if v == id {
            return Err(AppError::new(422, "issue cannot be its own parent"));
        }
        let _ = get_card(&state, v)?;
        card.meta
            .insert(Yaml::String("parent".into()), Yaml::Number(v.into()));
        changed = true;
    }
    if body_bool(&b, "clear_parent").unwrap_or(false) {
        card.meta.remove("parent");
        changed = true;
    }
    if let Some(v) = body_str(&b, "source") {
        card.meta
            .insert(Yaml::String("source".into()), Yaml::String(v));
        changed = true;
    }
    if !changed {
        return Err(AppError::new(422, "empty patch"));
    }
    let is_done = card
        .meta
        .get("status")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        == "done";
    if is_done
        && card.meta.get("mode").and_then(|v| v.as_str()).unwrap_or("") == "experiment"
        && card
            .meta
            .get("verdict")
            .map(|v| v.is_null())
            .unwrap_or(true)
    {
        return Err(AppError::new(
            422,
            "done experiment cards cannot clear verdict",
        ));
    }
    if let Some(v) = body_str(&b, "status") {
        set_status(&state, &mut card, &v)?;
    }
    let author = body_str(&b, "author").unwrap_or_else(|| "board".into());
    if let Some(h) = body_str(&b, "author") {
        // "board"/"system" 是看板自身的写者，不是可领租约的席位。
        if h != "board" && h != "system" {
            state.comms.check_writer(&h, body_i64(&b, "fencing"))?;
        }
    }
    let assertions = parse_assertions(&b)?;
    save_card(&state, &mut card)?;
    let fields: Vec<String> = b
        .as_object()
        .map(|o| o.keys().cloned().collect())
        .unwrap_or_default();
    state
        .revisions
        .record(id, &card.path, &author, &fields, assertions)
        .map_err(|e| AppError::new(500, format!("卡片已写入，但修订未记录：{}", e.message())))?;
    Ok(AxJson(reload(&state, id)?))
}

pub async fn toggle_issue(
    State(state): State<Arc<AppState>>,
    Path(id): Path<i64>,
    Query(q): Query<HashMap<String, String>>,
) -> R<AxJson<Json>> {
    let mut card = (*get_card(&state, id)?).clone();
    let going_done = card
        .meta
        .get("status")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        != "done";
    if going_done && api::flag(&q, "allow_no_commit") {
        card.meta
            .insert(Yaml::String("requires_commit".into()), Yaml::Bool(false));
    }
    if going_done && api::flag(&q, "defer_commit") {
        card.meta
            .insert(Yaml::String("commit_pending".into()), Yaml::Bool(true));
    }
    let new_status = if going_done { "done" } else { "todo" };
    set_status(&state, &mut card, new_status)?;
    save_card(&state, &mut card)?;
    state
        .revisions
        .record(id, &card.path, "board", &["status".to_string()], vec![])
        .map_err(|e| AppError::new(500, format!("状态已写入，但修订未记录：{}", e.message())))?;
    Ok(AxJson(reload(&state, id)?))
}

pub async fn delete_issue(
    State(state): State<Arc<AppState>>,
    Path(id): Path<i64>,
) -> R<StatusCode> {
    let snap = state.store.snapshot();
    if !snap.cards.contains_key(&id) {
        return Err(AppError::new(404, format!("issue {} not found", id)));
    }
    let mut doomed = std::collections::HashSet::new();
    doomed.insert(id);
    loop {
        let more: Vec<i64> = snap
            .cards
            .values()
            .filter(|c| {
                c.meta
                    .get("parent")
                    .and_then(|v| v.as_i64())
                    .map(|p| doomed.contains(&p))
                    .unwrap_or(false)
                    && !doomed.contains(&c.id)
            })
            .map(|c| c.id)
            .collect();
        if more.is_empty() {
            break;
        }
        for m in more {
            doomed.insert(m);
        }
    }
    for cid in &doomed {
        let card = snap.cards.get(cid).unwrap();
        state
            .store
            .archive_card(card)
            .map_err(|e| AppError::new(500, format!("存档失败: {}", e)))?;
    }
    for card in snap.cards.values() {
        if doomed.contains(&card.id) {
            continue;
        }
        let deps: Vec<i64> = card
            .meta
            .get("depends_on")
            .and_then(|v| v.as_sequence())
            .map(|s| s.iter().filter_map(|x| x.as_i64()).collect())
            .unwrap_or_default();
        let kept: Vec<i64> = deps
            .iter()
            .cloned()
            .filter(|d| !doomed.contains(d))
            .collect();
        if kept != deps {
            let mut c = (**card).clone();
            c.meta.insert(
                Yaml::String("depends_on".into()),
                Yaml::Sequence(kept.iter().map(|d| Yaml::Number((*d).into())).collect()),
            );
            save_card(&state, &mut c)?;
        }
    }
    Ok(StatusCode::NO_CONTENT)
}

// ---------- 依赖 ----------

pub async fn add_dependency(
    State(state): State<Arc<AppState>>,
    Path(id): Path<i64>,
    AxJson(b): AxJson<Json>,
) -> R<Response> {
    let dep = body_i64(&b, "depends_on_id")
        .ok_or_else(|| AppError::new(422, "depends_on_id is required"))?;
    let mut card = (*get_card(&state, id)?).clone();
    let _ = get_card(&state, dep)?;
    if id == dep {
        return Err(AppError::new(422, "issue cannot depend on itself"));
    }
    if would_cycle(&state, id, dep) {
        return Err(AppError::new(422, "dependency would create a cycle"));
    }
    let mut deps: Vec<i64> = card
        .meta
        .get("depends_on")
        .and_then(|v| v.as_sequence())
        .map(|s| s.iter().filter_map(|x| x.as_i64()).collect())
        .unwrap_or_default();
    if !deps.contains(&dep) {
        deps.push(dep);
        card.meta.insert(
            Yaml::String("depends_on".into()),
            Yaml::Sequence(deps.iter().map(|d| Yaml::Number((*d).into())).collect()),
        );
        save_card(&state, &mut card)?;
    }
    let out = reload(&state, id)?;
    Ok(with_status(StatusCode::CREATED, out))
}

pub async fn remove_dependency(
    State(state): State<Arc<AppState>>,
    Path((id, dep)): Path<(i64, i64)>,
) -> R<StatusCode> {
    let mut card = (*get_card(&state, id)?).clone();
    let deps: Vec<i64> = card
        .meta
        .get("depends_on")
        .and_then(|v| v.as_sequence())
        .map(|s| s.iter().filter_map(|x| x.as_i64()).collect())
        .unwrap_or_default();
    if deps.contains(&dep) {
        let kept: Vec<i64> = deps.into_iter().filter(|d| *d != dep).collect();
        card.meta.insert(
            Yaml::String("depends_on".into()),
            Yaml::Sequence(kept.iter().map(|d| Yaml::Number((*d).into())).collect()),
        );
        save_card(&state, &mut card)?;
    }
    Ok(StatusCode::NO_CONTENT)
}

// ---------- commits ----------

fn normalize_repo(repo: &str) -> R<String> {
    let v = repo.trim();
    if v.is_empty() || v == "./" {
        return Ok(".".to_string());
    }
    if v.starts_with('/') || v.split('/').any(|p| p == "..") {
        return Err(AppError::new(
            422,
            "repo must be '.' or a relative path inside the worktree",
        ));
    }
    Ok(v.trim_end_matches('/').to_string())
}

pub async fn link_commit(
    State(state): State<Arc<AppState>>,
    Path(id): Path<i64>,
    AxJson(b): AxJson<Json>,
) -> R<Response> {
    let sha = body_str(&b, "sha").ok_or_else(|| AppError::new(422, "sha is required"))?;
    let message = body_str(&b, "message").unwrap_or_default();
    let repo = normalize_repo(&body_str(&b, "repo").unwrap_or_else(|| ".".into()))?;
    let mut card = (*get_card(&state, id)?).clone();
    let mut commits: Vec<Yaml> = card
        .meta
        .get("commits")
        .and_then(|v| v.as_sequence())
        .cloned()
        .unwrap_or_default();
    let dup = commits.iter().any(|c| {
        c.get("sha").and_then(|v| v.as_str()) == Some(sha.as_str())
            && c.get("repo").and_then(|v| v.as_str()).unwrap_or(".") == repo.as_str()
    });
    if !dup {
        let mut entry = Mapping::new();
        entry.insert(Yaml::String("sha".into()), Yaml::String(sha));
        entry.insert(Yaml::String("message".into()), Yaml::String(message));
        entry.insert(Yaml::String("linked_at".into()), Yaml::String(now_iso()));
        if repo != "." {
            entry.insert(Yaml::String("repo".into()), Yaml::String(repo));
        }
        commits.push(Yaml::Mapping(entry));
        card.meta
            .insert(Yaml::String("commits".into()), Yaml::Sequence(commits));
        card.meta.remove("commit_pending");
        save_card(&state, &mut card)?;
    }
    let out = reload(&state, id)?;
    Ok(with_status(StatusCode::CREATED, out))
}

pub async fn unlink_commit(
    State(state): State<Arc<AppState>>,
    Path((id, sha)): Path<(i64, String)>,
    Query(q): Query<HashMap<String, String>>,
) -> R<StatusCode> {
    let mut card = (*get_card(&state, id)?).clone();
    let commits: Vec<Yaml> = card
        .meta
        .get("commits")
        .and_then(|v| v.as_sequence())
        .cloned()
        .unwrap_or_default();
    let kept: Vec<Yaml> = match q.get("repo") {
        None => commits
            .iter()
            .filter(|c| c.get("sha").and_then(|v| v.as_str()) != Some(sha.as_str()))
            .cloned()
            .collect(),
        Some(r) => {
            let repo = normalize_repo(r)?;
            commits
                .iter()
                .filter(|c| {
                    !(c.get("sha").and_then(|v| v.as_str()) == Some(sha.as_str())
                        && c.get("repo").and_then(|v| v.as_str()).unwrap_or(".") == repo.as_str())
                })
                .cloned()
                .collect()
        }
    };
    if kept.len() != commits.len() {
        let is_done = card
            .meta
            .get("status")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            == "done";
        if is_done
            && kept.is_empty()
            && !matches!(card.meta.get("requires_commit"), Some(Yaml::Bool(false)))
        {
            return Err(AppError::new(
                422,
                "done cards must keep at least one linked commit",
            ));
        }
        card.meta
            .insert(Yaml::String("commits".into()), Yaml::Sequence(kept));
        save_card(&state, &mut card)?;
    }
    Ok(StatusCode::NO_CONTENT)
}

// ---------- AI ----------

pub async fn enrich_issue(
    State(state): State<Arc<AppState>>,
    Path(id): Path<i64>,
    AxJson(b): AxJson<Json>,
) -> R<AxJson<Json>> {
    let scope = body_str(&b, "scope").unwrap_or_else(|| "all".into());
    let hint = body_str(&b, "hint").unwrap_or_default();
    if !["rewrite", "meta", "all"].contains(&scope.as_str()) {
        return Err(AppError::new(
            422,
            "scope must be one of: rewrite | meta | all",
        ));
    }
    let card = reload(&state, id)?;
    let project = project_label(&state);
    let raw = ai_fill::chat_once(ai_fill::prompts(&card, &scope, &hint, &project))
        .await
        .map_err(|e| AppError::new(503, e))?;
    let suggestion = ai_fill::extract_json(&raw)
        .and_then(|s| Ok(ai_fill::clean(&s, &ai_fill::current_fields(&card), &scope)))
        .map_err(|e| AppError::new(503, e))?;
    let cfg = ai_fill::config();
    Ok(AxJson(json!({
        "id": id,
        "suggestion": suggestion,
        "scope": scope,
        "model": cfg.model,
        "provider": if cfg.base.is_empty() { "unknown".to_string() } else { cfg.base },
    })))
}

pub async fn enrich_issue_stream(
    State(state): State<Arc<AppState>>,
    Path(id): Path<i64>,
    AxJson(b): AxJson<Json>,
) -> R<Sse<impl Stream<Item = Result<Event, std::convert::Infallible>>>> {
    let scope = body_str(&b, "scope").unwrap_or_else(|| "all".into());
    let hint = body_str(&b, "hint").unwrap_or_default();
    if !["rewrite", "meta", "all"].contains(&scope.as_str()) {
        return Err(AppError::new(
            422,
            "scope must be one of: rewrite | meta | all",
        ));
    }
    let card = reload(&state, id)?;
    let project = project_label(&state);
    let cfg = ai_fill::config();
    let model = cfg.model.clone();
    let provider = if cfg.base.is_empty() {
        "unknown".to_string()
    } else {
        cfg.base.clone()
    };
    let started = std::time::Instant::now();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<ai_fill::StreamEvent>();
    let field = ai_fill::current_fields(&card);
    let scope2 = scope.clone();
    let hint2 = hint.clone();
    tokio::spawn(async move {
        ai_fill::stream_chat(ai_fill::prompts(&card, &scope2, &hint2, &project), tx).await;
    });
    let stream = async_stream::stream! {
        yield Ok(Event::default().event("stage").data(
            serde_json::to_string(&json!({"stage":"start","model":model,"provider":provider,"scope":scope})).unwrap()));
        let mut first = true;
        while let Some(ev) = rx.recv().await {
            match ev {
                ai_fill::StreamEvent::Connected => {
                    yield Ok(Event::default().event("stage").data(
                        serde_json::to_string(&json!({"stage":"thinking"})).unwrap()));
                }
                ai_fill::StreamEvent::Delta(piece) => {
                    if first {
                        first = false;
                        yield Ok(Event::default().event("stage").data(
                            serde_json::to_string(&json!({"stage":"generating"})).unwrap()));
                    }
                    yield Ok(Event::default().event("delta").data(
                        serde_json::to_string(&json!({"text":piece})).unwrap()));
                }
                ai_fill::StreamEvent::Done(raw) => {
                    yield Ok(Event::default().event("stage").data(
                        serde_json::to_string(&json!({"stage":"parsing"})).unwrap()));
                    match ai_fill::extract_json(&raw) {
                        Ok(s) => {
                            let suggestion = ai_fill::clean(&s, &field, &scope);
                            let elapsed = started.elapsed().as_secs_f64();
                            yield Ok(Event::default().event("done").data(serde_json::to_string(&json!({
                                "id": id, "suggestion": suggestion, "scope": scope,
                                "model": model, "provider": provider,
                                "elapsed": (elapsed*10.0).round()/10.0,
                            })).unwrap()));
                        }
                        Err(e) => {
                            let elapsed = started.elapsed().as_secs_f64();
                            yield Ok(Event::default().event("error").data(serde_json::to_string(&json!({
                                "message": e, "elapsed": (elapsed*10.0).round()/10.0,
                            })).unwrap()));
                        }
                    }
                    break;
                }
                ai_fill::StreamEvent::Error(e) => {
                    let elapsed = started.elapsed().as_secs_f64();
                    yield Ok(Event::default().event("error").data(serde_json::to_string(&json!({
                        "message": e, "elapsed": (elapsed*10.0).round()/10.0,
                    })).unwrap()));
                    break;
                }
            }
        }
    };
    Ok(Sse::new(stream))
}

pub async fn start_ai_commit(
    State(state): State<Arc<AppState>>,
    Path(id): Path<i64>,
    AxJson(b): AxJson<Json>,
) -> R<Response> {
    let card = reload(&state, id)?;
    let hint = body_str(&b, "hint").unwrap_or_default();
    let also_finish = body_bool(&b, "also_finish").unwrap_or(false);
    let running = state.ai_commit.running();
    if running
        .iter()
        .any(|j| j.get("issue_id").and_then(|v| v.as_i64()) == Some(id))
    {
        return Err(AppError::new(
            409,
            format!("#{} 已经有一个 AI commit 在跑,别重复点", id),
        ));
    }
    let (ok, why) = state.ai_commit.agent_available();
    if !ok {
        return Err(AppError::new(503, format!("后台 agent 不可用: {}", why)));
    }
    let job_id = state
        .ai_commit
        .start(&card, &hint, also_finish)
        .map_err(|e| AppError::new(500, e))?;
    let mut st = state.ai_commit.status(&job_id, 8).unwrap_or(Json::Null);
    if let Some(o) = st.as_object_mut() {
        o.insert(
            "note".into(),
            Json::String("已在后台跑;人不阻塞,继续干活,稍后看结果".into()),
        );
    }
    Ok(with_status(StatusCode::ACCEPTED, st))
}

pub async fn ai_commit_status(
    State(state): State<Arc<AppState>>,
    Path(id): Path<i64>,
) -> R<AxJson<Json>> {
    let _ = get_card(&state, id)?;
    Ok(AxJson(json!({"job": state.ai_commit.status_of_issue(id)})))
}

pub async fn batch_ai_commit(
    State(state): State<Arc<AppState>>,
    AxJson(b): AxJson<Json>,
) -> R<Response> {
    let (ok, why) = state.ai_commit.agent_available();
    if !ok {
        return Err(AppError::new(503, format!("后台 agent 不可用: {}", why)));
    }
    let hint = body_str(&b, "hint").unwrap_or_default();
    let also_finish = body_bool(&b, "also_finish").unwrap_or(false);
    let limit = body_i64(&b, "limit").unwrap_or(10).max(0) as usize;
    let snap = state.store.snapshot();
    let apis = api::cards_to_api(&snap, &state.store.cards_dir);
    let mut q = HashMap::new();
    q.insert("commit_pending".to_string(), "1".to_string());
    let pending = api::filter_issues(apis, &q);
    if !state.ai_commit.running().is_empty() {
        return Err(AppError::new(
            409,
            "还有 AI commit 没跑完,等它跑完再攒下一批",
        ));
    }
    let mut started: Vec<Json> = Vec::new();
    for card in pending.iter().take(limit) {
        if started.len() >= 1 {
            break;
        }
        match state.ai_commit.start(card, &hint, also_finish) {
            Ok(job_id) => {
                if let Some(st) = state.ai_commit.status(&job_id, 8) {
                    started.push(st);
                }
            }
            Err(e) => {
                started.push(json!({"issue_id": card["id"], "status": "failed", "error": e}));
            }
        }
    }
    Ok(with_status(
        StatusCode::ACCEPTED,
        json!({
            "queued": started.iter().filter_map(|j| j.get("issue_id")).cloned().collect::<Vec<_>>(),
            "pending_total": pending.len(),
            "jobs": started,
            "note": "后台开始处理第一批;剩下的等这批跑完再来点一次",
        }),
    ))
}

pub async fn ai_commit_jobs(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> R<AxJson<Json>> {
    let only_running = api::flag(&q, "only_running");
    let jobs = if only_running {
        state.ai_commit.running()
    } else {
        state.ai_commit.recent(20)
    };
    let (ok, why) = state.ai_commit.agent_available();
    Ok(AxJson(json!({"jobs": jobs, "agent": [ok, why]})))
}

pub async fn ai_commit_job(
    State(state): State<Arc<AppState>>,
    Path(job_id): Path<String>,
) -> R<AxJson<Json>> {
    state
        .ai_commit
        .status(&job_id, 25)
        .map(AxJson)
        .ok_or_else(|| AppError::new(404, format!("job {} 不存在(后端重启过?)", job_id)))
}

// ---------- timelines ----------

pub async fn list_timelines(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> R<AxJson<Json>> {
    let all = state.timelines.scan();
    let mut out: Vec<Json> = all
        .values()
        .map(|t| timelines::timeline_to_api(t, &state.timelines.dir))
        .collect();
    if let Some(s) = q.get("status") {
        out.retain(|a| jstr(&a["status"]).unwrap_or("") == s.as_str());
    }
    out.sort_by_key(|a| {
        (
            jstr(&a["status"]).unwrap_or("") != "active",
            a["id"].as_i64().unwrap_or(0),
        )
    });
    Ok(AxJson(Json::Array(out)))
}

pub async fn create_timeline(
    State(state): State<Arc<AppState>>,
    AxJson(b): AxJson<Json>,
) -> R<Response> {
    let name = body_str(&b, "name").unwrap_or_default().trim().to_string();
    if name.is_empty() {
        return Err(AppError::new(422, "name cannot be empty"));
    }
    let status = body_str(&b, "status").unwrap_or_else(|| "active".into());
    if !timelines::VALID_STATUS.contains(&status.as_str()) {
        return Err(invalid("status", &status, &timelines::VALID_STATUS));
    }
    let all = state.timelines.scan();
    if all
        .values()
        .any(|t| t.meta.get("name").and_then(|v| v.as_str()) == Some(name.as_str()))
    {
        return Err(AppError::new(
            422,
            format!("timeline name already exists: '{}'", name),
        ));
    }
    let mut meta = Mapping::new();
    meta.insert(Yaml::String("name".into()), Yaml::String(name));
    meta.insert(
        Yaml::String("venue".into()),
        Yaml::String(body_str(&b, "venue").unwrap_or_default().trim().to_string()),
    );
    meta.insert(
        Yaml::String("goal".into()),
        Yaml::String(body_str(&b, "goal").unwrap_or_default().trim().to_string()),
    );
    meta.insert(Yaml::String("status".into()), Yaml::String(status));
    meta.insert(
        Yaml::String("source".into()),
        Yaml::String(
            body_str(&b, "source")
                .unwrap_or_default()
                .trim()
                .to_string(),
        ),
    );
    meta.insert(
        Yaml::String("dates".into()),
        Yaml::Sequence(validate_dates(&b)?),
    );
    let body_text = body_str(&b, "body").unwrap_or_default();
    let t = state
        .timelines
        .create(meta, &body_text)
        .map_err(|e| AppError::new(500, format!("写时间线失败: {}", e)))?;
    let out = timelines::timeline_to_api(&t, &state.timelines.dir);
    Ok(with_status(StatusCode::CREATED, out))
}

fn validate_dates(b: &Json) -> R<Vec<Yaml>> {
    let mut entries: Vec<Yaml> = Vec::new();
    let empty: Vec<Json> = Vec::new();
    let arr = b.get("dates").and_then(|v| v.as_array()).unwrap_or(&empty);
    for (i, d) in arr.iter().enumerate() {
        let label = d
            .get("label")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if label.is_empty() {
            return Err(AppError::new(
                422,
                format!("dates[{}].label cannot be empty", i + 1),
            ));
        }
        let date = d
            .get("date")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if chrono::DateTime::parse_from_rfc3339(&date).is_err() {
            return Err(AppError::new(
                422,
                format!("dates[{}].date must be an ISO datetime", i + 1),
            ));
        }
        if !date.contains('+') && !date.ends_with('Z') && !date.contains("-0") {
            // 允许 ±HH:MM / Z;没有时区就报错(与 Python 一致)
            if chrono::NaiveDateTime::parse_from_str(&date.replace(' ', "T"), "%Y-%m-%dT%H:%M:%S")
                .is_ok()
                || chrono::NaiveDateTime::parse_from_str(&date.replace(' ', "T"), "%Y-%m-%dT%H:%M")
                    .is_ok()
            {
                return Err(AppError::new(
                    422,
                    format!("dates[{}].date must include a timezone offset", i + 1),
                ));
            }
            return Err(AppError::new(
                422,
                format!("dates[{}].date must be an ISO datetime", i + 1),
            ));
        }
        let mut m = Mapping::new();
        m.insert(Yaml::String("date".into()), Yaml::String(date.clone()));
        m.insert(Yaml::String("label".into()), Yaml::String(label));
        m.insert(
            Yaml::String("goal".into()),
            Yaml::String(
                d.get("goal")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string(),
            ),
        );
        let ms: Vec<Yaml> = d
            .get("milestones")
            .and_then(|v| v.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str())
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty())
                    .map(|s| Yaml::String(s.to_string()))
                    .collect()
            })
            .unwrap_or_default();
        m.insert(Yaml::String("milestones".into()), Yaml::Sequence(ms));
        entries.push(Yaml::Mapping(m));
    }
    entries.sort_by(|a, b| {
        let sa = a.get("date").and_then(|v| v.as_str()).unwrap_or("");
        let sb = b.get("date").and_then(|v| v.as_str()).unwrap_or("");
        sa.cmp(sb)
    });
    let mut out = Vec::new();
    for (i, e) in entries.into_iter().enumerate() {
        let mut m = e.as_mapping().cloned().unwrap_or_default();
        m.insert(
            Yaml::String("id".into()),
            Yaml::Number((i as i64 + 1).into()),
        );
        out.push(Yaml::Mapping(m));
    }
    Ok(out)
}

pub async fn get_timeline(
    State(state): State<Arc<AppState>>,
    Path(id): Path<i64>,
) -> R<AxJson<Json>> {
    let all = state.timelines.scan();
    let t = all
        .get(&id)
        .ok_or_else(|| AppError::new(404, format!("timeline {} not found", id)))?;
    Ok(AxJson(timelines::timeline_to_api(t, &state.timelines.dir)))
}

pub async fn patch_timeline(
    State(state): State<Arc<AppState>>,
    Path(id): Path<i64>,
    AxJson(b): AxJson<Json>,
) -> R<AxJson<Json>> {
    let all = state.timelines.scan();
    let t = all
        .get(&id)
        .ok_or_else(|| AppError::new(404, format!("timeline {} not found", id)))?
        .clone();
    let mut t = t;
    let mut changed = false;
    if let Some(name) = body_str(&b, "name") {
        let name = name.trim().to_string();
        if name.is_empty() {
            return Err(AppError::new(422, "name cannot be empty"));
        }
        if all.values().any(|x| {
            x.id != id && x.meta.get("name").and_then(|v| v.as_str()) == Some(name.as_str())
        }) {
            return Err(AppError::new(
                422,
                format!("timeline name already exists: '{}'", name),
            ));
        }
        t.meta
            .insert(Yaml::String("name".into()), Yaml::String(name));
        changed = true;
    }
    if let Some(v) = body_str(&b, "venue") {
        t.meta.insert(
            Yaml::String("venue".into()),
            Yaml::String(v.trim().to_string()),
        );
        changed = true;
    }
    if let Some(v) = body_str(&b, "goal") {
        t.meta.insert(
            Yaml::String("goal".into()),
            Yaml::String(v.trim().to_string()),
        );
        changed = true;
    }
    if let Some(v) = body_str(&b, "status") {
        if !timelines::VALID_STATUS.contains(&v.as_str()) {
            return Err(invalid("status", &v, &timelines::VALID_STATUS));
        }
        t.meta
            .insert(Yaml::String("status".into()), Yaml::String(v));
        changed = true;
    }
    if let Some(v) = body_str(&b, "source") {
        t.meta.insert(
            Yaml::String("source".into()),
            Yaml::String(v.trim().to_string()),
        );
        changed = true;
    }
    if b.get("dates").is_some() {
        t.meta.insert(
            Yaml::String("dates".into()),
            Yaml::Sequence(validate_dates(&b)?),
        );
        changed = true;
    }
    if let Some(v) = body_str(&b, "body") {
        t.body = v;
        changed = true;
    }
    if !changed {
        return Err(AppError::new(422, "empty patch"));
    }
    t.meta
        .insert(Yaml::String("updated".into()), Yaml::String(now_iso()));
    state
        .timelines
        .write(&t)
        .map_err(|e| AppError::new(500, format!("写时间线失败: {}", e)))?;
    let all2 = state.timelines.scan();
    let t2 = all2.get(&id).unwrap();
    Ok(AxJson(timelines::timeline_to_api(t2, &state.timelines.dir)))
}

pub async fn delete_timeline(
    State(state): State<Arc<AppState>>,
    Path(id): Path<i64>,
) -> R<StatusCode> {
    let all = state.timelines.scan();
    let t = all
        .get(&id)
        .ok_or_else(|| AppError::new(404, format!("timeline {} not found", id)))?;
    state
        .timelines
        .archive(t)
        .map_err(|e| AppError::new(500, format!("归档失败: {}", e)))?;
    Ok(StatusCode::NO_CONTENT)
}

// ---------- next / groups / stats ----------

pub async fn next_issues(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> R<AxJson<Json>> {
    let limit = q
        .get("limit")
        .and_then(|s| s.parse().ok())
        .unwrap_or(10usize);
    if limit < 1 || limit > 100 {
        return Err(AppError::new(422, "limit must be within 1..100"));
    }
    let wip_limit = q
        .get("wip_limit")
        .and_then(|s| s.parse().ok())
        .unwrap_or(2i64);
    if wip_limit < 1 || wip_limit > 20 {
        return Err(AppError::new(422, "wip_limit must be within 1..20"));
    }
    // 默认就把 dev 卡推出来:定时任务的第一条指令是「curl /api/next 看可领卡片」,
    // 默认视图若只出 paper,队列会长期显示 0 张而实际有几十张在等(卡 #100)。
    let include_dev = api::flag_default(&q, "include_dev", true);
    let snap = state.store.snapshot();
    // 同优先级同截止时按什么顺序推 —— BOARD.md 的 origin_priority(没配就用默认顺序)
    let prio = board::load(&state.store.cards_dir).origin_priority;
    Ok(AxJson(api::compute_next(
        &snap,
        &state.store.cards_dir,
        limit,
        wip_limit,
        include_dev,
        &prio,
    )))
}

pub async fn groups(State(state): State<Arc<AppState>>) -> R<AxJson<Json>> {
    let snap = state.store.snapshot();
    let apis = api::cards_to_api(&snap, &state.store.cards_dir);
    Ok(AxJson(Json::Array(
        api::groups_of(&apis)
            .into_iter()
            .map(Json::String)
            .collect(),
    )))
}

pub async fn stats(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> R<AxJson<Json>> {
    if let Some(k) = q.get("kind") {
        validate("kind", k, &VALID_KIND)?;
    }
    let snap = state.store.snapshot();
    let all = api::cards_to_api(&snap, &state.store.cards_dir);
    let scoped: Vec<Json> = match q.get("kind") {
        Some(k) => all
            .iter()
            .filter(|a| jstr(&a["kind"]).unwrap_or("") == k.as_str())
            .cloned()
            .collect(),
        // 知识文档(kind=doc)不是任务: 默认任务统计口径不含 doc,显式传 kind=doc 时才单独统计
        None => all
            .iter()
            .filter(|a| jstr(&a["kind"]).unwrap_or("") != "doc")
            .cloned()
            .collect(),
    };
    let mut out = api::compute_stats(&scoped, &all);
    if let Some(o) = out.as_object_mut() {
        o.insert(
            "cards_dir".into(),
            Json::String(state.store.cards_dir.to_string_lossy().to_string()),
        );
        // 扫描时被跳过的卡(YAML 坏了 / id 撞车)—— 静默丢掉一张卡很危险,报出来
        o.insert(
            "broken_cards".into(),
            Json::Array(
                snap.problems
                    .iter()
                    .map(|p| json!({ "path": p.path, "reason": p.reason, "fatal": p.fatal }))
                    .collect(),
            ),
        );
        // id 冲突明细: id -> [{rel, title, created, kept}, ...]。前端据此同屏展示所有撞号卡,
        // 并提供「自动修复」(把除保留外的重编号)。只有真撞号才非空。
        let mut conflicts: Vec<Json> = snap
            .conflicts
            .iter()
            .map(|(id, files)| {
                json!({
                    "id": id,
                    "files": files.iter().map(|f| json!({
                        "rel": f.rel,
                        "title": f.title,
                        "created": f.created,
                        "kept": f.kept,
                    })).collect::<Vec<_>>(),
                })
            })
            .collect();
        conflicts.sort_by_key(|c| c["id"].as_i64().unwrap_or(0));
        o.insert("id_conflicts".into(), Json::Array(conflicts));
    }
    Ok(AxJson(out))
}

/// GET /api/board —— 看板自己的配置与说明,来自 `<cards_dir>/../BOARD.md`。
/// 前端的抬头、副标、外部论文关键词都从这里拿,代码里不再写死某个项目的名字。
pub async fn board(State(state): State<Arc<AppState>>) -> R<AxJson<Json>> {
    Ok(AxJson(board::to_json(&board::load(&state.store.cards_dir))))
}

/// GET /api/ai-config —— 读当前 AI 配置(给前端设置界面回显)。
///
/// 不回传完整 key(脱敏成 `sk-***末4位`),只告诉前端"配了没、配的什么模型/地址、来源"。
pub async fn get_ai_config() -> R<AxJson<Json>> {
    let cfg = ai_fill::config();
    let masked = if cfg.key.is_empty() {
        String::new()
    } else if cfg.key.len() <= 8 {
        "***".to_string()
    } else {
        format!("{}***{}", &cfg.key[..3], &cfg.key[cfg.key.len() - 4..])
    };
    // 统一配置与旧 Board 文件任一存在，都算"文件配的"。
    let shared_exists = ai_fill::shared_config_path().exists();
    let file_exists = shared_exists || ai_fill::config_file_path().exists();
    let (_, _, _, _, magpie_url, _) = ai_fill::shared_public_values();
    Ok(AxJson(json!({
        "base_url": cfg.base,
        "model": cfg.model,
        "key_masked": masked,
        "key_set": !cfg.key.is_empty(),
        "from_file": file_exists,
        "from_shared": shared_exists,
        "config_path": ai_fill::shared_config_path().display().to_string(),
        "legacy_config_path": ai_fill::config_file_path().display().to_string(),
        "provider": { "base_url": cfg.base, "model": cfg.model, "source": if shared_exists { "shared" } else { "legacy" } },
        "magpie": { "base_url": magpie_url, "token_set": ai_fill::shared_magpie_token_set() },
        "agent": ai_fill::agent_status().await,
    })))
}

/// PUT /api/ai-config —— 前端写统一 AI 配置。
///
/// body: {base_url, key, model, agent, magpie_url, magpie_token}。key/token 为空串时保留旧值。
/// 新配置写 `config/ai.json` + `config/ai.secret.json`；若旧 Board 文件已存在，则同步更新一份，
/// 让尚未升级的调用方仍能读到，但不再作为新项目的首选。
pub async fn put_ai_config(AxJson(b): AxJson<Json>) -> R<AxJson<Json>> {
    let path = ai_fill::config_file_path();
    // 读旧文件(保留未传的字段,尤其 key)
    let old: Json = std::fs::read_to_string(&path)
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_else(|| json!({}));
    let pick = |k: &str| -> Option<String> {
        b.get(k)
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    };
    let base_url = pick("base_url")
        .or_else(|| {
            old.get("base_url")
                .and_then(|v| v.as_str())
                .map(String::from)
        })
        .unwrap_or_default();
    let model = pick("model")
        .or_else(|| old.get("model").and_then(|v| v.as_str()).map(String::from))
        .unwrap_or_default();
    // key: 显式传了非空才更新;否则保留旧值
    let key = pick("key")
        .or_else(|| old.get("key").and_then(|v| v.as_str()).map(String::from))
        .unwrap_or_default();
    let agent = pick("agent").unwrap_or_else(ai_fill::configured_agent);
    let magpie_url = pick("magpie_url").unwrap_or_default();
    let magpie_token = pick("magpie_token").unwrap_or_default();

    ai_fill::write_shared(&base_url, &key, &model, &agent, &magpie_url, &magpie_token)
        .map_err(|e| AppError::new(500, e))?;

    // 兼容旧调用方：只在旧文件已经存在时同步，避免新项目又生成一份重复配置。
    if path.exists() {
        let doc = json!({ "base_url": base_url, "key": key, "model": model });
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        std::fs::write(
            &path,
            serde_json::to_string_pretty(&doc).unwrap_or_default(),
        )
        .map_err(|e| AppError::new(500, format!("写旧配置失败: {}", e)))?;
    }
    // 回显脱敏结果
    get_ai_config().await
}

/// POST /api/ai-config/discover —— 探测本机/已配置的 Magpie。
pub async fn discover_magpie() -> R<AxJson<Json>> {
    let candidates = [
        std::env::var("MAGPIE_URL").unwrap_or_default(),
        ai_fill::shared_magpie_url(),
        "http://127.0.0.1:3425".to_string(),
    ];
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(2))
        .build()
        .map_err(|e| AppError::new(500, format!("HTTP client: {}", e)))?;
    let mut tried = Vec::new();
    for base in candidates {
        let base = base.trim().trim_end_matches('/').to_string();
        if base.is_empty() || tried.contains(&base) {
            continue;
        }
        tried.push(base.clone());
        let url = if base.ends_with("/v1") {
            format!("{}/models", base)
        } else {
            format!("{}/v1/models", base)
        };
        let Ok(response) = client.get(&url).send().await else {
            continue;
        };
        if !response.status().is_success() {
            continue;
        }
        let Ok(payload) = response.json::<Json>().await else {
            continue;
        };
        let models: Vec<String> = payload
            .get("data")
            .and_then(Json::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| item.get("id").and_then(Json::as_str).map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        if models.is_empty() {
            continue;
        }
        let default_model = if models.iter().any(|m| m == "auto/deepseek-v4.1-flash") {
            "auto/deepseek-v4.1-flash".to_string()
        } else {
            models[0].clone()
        };
        return Ok(AxJson(json!({
            "reachable": true,
            "base_url": base,
            "models": models,
            "default_model": default_model,
            "tried": tried,
        })));
    }
    Ok(AxJson(json!({
        "reachable": false,
        "base_url": "",
        "models": [],
        "default_model": "",
        "tried": tried,
    })))
}

/// GET /api/related —— 关联项目(联邦)发现。
///
/// 读本仓 BOARD.md 的 `related:`,对每个关联项目:
///   1. 把 `path`(相对本仓根)解析成绝对路径,顺着软链找到对方仓库根;
///   2. 读对方 `revision_plan/.board_runtime.json` 拿它的 api_base 与标题;
///   3. 探活(文件在 + started_at 可读)即标 alive=true,前端据此决定内嵌还是纯跳转。
///
/// 只读、无副作用。对方没起/没软链/清单缺失都不报错 —— 返回 alive=false 让前端降级。
pub async fn related(State(state): State<Arc<AppState>>) -> R<AxJson<Json>> {
    let cfg = board::load(&state.store.cards_dir);
    let repo_root = crate::repo_root();
    let mut out: Vec<Json> = Vec::new();
    for r in &cfg.related {
        let repo_dir = repo_root.join(&r.path);
        // 软链/相对路径都归一到真实路径,再读运行时清单
        let canon = std::fs::canonicalize(&repo_dir).unwrap_or(repo_dir.clone());
        let manifest_path = canon.join("revision_plan").join(".board_runtime.json");
        let mut alive = false;
        // 只暴露端口,不暴露 host —— host 由前端用「当前页面的 hostname」来拼。
        // 后端写的 host 是它自己视角的回环(127.0.0.1),直接给浏览器用必然连不上
        // (浏览器的 127.0.0.1 是用户机器,不是服务器)。局域网/端口转发访问时更是如此。
        let mut api_port = Json::Null;
        let mut web_port = Json::Null;
        let mut title = Json::Null;
        if let Ok(text) = std::fs::read_to_string(&manifest_path) {
            if let Ok(doc) = serde_json::from_str::<Json>(&text) {
                if let Some(port) = doc.get("port").and_then(|v| v.as_u64()) {
                    api_port = Json::from(port);
                    // 88 生产前端端口固定 5188；其他环境可用 BOARD_WEB_PORT 覆盖
                    let web = std::env::var("BOARD_WEB_PORT")
                        .ok()
                        .and_then(|v| v.parse::<u64>().ok())
                        .unwrap_or(5188);
                    web_port = Json::from(web);
                    alive = true;
                }
                // 对方看板的 BOARD.md 标题(给工作区切换器显示用),读不到就留空
                let other = board::load(&canon.join("revision_plan").join("cards"));
                if !other.title.is_empty() {
                    title = Json::String(other.title.clone());
                }
            }
        }
        out.push(json!({
            "name": r.name,
            "path": r.path,
            "exists": canon.exists(),
            "alive": alive,
            // 前端据此拼 `${location.protocol}//${location.hostname}:${api_port}`
            "api_port": api_port,
            "web_port": web_port,
            "title": title,
        }));
    }
    Ok(AxJson(Json::Array(out)))
}
/// POST /api/conflicts/resolve —— 自动修复 id 冲突。
///
/// body: {id, keep?: "<rel>", renumber?: ["<rel>", ...]}
///   - 只给 id: 默认保留冲突组里**创建时间最早**的那张,其余全部重编号到新号。
///   - 给 keep: 保留指定 rel,其余重编号。
///   - 给 renumber: 只重编号列出的这些 rel(前端勾选的意愿),其余不动。
/// 返回每个被重编号文件的 {rel, old_id, new_id, new_rel}。
pub async fn resolve_conflict(
    State(state): State<Arc<AppState>>,
    AxJson(b): AxJson<Json>,
) -> R<AxJson<Json>> {
    let id = b
        .get("id")
        .and_then(|v| v.as_i64())
        .ok_or_else(|| AppError::new(422, "缺少 id"))?;
    let snap = state.store.snapshot();
    let group = snap
        .conflicts
        .get(&id)
        .ok_or_else(|| AppError::new(404, format!("id {} 当前没有冲突", id)))?;

    // 决定要重编号哪些文件(用 rel 标识)
    let targets: Vec<String> = if let Some(arr) = b.get("renumber").and_then(|v| v.as_array()) {
        // 前端显式指定: 只重编这些
        arr.iter()
            .filter_map(|v| v.as_str())
            .map(String::from)
            .collect()
    } else {
        // 保留一张(keep 指定,或默认最早创建的 = 组里第一个,因为已按 created 升序排),其余重编
        let keep = b
            .get("keep")
            .and_then(|v| v.as_str())
            .map(String::from)
            .unwrap_or_else(|| group.first().map(|f| f.rel.clone()).unwrap_or_default());
        group
            .iter()
            .filter(|f| f.rel != keep)
            .map(|f| f.rel.clone())
            .collect()
    };
    if targets.is_empty() {
        return Err(AppError::new(
            422,
            "没有要重编号的文件(至少保留 1 张、重编其余)",
        ));
    }

    let mut results: Vec<Json> = Vec::new();
    for rel in &targets {
        // rel 必须属于该冲突组,避免误改
        let cf = group
            .iter()
            .find(|f| &f.rel == rel)
            .ok_or_else(|| AppError::new(422, format!("{} 不属于 id {} 的冲突组", rel, id)))?;
        let (old_id, new_id, new_path) = state
            .store
            .renumber_card(&cf.abs)
            .map_err(|e| AppError::new(500, format!("重编号 {} 失败: {}", rel, e)))?;
        let new_rel = new_path
            .strip_prefix(&state.store.cards_dir)
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|_| new_path.to_string_lossy().to_string());
        results.push(json!({ "rel": rel, "old_id": old_id, "new_id": new_id, "new_rel": new_rel }));
    }
    Ok(AxJson(json!({ "resolved": results })))
}

// ---------- labels(图表交叉引用) ----------

/// GET /api/labels —— label -> 编号的只读映射,给看板前端渲染用。
///
/// 编号**只**来自最近一次编译的产物: `output/label_numbers.json`,由
/// `python3 tools/board_refs.py --emit-json` 从 `output/<variant>-main.aux` 的
/// `\newlabel` 派生。绝不按 tex 源码顺序推断 —— wrapfigure 会吞掉 label
/// (见 AGENTS.md 的已知坑),推断出来的编号会错得毫无征兆。
///
/// 那份 JSON 会被反复重新生成(另一个 agent 正在扫卡替换旧编号),所以这里
/// 每次请求都重读文件,不在进程里缓存。
pub async fn labels() -> R<AxJson<Json>> {
    let path = crate::repo_root().join("output").join("label_numbers.json");
    // 还没编译过的新项目没有这个文件,是常态而不是错误: 返回空表,前端照常显示 label。
    let text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(AxJson(json!({
                "primary": "",
                "generated_at": Json::Null,
                "convention": Json::Null,
                "aux": Json::Null,
                "aux_mtime": Json::Null,
                "labels": {},
                "aliases": {},
                "other_variants": [],
            })));
        }
        Err(error) => {
            return Err(AppError::new(
                500,
                format!("读 {} 失败: {}", path.display(), error),
            ));
        }
    };
    let doc: Json = serde_json::from_str(&text)
        .map_err(|e| AppError::new(500, format!("label_numbers.json 解析失败: {}", e)))?;

    let primary = doc["primary"].as_str().unwrap_or("").to_string();
    let variant = doc["variants"].get(&primary).cloned().unwrap_or(Json::Null);
    let numbers = variant
        .get("numbers")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();

    // 顺手把 label 的类型前缀拆出来(fig/tab/sec/eq/...),前端据此决定说"Fig."还是"Tab."
    let mut typed = serde_json::Map::new();
    for (label, num) in &numbers {
        let kind = label.split(':').next().unwrap_or("").to_string();
        typed.insert(
            label.clone(),
            json!({ "kind": kind, "number": num.clone() }),
        );
    }

    Ok(AxJson(json!({
        "primary": primary,
        "generated_at": doc["generated_at"],
        "convention": doc["convention"],
        "aux": variant.get("aux"),
        "aux_mtime": variant.get("mtime"),
        // 主 variant 的 label -> { kind, number }
        "labels": Json::Object(typed),
        // 别名: 同一个浮动体挂过两个 label(如 tab:special_kernels / tab:kernel_params)
        "aliases": variant.get("aliases").cloned().unwrap_or_else(|| Json::Object(Default::default())),
        // 其它会场各自一套编号,历史卡里的老编号可能属于它们
        "other_variants": doc["variants"]
            .as_object()
            .map(|m| m.keys().filter(|k| *k != &primary).cloned().collect::<Vec<_>>())
            .unwrap_or_default(),
    })))
}

// ---------- focus ----------

fn focus_obj(state: &AppState) -> Focus {
    Focus::new(state.focus_path.clone())
}

fn focus_payload(state: &AppState, st: &Json) -> Json {
    let f = focus_obj(state);
    let snap = state.store.snapshot();
    let issue_id = st.get("issue_id").and_then(|v| v.as_i64());
    let card = issue_id
        .and_then(|i| snap.cards.get(&i))
        .map(|c| api::card_to_api(c, &snap, &state.store.cards_dir));
    let apis = api::cards_to_api(&snap, &state.store.cards_dir);
    let open_cards: Vec<&Json> = apis
        .iter()
        .filter(|a| matches!(jstr(&a["status"]).unwrap_or(""), "doing" | "todo"))
        .collect();
    let done = apis
        .iter()
        .filter(|a| jstr(&a["status"]).unwrap_or("") == "done")
        .count() as i64;
    let active = done + open_cards.len() as i64;
    let remaining = Focus::remaining_seconds(st);
    let mut out = st.clone();
    if let Some(o) = out.as_object_mut() {
        o.insert(
            "remaining_seconds".into(),
            remaining.map(Json::from).unwrap_or(Json::Null),
        );
        o.insert("cheer".into(), Json::String(Focus::cheer()));
        o.insert("card".into(), card.unwrap_or(Json::Null));
        o.insert(
            "queue".into(),
            Json::Array(api::focus_queue(&snap, &state.store.cards_dir, 6)),
        );
        o.insert(
            "progress".into(),
            json!({
                "done": done,
                "open": open_cards.len(),
                "active": active,
                "ratio": if active > 0 { api::round4(done as f64 / active as f64) } else { 0.0 },
            }),
        );
    }
    let _ = f;
    out
}

pub async fn get_focus(State(state): State<Arc<AppState>>) -> R<AxJson<Json>> {
    let f = focus_obj(&state);
    let st = f.load();
    Ok(AxJson(focus_payload(&state, &st)))
}

pub async fn start_focus(
    State(state): State<Arc<AppState>>,
    AxJson(b): AxJson<Json>,
) -> R<AxJson<Json>> {
    let minutes = body_i64(&b, "minutes").unwrap_or(25);
    if minutes < 1 || minutes > 180 {
        return Err(AppError::new(422, "minutes must be within 1..180"));
    }
    let f = focus_obj(&state);
    let mut st = f.load();
    let goal = body_str(&b, "goal").unwrap_or_else(|| {
        st.get("goal")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    });
    if let Some(id) = body_i64(&b, "issue_id") {
        let mut card = (*get_card(&state, id)?).clone();
        if card
            .meta
            .get("status")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            == "todo"
        {
            card.meta
                .insert(Yaml::String("status".into()), Yaml::String("doing".into()));
            save_card(&state, &mut card)?;
        }
        st.as_object_mut()
            .unwrap()
            .insert("issue_id".into(), Json::from(id));
    }
    let started = chrono::Utc::now()
        .format("%Y-%m-%dT%H:%M:%S%.6f+00:00")
        .to_string();
    {
        let o = st.as_object_mut().unwrap();
        o.insert("phase".into(), Json::String("work".into()));
        o.insert("minutes".into(), Json::from(minutes));
        o.insert("started_at".into(), Json::String(started));
        o.insert("goal".into(), Json::String(goal.clone()));
    }
    let issue_id = st.get("issue_id").and_then(|v| v.as_i64());
    Focus::append_log(
        &mut st,
        "start",
        &format!(
            "开始 {} 分钟 · {}",
            minutes,
            if goal.is_empty() {
                "无目标描述"
            } else {
                &goal
            }
        ),
        issue_id,
    );
    let saved = f
        .save(&st)
        .map_err(|e| AppError::new(500, format!("写聚焦状态失败: {}", e)))?;
    Ok(AxJson(focus_payload(&state, &saved)))
}

pub async fn start_break(
    State(state): State<Arc<AppState>>,
    AxJson(b): AxJson<Json>,
) -> R<AxJson<Json>> {
    let minutes = body_i64(&b, "minutes").unwrap_or(5);
    let f = focus_obj(&state);
    let mut st = f.load();
    if st.get("phase").and_then(|v| v.as_str()).unwrap_or("") == "work" {
        let p = st.get("pomodoros").and_then(|v| v.as_i64()).unwrap_or(0) + 1;
        st.as_object_mut()
            .unwrap()
            .insert("pomodoros".into(), Json::from(p));
    }
    let started = chrono::Utc::now()
        .format("%Y-%m-%dT%H:%M:%S%.6f+00:00")
        .to_string();
    {
        let o = st.as_object_mut().unwrap();
        o.insert("phase".into(), Json::String("break".into()));
        o.insert("minutes".into(), Json::from(minutes));
        o.insert("started_at".into(), Json::String(started));
    }
    let pomodoros = st.get("pomodoros").and_then(|v| v.as_i64()).unwrap_or(0);
    let issue_id = st.get("issue_id").and_then(|v| v.as_i64());
    Focus::append_log(
        &mut st,
        "break",
        &format!("休息 {} 分钟(累计 {} 个番茄)", minutes, pomodoros),
        issue_id,
    );
    let saved = f
        .save(&st)
        .map_err(|e| AppError::new(500, format!("写聚焦状态失败: {}", e)))?;
    Ok(AxJson(focus_payload(&state, &saved)))
}

pub async fn stop_focus(State(state): State<Arc<AppState>>) -> R<AxJson<Json>> {
    let f = focus_obj(&state);
    let mut st = f.load();
    {
        let o = st.as_object_mut().unwrap();
        o.insert("phase".into(), Json::String("idle".into()));
        o.insert("started_at".into(), Json::Null);
    }
    let issue_id = st.get("issue_id").and_then(|v| v.as_i64());
    Focus::append_log(&mut st, "stop", "停表", issue_id);
    let saved = f
        .save(&st)
        .map_err(|e| AppError::new(500, format!("写聚焦状态失败: {}", e)))?;
    Ok(AxJson(focus_payload(&state, &saved)))
}

pub async fn add_note(
    State(state): State<Arc<AppState>>,
    AxJson(b): AxJson<Json>,
) -> R<AxJson<Json>> {
    let text = body_str(&b, "text").unwrap_or_default().trim().to_string();
    if text.is_empty() {
        return Err(AppError::new(422, "empty note"));
    }
    let kind = body_str(&b, "kind").unwrap_or_else(|| "progress".into());
    if !["progress", "blocker", "done", "partial"].contains(&kind.as_str()) {
        return Err(AppError::new(422, format!("invalid kind: '{}'", kind)));
    }
    let to_card = body_bool(&b, "to_card").unwrap_or(true);
    let f = focus_obj(&state);
    let mut st = f.load();
    let issue_id = st.get("issue_id").and_then(|v| v.as_i64());
    Focus::append_log(&mut st, &kind, &text, issue_id);
    if to_card {
        if let Some(id) = issue_id {
            if let Ok(mut card) = get_card(&state, id).map(|c| (*c).clone()) {
                let label = match kind.as_str() {
                    "progress" => "进度",
                    "blocker" => "卡点",
                    "done" => "收尾",
                    "partial" => "部分完成",
                    _ => "备注",
                };
                let line = format!("\n\n- [{} {}] {}\n", label, now_iso(), text);
                card.body = format!("{}{}", card.body.trim_end(), line)
                    .trim_start_matches('\n')
                    .to_string();
                let _ = save_card(&state, &mut card);
            }
        }
    }
    let saved = f
        .save(&st)
        .map_err(|e| AppError::new(500, format!("写聚焦状态失败: {}", e)))?;
    Ok(AxJson(focus_payload(&state, &saved)))
}

pub async fn assign_focus(
    State(state): State<Arc<AppState>>,
    AxJson(b): AxJson<Json>,
) -> R<AxJson<Json>> {
    let f = focus_obj(&state);
    let mut st = f.load();
    if let Some(id) = body_i64(&b, "issue_id") {
        let _ = get_card(&state, id)?;
        st.as_object_mut()
            .unwrap()
            .insert("issue_id".into(), Json::from(id));
    }
    if let Some(v) = body_str(&b, "assignment") {
        if !v.is_empty() {
            st.as_object_mut()
                .unwrap()
                .insert("assignment".into(), Json::String(v.clone()));
        }
    }
    if let Some(v) = body_str(&b, "goal") {
        if !v.is_empty() {
            st.as_object_mut()
                .unwrap()
                .insert("goal".into(), Json::String(v.clone()));
        }
    }
    if let Some(v) = body_i64(&b, "minutes") {
        st.as_object_mut()
            .unwrap()
            .insert("minutes".into(), Json::from(v));
    }
    let log_text = body_str(&b, "goal")
        .filter(|s| !s.is_empty())
        .or_else(|| body_str(&b, "assignment").map(|s| s.chars().take(80).collect::<String>()))
        .unwrap_or_else(|| "派工".to_string());
    let issue_id = st.get("issue_id").and_then(|v| v.as_i64());
    Focus::append_log(&mut st, "assign", &log_text, issue_id);
    let saved = f
        .save(&st)
        .map_err(|e| AppError::new(500, format!("写聚焦状态失败: {}", e)))?;
    Ok(AxJson(focus_payload(&state, &saved)))
}

// ---------------------------------------------------------------------------
// 检索
// ---------------------------------------------------------------------------

/// 取查询参数(别名按顺序,第一个非空者胜出)。
fn q_get<'a>(q: &'a HashMap<String, String>, keys: &[&str]) -> &'a str {
    for k in keys {
        if let Some(v) = q.get(*k) {
            return v.as_str();
        }
    }
    ""
}

fn r3(x: f32) -> f32 {
    (x * 1000.0).round() / 1000.0
}

fn hit_json(idx: &crate::search::Index, h: &crate::search::Hit, query: &str) -> Json {
    let d = &idx.docs[h.di as usize];
    let (snippet, spans) = crate::search::snippet(&d.text, query, 240);
    json!({
        "id": d.id,
        "title": d.title,
        "status": d.status,
        "kind": d.kind,
        "priority": d.priority,
        "group": d.group,
        "section": d.section,
        "milestone": d.milestone,
        "origin": d.origin,
        "path": d.path,
        "score": (h.score * 10000.0).round() / 10000.0,
        "bm25_rank": h.bm25_rank.map(|r| r + 1),
        "semantic_rank": h.sem_rank.map(|r| r + 1),
        "bm25": r3(h.bm25),
        "semantic": r3(h.sem),
        "snippet": snippet,
        // 相对 snippet 的字符区间(char 下标,不是字节),前端按它包 <mark>
        "highlights": spans,
    })
}

fn parse_search_opts<'a>(
    q: &'a HashMap<String, String>,
    query: &'a str,
    exclude: Option<i64>,
) -> R<crate::search::SearchOpts<'a>> {
    let mode = {
        let m = q_get(q, &["mode"]);
        if m.is_empty() { "auto" } else { m }
    };
    if !["auto", "bm25", "semantic", "hybrid"].contains(&mode) {
        return Err(invalid(
            "mode",
            mode,
            &["auto", "bm25", "semantic", "hybrid"],
        ));
    }
    let k = q_get(q, &["k", "limit"])
        .parse::<usize>()
        .unwrap_or(20)
        .clamp(1, 200);
    let mut o = crate::search::SearchOpts::new(query);
    o.mode = mode;
    o.k = k;
    o.status = q_get(q, &["status"]);
    o.kind = q_get(q, &["kind"]);
    o.group = q_get(q, &["group"]);
    o.priority = q_get(q, &["priority"]);
    o.section = q_get(q, &["section"]);
    o.milestone = q_get(q, &["milestone"]);
    o.origin = q_get(q, &["origin"]);
    o.exclude = exclude;
    Ok(o)
}

/// `GET /api/search?q=…`
///
/// 混合检索: BM25(词法,中英混排按 CJK bigram 切)+ 向量(bge-m3)+ RRF 融合。
/// `mode=auto`(默认)在有向量时走混合、没有时静默落到 BM25;响应里的 `mode`
/// 字段永远说的是这一次**实际**用了哪一路。
pub async fn search_cards(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> R<Response> {
    let query = q_get(&q, &["q", "query"]);
    if query.trim().is_empty() {
        return Err(AppError::new(
            422,
            "missing q: /api/search?q=学习率审计&k=10",
        ));
    }
    let opts = parse_search_opts(&q, query.trim(), None)?;
    let snap = state.store.snapshot();
    let idx = state
        .search
        .index(snap.clone(), &state.store.cards_dir)
        .await;
    state.search.kick_vectors(snap.clone(), idx.clone());
    if opts.mode == "semantic" && !state.search.semantic_available(&idx) {
        return Err(AppError::new(
            503,
            "semantic index not ready (ollama 在跑吗?模型拉了吗? 见 /api/search/status)",
        ));
    }
    let out = crate::search::search(&state.search, &idx, &opts, None).await;
    let hits: Vec<Json> = out.hits.iter().map(|h| hit_json(&idx, h, opts.q)).collect();
    let status = state.search.status(&idx);
    let mut body = json!({
        "query": opts.q,
        "mode": out.mode,
        "k": opts.k,
        "count": hits.len(),
        "cards": idx.docs.len(),
        "took_ms": (out.took_ms * 10.0).round() / 10.0,
        "hits": hits,
        "semantic": status["semantic"],
        "bm25_build_ms": status["bm25"]["build_ms"],
    });
    if let Some(n) = out.note {
        body["note"] = Json::String(n);
    }
    Ok(with_status(StatusCode::OK, body))
}

/// `GET /api/search/status` —— 索引状态(前端文档页/排查用)。
pub async fn search_status(State(state): State<Arc<AppState>>) -> R<AxJson<Json>> {
    let snap = state.store.snapshot();
    let idx = state
        .search
        .index(snap.clone(), &state.store.cards_dir)
        .await;
    Ok(AxJson(state.search.status(&idx)))
}

/// `GET /api/issues/{id}/similar?k=8` —— 找相关卡(查旧定案的主要入口)。
///
/// 语义侧优先用这张卡自己的 chunk 向量(取平均后归一化)当查询,省一次 embedding;
/// 还没有向量时退回"标题+正文当查询"的词法路,并用 embedding 算一次查询向量。
pub async fn similar_issues(
    State(state): State<Arc<AppState>>,
    Path(id): Path<i64>,
    Query(q): Query<HashMap<String, String>>,
) -> R<Response> {
    let card = get_card(&state, id)?;
    let snap = state.store.snapshot();
    let idx = state
        .search
        .index(snap.clone(), &state.store.cards_dir)
        .await;
    state.search.kick_vectors(snap.clone(), idx.clone());
    // 卡片号查不到 = 文件不在,get_card 已经 404 了
    let title = card
        .meta
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let mut text = format!("{title}\n{}", card.body);
    text.truncate(
        text.char_indices()
            .nth(6000)
            .map(|(i, _)| i)
            .unwrap_or(text.len())
            .min(text.len()),
    );
    let mut opts = parse_search_opts(&q, text.trim(), Some(id))?;
    opts.q = &text;
    if q_get(&q, &["k", "limit"]).is_empty() {
        opts.k = 8;
    }
    if opts.mode == "semantic" && !state.search.semantic_available(&idx) {
        return Err(AppError::new(503, "semantic index not ready"));
    }
    let qv = idx.doc_index(id).and_then(|di| idx.doc_mean_vector(di));
    let out = crate::search::search(&state.search, &idx, &opts, qv).await;
    let hits: Vec<Json> = out.hits.iter().map(|h| hit_json(&idx, h, &title)).collect();
    Ok(with_status(
        StatusCode::OK,
        json!({
            "id": id,
            "title": title,
            "mode": out.mode,
            "count": hits.len(),
            "took_ms": (out.took_ms * 10.0).round() / 10.0,
            "semantic": state.search.status(&idx)["semantic"],
            "hits": hits,
        }),
    ))
}
