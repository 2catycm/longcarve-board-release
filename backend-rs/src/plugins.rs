//! Board transport for the host's LongCarve plugin catalog.
use crate::handlers::AppError;
use axum::{Json, extract::{Path, Query}, http::HeaderMap};
use serde::Deserialize;
use serde_json::Value;
use std::{process::Stdio, time::Duration};
use tokio::{io::AsyncWriteExt, process::Command};

async fn invoke(args: &[&str], input: Option<&str>) -> Result<Json<Value>, AppError> {
    run("plugins.py", args, input).await
}

async fn run(script: &str, args: &[&str], input: Option<&str>) -> Result<Json<Value>, AppError> {
    let root = crate::repo_root();
    let script = root.join("longcarve/core/tools").join(script);
    if !script.is_file() || !root.join("plugins/catalog.json").is_file() {
        return Err(AppError::new(404, "This project has not adopted the LongCarve plugin catalog."));
    }
    let mut process = Command::new("python3")
        .current_dir(&root)
        .arg(script)
        .args(args)
        .env_remove("LONGCARVE_PLUGIN_LOCAL_UI_SECRET")
        .stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| AppError::new(500, "Unable to start the plugin manager."))?;
    if let Some(input) = input {
        let mut stdin = process.stdin.take().ok_or_else(|| AppError::new(500, "Unable to open plugin authorization input."))?;
        stdin.write_all(input.as_bytes()).await
            .map_err(|_| AppError::new(500, "Unable to pass plugin authorization."))?;
    }
    let result = tokio::time::timeout(Duration::from_secs(200), process.wait_with_output())
        .await
        .map_err(|_| AppError::new(504, "The GitHub plugin operation timed out."))?
        .map_err(|_| AppError::new(500, "The plugin manager failed."))?;
    if !result.status.success() {
        let error = String::from_utf8_lossy(&result.stderr);
        let status = if result.status.code() == Some(3) { 403 } else { 409 };
        return Err(AppError::new(status, error.lines().last().unwrap_or("Plugin operation failed.")));
    }
    let payload = serde_json::from_slice(&result.stdout)
        .map_err(|_| AppError::new(500, "Invalid response from the plugin manager."))?;
    Ok(Json(payload))
}

fn loopback_host(host: &str) -> bool {
    host.parse::<std::net::SocketAddr>().is_ok_and(|addr| addr.ip().is_loopback())
        || host == "localhost"
        || host.strip_prefix("localhost:").is_some_and(|port| port.parse::<u16>().is_ok())
        || matches!(host, "127.0.0.1" | "[::1]")
}

fn host(headers: &HeaderMap) -> &str {
    headers.get("host").and_then(|value| value.to_str().ok()).unwrap_or_default()
}

fn https_host(host: &str) -> bool {
    std::env::var("LONGCARVE_PLUGIN_WEB_ORIGIN")
        .is_ok_and(|trusted| trusted == format!("https://{host}"))
}

fn trusted_origin(headers: &HeaderMap) -> bool {
    let Some(origin) = headers.get("origin").and_then(|value| value.to_str().ok()) else {
        return false;
    };
    let host = host(headers);
    (loopback_host(host) && origin == format!("http://{host}"))
        || (https_host(host) && origin == format!("https://{host}"))
}

fn has_local_ui_proof(headers: &HeaderMap) -> bool {
    if !loopback_host(host(headers)) {
        return false;
    }
    let Some(proof) = headers.get("x-longcarve-local-ui") else {
        return false;
    };
    let Ok(secret) = std::env::var("LONGCARVE_PLUGIN_LOCAL_UI_SECRET") else {
        return false;
    };
    let secret = secret.as_bytes();
    let proof = proof.as_bytes();
    secret.len() >= 32 && secret.len() == proof.len()
        && secret.iter().zip(proof).fold(0u8, |diff, (a, b)| diff | (a ^ b)) == 0
}

