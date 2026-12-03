use std::sync::Arc;
use axum::{extract::{Path, State}, Json};
use serde_json::{json, Value};
use sha2::Digest;
use crate::{handlers::{AppError, AppState}, model::{Card, now_iso}};

const GROUP: &str = "03_review_annotations_1107";
type Result<T> = std::result::Result<T, AppError>;
fn err(message: &str) -> AppError { AppError::new(422, message) }
fn field(card: &Card, key: &str) -> Value {
    card.meta.get(key).and_then(|v| serde_json::to_value(v).ok()).unwrap_or(Value::Null)
}
fn revision(card: &Card) -> String {
    use std::hash::{Hash, Hasher};
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    crate::model::dump_card(card).hash(&mut hash);
    format!("{:x}", hash.finish())
}
fn view(card: &Card, state: &AppState) -> Value {
    json!({"card_id":card.id,"path":card.path.strip_prefix(&state.store.cards_dir).unwrap_or(&card.path).to_string_lossy(),
        "revision":revision(card),"review":field(card,"review"),"messages":field(card,"review_messages").as_array().cloned().unwrap_or_default()})
}
fn set(card: &mut Card, key: &str, value: &Value) -> Result<()> {
    card.meta.insert(key.into(), serde_yaml::to_value(value).map_err(|e| err(&e.to_string()))?);
    Ok(())
}
fn persist(card: &mut Card, messages: Value) -> Result<()> {
    set(card,"review_messages", &messages)?;
    card.meta.insert("updated".into(),now_iso().into());
    let prefix = card.body.split("<!-- review-messages -->").next().unwrap_or("").trim_end();
    let mut rendered = format!("{prefix}\n\n<!-- review-messages -->\n## Review 对话（由 review_messages 派生）\n");
    for message in messages.as_array().into_iter().flatten() {
        rendered.push_str(&format!("\n### {} · {} · {}{}\n\n{}\n",
            message["role"].as_str().unwrap_or("author"),message["time"].as_str().unwrap_or(""),
            message["state"].as_str().unwrap_or("draft"),
            if message["submitted"]==true {" · 已贴到 OpenReview"} else {""},
            message["text"].as_str().unwrap_or("")));
    }
    card.body = rendered;
    Ok(())
}
fn normalize(mut message: Value) -> Result<Value> {
    if !message.is_object() { return Err(err("message must be an object")); }
    let text = message["text"].as_str().unwrap_or("").trim().to_owned();
    if text.is_empty() { return Err(err("comment text is required")); }
    let role = message["role"].as_str().unwrap_or("author").to_owned();
    if !["author","reviewer","ai"].contains(&role.as_str()) { return Err(err("invalid role")); }
    let status = message["state"].as_str().unwrap_or("draft").to_owned();
    if !["draft","final"].contains(&status.as_str()) { return Err(err("invalid state")); }
    if message["submitted"].as_bool().unwrap_or(false) && (role != "author" || status != "final") {
        return Err(err("only a final author reply can be marked as posted to OpenReview"));
    }
    message["text"] = text.into(); message["role"] = role.into(); message["state"] = status.into();
    if message["submitted"].is_null() { message["submitted"] = false.into(); }
    if message["id"].is_null() { message["id"] = uuid::Uuid::new_v4().to_string().into(); }
    if message["time"].is_null() { message["time"] = now_iso().into(); }
    Ok(message)
}
fn append(card: &mut Card, message: Value) -> Result<()> {
    if field(card,"review").is_null() { return Err(err("not a review discussion card")); }
    let mut messages = field(card,"review_messages").as_array().cloned().unwrap_or_default();
    if let Some(id) = message["id"].as_str() {
        if let Some(old) = messages.iter().find(|m| m["id"] == id) {
            if ["text","role","parent_id","state","submitted","source","filename","draft_ref"].iter().all(|key| old[*key] == message[*key]) { return Ok(()); }
            return Err(AppError::new(409,"message id already exists"));
        }
    }
    if let Some(parent) = message["parent_id"].as_str().filter(|s| !s.is_empty()) {
        if !messages.iter().any(|m| m["id"] == parent) { return Err(err("reply parent must belong to the same card")); }
    }
    messages.push(message);
    persist(card, messages.into())
}
pub async fn workspace(State(state): State<Arc<AppState>>) -> Json<Value> {
    let snap = state.store.snapshot();
    let mut cards: Vec<_> = snap.cards.values().filter(|c| !field(c,"review").is_null()).map(|c| view(c,&state)).collect();
    cards.sort_by_key(|c| c["card_id"].as_i64());
    Json(json!({"cards":cards,"storage":"card_files"}))
}
pub async fn comment(State(state): State<Arc<AppState>>, Json(body): Json<Value>) -> Result<Json<Value>> {
    let message = normalize(body["message"].clone())?;
    let card = if let Some(id) = body["card_id"].as_i64() {
        state.store.update_review(id, |c| append(c,message))?
    } else {
        let mut review = body["review"].clone();
        if !review.is_object() || review["key"].as_str().unwrap_or("").is_empty() { return Err(err("review.key is required")); }
        if message["parent_id"].as_str().filter(|s| !s.is_empty()).is_some() { return Err(err("new discussion cannot have an external parent")); }
        if review["id"].is_null() { review["id"] = uuid::Uuid::new_v4().to_string().into(); }
        let title = if review["kind"].as_str() == Some("response") {
            format!("Rebuttal 回复 · {}",review["title"].as_str().unwrap_or("未命名"))
        } else {
            format!("Review 讨论 · {}",review["key"].as_str().unwrap_or("GLOBAL"))
        };
        let meta = json!({"title":title,"status":"doing","priority":"P1","origin":"human_l2","source":"Review 工作台","review":review,"review_messages":[message]});
        state.store.create_card(serde_yaml::to_value(meta).unwrap().as_mapping().unwrap().clone(),
            "本卡是 Review 讨论的唯一存储。review 为原批注，review_messages 为对话；页面与 AI 通过 /api/review 读写同一文件。",Some(GROUP))
            .map_err(|e| AppError::new(500,e.to_string()))?
    };
    let card = state.store.update_review(card.id, |c| persist(c,field(c,"review_messages")))?;
    Ok(Json(view(&card,&state)))
}
pub async fn patch(State(state): State<Arc<AppState>>, Path(id): Path<String>, Json(body): Json<Value>) -> Result<Json<Value>> {
    let cid = body["card_id"].as_i64().ok_or_else(||err("card_id required"))?;
    let expected = body["revision"].as_str().ok_or_else(||err("revision required"))?.to_owned();
    let card = state.store.update_review(cid, |card| {
        if revision(card) != expected { return Err(AppError::new(409,"card changed; reload before editing")); }
        let mut messages = field(card,"review_messages").as_array().cloned().unwrap_or_default();
        let message = messages.iter_mut().find(|m| m["id"] == id).ok_or_else(||AppError::new(404,"comment not found"))?;
        let patch = body["patch"].as_object().ok_or_else(||err("patch required"))?;
        for (key,value) in patch {
            if !["text","state","submitted","title","readers","signatures"].contains(&key.as_str()) { return Err(err("only text, state, submitted, title, readers, signatures can be edited")); }
            message[key] = value.clone();
        }
        *message = normalize(message.clone())?;
        message["updated"] = now_iso().into();
        persist(card,messages.into())
    })?;
    Ok(Json(view(&card,&state)))
}
/// 编辑卡片 frontmatter 的 review 组织字段(回复卡的标题/覆盖的 Q-W/排序/范围)。
/// 与消息编辑一样带 revision 乐观锁;只允许白名单字段,避免误改原始批注。
pub async fn patch_card(State(state): State<Arc<AppState>>, Path(id): Path<i64>, Json(body): Json<Value>) -> Result<Json<Value>> {
    let expected = body["revision"].as_str().ok_or_else(||err("revision required"))?.to_owned();
    let card = state.store.update_review(id, |card| {
        if revision(card) != expected { return Err(AppError::new(409,"card changed; reload before editing")); }
        let mut review = field(card,"review");
        if !review.is_object() { return Err(err("not a review card")); }
        let patch = body["patch"].as_object().ok_or_else(||err("patch required"))?;
        for (key,value) in patch {
            if !["title","covers","order","scope","plan_id","kind"].contains(&key.as_str()) {
                return Err(err("only title, covers, order, scope, plan_id, kind can be edited"));
            }
            review[key] = value.clone();
        }
        set(card,"review",&review)?;
        persist(card,field(card,"review_messages"))
    })?;
    Ok(Json(view(&card,&state)))
}
pub async fn import(State(state): State<Arc<AppState>>, Json(doc): Json<Value>) -> Result<Json<Value>> {
    let items = doc["items"].as_array().ok_or_else(||err("items required"))?;
    let mut imported = 0;
    for item in items {
        let id = item["card_id"].as_i64().ok_or_else(||err("legacy annotation missing card_id; resolve before migration"))?;
        state.store.update_review(id, |card| {
            if !field(card,"review").is_null() { return Ok(()); }
            set(card,"review",item)?;
            let mut messages = Vec::new();
            if let Some(text) = item["draft"].as_str().filter(|s| !s.is_empty()) {
                messages.push(normalize(json!({"id":format!("legacy-draft-{}",id),"text":text,"role":if item["author"]=="ai" {"ai"} else {"author"},"time":item["time"],"source":"legacy_draft"}))?);
            }
            if let Some(replies) = item["replies"].as_array() {
                for (i,reply) in replies.iter().enumerate() {
                    let text = reply["text"].as_str().or(reply.as_str()).unwrap_or("");
                    if !text.trim().is_empty() { messages.push(normalize(json!({"id":format!("legacy-reply-{id}-{i}"),"role":if reply["author"]=="ai" {"ai"} else {"author"},"text":text,"time":reply["time"],"legacy":reply}))?); }
                }
            }
            card.body = card.body.lines().filter(|line| !line.starts_with("> 本卡由审稿工作台自动生成。") && !line.starts_with("> 批注 id ")).collect::<Vec<_>>().join("\n");
            card.body = format!("本卡 frontmatter 的 review / review_messages 是唯一可写事实源；下方保留迁移前批注。原 JSON 仅作历史快照。\n\n{}",card.body.trim());
            persist(card,messages.into())?;
            imported += 1;
            Ok(())
        })?;
    }
    for node in doc["threads"].as_array().into_iter().flatten() {
        let snap = state.store.snapshot();
        let target = snap.cards.values().filter(|c| field(c,"review")["key"] == node["key"]).min_by_key(|c| c.id).map(|c| c.id);
        let role = if node["role"]=="ai_draft" {"ai"} else {node["role"].as_str().unwrap_or("author")};
        let mut message = node.clone(); message["role"]=role.into();
        message["state"] = if node["adopted"]==true {"final"} else {"draft"}.into();
        let message = normalize(message)?;
        if let Some(id) = target { state.store.update_review(id, |c| {
            let mut messages = field(c,"review_messages").as_array().cloned().unwrap_or_default();
            if !messages.iter().any(|m| m["id"]==message["id"]) { messages.push(message); persist(c,messages.into())?; }
            Ok(())
        })?; } else { return Err(err("unmatched legacy thread anchor; migration incomplete")); }
    }
    Ok(Json(json!({"ok":true,"imported":imported})))
}

