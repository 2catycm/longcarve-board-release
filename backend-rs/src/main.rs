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
mod auth;
mod board;
mod comms;
mod core;
mod decisions;
mod doctor;
mod focus;
mod handlers;
mod model;
mod papers;
mod papers_diff;
mod plugins;
mod review;
mod revisions;
mod search;
mod store;
mod timelines;
mod utterances;
mod yamlutil;

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::Router;
use axum::routing::{delete, get, post};
use tower_http::compression::CompressionLayer;
use tower_http::cors::CorsLayer;

use handlers::AppState;

/// 本看板目录(backend-rs 的上一级),编译期确定,与运行时的挂载路径无关。
pub fn board_dir() -> PathBuf {
    let compiled = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| PathBuf::from("."));
    // 二进制是会被搬走的东西：编译机装完 Rust、编完，拷到另一台机器（或另一个挂载点）
    // 去跑是常态。编译期路径在本机不存在时，退回到「进程当前目录」，让 repo_root()
    // 继续往上找 revision_plan/；否则一台机器上的二进制会读到编译机的卡片目录。
    if compiled.is_dir() {
        compiled
    } else {
        std::env::current_dir().unwrap_or(compiled)
    }
}

/// Agent Channels 运行期状态目录。
///
/// 聊天日志每说一句话就变一次，放进 `revision_plan/` 会让工作区永远脏（卡 #101）。
/// 默认 `<repo>/.board/comms/`，写进 `.gitignore`；要留档用 `chat.py export` 导成 md 再提交。
/// `BOARD_COMMS_DIR` 可覆盖（测试、独立看板、共享主机各用各的）。
pub fn comms_dir(root: &Path) -> PathBuf {
    if let Ok(v) = std::env::var("BOARD_COMMS_DIR") {
        return PathBuf::from(v);
    }
    let dir = root.join(".board").join("comms");
    migrate_legacy_comms(&root.join("revision_plan").join("comms"), &dir);
    dir
}

/// 一次性迁移：老项目把聊天日志写在 `revision_plan/comms/`，升级后搬到新家。
///
/// 只搬聊天那一份（identities/channels/acks/messages/utterances），**不搬**
/// `card_revisions.jsonl`——那是卡片修订史，属于项目记录，留在版本库里。
/// 目标已存在就跳过，不覆盖任何已有数据。
fn migrate_legacy_comms(legacy: &Path, target: &Path) {
    if !legacy.is_dir() || target.exists() {
        return;
    }
    const CHAT_ENTRIES: [&str; 6] = [
        "identities.json",
        "channels.json",
        "acks.json",
        "messages",
        "utterances.jsonl",
        "utterances",
    ];
    if let Err(e) = fs::create_dir_all(target) {
        eprintln!("comms: 建 {} 失败：{e}；继续用旧路径", target.display());
        return;
    }
    for name in CHAT_ENTRIES {
        let from = legacy.join(name);
        if from.exists() {
            let to = target.join(name);
            let mut ok = false;
            if from.is_dir() {
                ok = copy_dir(&from, &to).is_ok();
            } else {
                ok = fs::copy(&from, &to).is_ok();
            }
            if !ok {
                eprintln!("comms: 迁移 {} 失败（保留旧文件）", from.display());
            }
        }
    }
    eprintln!(
        "comms: 已把聊天日志从 {} 迁到 {}（旧文件未删，确认后 git rm）",
        legacy.display(),
        target.display()
    );
}