pub async fn session(headers: HeaderMap) -> Json<Value> {
    let mode = if has_local_ui_proof(&headers) {
        "local"
    } else if loopback_host(host(&headers)) || https_host(host(&headers)) {
        "code"
    } else {
        "read-only"
    };
    Json(serde_json::json!({ "mode": mode }))
}

#[derive(Deserialize)]
pub struct DiscoveryQuery {
    #[serde(default)]
    query: String,
    source: Option<String>,
}

pub async fn discover(Query(query): Query<DiscoveryQuery>) -> Result<Json<Value>, AppError> {
    let source = query.source.as_deref().unwrap_or("all");
    if query.query.chars().count() > 80 || query.query.chars().any(char::is_control)
        || !matches!(source, "all" | "github" | "npm")
    {
        return Err(AppError::new(400, "Invalid community plugin filters."));
    }
    run("plugin_discovery.py", &["--query", &query.query, "--source", source], None).await
}

pub async fn list() -> Result<Json<Value>, AppError> {
    invoke(&["list"], None).await
}

pub async fn refresh() -> Result<Json<Value>, AppError> {
    invoke(&["refresh"], None).await
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 63
        && id.as_bytes()[0].is_ascii_lowercase()
        && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

pub async fn plan(Path(id): Path<String>) -> Result<Json<Value>, AppError> {
    if !valid_id(&id) {
        return Err(AppError::new(400, "Invalid plugin ID."));
    }
    invoke(&["plan", &id], None).await
}

#[derive(Deserialize)]
pub struct InstallRequest {
    id: String,
    token: Option<String>,
    plan: String,
}

pub async fn install(headers: HeaderMap, Json(request): Json<InstallRequest>) -> Result<Json<Value>, AppError> {
    if !trusted_origin(&headers) {
        return Err(AppError::new(403, "Install from a loopback browser or the configured HTTPS origin."));
    }
    if !valid_id(&request.id)
        || request.plan.len() != 64
        || !request.plan.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(AppError::new(400, "Invalid plugin ID or plan."));
    }
    if has_local_ui_proof(&headers) {
        return invoke(&["install", &request.id, "--expected-plan", &request.plan], None).await;
    }
    let token = request.token.as_deref().unwrap_or_default();
    if token.len() != 32
        || !token.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(AppError::new(403, "Provide an installation code or open the trusted local Board."));
    }
    invoke(&["install", &request.id, "--web", "--expected-plan", &request.plan], Some(token)).await
}

#[derive(Deserialize)]
pub struct UpdatesQuery {
    #[serde(default)]
    force: bool,
}

pub async fn updates(Query(query): Query<UpdatesQuery>) -> Result<Json<Value>, AppError> {
    if query.force {
        invoke(&["check-updates", "--force"], None).await
    } else {
        invoke(&["check-updates"], None).await
    }
}

#[derive(Deserialize)]
pub struct UpdatePlanRequest {
    tag: String,
}

fn valid_tag(tag: &str) -> bool {
    !tag.is_empty()
        && tag.len() <= 128
        && tag.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'/' | b'+' | b'-'))
        && !tag.contains("..")
        && !tag.contains("@{")
        && !tag.ends_with('/')
        && !tag.ends_with('.')
        && !tag.ends_with(".lock")
}

pub async fn update_plan(
    Path(id): Path<String>,
    Json(request): Json<UpdatePlanRequest>,
) -> Result<Json<Value>, AppError> {
    if !valid_id(&id) || !valid_tag(&request.tag) {
        return Err(AppError::new(400, "Invalid plugin ID or release tag."));
    }
    invoke(&["plan-update", &id, "--tag", &request.tag], None).await
}

#[derive(Deserialize)]
pub struct UpdateRequest {
    id: String,
    tag: String,
    token: Option<String>,
    plan: String,
}

