//! AI 补全/改写 —— 原先对应 Python `app/ai_fill.py`,该实现已于 2026-09-26 归档
//! (早先的 Python 实现在 deprecated/backend_python_20260805/,端点语义一致,已归档)。
//! 配置优先级: BOARD_AI_* 环境变量 > 前端配置文件(.board_ai_config.json) > ~/.codewhale(IDE 正在用的模型) > ANTHROPIC_*。
use std::time::Duration;

use serde_json::{Value as Json, json};

pub const DEFAULT_MODEL: &str = "DeepSeek-V4-Flash-0731";

#[derive(Clone, Debug)]
pub struct AiConfig {
    pub base: String,
    pub key: String,
    pub model: String,
    pub conn_timeout: u64,
    pub read_timeout: u64,
}

/// 前端可写的 AI 配置文件路径: `<repo_root>/revision_plan/.board_ai_config.json`。
/// 不进 git(含 key),与 .board_focus.json / .board_runtime.json 同目录。
pub fn config_file_path() -> std::path::PathBuf {
    if let Ok(v) = std::env::var("BOARD_AI_CONFIG_FILE") {
        return std::path::PathBuf::from(v);
    }
    crate::repo_root()
        .join("revision_plan")
        .join(".board_ai_config.json")
}

/// 读前端配置文件(base_url / key / model),文件不存在或损坏都返回空串。
fn file_config() -> (String, String, String) {
    let text = match std::fs::read_to_string(config_file_path()) {
        Ok(t) => t,
        Err(_) => return (String::new(), String::new(), String::new()),
    };
    let doc: Json = match serde_json::from_str(&text) {
        Ok(d) => d,
        Err(_) => return (String::new(), String::new(), String::new()),
    };
    let get = |k: &str| {
        doc.get(k)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string()
    };
    (
        get("base_url").trim_end_matches('/').to_string(),
        get("key"),
        get("model"),
    )
}

pub fn config() -> AiConfig {
    let base = std::env::var("BOARD_AI_BASE_URL").unwrap_or_default();
    let key = std::env::var("BOARD_AI_KEY").unwrap_or_default();
    let model = std::env::var("BOARD_AI_MODEL").unwrap_or_default();
    let (mut base, mut key, mut model) = (base, key, model);
    // 前端配置文件(优先于 codewhale / anthropic,低于显式环境变量)
    if base.is_empty() || key.is_empty() || model.is_empty() {
        let (fb, fk, fm) = file_config();
        if base.is_empty() {
            base = fb;
        }
        if key.is_empty() {
            key = fk;
        }
        if model.is_empty() {
            model = fm;
        }
    }
    if base.is_empty() || key.is_empty() {
        let (cb, ck, cm) = codewhale_config();
        if base.is_empty() {
            base = cb;
        }
        if key.is_empty() {
            key = ck;
        }
        if model.is_empty() {
            model = cm;
        }
    }
    if base.is_empty() || key.is_empty() {
        if base.is_empty() {
            base = std::env::var("ANTHROPIC_BASE_URL")
                .unwrap_or_default()
                .trim_end_matches('/')
                .to_string();
        }
        if key.is_empty() {
            key = std::env::var("ANTHROPIC_API_KEY").unwrap_or_default();
        }
    }
    AiConfig {
        base,
        key,
        model: if model.is_empty() {
            DEFAULT_MODEL.to_string()
        } else {
            model
        },
        conn_timeout: std::env::var("BOARD_AI_CONNECT_TIMEOUT")
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(8),
        read_timeout: std::env::var("BOARD_AI_TIMEOUT")
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(60),
    }
}

/// 极简 TOML 读取: 只认 `provider = "x"` 与 `[providers.x]` 段里的 base_url / model。
fn codewhale_config() -> (String, String, String) {
    let home = std::env::var("HOME").unwrap_or_default();
    let cfg =
        std::fs::read_to_string(format!("{}/.codewhale/config.toml", home)).unwrap_or_default();
    let mut provider = String::from("openai");
    let mut base = String::new();
    let mut model = String::new();
    let mut current_section = String::new();
    let mut in_providers = false;
    for line in cfg.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            current_section = line.trim_matches('[').trim_matches(']').trim().to_string();
            in_providers = current_section.starts_with("providers.");
            continue;
        }
        if let Some((k, v)) = line.split_once('=') {
            let k = k.trim();
            let v = v.trim().trim_matches('"').trim_matches('\'').to_string();
            if !in_providers && k == "provider" {
                provider = v;
            } else if in_providers && current_section == format!("providers.{}", provider) {
                match k {
                    "base_url" => base = v.trim_end_matches('/').to_string(),
                    "model" => model = v,
                    _ => {}
                }
            }
        }
    }
    let key = read_secret(&provider);
    (base, key, model)
}

