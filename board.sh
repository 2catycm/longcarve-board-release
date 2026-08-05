#!/bin/sh
# 雕龍簡 · LongCarve Board 启停脚本(幂等)。用法: ./board.sh up|up-api|restart-api|down|status
# 端口可用 BOARD_PORT / FRONTEND_PORT 覆盖;卡片目录用 REVISION_CARDS_DIR。
# agent 只需要后端(REST API, 端口 8787);前端看板(5188)是给人看的,可选。
set -eu

BOARD_DIR="$(cd "$(dirname "$0")" && pwd)"
BACKEND_DIR="$BOARD_DIR/backend"
FRONTEND_DIR="$BOARD_DIR/frontend"
VENV="$BACKEND_DIR/.venv"
BOARD_PORT="${BOARD_PORT:-8787}"
FRONTEND_PORT="${FRONTEND_PORT:-5188}"
API="http://127.0.0.1:$BOARD_PORT"
LOG_DIR="$BOARD_DIR/.logs"

api_alive() {
    curl -s --max-time 2 "$API/api/stats" >/dev/null 2>&1
}

backend_up() {
    if api_alive; then
        echo "backend: already running at $API"
        return 0
    fi
    # 只判断文件存在不够: 目录被改名后 venv 里的 shebang 仍指向旧的绝对路径,
    # 文件在但 exec 会 ENOENT。所以直接试跑一次,跑不起来就重建。
    # venv 已 gitignore、是可再生产物,自愈交给脚本而不是让人手动删(参照 Makefile 的做法)。
    if ! "$VENV/bin/uvicorn" --version >/dev/null 2>&1; then
        [ -e "$VENV" ] && { echo "backend: venv 不可用(可能因目录改名), 重建..."; rm -rf "$VENV"; }
        echo "backend: creating venv + installing deps..."
        uv venv "$VENV"
        uv pip install -p "$VENV/bin/python" "fastapi>=0.115" "uvicorn[standard]>=0.30" "pyyaml>=6"
    fi
    mkdir -p "$LOG_DIR"
    ( cd "$BACKEND_DIR"; nohup "$VENV/bin/uvicorn" app.main:app --port "$BOARD_PORT" \
        >"$LOG_DIR/backend.log" 2>&1 & echo $! > "$LOG_DIR/backend.pid" )
    for _ in 1 2 3 4 5 6 7 8 9 10; do
        api_alive && { echo "backend: started at $API (log: $LOG_DIR/backend.log)"; return 0; }
        sleep 1
    done
    echo "backend: FAILED to start, see $LOG_DIR/backend.log" >&2
    tail -5 "$LOG_DIR/backend.log" >&2 || true
    return 1
}

frontend_up() {
    if curl -s --max-time 2 "http://127.0.0.1:$FRONTEND_PORT" >/dev/null 2>&1; then
        echo "frontend: already running at http://127.0.0.1:$FRONTEND_PORT"
        return 0
    fi
    [ -d "$FRONTEND_DIR/node_modules" ] || ( cd "$FRONTEND_DIR" && npm install )
    mkdir -p "$LOG_DIR"
    ( cd "$FRONTEND_DIR"; nohup npx vite --port "$FRONTEND_PORT" --host 127.0.0.1 \
        >"$LOG_DIR/frontend.log" 2>&1 & echo $! > "$LOG_DIR/frontend.pid" )
    echo "frontend: starting at http://127.0.0.1:$FRONTEND_PORT (log: $LOG_DIR/frontend.log)"
}

down_one() {
    name="$1"
    port="$2"
    pid_file="$LOG_DIR/$name.pid"
    stopped=0
    if [ -f "$pid_file" ]; then
        pid=$(cat "$pid_file")
        if kill "$pid" 2>/dev/null; then
            echo "$name: stopped (pid $pid)"
            stopped=1
        fi
        rm -f "$pid_file"
    fi
    # pid 文件可能因为上一次会话中断而丢失/过期,此时按端口兜底,
    # 否则残留进程会一直占着端口、让改完的代码进不去(2026-08-05 实测)。
    orphans=$(lsof -ti "tcp:$port" -sTCP:LISTEN 2>/dev/null || true)
    if [ -n "$orphans" ]; then
        echo "$orphans" | while read -r opid; do
            [ -n "$opid" ] || continue
            kill "$opid" 2>/dev/null && echo "$name: stopped orphan on port $port (pid $opid)"
        done
        stopped=1
    fi
    [ "$stopped" -eq 1 ] || echo "$name: not running"
}

# 首次接入一个论文项目时用: 把模板卡片与 BOARD.md 铺到卡片目录(已存在的不覆盖)。
init_cards() {
    if [ -z "${REVISION_CARDS_DIR:-}" ]; then
        echo "init: 请先设 REVISION_CARDS_DIR 指向本项目的卡片目录" >&2
        return 2
    fi
    cards="$REVISION_CARDS_DIR"
    board_md="$(dirname "$cards")/BOARD.md"
    mkdir -p "$cards"
    if [ -e "$board_md" ]; then
        echo "init: $board_md 已存在, 跳过"
    else
        cp "$BOARD_DIR/templates/BOARD.md" "$board_md"
        echo "init: 写入 $board_md (改这个文件就改看板标题与说明)"
    fi
    if [ -n "$(find "$cards" -name '*.md' -print -quit 2>/dev/null)" ]; then
        echo "init: $cards 里已有卡片, 不铺模板卡"
    else
        cp -R "$BOARD_DIR/templates/cards/." "$cards"/
        echo "init: 已铺入模板示例卡(读完可删):"
        find "$cards" -name '*.md' | sed 's|^|  |'
    fi
}

case "${1:-status}" in
    init)     init_cards ;;
    up)       backend_up; frontend_up ;;
    up-api)   backend_up ;;
    down)     down_one backend "$BOARD_PORT"; down_one frontend "$FRONTEND_PORT" ;;
    restart-api)
        down_one backend "$BOARD_PORT"
        for _ in 1 2 3 4 5 6 7 8 9 10; do
            api_alive || break
            sleep 1
        done
        backend_up
        ;;
    status)
        if api_alive; then
            echo "backend: UP at $API"
            curl -s "$API/api/stats"; echo
        else
            echo "backend: DOWN"
        fi
        curl -s --max-time 2 "http://127.0.0.1:$FRONTEND_PORT" >/dev/null 2>&1 \
            && echo "frontend: UP at http://127.0.0.1:$FRONTEND_PORT" || echo "frontend: DOWN"
        ;;
    *) echo "usage: $0 init|up|up-api|restart-api|down|status" >&2; exit 2 ;;
esac
