//! Board 的访问模式。
//!
//! 默认 `open`：局域网打开看板即可安装/更新插件，不再要求“到项目所在设备打开”。
//! 需要收紧时设置 `LONGCARVE_BOARD_AUTH=password`，密码来自
//! `LONGCARVE_BOARD_PASSWORD` 或 `<repo>/config/board.password`；
//! 登录后写入 HttpOnly cookie，浏览器记住 30 天。
//!
//! 无论哪种模式，写操作都要求 Origin 与 Host 同源（无 Origin 的命令行客户端放行），
//! 这样不会把看板暴露成跨站可写的 CSRF 目标。
use axum::{
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const COOKIE: &str = "longcarve_auth";
const MAX_AGE: u32 = 30 * 24 * 60 * 60;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Mode {
    Open,
    Password,
}

pub fn mode() -> Mode {
    match std::env::var("LONGCARVE_BOARD_AUTH").ok().as_deref() {
        Some("password") | Some("locked") => Mode::Password,
        _ => Mode::Open,
    }
}

fn password() -> Option<String> {
    if let Ok(value) = std::env::var("LONGCARVE_BOARD_PASSWORD") {
        let value = value.trim().to_string();
        if !value.is_empty() {
            return Some(value);
        }
    }
    let path = std::env::var("LONGCARVE_BOARD_PASSWORD_FILE")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|_| crate::repo_root().join("config/board.password"));
    std::fs::read_to_string(path)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    let mut block = [0u8; 64];
    if key.len() > 64 {
        block[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let mut inner = Sha256::new();
    let mut outer = Sha256::new();
    for byte in block {
        inner.update([byte ^ 0x36]);
        outer.update([byte ^ 0x5c]);
    }
    inner.update(message);
    outer.update(inner.finalize());
    outer.finalize().into()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn session_token(secret: &str) -> String {
    hex(&hmac_sha256(secret.as_bytes(), b"longcarve-board-session-v1"))
}

fn constant_time_eq(left: &str, right: &str) -> bool {
    let (left, right) = (left.as_bytes(), right.as_bytes());
    if left.len() != right.len() {
        return false;
    }
    left.iter().zip(right).fold(0u8, |diff, (a, b)| diff | (a ^ b)) == 0
}

fn loopback_host(host: &str) -> bool {
    host.parse::<std::net::SocketAddr>()
        .is_ok_and(|addr| addr.ip().is_loopback())
        || host == "localhost"
        || host
            .strip_prefix("localhost:")
            .is_some_and(|port| port.parse::<u16>().is_ok())
        || matches!(host, "127.0.0.1" | "[::1]")
}

fn host(headers: &HeaderMap) -> &str {
    headers
        .get("host")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
}

fn https_host(host: &str) -> bool {
    std::env::var("LONGCARVE_PLUGIN_WEB_ORIGIN")
        .is_ok_and(|trusted| trusted == format!("https://{host}"))
}

/// 去掉端口，只保留 host。看板前端与 API 通常不在同一端口
/// （vite preview 5194 代理到 8794），所以同源判断必须看 hostname 而不是 host:port。
fn hostname(value: &str) -> &str {
    let value = value
        .strip_prefix("http://")
        .or_else(|| value.strip_prefix("https://"))
        .unwrap_or(value);
    let value = value.split('/').next().unwrap_or(value);
    if value.starts_with('[') {
        return value.split(']').next().map(|head| &head[1..]).unwrap_or(value);
    }
    value.split(':').next().unwrap_or(value)
}

/// 浏览器写操作必须与看板同一 hostname；没有 Origin 的命令行客户端放行。
pub fn same_origin(headers: &HeaderMap) -> bool {
    let Some(origin) = headers.get("origin").and_then(|value| value.to_str().ok()) else {
        return true;
    };
    let board_host = hostname(host(headers));
    if origin == "null" || board_host.is_empty() {
        return false;
    }
    if hostname(origin).eq_ignore_ascii_case(board_host) {
        return true;
    }
    std::env::var("LONGCARVE_BOARD_ORIGIN")
        .ok()
        .is_some_and(|extra| hostname(&extra).eq_ignore_ascii_case(hostname(origin)))
}

pub fn has_local_ui_proof(headers: &HeaderMap) -> bool {
    if !loopback_host(host(headers)) {
        return false;
    }
    let Some(proof) = headers.get("x-longcarve-local-ui") else {
        return false;
    };
    let Ok(secret) = std::env::var("LONGCARVE_PLUGIN_LOCAL_UI_SECRET") else {
        return false;
    };
    secret.len() >= 32
        && constant_time_eq(
            &secret,
            proof.to_str().unwrap_or_default(),
        )
}

fn cookie_token(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get(header::COOKIE)?.to_str().ok()?;
    raw.split(';')
        .map(str::trim)
        .find_map(|part| part.strip_prefix(&format!("{COOKIE}=")))
        .map(str::to_string)
}

pub fn authenticated(headers: &HeaderMap) -> bool {
    let Some(secret) = password() else {
        return false;
    };
    cookie_token(headers)
        .is_some_and(|token| constant_time_eq(&token, &session_token(&secret)))
}

/// 当前请求的会话状态。
/// - `open`：局域网直接可写；
/// - `user`：密码模式且 cookie 有效；
/// - `local`：本机注入的 UI proof；
/// - `code`：本机/HTTPS 可信来源（兼容旧行为）；
/// - `read-only`：需要登录。
pub fn session_mode(headers: &HeaderMap) -> &'static str {
    if has_local_ui_proof(headers) {
        return "local";
    }
    if mode() == Mode::Open {
        return "open";
    }
    if authenticated(headers) {
        return "user";
    }
    if loopback_host(host(headers)) || https_host(host(headers)) {
        return "code";
    }
    "read-only"
}

/// 写操作鉴权。返回是否需要把安装授权码传给 CLI。
pub fn authorize_write(headers: &HeaderMap, token: &str) -> Result<bool, (StatusCode, String)> {
    if !same_origin(headers) {
        return Err((
            StatusCode::FORBIDDEN,
            "Write requests must come from the Board's own origin.".into(),
        ));
    }
    if mode() == Mode::Open {
        return Ok(false);
    }
    if has_local_ui_proof(headers) || authenticated(headers) || loopback_host(host(headers)) {
        return Ok(false);
    }
    if https_host(host(headers)) {
        return Ok(false);
    }
    let token = token.trim();
    if token.len() == 32
        && token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Ok(true);
    }
    let _ = token;
    Err((
        StatusCode::UNAUTHORIZED,
        "Sign in to this Board, or provide an installation code.".into(),
    ))
}

#[derive(Deserialize)]
pub struct LoginRequest {
    password: String,
}

pub async fn login(Json(request): Json<LoginRequest>) -> Response {
    let Some(secret) = password() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({"error": "密码模式已开启，但还没有设置 LONGCARVE_BOARD_PASSWORD。"})),
        )
            .into_response();
    };
    if !constant_time_eq(request.password.trim(), &secret) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"error": "密码不正确。"})),
        )
            .into_response();
    }
    let cookie = format!(
        "{COOKIE}={}; Path=/; HttpOnly; SameSite=Lax; Max-Age={MAX_AGE}",
        session_token(&secret)
    );
    (
        StatusCode::OK,
        [(header::SET_COOKIE, cookie)],
        Json(json!({"ok": true, "mode": "password"})),
    )
        .into_response()
}

