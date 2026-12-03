//! Board transport for the host's LongCarve plugin catalog.
use crate::handlers::AppError;
use axum::{Json, extract::Path, http::HeaderMap};
use serde::Deserialize;
use serde_json::Value;
use std::{process::Stdio, time::Duration};
use tokio::{io::AsyncWriteExt, process::Command};

async fn invoke(args: &[&str], input: Option<&str>) -> Result<Json<Value>, AppError> {
    let root = crate::repo_root();
    let script = root.join("longcarve/core/tools/plugins.py");
    if !script.is_file() || !root.join("plugins/catalog.json").is_file() {
        return Err(AppError::new(404, "This project has not adopted the LongCarve plugin catalog."));
    }
    let mut process = Command::new("python3")
        .current_dir(&root)
        .arg(script)
        .args(args)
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

fn trusted_origin(headers: &HeaderMap) -> bool {
    let Some(origin) = headers.get("origin").and_then(|value| value.to_str().ok()) else {
        return false;
    };
    let Some(host) = headers.get("host").and_then(|value| value.to_str().ok()) else {
        return false;
    };
    let url = format!("http://{host}");
    let loopback = host.parse::<std::net::SocketAddr>().is_ok_and(|addr| addr.ip().is_loopback())
        || host == "localhost"
        || host.strip_prefix("localhost:").is_some_and(|port| port.parse::<u16>().is_ok())
        || matches!(host, "127.0.0.1" | "[::1]");
    (loopback && origin == url)
        || std::env::var("LONGCARVE_PLUGIN_WEB_ORIGIN").is_ok_and(|trusted| {
            trusted.starts_with("https://") && origin == trusted && trusted == format!("https://{host}")
        })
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
    token: String,
    plan: String,
}

pub async fn install(headers: HeaderMap, Json(request): Json<InstallRequest>) -> Result<Json<Value>, AppError> {
    if !trusted_origin(&headers) {
        return Err(AppError::new(403, "Install from a loopback browser or the configured HTTPS origin."));
    }
    if !valid_id(&request.id)
        || request.plan.len() != 64
        || !request.plan.bytes().all(|b| b.is_ascii_hexdigit())
        || request.token.len() != 32
        || !request.token.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(AppError::new(400, "Invalid plugin ID or installation code."));
    }
    invoke(&["install", &request.id, "--web", "--expected-plan", &request.plan], Some(&request.token)).await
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
