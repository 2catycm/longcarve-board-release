#!/bin/sh
# Revision Board 启停脚本(幂等)。用法: ./board.sh up|down|status
# agent 只需要后端(REST API, 端口 8787);前端看板(5188)是给人看的,可选。
set -eu

BOARD_DIR="$(cd "$(dirname "$0")" && pwd)"
FRONTEND_DIR="$BOARD_DIR/frontend"
API_PORT="${BOARD_PORT:-8787}"
WEB_PORT="${FRONTEND_PORT:-5188}"
API="http://127.0.0.1:$API_PORT"
LOG_DIR="$BOARD_DIR/.logs"

# 后端只有一套: backend-rs(axum,带缓存与索引,
# /api/issues 350ms -> 9ms)。原来的 Python(FastAPI)版已归档到
# deprecated/backend_python_20260805,端点 100% 覆盖,不再维护 ——
# 新功能只改 Rust,别再去动归档那份。
ARCHIVE_DIR="$BOARD_DIR/deprecated/backend_python_20260926"
RS_DIR="$BOARD_DIR/backend-rs"

# 共享机器上不同发行版的 glibc 不同，不能共用一个 release 二进制；按
# hostname + glibc 版本分目录编译，各机器互不覆盖。
host_key() {
    host=$(hostname 2>/dev/null || echo host)
    libc=$(getconf GNU_LIBC_VERSION 2>/dev/null || echo unknown-libc)
    printf '%s' "$host-$libc" | tr -cs 'A-Za-z0-9._-' '-'
}
RS_TARGET_DIR="${LONGCARVE_BOARD_TARGET_DIR:-$RS_DIR/target/by-host/$(host_key)}"
RS_BIN="$RS_TARGET_DIR/release/board-rs"
WEB_MODE="${BOARD_WEB_MODE:-dev}"

# 老脚本/老文档里还在写 BOARD_BACKEND=python:别让它静默失效,把话说清楚。
if [ "${BOARD_BACKEND:-rust}" != "rust" ]; then
    echo "board.sh: BOARD_BACKEND=${BOARD_BACKEND} 已不支持 —— Python 后端已归档,只剩 Rust 一套。" >&2
    echo "          归档件在 $ARCHIVE_DIR/README.md;要回滚请用 git 把该 commit revert。" >&2
    exit 2
fi

# 监听地址: 默认 0.0.0.0(局域网可访问); 只想本机访问时 BOARD_HOST=127.0.0.1 ./board.sh up
HOST="${BOARD_HOST:-0.0.0.0}"

# 本机第一个全局 IPv4, 仅用于打印可分享的地址
lan_ip() {
    ip -4 -o addr show scope global 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | head -1
}

api_alive() {
    curl -fsS --max-time 2 "$API/api/stats" >/dev/null 2>&1
}

port_busy() {
    port="$1"
    if command -v ss >/dev/null 2>&1; then
        ss -ltn 2>/dev/null | awk -v p=":$port" '$4 ~ p"$" {found=1} END {exit !found}'
    else
        lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1
    fi
}

port_hint() {
    candidate=8800
    while [ "$candidate" -lt 8900 ]; do
        port_busy "$candidate" || { echo "$candidate"; return 0; }
        candidate=$((candidate + 1))
    done
    echo "no-free-port"
}

# 端口 8787 上现在跑的是不是 board-rs(给人一个明确口径:
# 端口被别的东西占了时,status 会说 unknown 而不是假装后端在跑)
running_backend() {
    if ss -ltnp 2>/dev/null | grep ":$API_PORT " | grep -q "board-rs"; then
        echo "rust"
    else
        echo "unknown"
    fi
}

prepare_local_plugin_ui() {
    case "$HOST" in 127.0.0.1|::1) ;; *) return 0 ;; esac
    mkdir -p "$LOG_DIR"
    LONGCARVE_PLUGIN_LOCAL_UI_SECRET="$(python3 - "$LOG_DIR/plugin-ui.key" <<'PYKEY'
