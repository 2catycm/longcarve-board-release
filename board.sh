#!/usr/bin/env bash
# Revision Board 启停脚本 —— 生命周期全部交给 pm2。
#
# 命令:  start | stop | restart | status | logs | build | init
#   start    起后端(Rust API)+ 前端(Vite 看板), 幂等
#   stop     停两个进程
#   restart  重启两个进程(改了前端代码不用它, Vite 有 HMR; 改了 Rust 走 build)
#   status   pm2 进程表 + API 健康探活
#   logs     跟踪日志(可选: logs api | logs web)
#   build    重编 Rust 后端(改了 backend-rs/src 之后), 完成后自动 restart api
#   init     首次接入论文项目: 铺 BOARD.md 模板与示例卡(已存在的不覆盖)
#
# 进程分工(为什么是 pm2 + Vite 两层而不冲突):
#   pm2  管「进程活没活着」—— autorestart 就是 watchdog, 崩了自动拉起。
#   Vite 管「改代码后的热更新」—— HMR, pm2 全程不介入。
#   两个进程都 watch:false(见 ecosystem.config.cjs), 不让 pm2 的文件监听
#   去和 Vite 的 HMR 打架。
#
# 后端只有 Rust 一套(axum, 带缓存与索引)。Python(FastAPI)版已归档到
# deprecated/, 不再维护 —— 新功能只改 Rust。
set -eu

BOARD_DIR="$(cd "$(dirname "$0")" && pwd)"
RS_DIR="$BOARD_DIR/backend-rs"
RS_BIN="$RS_DIR/target/release/board-rs"
ECO="$BOARD_DIR/ecosystem.config.cjs"
LOG_DIR="$BOARD_DIR/.logs"

API_PORT="${BOARD_PORT:-8787}"
WEB_PORT="${FRONTEND_PORT:-8788}"
HOST="${BOARD_HOST:-0.0.0.0}"
# 探活用 127 没问题(本机回环一定通); 对外展示一律用局域网 IP。
API="http://127.0.0.1:$API_PORT"
API="http://127.0.0.1:$API_PORT"

# pm2 装在 nvm 的 node 目录下, 非交互 shell 的 PATH 里可能没有; 补一下。
command -v pm2 >/dev/null 2>&1 || PATH="$(dirname "$(command -v node 2>/dev/null || echo /usr/bin/node)")":$PATH
export PATH

# 本机第一个全局 IPv4, 仅用于打印可分享地址
lan_ip() { ip -4 -o addr show scope global 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | head -1; }
api_alive() { curl -s --max-time 2 "$API/api/stats" >/dev/null 2>&1; }

# 老文档/环境里残留 BOARD_BACKEND=python: 别静默失效, 把话说清楚。
if [ "${BOARD_BACKEND:-rust}" != "rust" ]; then
    echo "board.sh: BOARD_BACKEND=${BOARD_BACKEND} 已不支持 —— Python 后端已归档, 只剩 Rust。" >&2
    exit 2
fi

ensure_bin() {
    [ -x "$RS_BIN" ] && return 0
    echo "build: 二进制不存在, 现编 Rust 后端(release, 首次 1-2 分钟)..."
    PATH="$HOME/.cargo/bin:$PATH"; export PATH
    (cd "$RS_DIR" && cargo build --release) || {
        echo "build: Rust 编译失败, 没有可回退实现(Python 版已归档)。" >&2; exit 1
    }
}

print_access() {
    ip="$(lan_ip)"
    echo "  API  : http://$ip:$API_PORT/api/stats"
    echo "  Board: http://$ip:$WEB_PORT"
}

paper_root() {
    d="$BOARD_DIR"
    while :; do
        [ -d "$d/revision_plan" ] && { echo "$d"; return 0; }
        [ "$d" = "/" ] && break
        d="$(dirname "$d")"
    done
    dirname "$BOARD_DIR"
}

init_cards() {
    cards="${REVISION_CARDS_DIR:-$(paper_root)/revision_plan/cards}"
    board_md="$(dirname "$cards")/BOARD.md"
    mkdir -p "$cards"
    if [ -e "$board_md" ]; then echo "init: $board_md 已存在, 跳过"
    else cp "$BOARD_DIR/templates/BOARD.md" "$board_md"; echo "init: 写入 $board_md"; fi
    if [ -n "$(find "$cards" -name '*.md' -print -quit 2>/dev/null)" ]; then
        echo "init: $cards 里已有卡片, 不铺模板卡"; return 0
    fi
    cp -R "$BOARD_DIR/templates/cards/." "$cards"/
    echo "init: 已铺入模板示例卡(读完可删):"; find "$cards" -name '*.md' | sed 's|^|  |'
}

case "${1:-status}" in
    start)
        ensure_bin
        mkdir -p "$LOG_DIR"
        pm2 start "$ECO"
        pm2 save >/dev/null 2>&1 || true
        echo "---"; print_access
        ;;
    stop)
        pm2 stop "$ECO" 2>/dev/null || echo "board: 没有在跑的进程"
        ;;
    restart)
        ensure_bin
        pm2 restart "$ECO"
        echo "---"; print_access
        ;;
    build)
        PATH="$HOME/.cargo/bin:$PATH"; export PATH
        (cd "$RS_DIR" && cargo build --release)
        # 已托管则重启后端让新二进制生效; 没托管就只编译。
        pm2 restart board-api 2>/dev/null && echo "build: 已重启 board-api" || echo "build: 完成(未在运行, 用 ./board.sh start 启动)"
        ;;
    logs)
        case "${2:-}" in
            api) pm2 logs board-api ;;
            web) pm2 logs board-web ;;
            *)   pm2 logs ;;
        esac
        ;;
    status)
        pm2 list 2>/dev/null | grep -E 'board-(api|web)|name' || echo "board: pm2 未托管任何进程"
        echo "---"
        if api_alive; then echo "API  : UP"; else echo "API  : DOWN"; fi
        curl -s --max-time 2 "http://127.0.0.1:$WEB_PORT" >/dev/null 2>&1 \
            && echo "Board: UP" || echo "Board: DOWN"
        echo "---"; print_access
        ;;
    init) init_cards ;;
    promote)
        # 高可用双轨: 构建前端静态产物到 dist/,对外 nginx 指向它(改源码不白屏)。
        # 见 DEVELOPMENT.md。构建失败则不切换,稳定版保持旧 dist。
        echo "promote: 构建前端稳定版(dist/)..."
        ( cd "$BOARD_DIR/frontend" && BUILD_BASE=/board/ npx vite build ) || {
            echo "promote: 前端构建失败, 稳定版保持旧产物(未切换)。" >&2; exit 1
        }
        command -v nginx >/dev/null 2>&1 && nginx -s reload 2>/dev/null || true
        echo "promote: 完成。对外 /board/ 已指向新 dist/。预览版(/board-preview/)继续用 dev vite。"
        ;;
    *) echo "usage: $0 start|stop|restart|status|logs [api|web]|build|init|promote" >&2; exit 2 ;;
esac