fn copy_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let dest = to.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_dir(&entry.path(), &dest)?;
        } else {
            fs::copy(entry.path(), &dest)?;
        }
    }
    Ok(())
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
    board
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| PathBuf::from("."))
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
        .unwrap_or_else(|_| {
            cards_dir
                .parent()
                .unwrap_or(&root)
                .join(".board_focus.json")
        });

    let state = Arc::new(AppState {
        store: Arc::new(store::Store::new(cards_dir.clone())),
        timelines: Arc::new(timelines::TimelineStore::new(timelines_dir)),
        focus_path,
        ai_commit: Arc::new(ai_commit::AiCommit::new()),
        search: Arc::new(search::Engine::new(&cards_dir)),
        // Agent Channels 的日志:纯文本,但它是**运行期状态**,不该混进版本库(卡 #101):
        // 默认落 <repo>/.board/comms/(gitignore),可用 BOARD_COMMS_DIR 覆盖。
        comms: Arc::new(comms::CommsStore::new(comms_dir(&root))),
        // 卡片修订史与 stale 判定,见 src/revisions.rs。
        revisions: Arc::new(revisions::RevisionStore::new(root.clone())),
    });

    // 联邦工作区通过运行时清单发现本机 API 地址；不影响卡片和时间线数据。
    write_runtime_manifest(&root, &host, port);

    // 启动即在后台把 BM25 + 向量索引建好: 第一次搜索就能用混合检索。
    // 之后每 60 秒对一次 fingerprint,人/agent 改过的卡不必等下一次查询才进语义索引。
    // 不 await —— ollama 没起时这里会失败,但检索会自动落到 BM25,不能拖慢启动。
    {
        let st = state.clone();
        tokio::spawn(async move {
            loop {
                let snap = st.store.snapshot();
                let idx = st.search.index(snap.clone(), &st.store.cards_dir).await;
                st.search.kick_vectors(snap.clone(), idx);
                tokio::time::sleep(std::time::Duration::from_secs(60)).await;
            }
        });
    }

    let app = Router::new()
        .route("/api/auth/status", get(auth::status))
        .route("/api/auth/session", get(auth::status))
        .route("/api/auth/login", post(auth::login))
        .route("/api/auth/logout", post(auth::logout))
        .route("/api/auth/password", post(auth::set_password))
        .route("/api/auth/disable", post(auth::disable))
        .route("/api/auth/tokens", post(auth::create_token).delete(auth::revoke_tokens))
        .route("/api/review/workspace", get(review::workspace))
        .route("/api/review/comments", post(review::comment))
        .route(
            "/api/review/comments/{id}",
            axum::routing::patch(review::patch),
        )
        .route(
            "/api/review/cards/{id}",
            axum::routing::patch(review::patch_card),
        )
        .route("/api/review/import", post(review::import))
        .route("/api/review/meta", get(review::meta))
        .route("/api/review/meta/init", post(review::init_meta))
        .route("/api/review/translate", post(review::translate))
        .route(
            "/api/issues",
            get(handlers::list_issues).post(handlers::create_issue),
        )
        .route(
            "/api/issues/{id}",
            get(handlers::get_issue)
                .patch(handlers::patch_issue)
                .delete(handlers::delete_issue),
        )
        .route("/api/issues/{id}/raw", get(handlers::get_issue_raw))
        .route("/api/issues/{id}/revisions", get(handlers::issue_revisions))
        .route("/api/issues/{id}/toggle", post(handlers::toggle_issue))
        .route(
            "/api/issues/{id}/dependencies",
            post(handlers::add_dependency),
        )
        .route(
            "/api/issues/{id}/dependencies/{dep}",
            delete(handlers::remove_dependency),
        )
        .route("/api/issues/{id}/commits", post(handlers::link_commit))
        .route(
            "/api/issues/{id}/commits/{sha}",
            delete(handlers::unlink_commit),
        )
        .route("/api/issues/{id}/ai/enrich", post(handlers::enrich_issue))
        .route(
            "/api/issues/{id}/ai/enrich/stream",
            post(handlers::enrich_issue_stream),
        )
        .route(
            "/api/issues/{id}/ai-commit",
            post(handlers::start_ai_commit).get(handlers::ai_commit_status),
        )
        .route("/api/ai-commit/batch", post(handlers::batch_ai_commit))
        .route("/api/ai-commit", get(handlers::ai_commit_jobs))
        .route("/api/ai-commit/{job_id}", get(handlers::ai_commit_job))
        .route(
            "/api/timelines",
            get(handlers::list_timelines).post(handlers::create_timeline),
        )
        .route(
            "/api/timelines/{id}",
            get(handlers::get_timeline)
                .patch(handlers::patch_timeline)
                .delete(handlers::delete_timeline),
        )
        // Agent Channels P0: 身份 / 频道 / 消息 / 游标 inbox。见 src/comms.rs 与 design/agent-channels.md。
        .route(
            "/api/chat/identities",
            get(comms::list_identities).post(comms::create_identity),
        )
        .route(
            "/api/chat/identities/{handle}",
            axum::routing::patch(comms::patch_identity),
        )
        .route(
            "/api/chat/identities/{handle}/claim",
            post(comms::claim_lease),
        )
        .route(
            "/api/chat/identities/{handle}/heartbeat",
            post(comms::heartbeat),
        )
        .route(
            "/api/chat/identities/{handle}/release",
            post(comms::release_lease),
        )
        .route("/api/chat/identities/{handle}/brief", get(comms::brief))
        .route(
            "/api/chat/channels",
            get(comms::list_channels).post(comms::create_channel),
        )
        .route("/api/chat/channels/{slug}/join", post(comms::join_channel))
        // 归档：验收造的临时频道/身份跑完收走，归档 ≠ 删除（历史仍可读）。
        .route(
            "/api/chat/channels/{slug}/archive",
            post(comms::archive_channel),
        )
        .route(
            "/api/chat/identities/{handle}/archive",
            post(comms::archive_identity),
        )
        .route(
            "/api/chat/channels/{slug}/messages",
            get(comms::list_messages).post(comms::post_message),
        )
        .route("/api/chat/inbox", get(comms::inbox))
        .route("/api/chat/inbox/ack", post(comms::ack))
        // Utterance P0.5：人类原话入口即捕。见 src/utterances.rs 与 design/agent-channels.md §3.1。
        .route(
            "/api/utterances",
            get(utterances::list_utterances).post(utterances::create_utterance),
        )
        .route("/api/utterances/{id}", get(utterances::get_utterance))
        .route("/api/next", get(handlers::next_issues))
        // 检索: BM25 + 向量混合。改检索逻辑看 src/search.rs。
        .route("/api/search", get(handlers::search_cards))
        .route("/api/search/status", get(handlers::search_status))
        .route("/api/issues/{id}/similar", get(handlers::similar_issues))
        // 看板自身的抬头 / 副标 / 来源排序 / 外部论文关键词(读 BOARD.md)
        .route("/api/board", get(handlers::board))
        // 项目增强能力：AI 配置、关联项目导航和编号冲突修复。
        .route(
            "/api/ai-config",
            get(handlers::get_ai_config).put(handlers::put_ai_config),
        )
        .route("/api/ai-config/discover", post(handlers::discover_magpie))
        .route("/api/related", get(handlers::related))
        .route("/api/decisions", get(decisions::list))
        .route("/api/decisions/{id}", axum::routing::patch(decisions::patch))
        .route("/api/conflicts/resolve", post(handlers::resolve_conflict))
        // 论文预览保持 88 已验证的只读白名单实现。
        .route("/api/plugins", get(plugins::list))
        .route("/api/plugins/session", get(plugins::session))
        .route("/api/plugins/surfaces", get(plugins::surfaces))
        .route("/api/plugins/themes", get(plugins::themes))
        .route("/api/plugins/{id}/ui/{*path}", get(plugins::ui))
        .route("/api/plugins/{id}/openapi.json", get(plugins::openapi))
        .route("/api/plugins/discover", get(plugins::discover))
        .route("/api/plugins/{id}/plan", get(plugins::plan))
        .route("/api/plugins/updates", get(plugins::updates))
        .route("/api/plugins/store/update-plan", post(plugins::store_update_plan))
        .route("/api/plugins/store/update", post(plugins::store_update))
        .route("/api/plugins/{id}/update-plan", post(plugins::update_plan))
        .route("/api/plugins/refresh", post(plugins::refresh))
        .route("/api/plugins/install", post(plugins::install))
        .route("/api/plugins/update", post(plugins::update))
        .route("/api/papers", get(papers::list))
        .route("/api/papers/file", get(papers::file))
        .route("/api/papers/page", get(papers::page_image))
        .route("/api/papers/diff", get(papers_diff::diff))
        // Core 插件：变体发现、编译环境体检、受控编译。
        .route("/api/core/variants", get(core::variants))
        .route("/api/core/doctor", get(core::doctor))
        .route("/api/core/build", post(core::build))
        .route("/api/core/build/{id}", get(core::build_status))
        .route("/api/ide/status", get(core::ide_status))
        .route("/api/ide/install", post(core::ide_install))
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
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            auth::gate,
        ))
        .with_state(state)
        .layer(CompressionLayer::new())
        .layer(CorsLayer::permissive());

    let addr = format!("{}:{}", host, port);
    println!(
        "board-rs listening on http://{} (cards: {})",
        addr,
        cards_dir.display()
    );
    let listener = tokio::net::TcpListener::bind(&addr)
        .await
        .expect("bind failed");
    axum::serve(listener, app).await.expect("serve failed");
}

/// 把本看板后端的运行时坐标写到 `<repo_root>/revision_plan/.board_runtime.json`。
///
/// 关联项目的看板读这份文件来发现「对方后端此刻在哪」(host:port),从而把列表/建卡
/// 请求直接发过去。host 若绑在 0.0.0.0,对发现方没意义 —— 写回环 127.0.0.1,反正
/// 关联项目都在同一台机器上(靠 external_input 软链聚合)。
fn write_runtime_manifest(root: &std::path::Path, host: &str, port: u16) {
    let reachable_host = if host == "0.0.0.0" || host.is_empty() {
        "127.0.0.1"
    } else {
        host
    };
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
