//! 后台让本机 agent（Claude Code / Codex，默认由 AI 插件配置选择）替人做 commit + 回链。
//! 原先对应 Python `app/ai_commit.py`，该实现已于 2026-09-26 归档（见 _archive/backend_python_20260926/）。
//! 安全边界: 只提交与这张卡相关的文件、绝不 push、判断不出就 SKIP。
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::{Child, Command};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Value as Json, json};

pub fn log_dir() -> PathBuf {
    // 日志跟着 board 自身走,不管它被挂载在哪个路径下 ——
    // 以前这里假设自己叫 revision_board/, submodule 换个挂载点就写到别的目录去了。
    crate::board_dir().join(".logs").join("ai-commit")
}

fn agent_bin() -> String {
    std::env::var("BOARD_AI_AGENT_BIN")
        .ok()
        .filter(|bin| !bin.trim().is_empty())
        .unwrap_or_else(crate::ai_fill::configured_agent)
}

fn agent_args(bin: &str, prompt: &str, root: &std::path::Path) -> Vec<String> {
    let base = std::path::Path::new(bin)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(bin);
    if base.contains("claude") {
        return vec![
            "-p".to_string(),
            prompt.to_string(),
            "--output-format".to_string(),
            "text".to_string(),
            "--dangerously-skip-permissions".to_string(),
        ];
    }
    if base.contains("codex") {
        return vec![
            "exec".to_string(),
            "--sandbox".to_string(),
            "workspace-write".to_string(),
            "--approve-for-me".to_string(),
            "-C".to_string(),
            root.to_string_lossy().to_string(),
            prompt.to_string(),
        ];
    }
    // codewhale 及兼容的 `exec --auto` harness。
    vec!["exec".to_string(), "--auto".to_string(), prompt.to_string()]
}

pub struct Job {
    pub job_id: String,
    pub issue_id: i64,
    pub started_at: f64,
    pub log_path: String,
    pub hint: String,
    pub also_finish: bool,
    pub proc: Option<Child>,
    pub exit_code: Option<i32>,
    pub finished_at: Option<f64>,
    pub error: String,
}

pub struct AiCommit {
    pub jobs: Mutex<HashMap<String, Job>>,
    pub last_job_of: Mutex<HashMap<i64, String>>,
}

impl AiCommit {
    pub fn new() -> Self {
        Self {
            jobs: Mutex::new(HashMap::new()),
            last_job_of: Mutex::new(HashMap::new()),
        }
    }

    pub fn agent_available(&self) -> (bool, String) {
        let bin = agent_bin();
        let found = which(&bin);
        match found {
            Some(p) => (true, p),
            None => (
                false,
                format!("找不到 {}（可用 BOARD_AI_AGENT_BIN 或 AI 设置页的默认 Agent 指定）", bin),
            ),
        }
    }

    pub fn start(&self, issue: &Json, hint: &str, also_finish: bool) -> Result<String, String> {
        let (ok, why) = self.agent_available();
        if !ok {
            return Err(why);
        }
        let dir = log_dir();
        std::fs::create_dir_all(&dir).ok();
        let job_id = uuid::Uuid::new_v4().simple().to_string()[..8].to_string();
        let issue_id = issue.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
        let log_path = dir.join(format!("{}-{}.log", job_id, issue_id));
        let prompt = build_prompt(issue, hint, also_finish);
        let header = format!(
            "# card #{} {}\n# hint: {}\n# also_finish: {}\n\n{}\n\n===== agent 输出 =====\n",
            issue_id,
            issue.get("title").and_then(|v| v.as_str()).unwrap_or(""),
            hint,
            also_finish,
            prompt
        );
        let _ = std::fs::write(&log_path, header);
        let mut error = String::new();
        let mut exit_code: Option<i32> = None;
        let mut finished_at: Option<f64> = None;
        let proc = spawn_agent(&prompt, &log_path);
        let child = match proc {
            Ok(c) => Some(c),
            Err(e) => {
                error = format!("起不来 agent: {}", e);
                exit_code = Some(-1);
                finished_at = Some(now_f());
                None
            }
        };
        let job = Job {
            job_id: job_id.clone(),
            issue_id,
            started_at: now_f(),
            log_path: log_path.to_string_lossy().to_string(),
            hint: hint.to_string(),
            also_finish,
            proc: child,
            exit_code,
            finished_at,
            error,
        };
        self.jobs.lock().unwrap().insert(job_id.clone(), job);
        self.last_job_of
            .lock()
            .unwrap()
            .insert(issue_id, job_id.clone());
        Ok(job_id)
    }

    pub fn status(&self, job_id: &str, lines: usize) -> Option<Json> {
        let mut jobs = self.jobs.lock().unwrap();
        let job = jobs.get_mut(job_id)?;
        // 顺手刷新进程状态
        if job.exit_code.is_none() {
            if let Some(child) = job.proc.as_mut() {
                match child.try_wait() {
                    Ok(Some(st)) => {
                        job.exit_code = Some(st.code().unwrap_or(-1));
                        job.finished_at = Some(now_f());
                    }
                    Ok(None) => {}
                    Err(_) => {
                        job.exit_code = Some(-1);
                        job.finished_at = Some(now_f());
                    }
                }
            } else if job.error.is_empty() {
                // 进程句柄丢失但没记错误,按失败处理,免得永远显示 running
                job.exit_code = Some(-1);
                job.finished_at = Some(now_f());
            }
        }
        let elapsed = (job.finished_at.unwrap_or_else(now_f)) - job.started_at;
        let status_str = match job.exit_code {
            None => "running",
            Some(0) => "ok",
            Some(_) => "failed",
        };
        Some(json!({
            "job_id": job.job_id,
            "issue_id": job.issue_id,
            "status": status_str,
            "exit_code": job.exit_code,
            "elapsed": (elapsed * 10.0).round() / 10.0,
            "log_path": job.log_path,
            "tail": tail(&job.log_path, lines),
            "hint": job.hint,
            "also_finish": job.also_finish,
            "error": job.error,
        }))
    }