import os
from pathlib import Path
import secrets
import sys
import tempfile

key = Path(sys.argv[1])
if not key.is_file():
    with tempfile.NamedTemporaryFile(dir=key.parent, delete=False) as temporary:
        temporary.write(secrets.token_urlsafe(32).encode("ascii"))
    try:
        os.link(temporary.name, key)
    except FileExistsError:
        pass
    finally:
        os.unlink(temporary.name)
print(key.read_text(encoding="ascii").strip())
PYKEY
)"
    export LONGCARVE_PLUGIN_LOCAL_UI_SECRET
}

backend_up() {
    if api_alive; then
        echo "backend: already running at $API ($(running_backend))"
        return 0
    fi
    if port_busy "$API_PORT"; then
        if [ "$(running_backend)" = "rust" ]; then
            echo "backend: board-rs is listening on $API_PORT but /api/stats is unhealthy." >&2
            echo "         check $LOG_DIR/backend.log, or ./board.sh restart-api" >&2
        else
            echo "backend: port $API_PORT is already in use by another process." >&2
            echo "         retry with: BOARD_PORT=$(port_hint) ./board.sh up" >&2
        fi
        return 1
    fi
    rust_up
}

# 二进制缺失、或比源码旧,都要重编。git checkout 会刷新源码 mtime,
# 所以升级 board 后 `up` 不会悄悄继续跑旧后端(实测升级后 /api/auth/status 仍 404)。
needs_build() {
    [ -x "$RS_BIN" ] || return 0
    [ -n "$(find "$RS_DIR/src" "$RS_DIR/Cargo.toml" -newer "$RS_BIN" -print -quit 2>/dev/null)" ]
}

rust_up() {
    prepare_local_plugin_ui
    if needs_build; then
        # 二进制不存在或落后于源码就现编(编译产物是可再生产的,不应被跨版本复用)
        echo "backend: 编译 Rust 后端(release,首次 1-2 分钟)..."
        PATH="$HOME/.cargo/bin:$PATH"
        export PATH
        export CARGO_TARGET_DIR="$RS_TARGET_DIR"
        # 没有第二套可回退了(Python 版已归档):编译失败就直接失败,
        # 别悄悄起一个行为可能不一致的旧实现。
        if ! (cd "$RS_DIR" && cargo build --release); then
            echo "backend: Rust 后端编译失败,没有可回退的实现(Python 版已归档到 $ARCHIVE_DIR)" >&2
            return 1
        fi
    fi
    mkdir -p "$LOG_DIR"
    ( cd "$RS_DIR"; nohup "$RS_BIN" --host "$HOST" --port "$API_PORT" \
        >"$LOG_DIR/backend.log" 2>&1 & echo $! > "$LOG_DIR/backend.pid" )
    for _ in 1 2 3 4 5 6 7 8 9 10; do
        api_alive && {
            echo "backend: started [rust] on $HOST:$API_PORT (log: $LOG_DIR/backend.log)"
            # Rust 后端没有 FastAPI 自带的 /docs(实测 404),给个一定能开的接口
            [ "$HOST" = "127.0.0.1" ] || echo "backend: LAN -> http://$(lan_ip):$API_PORT/api/stats"
            return 0
        }
        sleep 1
    done
    echo "backend: FAILED to start [rust], see $LOG_DIR/backend.log" >&2
    tail -5 "$LOG_DIR/backend.log" >&2 || true
    return 1
}