fn read_secret(provider: &str) -> String {
    let home = std::env::var("HOME").unwrap_or_default();
    let text = match std::fs::read_to_string(format!("{}/.codewhale/secrets/secrets.json", home)) {
        Ok(t) => t,
        Err(_) => return String::new(),
    };
    let data: Json = match serde_json::from_str(&text) {
        Ok(d) => d,
        Err(_) => return String::new(),
    };
    let entries = data
        .get("entries")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    if let Some(v) = entries.get(provider).and_then(|x| x.as_str()) {
        return v.to_string();
    }
    entries
        .values()
        .filter_map(|v| v.as_str())
        .next()
        .unwrap_or("")
        .to_string()
}

fn endpoint(base: &str) -> String {
    let b = base.trim_end_matches('/');
    if b.ends_with("/v1") {
        format!("{}/chat/completions", b)
    } else {
        format!("{}/v1/chat/completions", b)
    }
}

fn body(cfg: &AiConfig, messages: Vec<Json>, stream: bool) -> Json {
    json!({
        "model": cfg.model,
        "messages": messages,
        "temperature": 0.2,
        "max_tokens": 1400,
        "stream": stream,
    })
}

fn http_error(code: u16, body: &str) -> String {
    let hint = match code {
        401 | 403 => "API key 无效或没权限",
        404 => "地址或模型名不存在",
        429 => "被限流了,过一会儿再试",
        _ => "",
    };
    if hint.is_empty() {
        format!("模型接口 HTTP {}: {}", code, body)
    } else {
        format!("模型接口 HTTP {}({}): {}", code, hint, body)
    }
}

/// TCP 预检: 连不上就立刻失败,不等读取超时(走代理时不探)。
pub async fn preflight(base: &str, conn_timeout: u64) -> Result<(), String> {
    for k in [
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "http_proxy",
        "https_proxy",
        "ALL_PROXY",
        "all_proxy",
    ] {
        if std::env::var(k).map(|v| !v.is_empty()).unwrap_or(false) {
            return Ok(());
        }
    }
    let url = match reqwest::Url::parse(base) {
        Ok(u) => u,
        Err(_) => return Ok(()),
    };
    let host = match url.host_str() {
        Some(h) => h.to_string(),
        None => return Ok(()),
    };
    let port = url.port_or_known_default().unwrap_or(80);
    match tokio::time::timeout(
        Duration::from_secs(conn_timeout),
        tokio::net::TcpStream::connect((host.as_str(), port)),
    )
    .await
    {
        Ok(Ok(_)) => Ok(()),
        Ok(Err(e)) => Err(format!(
            "连不上模型服务 {}:{} ({})。检查 BOARD_AI_BASE_URL 是否正确、网络/代理是否通",
            host, port, e
        )),
        Err(_) => Err(format!(
            "连不上模型服务 {}:{} (连接超时)。检查 BOARD_AI_BASE_URL 是否正确、网络/代理是否通",
            host, port
        )),
    }
}