/// 审稿模块的 meta 数据文件。默认落在项目的数据区
/// `project_history/reviews/review_meta.json`；旧项目若已有
/// `iclr2027_review_meta.json` 则继续读旧文件，避免迁移时丢数据。
pub fn meta_path() -> std::path::PathBuf {
    if let Ok(path) = std::env::var("REVIEW_META_FILE") {
        if !path.trim().is_empty() {
            return std::path::PathBuf::from(path);
        }
    }
    let root = crate::repo_root();
    let legacy = root.join("project_history/reviews/iclr2027_review_meta.json");
    if legacy.is_file() {
        return legacy;
    }
    root.join("project_history/reviews/review_meta.json")
}

/// 论文侧审稿原文与元数据(审稿人/评分/双语原文/主题)。
///
/// 未挂载时返回 `mounted: false` 而不是 404：看板可以把它渲染成
/// 「初始化审稿模块」的引导页，而不是把后端路径当成报错甩给用户。
/// 与 /api/labels 同一范式：每次请求重读文件，磁盘改动即时可见。
pub async fn meta() -> Result<Json<Value>> {
    let path = meta_path();
    let raw = match std::fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(_) => {
            return Ok(Json(json!({
                "mounted": false,
                "path": path,
                "reviewers": [],
                "topics": [],
                "items": [],
                "links": [],
                "meta": {},
            })))
        }
    };
    let value: Value = serde_json::from_str(&raw)
        .map_err(|e| AppError::new(500, format!("invalid review meta JSON: {e}")))?;
    Ok(Json(value))
}