fn authorize_write(headers: &HeaderMap, token: &str) -> Result<bool, AppError> {
    if !trusted_origin(headers) {
        return Err(AppError::new(403, "Update from a loopback browser or the configured HTTPS origin."));
    }
    if has_local_ui_proof(headers) {
        return Ok(false);
    }
    if token.len() != 32
        || !token.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(AppError::new(403, "Provide an authorization code or open the trusted local Board."));
    }
    Ok(true)
}

pub async fn update(
    headers: HeaderMap,
    Json(request): Json<UpdateRequest>,
) -> Result<Json<Value>, AppError> {
    if !valid_id(&request.id)
        || !valid_tag(&request.tag)
        || request.plan.len() != 64
        || !request.plan.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(AppError::new(400, "Invalid plugin ID, release tag or plan."));
    }
    let token = request.token.as_deref().unwrap_or_default();
    let web = authorize_write(&headers, token)?;
    if web {
        invoke(
            &[
                "update", &request.id, "--tag", &request.tag,
                "--expected-plan", &request.plan, "--web",
            ],
            Some(token),
        )
        .await
    } else {
        invoke(
            &[
                "update", &request.id, "--tag", &request.tag,
                "--expected-plan", &request.plan,
            ],
            None,
        )
        .await
    }
}

async fn run_store_update(tag: &str) -> Result<Json<Value>, AppError> {
    let root = crate::repo_root();
    let script = root.join("longcarve/board/scripts/store-update.sh");
    if !script.is_file() {
        return Err(AppError::new(404, "This Board checkout has no store-update helper."));
    }
    let result = tokio::time::timeout(
        Duration::from_secs(300),
        Command::new("sh")
            .arg(script)
            .arg(tag)
            .current_dir(&root)
            .env_remove("LONGCARVE_PLUGIN_LOCAL_UI_SECRET")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|_| AppError::new(500, "Unable to start the store update."))?
            .wait_with_output(),
    )
    .await
    .map_err(|_| AppError::new(504, "The store update timed out."))?
    .map_err(|_| AppError::new(500, "The store update failed."))?;
    if !result.status.success() {
        let error = String::from_utf8_lossy(&result.stderr);
        return Err(AppError::new(409, error.lines().last().unwrap_or("Store update failed.")));
    }
    serde_json::from_slice(&result.stdout)
        .map(Json)
        .map_err(|_| AppError::new(500, "Invalid response from the store update."))
}

pub async fn store_update_plan(
    Json(request): Json<UpdatePlanRequest>,
) -> Result<Json<Value>, AppError> {
    if !valid_tag(&request.tag) {
        return Err(AppError::new(400, "Invalid release tag."));
    }
    invoke(&["plan-update", "board", "--tag", &request.tag], None).await
}

pub async fn store_update(
    headers: HeaderMap,
    Json(request): Json<UpdateRequest>,
) -> Result<Json<Value>, AppError> {
    if !valid_tag(&request.tag)
        || request.plan.len() != 64
        || !request.plan.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(AppError::new(400, "Invalid release tag or plan."));
    }
    let token = request.token.as_deref().unwrap_or_default();
    authorize_write(&headers, token)?;
    let fresh = invoke(&["plan-update", "board", "--tag", &request.tag], None).await?;
    if fresh.0.get("plan").and_then(Value::as_str) != Some(request.plan.as_str()) {
        return Err(AppError::new(409, "The store update plan changed. Review it again."));
    }
    run_store_update(&request.tag).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(host: &str, origin: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert("host", host.parse().unwrap());
        headers.insert("origin", origin.parse().unwrap());
        headers
    }

    #[test]
    fn install_rejects_lan_and_cross_origin_requests() {
        assert!(trusted_origin(&headers("127.0.0.1:5188", "http://127.0.0.1:5188")));
        assert!(!trusted_origin(&headers("10.103.10.88:5196", "http://10.103.10.88:5196")));
        assert!(!trusted_origin(&headers("127.0.0.1:5188", "http://localhost:5188")));
        assert!(!trusted_origin(&HeaderMap::new()));
    }
}