pub async fn chat_once(messages: Vec<Json>) -> Result<String, String> {
    let cfg = config();
    if cfg.base.is_empty() || cfg.key.is_empty() {
        return Err("未配置 BOARD_AI_BASE_URL / BOARD_AI_KEY(默认复用 ANTHROPIC_BASE_URL / ANTHROPIC_API_KEY)".into());
    }
    preflight(&cfg.base, cfg.conn_timeout).await?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(cfg.read_timeout))
        .build()
        .map_err(|e| format!("模型接口不可用: {}", e))?;
    let resp = client
        .post(endpoint(&cfg.base))
        .bearer_auth(&cfg.key)
        .json(&body(&cfg, messages, false))
        .send()
        .await;
    let resp = match resp {
        Ok(r) => r,
        Err(e) => {
            return Err(format!(
                "模型接口不可用: {}(检查 BOARD_AI_BASE_URL 与网络/代理)",
                e
            ));
        }
    };
    if !resp.status().is_success() {
        let code = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        return Err(http_error(
            code,
            &text.chars().take(300).collect::<String>(),
        ));
    }
    let payload: Json = resp
        .json()
        .await
        .map_err(|e| format!("模型返回格式异常: {}", e))?;
    payload
        .get("choices")
        .and_then(|c| c.get(0))
        .and_then(|c| c.get("message"))
        .and_then(|m| m.get("content"))
        .and_then(|c| c.as_str())
        .map(|s| s.to_string())
        .ok_or_else(|| {
            format!(
                "模型返回格式异常: {}",
                payload.to_string().chars().take(300).collect::<String>()
            )
        })
}

pub enum StreamEvent {
    Connected,
    Delta(String),
    Done(String),
    Error(String),
}

/// 流式: 边生成边产出增量。同时兼容标准 SSE 与"假装没看见 stream"的整包 JSON。
pub async fn stream_chat(messages: Vec<Json>, tx: tokio::sync::mpsc::UnboundedSender<StreamEvent>) {
    let cfg = config();
    if cfg.base.is_empty() || cfg.key.is_empty() {
        let _ = tx.send(StreamEvent::Error(
            "未配置 BOARD_AI_BASE_URL / BOARD_AI_KEY(默认复用 ANTHROPIC_BASE_URL / ANTHROPIC_API_KEY)".into(),
        ));
        return;
    }
    if let Err(e) = preflight(&cfg.base, cfg.conn_timeout).await {
        let _ = tx.send(StreamEvent::Error(e));
        return;
    }
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(cfg.read_timeout))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            let _ = tx.send(StreamEvent::Error(format!("模型接口不可用: {}", e)));
            return;
        }
    };
    let resp = client
        .post(endpoint(&cfg.base))
        .bearer_auth(&cfg.key)
        .json(&body(&cfg, messages, true))
        .send()
        .await;
    let resp = match resp {
        Ok(r) => r,
        Err(e) => {
            let _ = tx.send(StreamEvent::Error(format!(
                "模型接口不可用: {}(检查 BOARD_AI_BASE_URL 与网络/代理)",
                e
            )));
            return;
        }
    };
    if !resp.status().is_success() {
        let code = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        let _ = tx.send(StreamEvent::Error(http_error(
            code,
            &text.chars().take(300).collect::<String>(),
        )));
        return;
    }
    let _ = tx.send(StreamEvent::Connected);
    use futures_util::StreamExt;
    let mut stream = resp.bytes_stream();
    let mut buf = String::new();
    let mut whole = String::new();
    while let Some(chunk) = stream.next().await {
        match chunk {
            Ok(bytes) => {
                buf.push_str(&String::from_utf8_lossy(&bytes));
                while let Some(pos) = buf.find('\n') {
                    let line = buf[..pos].trim().to_string();
                    buf = buf[pos + 1..].to_string();
                    if line.is_empty() {
                        continue;
                    }
                    if let Some(data) = line.strip_prefix("data:") {
                        let data = data.trim();
                        if data == "[DONE]" {
                            let _ = tx.send(StreamEvent::Done(whole));
                            return;
                        }
                        if let Ok(chunk) = serde_json::from_str::<Json>(data) {
                            let piece = chunk
                                .get("choices")
                                .and_then(|c| c.get(0))
                                .and_then(|c| c.get("delta"))
                                .and_then(|d| {
                                    d.get("content").or_else(|| d.get("reasoning_content"))
                                })
                                .and_then(|c| c.as_str())
                                .unwrap_or("")
                                .to_string();
                            if !piece.is_empty() {
                                whole.push_str(&piece);
                                let _ = tx.send(StreamEvent::Delta(piece));
                            }
                        }
                    } else if line.starts_with('{') {
                        if let Ok(payload) = serde_json::from_str::<Json>(&line) {
                            if let Some(text) = payload
                                .get("choices")
                                .and_then(|c| c.get(0))
                                .and_then(|c| c.get("message"))
                                .and_then(|m| m.get("content"))
                                .and_then(|c| c.as_str())
                            {
                                if !text.is_empty() {
                                    whole.push_str(text);
                                    let _ = tx.send(StreamEvent::Delta(text.to_string()));
                                }
                            }
                        }
                    }
                }
            }
            Err(e) => {
                let _ = tx.send(StreamEvent::Error(format!("模型输出中断: {}", e)));
                return;
            }
        }
    }
    let _ = tx.send(StreamEvent::Done(whole));
}

