//! Core 插件在看板侧的只读/受控入口：变体发现、环境体检、编译任务。
//!
//! 所有写操作只接受白名单参数：变体名来自磁盘发现，目标只允许 `pdfs` / `pngs`，
//! 命令以参数数组传给 `python3 longcarve/core/tools/variants.py`，不经过 shell。
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use axum::{extract::Path, Json};
use serde::Deserialize;
use serde_json::{json, Value};
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, BufReader};

use crate::handlers::AppError;

const ZONES: [&str; 3] = ["primary", "others", "history"];
const LOG_LIMIT: usize = 200_000;

fn core_dir() -> std::path::PathBuf {
    crate::repo_root().join("longcarve/core")
}

fn valid_variant(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 80
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

#[derive(Clone)]
struct Job {
    status: String,
    log: String,
    variant: String,
    target: String,
    started: String,
    finished: Option<String>,
}

fn jobs() -> &'static Mutex<HashMap<String, Job>> {
    static JOBS: OnceLock<Mutex<HashMap<String, Job>>> = OnceLock::new();
    JOBS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn truncate(log: &mut String) {
    if log.len() > LOG_LIMIT {
        let mut cut = log.len() - LOG_LIMIT;
        while cut < log.len() && !log.is_char_boundary(cut) {
            cut += 1;
        }
        *log = log[cut..].to_string();
    }
}

/// 扫描 `variants/<zone>/<id>/main*.tex`，与 Core 的 variants.py 同一约定。
pub async fn variants() -> Json<Value> {
    let root = crate::repo_root();
    let mut found = Vec::new();
    for zone in ZONES {
        let dir = root.join("variants").join(zone);
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        let mut ids: Vec<_> = entries
            .flatten()
            .filter(|entry| entry.path().is_dir())
            .filter_map(|entry| entry.file_name().into_string().ok())
            .filter(|name| valid_variant(name))
            .collect();
        ids.sort();
        for id in ids {
            let dir = dir.join(&id);
            let mut entries: Vec<String> = std::fs::read_dir(&dir)
                .into_iter()
                .flatten()
                .flatten()
                .filter_map(|entry| {
                    let path = entry.path();
                    if path.extension().and_then(|ext| ext.to_str()) != Some("tex") {
                        return None;
                    }
                    let stem = path.file_stem()?.to_str()?.to_string();
                    (stem == "main" || stem.starts_with("main-")).then_some(stem)
                })
                .collect();
            entries.sort();
            if entries.is_empty() {
                continue;
            }
            found.push(json!({
                "id": id,
                "zone": zone,
                "entries": entries,
                "primary": zone == "primary",
            }));
        }
    }
    let primary = found
        .iter()
        .find(|item| item["primary"] == true)
        .and_then(|item| item["id"].as_str())
        .unwrap_or("")
        .to_string();
    Json(json!({
        "primary": primary,
        "variants": found,
        "core": core_dir(),
        "variants_dir": root.join("variants"),
    }))
}

struct Probe {
    name: &'static str,
    command: &'static str,
    args: &'static [&'static str],
    hint: &'static str,
}

const PROBES: [Probe; 5] = [
    Probe {
        name: "make",
        command: "make",
        args: &["--version"],
        hint: "安装 Build Tools / Xcode Command Line Tools。",
    },
    Probe {
        name: "xelatex",
        command: "xelatex",
        args: &["--version"],
        hint: "安装 TeX Live（macOS: MacTeX；Linux: texlive-xetex）。",
    },
    Probe {
        name: "latexmk",
        command: "latexmk",
        args: &["-v"],
        hint: "安装 latexmk（TeX Live 自带；也可 apt install latexmk）。",
    },
    Probe {
        name: "biber",
        command: "biber",
        args: &["--version"],
        hint: "安装 biber（TeX Live 自带）；没有参考文献时可忽略。",
    },
    Probe {
        name: "python3",
        command: "python3",
        args: &["--version"],
        hint: "Core 的 variants.py 需要 Python 3.8+。",
    },
];

/// 编译环境体检。返回可执行的安装提示，而不是只给一个红色错误。
pub async fn doctor() -> Json<Value> {
    let mut checks = Vec::new();
    let mut ok = true;
    for probe in PROBES {
        let output = tokio::process::Command::new(probe.command)
            .args(probe.args)
            .stdin(Stdio::null())
            .output()
            .await;
        let (passed, version) = match output {
            Ok(output) => {
                let text = if output.stdout.is_empty() {
                    String::from_utf8_lossy(&output.stderr).to_string()
                } else {
                    String::from_utf8_lossy(&output.stdout).to_string()
                };
                (
                    output.status.success(),
                    text.lines().next().unwrap_or("").trim().to_string(),
                )
            }
            Err(_) => (false, String::new()),
        };
        if !passed {
            ok = false;
        }
        checks.push(json!({
            "name": probe.name,
            "ok": passed,
            "version": version,
            "hint": if passed { "" } else { probe.hint },
        }));
    }
    Json(json!({
        "ok": ok,
        "checks": checks,
        "core": core_dir(),
        "core_installed": core_dir().join("tools/variants.py").is_file(),
    }))
}