frontend_up() {
    prepare_local_plugin_ui
    # vite 的 /api 代理跟随 BOARD_PORT,缺省会回退 8787 —— 同一台机器上多项目并存时,
    # 漏传就会把 A 项目的界面接到 B 项目的后端(实测: thesis 的 5194 显示了 LoRA's ARK)。
    # 前端永远跟本脚本解析出的后端端口走,不依赖调用者有没有导出。
    BOARD_PORT="$API_PORT"
    export BOARD_PORT
    if curl -s --max-time 2 "http://127.0.0.1:$WEB_PORT" >/dev/null 2>&1; then
        echo "frontend: already running at http://127.0.0.1:$WEB_PORT"
        return 0
    fi
    if port_busy "$WEB_PORT"; then
        echo "frontend: port $WEB_PORT is already in use by another process." >&2
        echo "          retry with: FRONTEND_PORT=$(port_hint) ./board.sh up" >&2
        return 1
    fi
    [ -d "$FRONTEND_DIR/node_modules" ] || ( cd "$FRONTEND_DIR" && npm ci --no-audit --no-fund )
    mkdir -p "$LOG_DIR"
    # IDE 会话会通过 NODE_OPTIONS 注入 safe-delete shim,把 fs.rm 改成"移到回收站"。
    # Vite 预构建依赖时必须 fs.rm 掉 node_modules/.vite 旧缓存;而该 shim 的回收站
    # /tmp/codebuddy-safe-delete-bulk 是多用户机器上别人建的目录,常不可写(EACCES),
    # 于是抛异常直接打死 Vite 主进程 -> 5188 掉线(2026-09-25 加 react-query 时实测)。
    # 常驻 dev server 不需要这种会话级的删除保护,对它单独关掉;后端是 Rust,不受影响。
    if [ "$WEB_MODE" = "preview" ]; then
        ( cd "$FRONTEND_DIR" && npm run build >/dev/null )
        ( cd "$FRONTEND_DIR"; CODEBUDDY_SAFE_DELETE_ENABLED=0 \
            nohup "$FRONTEND_DIR/node_modules/.bin/vite" preview --port "$WEB_PORT" --host "$HOST" --strictPort \
            >"$LOG_DIR/frontend.log" 2>&1 & echo $! > "$LOG_DIR/frontend.pid" )
    else
        ( cd "$FRONTEND_DIR"; CODEBUDDY_SAFE_DELETE_ENABLED=0 \
            nohup "$FRONTEND_DIR/node_modules/.bin/vite" --port "$WEB_PORT" --host "$HOST" --strictPort \
            >"$LOG_DIR/frontend.log" 2>&1 & echo $! > "$LOG_DIR/frontend.pid" )
    fi
    echo "frontend: starting, listening on $HOST:$WEB_PORT (log: $LOG_DIR/frontend.log)"
    [ "$HOST" = "127.0.0.1" ] || echo "frontend: LAN -> http://$(lan_ip):$WEB_PORT"
}

down_one() {
    name="$1"
    executable="$2"
    pid_file="$LOG_DIR/$name.pid"
    if [ -f "$pid_file" ]; then
        pid=$(cat "$pid_file")
        command=$(ps -p "$pid" -o args= 2>/dev/null || true)
        case "$command" in
            *"$executable "*)
                kill "$pid" 2>/dev/null || true
                echo "$name: stopped (pid $pid)"
                ;;
            *) echo "$name: no matching project process" ;;
        esac
        rm -f "$pid_file"
    else
        echo "$name: not running"
    fi
    # pid 文件可能来自上一轮实例或已被别的启动方式覆盖；以端口上的真实监听者兜底，
    # 否则 down/up 会以为停掉了，实际旧进程仍占着端口、新进程绑定失败。
    port="$API_PORT"
    [ "$name" = frontend ] && port="$WEB_PORT"
    if command -v ss >/dev/null 2>&1; then
        listener=$(ss -ltnp 2>/dev/null | grep ":$port " | sed -n 's/.*pid=\([0-9]*\).*/\1/p' | head -1)
    else
        listener=$(lsof -nP -iTCP:"$port" -sTCP:LISTEN -t 2>/dev/null | head -1)
    fi
    if [ -n "$listener" ]; then
        listener_cmd=$(ps -p "$listener" -o args= 2>/dev/null || true)
        case "$listener_cmd" in
            *"$executable "*)
                kill "$listener" 2>/dev/null || true
                echo "$name: stopped listener on :$port (pid $listener)"
                ;;
        esac
    fi
}