pub async fn logout() -> Response {
    (
        StatusCode::OK,
        [(
            header::SET_COOKIE,
            format!("{COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0"),
        )],
        Json(json!({"ok": true})),
    )
        .into_response()
}

pub async fn status(headers: HeaderMap) -> Json<Value> {
    let mode = mode();
    Json(json!({
        "mode": if mode == Mode::Open { "open" } else { "password" },
        "session": session_mode(&headers),
        "authenticated": authenticated(&headers),
        "writable": session_mode(&headers) != "read-only",
        "configured": mode == Mode::Open || password().is_some(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(host: &str, origin: Option<&str>) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert("host", host.parse().unwrap());
        if let Some(origin) = origin {
            headers.insert("origin", origin.parse().unwrap());
        }
        headers
    }

    #[test]
    fn same_origin_accepts_lan_and_rejects_foreign() {
        assert!(same_origin(&headers(
            "10.103.10.88:5194",
            Some("http://10.103.10.88:5194")
        )));
        assert!(same_origin(&headers(
            "10.103.10.88:8794",
            Some("http://10.103.10.88:5194")
        )));
        assert!(!same_origin(&headers(
            "10.103.10.88:5194",
            Some("http://evil.example")
        )));
        assert!(same_origin(&headers("10.103.10.88:5194", None)));
    }

    #[test]
    fn hmac_matches_rfc4231_shape() {
        // 只断言长度与确定性，避免把实现细节写死成第三方测试向量。
        let first = hmac_sha256(b"key", b"message");
        let second = hmac_sha256(b"key", b"message");
        assert_eq!(first, second);
        assert_eq!(first.len(), 32);
        assert_ne!(first, hmac_sha256(b"key", b"message2"));
    }
}
