//! Board 的访问模式 —— 默认开门，需要时在看板里上锁。
//!
//! 三种状态：
//! - `open`（默认）：局域网打开就能看、能改、能装插件，不拿注册/登录挡人；
//! - `password`：在看板里设置一次密码后开启。浏览器拿 HttpOnly cookie 记 30 天，
//!   一次登录后续都免密；自动化用 `Authorization: Bearer lc_...`；
//! - 兼容旧部署：`LONGCARVE_BOARD_AUTH=password` + `LONGCARVE_BOARD_PASSWORD`
//!   仍然生效，但新项目不需要它。
//!
//! 无论哪种模式，写操作都要求 Origin 与 Host 同源（无 Origin 的命令行客户端放行），
//! 这样不会把看板暴露成跨站可写的 CSRF 目标。
//!
//! 凭据存 `<repo>/output/plugins/auth.json`（0600，gitignored）：
//! 密码只存加盐迭代哈希，API token 只存 sha256，改密会轮换签名 secret。
use std::path::PathBuf;
use std::sync::Arc;

use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::handlers::{AppError, AppState};

const COOKIE: &str = "lc_auth";
const MAX_AGE: u32 = 30 * 24 * 60 * 60;
const TTL_SECONDS: i64 = MAX_AGE as i64;
const ITERATIONS: u32 = 120_000;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Mode {
    Open,
    Password,
}

#[derive(Serialize, Deserialize, Default)]
struct AuthFile {
    #[serde(default)]
    schema_version: u32,
    #[serde(default)]
    enabled: bool,
    #[serde(default)]
    salt: String,
    #[serde(default)]
    hash: String,
    #[serde(default)]
    iterations: u32,
    #[serde(default)]
    secret: String,
    #[serde(default)]
    api_tokens: Vec<String>,
}

fn store_path() -> PathBuf {
    crate::repo_root().join("output/plugins/auth.json")
}

fn load() -> AuthFile {
    std::fs::read_to_string(store_path())
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

fn save(mut file: AuthFile) -> Result<AuthFile, AppError> {
    if file.schema_version == 0 {
        file.schema_version = 1;
    }
    if file.iterations == 0 {
        file.iterations = ITERATIONS;
    }
    if file.secret.is_empty() {
        file.secret = random_hex(32);
    }
    let path = store_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|error| AppError::new(500, format!("创建 auth 目录失败: {error}")))?;
    }
    let text = serde_json::to_string_pretty(&file)
        .map_err(|error| AppError::new(500, format!("序列化 auth 失败: {error}")))?;
    std::fs::write(&path, text)
        .map_err(|error| AppError::new(500, format!("写 {} 失败: {error}", path.display())))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(file)
}