/// 初始化一份空的审稿 meta。只建立结构与存储位置，不伪造审稿人或意见。
pub async fn init_meta() -> Result<Json<Value>> {
    let path = meta_path();
    if path.exists() {
        return Ok(Json(json!({"ok": true, "created": false, "path": path})));
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| AppError::new(500, format!("create review data dir failed: {e}")))?;
    }
    let skeleton = json!({
        "mounted": true,
        "meta": {
            "venue": "",
            "submission": "",
            "title": "",
            "url": "",
            "pulled": ""
        },
        "reviewers": [],
        "topics": [],
        "items": [],
        "links": []
    });
    let raw = serde_json::to_string_pretty(&skeleton).map_err(|e| AppError::new(500, e.to_string()))?;
    std::fs::write(&path, format!("{raw}\n"))
        .map_err(|e| AppError::new(500, format!("write review meta failed: {e}")))?;
    Ok(Json(json!({"ok": true, "created": true, "path": path})))
}

// 翻译缓存独立于 OpenReview 原始快照。key = 原文 SHA-256，原文变化会自动得到新 key。
static TRANSLATE_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
fn translations_path() -> std::path::PathBuf {
    std::env::var("REVIEW_TRANSLATIONS_FILE").map(std::path::PathBuf::from)
        .unwrap_or_else(|_| crate::repo_root().join("project_history/reviews/iclr2027_review_translations.json"))
}
fn load_translations() -> Value {
    std::fs::read_to_string(translations_path()).ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_else(|| json!({}))
}
fn save_translations(cache: &Value) -> Result<()> {
    let path = translations_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| AppError::new(500, format!("create translation dir failed: {e}")))?;
    }
    let tmp = path.with_extension("json.tmp");
    let raw = serde_json::to_string_pretty(cache).map_err(|e| AppError::new(500, e.to_string()))?;
    std::fs::write(&tmp, raw).map_err(|e| AppError::new(500, format!("write translation cache failed: {e}")))?;
    std::fs::rename(&tmp, &path).map_err(|e| AppError::new(500, format!("commit translation cache failed: {e}")))?;
    Ok(())
}