# 首次接入一个论文项目时用: 把 BOARD.md 模板与示例卡铺到卡片目录(已存在的不覆盖)。
# 没给 REVISION_CARDS_DIR 时就用本仓默认位置 —— 一个仓里跑一套看板的常态下,
# 不必先去记住一个环境变量。
# 论文仓的根: 与后端同一个判据 —— 从看板目录往上找带 revision_plan/ 的祖先。
# 挂载点由宿主项目定(longcarve/board、revision_board/…),不能写死成"上溯一级"。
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
    if [ -e "$board_md" ]; then
        echo "init: $board_md 已存在, 跳过"
    else
        cp "$BOARD_DIR/templates/BOARD.md" "$board_md"
        echo "init: 写入 $board_md (改这个文件就改看板抬头、副标、来源排序、外部论文关键词)"
    fi
    if [ -n "$(find "$cards" -name '*.md' -print -quit 2>/dev/null)" ]; then
        echo "init: $cards 里已有卡片, 不铺模板卡"
        return 0
    fi
    cp -R "$BOARD_DIR/templates/cards/." "$cards"/
    echo "init: 已铺入模板示例卡(读完可删):"
    find "$cards" -name '*.md' | sed 's|^|  |'
}

case "${1:-status}" in
    # 首次接入一个论文项目时用: 把 BOARD.md 模板与示例卡铺到卡片目录(已存在的不覆盖)。
    # 卡片目录默认就是本仓的 revision_plan/cards;要用别处就先 export REVISION_CARDS_DIR。
    init)     init_cards ;;
    # 接入话术: 铺 fde/写作理论/实验实证三个身份，并在 #lobby 留开场与分工提问（幂等）。
    # 先 up-api 再跑；重复跑不会多出消息，只会把身份对齐到 config/identities.template.json。
    onboard)
        shift
        python3 "$BOARD_DIR/scripts/onboard.py" "$@"
        ;;
    up)       backend_up; frontend_up ;;
    up-api)   backend_up ;;
    down)     down_one backend "$RS_BIN"; down_one frontend "$FRONTEND_DIR/node_modules/.bin/vite" ;;
    restart-api)
        down_one backend "$RS_BIN"
        for _ in 1 2 3 4 5 6 7 8 9 10; do
            api_alive || break
            sleep 1
        done
        backend_up
        ;;
    # 编号体检: 缺号 / 撞号 / 文件名前缀与 id 不一致(见卡 #483)。
    # 撞号只报不动手 —— 哪张卡留原号要人定,回链写在 git 提交里改不了。
    doctor)
        if [ ! -x "$RS_BIN" ]; then
            echo "doctor: 后端二进制不存在,先编译…" >&2
            PATH="$HOME/.cargo/bin:$PATH"
            export PATH
            (cd "$RS_DIR" && cargo build --release) || exit 1
        fi
        shift
        "$RS_BIN" doctor "$@"
        ;;
    build-rs)
        PATH="$HOME/.cargo/bin:$PATH"
        export PATH
        # 必须落到本机隔离目录：共享 target/release 在异构机器之间会互相覆盖，
        # 而 up 只启动 $RS_BIN（by-host 路径）。
        (cd "$RS_DIR" && cargo build --release --target-dir "$RS_TARGET_DIR")
        ;;
    status)
        if api_alive; then
            echo "backend: UP at $API ($(running_backend))"
            curl -s "$API/api/stats"; echo
        else
            echo "backend: DOWN"
        fi
        curl -s --max-time 2 "http://127.0.0.1:$WEB_PORT" >/dev/null 2>&1 \
            && echo "frontend: UP at http://127.0.0.1:$WEB_PORT" || echo "frontend: DOWN"
        echo "LAN access: http://$(lan_ip):$WEB_PORT (board) / http://$(lan_ip):$API_PORT/api/stats (API)"
        ;;
    *) echo "usage: $0 init|onboard|up|up-api|restart-api|down|status|build-rs|doctor" >&2; exit 2 ;;
esac