#[derive(Deserialize)]
pub struct BuildRequest {
    variant: String,
    #[serde(default)]
    target: String,
    #[serde(default)]
    sub: String,
}

/// 启动一次构建。只允许 pdfs / pngs，且变体必须已经存在于 variants/ 下。
pub async fn build(
    Json(request): Json<BuildRequest>,
) -> Result<Json<Value>, AppError> {
    if !valid_variant(&request.variant) {
        return Err(AppError::new(400, "Invalid variant ID."));
    }
    let target = match request.target.as_str() {
        "" | "pdfs" | "pdf" => "pdfs",
        "pngs" | "png" => "pngs",
        _ => return Err(AppError::new(400, "target must be pdfs or pngs")),
    };
    if !request.sub.is_empty() && !valid_variant(&request.sub) {
        return Err(AppError::new(400, "Invalid sub-entry name."));
    }
    let known = variants().await;
    let exists = known["variants"]
        .as_array()
        .into_iter()
        .flatten()
        .any(|item| item["id"].as_str() == Some(request.variant.as_str()));
    if !exists {
        return Err(AppError::new(404, "variant not found under variants/"));
    }
    let script = core_dir().join("tools/variants.py");
    if !script.is_file() {
        return Err(AppError::new(503, "Core plugin is not installed in this project."));
    }

    let id = uuid::Uuid::new_v4().to_string();
    let action = if target == "pngs" { "render" } else { "build" };
    jobs().lock().unwrap().insert(
        id.clone(),
        Job {
            status: "running".into(),
            log: String::new(),
            variant: request.variant.clone(),
            target: target.into(),
            started: crate::model::now_iso(),
            finished: None,
        },
    );

    let job_id = id.clone();
    let variant = request.variant.clone();
    let sub = request.sub.clone();
    tokio::spawn(async move {
        let mut command = tokio::process::Command::new("python3");
        command
            .arg(&script)
            .arg(action)
            .arg("--variant")
            .arg(&variant)
            .arg("--output")
            .arg("output")
            .current_dir(crate::repo_root())
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if !sub.is_empty() {
            command.arg("--sub").arg(&sub);
        }
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(error) => {
                if let Some(job) = jobs().lock().unwrap().get_mut(&job_id) {
                    job.status = "failed".into();
                    job.log = format!("无法启动编译器：{error}");
                    job.finished = Some(crate::model::now_iso());
                }
                return;
            }
        };
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let read_out = async {
            if let Some(stdout) = stdout {
                let mut lines = BufReader::new(stdout).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    if let Some(job) = jobs().lock().unwrap().get_mut(&job_id) {
                        job.log.push_str(&line);
                        job.log.push('\n');
                        truncate(&mut job.log);
                    }
                }
            }
        };
        let read_err = async {
            if let Some(stderr) = stderr {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    if let Some(job) = jobs().lock().unwrap().get_mut(&job_id) {
                        job.log.push_str(&line);
                        job.log.push('\n');
                        truncate(&mut job.log);
                    }
                }
            }
        };
        tokio::join!(read_out, read_err);
        let status = child.wait().await;
        if let Some(job) = jobs().lock().unwrap().get_mut(&job_id) {
            job.status = match status {
                Ok(status) if status.success() => "ok".into(),
                _ => "failed".into(),
            };
            job.finished = Some(crate::model::now_iso());
        }
    });

    Ok(Json(json!({
        "id": id,
        "status": "running",
        "variant": request.variant,
        "target": target,
    })))
}

pub async fn build_status(Path(id): Path<String>) -> Result<Json<Value>, AppError> {
    if !valid_variant(&id) {
        return Err(AppError::new(400, "Invalid job ID."));
    }
    let job = jobs().lock().unwrap().get(&id).cloned();
    match job {
        Some(job) => Ok(Json(json!({
            "id": id,
            "status": job.status,
            "log": job.log,
            "variant": job.variant,
            "target": job.target,
            "started": job.started,
            "finished": job.finished,
        }))),
        None => Err(AppError::new(404, "build job not found")),
    }
}