// ---------- prompt & 解析(与 Python 版逐字一致) ----------

pub const SYSTEM: &str = "你是论文修改看板(雕龙)的助理,帮人把一句话的草稿整理成一张可执行的卡片。\n这是一篇会议/期刊论文的修改工作区,卡片是改论文的任务。\n\n铁律:\n1. **不许编造**:只能依据卡里已有的信息整理、补全。信息不足就留空/不填,绝不能臆造数字、\n   章节、结论、引用。\n2. 不确定的元信息一律留空,不要猜着填。\n3. 不改动事实:标题可以改得更清楚,但**不能改变问题的含义**。\n4. 只输出 JSON,不要 markdown 代码块,不要解释。";

/// 项目上下文单独一句追加在 system 后面 —— 代码保持通用,这句话来自 BOARD.md 的标题/副标,
/// 与它会的话一起给它一点"这篇论文在投哪个会"的口径。
pub fn system_prompt(project: &str) -> String {
    if project.trim().is_empty() {
        SYSTEM.to_string()
    } else {
        format!("{}\n本项目: {}", SYSTEM, project.trim())
    }
}

pub fn scope_hint(scope: &str) -> &'static str {
    match scope {
        "rewrite" => "只改写 title 与 body(把一句话说清楚),其余字段原样返回现有值。",
        "meta" => {
            "只补全元信息(mode/priority/section/gtd/order/milestone),title 与 body 原样返回现有值。"
        }
        _ => "既改写 title/body,也补全元信息。",
    }
}

pub const JSON_TEMPLATE: &str = r#"{
  "title": "<一行标题,<=40 字,动词开头,含对象与位置,不要编号>",
  "body": "<markdown 正文:先写现象与位置,再写『验收:』一行,可再加『注意:』;不要写空话>",
  "mode": "<experiment|text_simple|text_tradeoff|mixed 之一>",
  "priority": "<P0|P1|P2 之一>",
  "section": "<abstract|intro|related_work|method|experiments|conclusion|appendix|figures|global 之一,不确定就空字符串>",
  "gtd": "<inbox|next|waiting|someday 之一>",
  "order": <整数,同批次内越小越先做>,
  "milestone": "<里程碑字符串,没有就空字符串>",
  "rationale": "<一句话说明你为什么这么改/这么归类>",
  "checklist": ["<可选的后续动作,最多 4 条,没有就空数组>"]
}"#;

pub fn user_prompt(card: &Json, scope: &str, hint: &str) -> String {
    let g = |k: &str| match card.get(k) {
        Some(Json::String(s)) => s.clone(),
        Some(Json::Null) | None => String::new(),
        Some(v) => v.to_string(),
    };
    let deps = card
        .get("depends_on")
        .map(|v| v.to_string())
        .unwrap_or_else(|| "[]".into());
    format!(
        "## 现有卡片\n- id: {}\n- title: {}\n- body: {}\n- status: {}  (不许改)\n- origin: {}  (不许改)\n- mode: {}\n- priority: {}\n- section: {}\n- gtd: {}\n- group(批次目录): {}\n- order: {}\n- milestone: {}\n- 依赖: {}\n\n## 本次任务\n{}\n{}\n\n## 输出\n{}",
        g("id"),
        g("title"),
        if g("body").is_empty() {
            "(空)".to_string()
        } else {
            g("body")
        },
        g("status"),
        g("origin"),
        g("mode"),
        g("priority"),
        if g("section").is_empty() {
            "(未归类)".to_string()
        } else {
            g("section")
        },
        g("gtd"),
        g("group"),
        g("order"),
        if g("milestone").is_empty() {
            "(无)".to_string()
        } else {
            g("milestone")
        },
        deps,
        scope_hint(scope),
        if hint.trim().is_empty() {
            String::new()
        } else {
            format!("人的额外指示: {}", hint)
        },
        JSON_TEMPLATE,
    )
}