    pub fn status_of_issue(&self, issue_id: i64) -> Option<Json> {
        let job_id = self.last_job_of.lock().unwrap().get(&issue_id).cloned();
        match job_id {
            Some(j) => self.status(&j, 25),
            None => None,
        }
    }

    pub fn recent(&self, limit: usize) -> Vec<Json> {
        let mut v: Vec<(f64, String)> = {
            let jobs = self.jobs.lock().unwrap();
            jobs.iter()
                .map(|(k, j)| (j.started_at, k.clone()))
                .collect()
        };
        v.sort_by(|a, b| {
            b.0.partial_cmp(&a.0)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then(a.1.cmp(&b.1))
        });
        v.into_iter()
            .take(limit)
            .filter_map(|(_, job_id)| self.status(&job_id, 6))
            .collect()
    }

    pub fn running(&self) -> Vec<Json> {
        let ids: Vec<String> = {
            let jobs = self.jobs.lock().unwrap();
            jobs.iter()
                .filter(|(_, j)| j.exit_code.is_none())
                .map(|(k, _)| k.clone())
                .collect()
        };
        ids.into_iter().filter_map(|j| self.status(&j, 6)).collect()
    }
}

fn now_f() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

fn tail(path: &str, lines: usize) -> String {
    let text = match std::fs::read_to_string(path) {
        Ok(t) => t,
        Err(_) => return String::new(),
    };
    let all: Vec<&str> = text.lines().collect();
    let start = all.len().saturating_sub(lines);
    all[start..].join("\n")
}

fn which(bin: &str) -> Option<String> {
    if bin.contains('/') {
        return if std::path::Path::new(bin).exists() {
            Some(bin.to_string())
        } else {
            None
        };
    }
    for dir in std::env::var("PATH").unwrap_or_default().split(':') {
        let p = std::path::Path::new(dir).join(bin);
        if p.exists() {
            return Some(p.to_string_lossy().to_string());
        }
    }
    None
}

/// 起后台进程。用 `setsid` 包装,让后端重启也不打断它(与 Python 的 start_new_session 同效果)。
fn spawn_agent(prompt: &str, log_path: &std::path::Path) -> std::io::Result<Child> {
    let bin = agent_bin();
    let root = crate::repo_root();
    let log = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_path)?;
    let mut cmd = if which("setsid").is_some() {
        let mut c = Command::new("setsid");
        c.arg(&bin).args(agent_args(&bin, prompt, &root));
        c
    } else {
        let mut c = Command::new(&bin);
        c.args(agent_args(&bin, prompt, &root));
        c
    };
    cmd.current_dir(&root)
        .stdout(log.try_clone()?)
        .stderr(log)
        .stdin(std::process::Stdio::null())
        .spawn()
}

fn build_prompt(issue: &Json, hint: &str, also_finish: bool) -> String {
    let root = crate::repo_root().to_string_lossy().to_string();
    let skill = crate::repo_root()
        .join(".claude")
        .join("skills")
        .join("revision-board-cards")
        .join("board_card.py");
    let issue_id = issue.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
    let title = issue.get("title").and_then(|v| v.as_str()).unwrap_or("");
    let body: String = issue
        .get("body")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .replace('\n', " ")
        .chars()
        .take(500)
        .collect();
    let finish = if also_finish {
        format!(
            "最后执行 `python3 {} done {}` 把这张卡标成 done。",
            skill.to_string_lossy(),
            issue_id
        )
    } else {
        String::new()
    };
    format!(
        "你是看板「雕龙」的后台 agent。任务:给卡片 #{} 补一次 git commit 并回链。\n仓库根目录: {}\n\n卡片 #{}「{}」\n卡片正文摘要: {}\n{}\n\n按下面的顺序做,做完**只输出一行结果**,不要寒暄:\n\n1. `git -C {} status --porcelain` 看看有哪些改动。\n2. 只 `git add` **与这张卡直接相关**的文件。**绝对禁止** `git add -A` / `git add .`\n   / `git commit -a`;看板卡片 md 本身也算相关可以带上。\n   如果判断不出哪些文件属于这张卡,或没有任何相关改动,就**不要 commit**,\n   只输出 `SKIP: <一句原因>` 然后结束。\n3. `git -C {} commit -m \"<一句话中文摘要,说明改了什么>\n\nBoard: #{}\"`\n   —— commit message **必须**在正文末尾单独一行带上 `Board: #{}`,这是看板识别回链的依据。\n4. `python3 {} link {} $(git -C {} rev-parse HEAD)`\n   —— 把刚提交的 HEAD 回链到卡片。(多个 sha 就逐个 link)\n{}\n5. 输出一行:`RESULT: <sha>` 或 `SKIP: <原因>`。\n\n硬约束: 不要 push,不要改动与这张卡无关的文件,不要执行破坏性命令。",
        issue_id,
        root,
        issue_id,
        title,
        if body.is_empty() { "(无)" } else { &body },
        if hint.is_empty() {
            String::new()
        } else {
            format!("人的额外说明: {}", hint)
        },
        root,
        root,
        issue_id,
        issue_id,
        skill.to_string_lossy(),
        issue_id,
        root,
        finish,
    )
}