/// 用 Board 已配置的 AI(BOARD_AI_* / ANTHROPIC_*)翻译审稿原文。
/// 默认只补 hash 未命中内容；force=true 才重译。AI 与缓存失败都返回明确错误，不伪造译文。
pub async fn translate(Json(body): Json<Value>) -> Result<Json<Value>> {
    let text = body["text"].as_str().unwrap_or("").trim().to_owned();
    if text.is_empty() { return Err(err("text is required")); }
    if text.chars().count() > 30_000 { return Err(err("text is too long for one translation")); }
    let force = body["force"].as_bool().unwrap_or(false);
    let hash = format!("{:x}", sha2::Sha256::digest(text.as_bytes()));
    let _guard = TRANSLATE_LOCK.lock().await;
    let mut cache = load_translations();
    if !force {
        if let Some(existing) = cache.get(&hash).filter(|v| v["zh"].as_str().is_some()) {
            return Ok(Json(json!({"hash":hash,"zh":existing["zh"],"cached":true,"model":existing["model"]})));
        }
    }
    let messages = vec![
        json!({"role":"system","content":"你是 ICLR 论文审稿与 rebuttal 的中英翻译器。把英文完整、忠实地翻译为简体中文。保留 Markdown、LaTeX、编号、W/Q、数字、模型名、表格和引用，不总结、不解释、不添加评论，只输出译文。"}),
        json!({"role":"user","content":text}),
    ];
    let model = std::env::var("BOARD_AI_MODEL").unwrap_or_else(|_| "board-configured".into());
    let zh = crate::ai_fill::chat_once(messages).await.map_err(|e| AppError::new(503, format!("AI 翻译失败：{e}")))?;
    if zh.trim().is_empty() { return Err(AppError::new(502, "AI 翻译返回空内容")); }
    cache[hash.clone()] = json!({"zh":zh.trim(),"source_sha256":hash,"model":model,"updated":now_iso()});
    save_translations(&cache)?;
    Ok(Json(json!({"hash":hash,"zh":cache[&hash]["zh"],"cached":false,"model":model})))
}
