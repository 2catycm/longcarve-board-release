//! 雕龙看板后端 —— 唯一的实现。早年的 Python/FastAPI 版(端口相同、端点等价)
//! 已于 2026-09 归档(见 deprecated/backend_python_20260805/),
//! 没有第二套可切回:新功能只在这里改。
//!
//! 环境变量:
//! - `REVISION_CARDS_DIR`     卡片目录(测试时指向独立副本,默认 `revision_plan/cards`)
//! - `REVISION_TIMELINES_DIR` 时间线目录(默认 `revision_plan/timelines`)
//! - `BOARD_FOCUS_FILE`       番茄钟状态文件(默认 `<cards>/../.board_focus.json`)
//! - `BOARD_REPO_ROOT`        仓库根(AI commit 用,默认由编译路径推导)
mod ai_commit;
mod ai_fill;
mod api;
mod board;
mod doctor;
mod focus;
mod handlers;
mod model;
mod store;
mod timelines;
mod yamlutil;

use std::path::PathBuf;
use std::sync::Arc;

use axum::routing::{delete, get, post};
use axum::Router;
use tower_http::cors::CorsLayer;

use handlers::AppState;

/// 本看板目录(backend-rs 的上一级),编译期确定,与运行时的挂载路径无关。
pub fn board_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| PathBuf::from("."))
}