pub fn prompts(card: &Json, scope: &str, hint: &str, project: &str) -> Vec<Json> {
    vec![
        json!({"role": "system", "content": system_prompt(project)}),
        json!({"role": "user", "content": user_prompt(card, scope, hint)}),
    ]
}

pub fn extract_json(text: &str) -> Result<Json, String> {
    let t = text.trim();
    let t = t
        .trim_start_matches("```json")
        .trim_start_matches("```")
        .trim_end_matches("```")
        .trim();
    let start = t.find('{');
    let end = t.rfind('}');
    match (start, end) {
        (Some(s), Some(e)) if e > s => match serde_json::from_str::<Json>(&t[s..=e]) {
            Ok(v) => Ok(v),
            Err(err) => Err(format!(
                "模型返回的 JSON 解析失败: {}; 原文: {}",
                err,
                t.chars().take(200).collect::<String>()
            )),
        },
        _ => Err(format!(
            "模型没有返回 JSON: {}",
            t.chars().take(200).collect::<String>()
        )),
    }
}

/// 只保留允许字段 + 校验枚举(与 Python `_clean` 同规则)。
pub fn clean(suggestion: &Json, current: &Json, scope: &str) -> Json {
    use crate::model::{VALID_GTD, VALID_MODES, VALID_PRIORITY, VALID_SECTIONS};
    let mut out = serde_json::Map::new();
    if scope == "rewrite" || scope == "all" {
        for key in ["title", "body"] {
            if let Some(Json::String(v)) = suggestion.get(key) {
                let cur = current.get(key).and_then(|x| x.as_str()).unwrap_or("");
                if !v.trim().is_empty() && v.trim() != cur.trim() {
                    out.insert(key.to_string(), Json::String(v.trim().to_string()));
                }
            }
        }
    }
    if scope == "meta" || scope == "all" {
        if let Some(Json::String(mode)) = suggestion.get("mode") {
            if VALID_MODES.contains(&mode.as_str()) {
                out.insert("mode".into(), Json::String(mode.clone()));
            }
        }
        if let Some(Json::String(p)) = suggestion.get("priority") {
            if VALID_PRIORITY.contains(&p.as_str()) {
                out.insert("priority".into(), Json::String(p.clone()));
            }
        }
        if let Some(Json::String(s)) = suggestion.get("section") {
            if !s.is_empty() && VALID_SECTIONS.contains(&s.as_str()) {
                out.insert("section".into(), Json::String(s.clone()));
            }
        }
        if let Some(Json::String(g)) = suggestion.get("gtd") {
            if VALID_GTD.contains(&g.as_str()) {
                out.insert("gtd".into(), Json::String(g.clone()));
            }
        }
        if let Some(v) = suggestion.get("order") {
            match v {
                Json::Number(n) => {
                    out.insert("order".into(), json!(n.as_i64().unwrap_or(0)));
                }
                Json::String(s) => {
                    if let Ok(i) = s.trim().parse::<i64>() {
                        out.insert("order".into(), json!(i));
                    }
                }
                _ => {}
            }
        }
        if let Some(Json::String(ms)) = suggestion.get("milestone") {
            if !ms.trim().is_empty() {
                out.insert("milestone".into(), Json::String(ms.trim().to_string()));
            }
        }
    }
    if let Some(Json::String(r)) = suggestion.get("rationale") {
        if !r.trim().is_empty() {
            out.insert("rationale".into(), Json::String(r.trim().to_string()));
        }
    }
    if let Some(Json::Array(arr)) = suggestion.get("checklist") {
        let items: Vec<Json> = arr
            .iter()
            .map(|x| match x {
                Json::String(s) => s.clone(),
                other => other.to_string(),
            })
            .filter(|s| !s.trim().is_empty())
            .take(4)
            .map(Json::String)
            .collect();
        out.insert("checklist".into(), Json::Array(items));
    }
    Json::Object(out)
}

pub fn current_fields(card: &Json) -> Json {
    let mut out = serde_json::Map::new();
    for k in [
        "title",
        "body",
        "mode",
        "priority",
        "section",
        "gtd",
        "order",
        "milestone",
    ] {
        out.insert(k.to_string(), card.get(k).cloned().unwrap_or(Json::Null));
    }
    Json::Object(out)
}