fn random_hex(bytes: usize) -> String {
    // Uuid::new_v4 由 getrandom 填充,一次给 16 字节 —— 别一个字节生成一个 UUID。
    let mut raw = Vec::with_capacity(bytes.div_ceil(16) * 16);
    while raw.len() < bytes {
        raw.extend_from_slice(uuid::Uuid::new_v4().as_bytes());
    }
    hex(&raw[..bytes])
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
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

fn derive(salt: &str, password: &str, iterations: u32) -> String {
    let mut acc = Sha256::digest(format!("{salt}:{password}").as_bytes()).to_vec();
    for _ in 0..iterations {
        let mut round = Sha256::new();
        round.update(&acc);
        round.update(salt.as_bytes());
        acc = round.finalize().to_vec();
    }
    hex(&acc)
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
        && constant_time_eq(&secret, proof.to_str().unwrap_or_default())
}

/// 旧部署的密码来源；新项目走 auth.json。
fn legacy_password() -> Option<String> {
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

fn env_forced() -> bool {
    matches!(
        std::env::var("LONGCARVE_BOARD_AUTH").ok().as_deref(),
        Some("password") | Some("locked")
    )
}

/// 是否上锁。看板里设置的密码优先；旧环境变量只作为兜底。
pub fn mode() -> Mode {
    if load().enabled || (env_forced() && legacy_password().is_some()) {
        Mode::Password
    } else {
        Mode::Open
    }
}

fn verify_password(candidate: &str) -> bool {
    let file = load();
    if !file.hash.is_empty()
        && constant_time_eq(
            &derive(&file.salt, candidate, file.iterations.max(1)),
            &file.hash,
        )
    {
        return true;
    }
    legacy_password().is_some_and(|secret| constant_time_eq(candidate.trim(), &secret))
}

fn cookie_token(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get(header::COOKIE)?.to_str().ok()?;
    raw.split(';')
        .map(str::trim)
        .find_map(|part| part.strip_prefix(&format!("{COOKIE}=")))
        .map(str::to_string)
}

fn unhex(value: &str) -> Option<Vec<u8>> {
    if value.len() % 2 != 0 {
        return None;
    }
    (0..value.len())
        .step_by(2)
        .map(|index| u8::from_str_radix(&value[index..index + 2], 16).ok())
        .collect()
}

fn legacy_session_token(secret: &str) -> String {
    hex(&hmac_sha256(secret.as_bytes(), b"longcarve-board-session-v1"))
}

/// cookie = hex(payload).hex(sig)，payload = `name|expires`。
fn session_user(headers: &HeaderMap) -> Option<String> {
    let file = load();
    let token = cookie_token(headers)?;
    if !file.secret.is_empty() {
        if let Some((payload_hex, sig)) = token.split_once('.') {
            if let Ok(payload) = String::from_utf8(unhex(payload_hex)?) {
                let expected = hex(&hmac_sha256(file.secret.as_bytes(), payload.as_bytes()));
                if constant_time_eq(&expected, sig) {
                    let (name, expires) = payload.rsplit_once('|')?;
                    if expires.parse::<i64>().ok()? >= chrono::Utc::now().timestamp() {
                        return Some(if name.is_empty() {
                            "已登录".to_string()
                        } else {
                            name.to_string()
                        });
                    }
                }
            }
        }
    }
    if let Some(secret) = legacy_password() {
        if constant_time_eq(&token, &legacy_session_token(&secret)) {
            return Some("已登录".to_string());
        }
    }
    None
}

fn bearer_ok(headers: &HeaderMap) -> bool {
    let Some(value) = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let Some(token) = value.strip_prefix("Bearer ") else {
        return false;
    };
    let digest = hex(&Sha256::digest(token.trim().as_bytes()));
    load()
        .api_tokens
        .iter()
        .any(|saved| constant_time_eq(saved, &digest))
}

pub fn authenticated(headers: &HeaderMap) -> bool {
    if mode() == Mode::Open {
        return true;
    }
    session_user(headers).is_some() || bearer_ok(headers)
}

/// 当前请求的会话状态。
/// - `open`：局域网直接可写；
/// - `user`：密码模式且 cookie/token 有效；
/// - `local`：本机注入的 UI proof；
/// - `code`：本机/HTTPS 可信来源（兼容旧行为）；
/// - `read-only`：需要登录。
pub fn session_mode(headers: &HeaderMap) -> &'static str {
    if mode() == Mode::Open {
        return "open";
    }
    if has_local_ui_proof(headers) {
        return "local";
    }
    if session_user(headers).is_some() || bearer_ok(headers) {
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
    if has_local_ui_proof(headers)
        || session_user(headers).is_some()
        || bearer_ok(headers)
        || loopback_host(host(headers))
    {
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
    Err((
        StatusCode::UNAUTHORIZED,
        "Sign in to this Board, or provide an installation code.".into(),
    ))
}

const OPEN_PATHS: [&str; 6] = [
    "/api/auth/status",
    "/api/auth/session",
    "/api/auth/login",
    "/api/auth/logout",
    "/api/auth/password",
    "/api/auth/disable",
];

/// 保护除登录/状态以外的全部 API。静态资源与 SPA 本身不拦。
pub async fn gate(State(_state): State<Arc<AppState>>, request: Request, next: Next) -> Response {
    let path = request.uri().path().to_string();
    let open = !path.starts_with("/api/") || OPEN_PATHS.contains(&path.as_str());
    if open || authenticated(request.headers()) {
        return next.run(request).await;
    }
    let body = json!({ "error": "需要登录", "auth_required": true });
    (StatusCode::UNAUTHORIZED, Json(body)).into_response()
}

#[derive(Deserialize)]
pub struct LoginRequest {
    password: String,
    #[serde(default)]
    name: String,
}

pub async fn login(Json(body): Json<LoginRequest>) -> Response {
    if mode() == Mode::Open {
        return (StatusCode::OK, Json(json!({"ok": true, "mode": "open"}))).into_response();
    }
    if !verify_password(&body.password) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"error": "密码不正确。"})),
        )
            .into_response();
    }
    let name = body.name.trim().chars().take(40).collect::<String>();
    let payload = format!("{name}|{}", chrono::Utc::now().timestamp() + TTL_SECONDS);
    let secret = match load().secret {
        secret if !secret.is_empty() => secret,
        _ => save(load()).map(|file| file.secret).unwrap_or_default(),
    };
    let token = format!(
        "{}.{}",
        hex(payload.as_bytes()),
        hex(&hmac_sha256(secret.as_bytes(), payload.as_bytes()))
    );
    let cookie = format!("{COOKIE}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={MAX_AGE}");
    let mut response = Json(json!({ "ok": true, "mode": "password", "user": name })).into_response();
    if let Ok(value) = header::HeaderValue::from_str(&cookie) {
        response.headers_mut().insert(header::SET_COOKIE, value);
    }
    response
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
    let file = load();
    let mode = mode();
    Json(json!({
        "mode": if mode == Mode::Open { "open" } else { "password" },
        "enabled": mode == Mode::Password,
        "session": session_mode(&headers),
        "authenticated": session_user(&headers).is_some() || bearer_ok(&headers),
        "user": session_user(&headers),
        "has_password": !file.hash.is_empty() || legacy_password().is_some(),
        "tokens": file.api_tokens.len(),
        "writable": session_mode(&headers) != "read-only",
    }))
}