/// 论文仓的根。
///
/// 看板是 submodule,**挂载点由宿主项目决定**(`longcarve/board`、`revision_board/`、
/// 别的什么都行),所以不能靠"上溯两级"这种姿势:换成 `longcarve/board` 后上溯两级
/// 就落到 `longcarve/` 去了。做法是从看板目录往上走,找第一个带 `revision_plan/`
/// 的祖先(卡片就住在那儿);找不到(看板单独克隆出来跑)就退回上溯两级。
pub fn repo_root() -> PathBuf {
    if let Ok(v) = std::env::var("BOARD_REPO_ROOT") {
        return PathBuf::from(v);
    }
    let board = board_dir();
    let mut cur = board.clone();
    loop {
        if cur.join("revision_plan").is_dir() {
            return cur;
        }
        if !cur.pop() {
            break;
        }
    }
    board.parent().map(|p| p.to_path_buf()).unwrap_or_else(|| PathBuf::from("."))
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    let mut port: u16 = 8788;
    let mut host = std::env::var("BOARD_HOST").unwrap_or_else(|_| "127.0.0.1".to_string());
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--port" => {
                if let Some(v) = args.get(i + 1) {
                    port = v.parse().unwrap_or(port);
                }
                i += 2;
            }
            "--host" => {
                if let Some(v) = args.get(i + 1) {
                    host = v.clone();
                }
                i += 2;
            }
            _ => i += 1,
        }
    }

    let root = repo_root();
    let cards_dir = std::env::var("REVISION_CARDS_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| root.join("revision_plan").join("cards"));
    let timelines_dir = std::env::var("REVISION_TIMELINES_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| root.join("revision_plan").join("timelines"));
    // 编号体检: `board-rs doctor [--fix]`(见 ./board.sh doctor)。
    // 走完就退出,不起来服务。
    if args.iter().any(|a| a == "doctor") {
        let fix = args.iter().any(|a| a == "--fix");
        std::process::exit(doctor::run(&cards_dir, fix));
    }

    let focus_path = std::env::var("BOARD_FOCUS_FILE")
        .map(PathBuf::from)
        .unwrap_or_else(|_| cards_dir.parent().unwrap_or(&root).join(".board_focus.json"));

    let state = Arc::new(AppState {
        store: Arc::new(store::Store::new(cards_dir.clone())),
        timelines: Arc::new(timelines::TimelineStore::new(timelines_dir)),
        focus_path,
        ai_commit: Arc::new(ai_commit::AiCommit::new()),
    });

    // 运行时清单: 把「本看板后端跑在哪个 host:port」落到 revision_plan/.board_runtime.json,
    // 供关联项目的看板发现本项目的 API base(见 /api/related)。进程退出不清理 —— 对方靠探活
    // 判断存活,留个旧文件没副作用,反而省掉一个 ctrl-C 清理钩子。
    write_runtime_manifest(&root, &host, port);

    let app = Router::new()
        .route("/api/issues", get(handlers::list_issues).post(handlers::create_issue))
        .route(
            "/api/issues/{id}",
            get(handlers::get_issue).patch(handlers::patch_issue).delete(handlers::delete_issue),
        )
        .route("/api/issues/{id}/raw", get(handlers::get_issue_raw))
        .route("/api/issues/{id}/toggle", post(handlers::toggle_issue))
        .route("/api/issues/{id}/dependencies", post(handlers::add_dependency))
        .route("/api/issues/{id}/dependencies/{dep}", delete(handlers::remove_dependency))
        .route("/api/issues/{id}/commits", post(handlers::link_commit))
        .route("/api/issues/{id}/commits/{sha}", delete(handlers::unlink_commit))
        .route("/api/issues/{id}/ai/enrich", post(handlers::enrich_issue))
        .route("/api/issues/{id}/ai/enrich/stream", post(handlers::enrich_issue_stream))
        .route(
            "/api/issues/{id}/ai-commit",
            post(handlers::start_ai_commit).get(handlers::ai_commit_status),
        )
        .route("/api/ai-commit/batch", post(handlers::batch_ai_commit))
        .route("/api/ai-commit", get(handlers::ai_commit_jobs))
        .route("/api/ai-commit/{job_id}", get(handlers::ai_commit_job))
        .route("/api/timelines", get(handlers::list_timelines).post(handlers::create_timeline))
        .route(
            "/api/timelines/{id}",
            get(handlers::get_timeline).patch(handlers::patch_timeline).delete(handlers::delete_timeline),
        )
        .route("/api/next", get(handlers::next_issues))
        // 看板自身的抬头 / 副标 / 来源排序 / 外部论文关键词(读 BOARD.md)
        .route("/api/board", get(handlers::board))
        // AI 模型配置: 前端设置界面读写(落 revision_plan/.board_ai_config.json)
        .route("/api/ai-config", get(handlers::get_ai_config).put(handlers::put_ai_config))
        // 关联项目联邦: 读本仓 BOARD.md 的 related,探活对方 .board_runtime.json
        .route("/api/related", get(handlers::related))
        // 论文产物 PDF: 列表 + 取文件(路径白名单,防穿越)
        .route("/api/papers", get(handlers::papers).put(handlers::put_papers))
        .route("/api/papers/file", get(handlers::paper_file))
        // id 冲突自动修复: 把撞号的卡重编到新号(保留一张,其余 renumber)
        .route("/api/conflicts/resolve", post(handlers::resolve_conflict))
        .route("/api/groups", get(handlers::groups))
        .route("/api/stats", get(handlers::stats))
        // 图表交叉引用: label -> 编号(读 output/label_numbers.json,供前端渲染)
        .route("/api/labels", get(handlers::labels))
        .route("/api/focus", get(handlers::get_focus))
        .route("/api/focus/start", post(handlers::start_focus))
        .route("/api/focus/break", post(handlers::start_break))
        .route("/api/focus/stop", post(handlers::stop_focus))
        .route("/api/focus/note", post(handlers::add_note))
        .route("/api/focus/assign", post(handlers::assign_focus))
        .with_state(state)
        .layer(CorsLayer::permissive());

    let addr = format!("{}:{}", host, port);
    println!("board-rs listening on http://{} (cards: {})", addr, cards_dir.display());
    let listener = tokio::net::TcpListener::bind(&addr).await.expect("bind failed");
    axum::serve(listener, app).await.expect("serve failed");
}

/// 把本看板后端的运行时坐标写到 `<repo_root>/revision_plan/.board_runtime.json`。
///
/// 关联项目的看板读这份文件来发现「对方后端此刻在哪」(host:port),从而把列表/建卡
/// 请求直接发过去。host 若绑在 0.0.0.0,对发现方没意义 —— 写回环 127.0.0.1,反正
/// 关联项目都在同一台机器上(靠 external_input 软链聚合)。
fn write_runtime_manifest(root: &std::path::Path, host: &str, port: u16) {
    let reachable_host = if host == "0.0.0.0" || host.is_empty() { "127.0.0.1" } else { host };
    let started_at = chrono::Local::now().to_rfc3339();
    let manifest = serde_json::json!({
        "host": reachable_host,
        "port": port,
        "pid": std::process::id(),
        "repo_root": root.to_string_lossy(),
        "api_base": format!("http://{}:{}", reachable_host, port),
        "started_at": started_at,
    });
    let dir = root.join("revision_plan");
    if !dir.is_dir() {
        return; // 没有 revision_plan 的裸克隆: 没人会来发现它,跳过
    }
    let path = dir.join(".board_runtime.json");
    if let Ok(text) = serde_json::to_string_pretty(&manifest) {
        if let Err(e) = std::fs::write(&path, text) {
            eprintln!("warn: 写运行时清单失败 {}: {}", path.display(), e);
        }
    }
}