#[derive(Deserialize)]
pub struct PasswordRequest {
    #[serde(default)]
    current: String,
    next: String,
}

/// 设置或修改访问密码。没有密码时允许直接设置（首次上锁）。
pub async fn set_password(Json(body): Json<PasswordRequest>) -> Result<Json<Value>, AppError> {
    if body.next.chars().count() < 6 {
        return Err(AppError::new(422, "密码至少 6 位"));
    }
    if (!body.current.is_empty() || mode() == Mode::Password) && !verify_password(&body.current) {
        return Err(AppError::new(401, "当前密码不对"));
    }
    let mut file = load();
    file.salt = random_hex(16);
    file.iterations = ITERATIONS;
    file.hash = derive(&file.salt, &body.next, ITERATIONS);
    file.enabled = true;
    file.secret = random_hex(32); // 改密后所有旧会话失效
    save(file)?;
    Ok(Json(json!({ "ok": true, "enabled": true })))
}

#[derive(Deserialize)]
pub struct DisableRequest {
    #[serde(default)]
    current: String,
}

pub async fn disable(Json(body): Json<DisableRequest>) -> Result<Json<Value>, AppError> {
    if mode() == Mode::Password && !verify_password(&body.current) {
        return Err(AppError::new(401, "密码不对"));
    }
    let mut file = load();
    file.enabled = false;
    save(file)?;
    Ok(Json(json!({ "ok": true, "enabled": false })))
}

pub async fn create_token() -> Result<Json<Value>, AppError> {
    if mode() == Mode::Open {
        return Err(AppError::new(400, "先设置访问密码再签发 token"));
    }
    let token = format!("lc_{}", random_hex(24));
    let mut file = load();
    if file.secret.is_empty() {
        file.secret = random_hex(32);
    }
    file.api_tokens.push(hex(&Sha256::digest(token.as_bytes())));
    save(file)?;
    Ok(Json(json!({ "token": token })))
}

pub async fn revoke_tokens() -> Result<Json<Value>, AppError> {
    let mut file = load();
    file.api_tokens.clear();
    save(file)?;
    Ok(Json(json!({ "ok": true, "tokens": 0 })))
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
        let first = hmac_sha256(b"key", b"message");
        let second = hmac_sha256(b"key", b"message");
        assert_eq!(first, second);
        assert_eq!(first.len(), 32);
        assert_ne!(first, hmac_sha256(b"key", b"message2"));
        let key = [0x0bu8; 20];
        assert_eq!(
            hex(&hmac_sha256(&key, b"Hi There")),
            "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"
        );
    }

    #[test]
    fn password_derivation_is_stable_and_salted() {
        assert_eq!(derive("s1", "hunter2", 10), derive("s1", "hunter2", 10));
        assert_ne!(derive("s1", "hunter2", 10), derive("s2", "hunter2", 10));
    }

    #[test]
    fn constant_time_compare_works() {
        assert!(constant_time_eq("abcd", "abcd"));
        assert!(!constant_time_eq("abcd", "abce"));
        assert!(!constant_time_eq("abc", "abcd"));
    }

    #[test]
    fn random_hex_uses_more_than_one_byte_of_entropy() {
        let a = random_hex(32);
        let b = random_hex(32);
        assert_eq!(a.len(), 64);
        assert_ne!(a, b);
        assert!(a[..16].chars().any(|c| c != a.chars().next().unwrap()));
    }
}
