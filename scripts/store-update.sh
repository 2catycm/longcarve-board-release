#!/bin/sh
# 受控更新 Board/插件商店：先在临时 worktree 编译，成功后才切换源码并重启。
set -eu
TAG="${1:-}"
[ -n "$TAG" ] || { echo "usage: store-update.sh <tag>" >&2; exit 2; }
case "$TAG" in *..*|*@{*|*/|*.) echo "invalid tag" >&2; exit 2;; esac
BOARD_DIR="$(cd "$(dirname "$0")/.." && pwd)"
ROOT="$BOARD_DIR"
while [ "$ROOT" != "/" ]; do [ -d "$ROOT/revision_plan" ] && break; ROOT="$(dirname "$ROOT")"; done
[ -d "$ROOT/revision_plan" ] || { echo "project root not found" >&2; exit 2; }
[ "$(git -C "$BOARD_DIR" rev-parse --show-toplevel 2>/dev/null)" = "$BOARD_DIR" ] || { echo "Board is not its own checkout" >&2; exit 2; }
[ -z "$(git -C "$BOARD_DIR" status --porcelain)" ] || { echo "Board has local changes; commit or set them aside" >&2; exit 2; }
OLD="$(git -C "$BOARD_DIR" rev-parse HEAD)"
PIN="$(git -C "$ROOT" ls-files --stage -- "$(realpath --relative-to="$ROOT" "$BOARD_DIR")" | awk '$1==160000 {print $2}')"
[ "$OLD" = "$PIN" ] || { echo "Board checkout differs from the project pin" >&2; exit 2; }
git -C "$BOARD_DIR" fetch --depth 1 origin "refs/tags/$TAG" >/dev/null 2>&1 || { echo "tag $TAG not found in origin" >&2; exit 2; }
REV="$(git -C "$BOARD_DIR" rev-parse "FETCH_HEAD^{commit}")"
WORK="$(mktemp -d)"
rmdir "$WORK"
trap "git -C \"$BOARD_DIR\" worktree remove --force \"$WORK\" >/dev/null 2>&1 || rm -rf \"$WORK\"" EXIT
git -C "$BOARD_DIR" worktree add --detach "$WORK" "$REV" >/dev/null
PATH="$HOME/.cargo/bin:$PATH"; export PATH
( cd "$WORK/backend-rs" && CARGO_TARGET_DIR="$BOARD_DIR/backend-rs/target" cargo build --release ) >"$BOARD_DIR/.logs/store-update.log" 2>&1
git -C "$BOARD_DIR" checkout --detach "$REV" >/dev/null
git -C "$ROOT" add -- "$(realpath --relative-to="$ROOT" "$BOARD_DIR")"
REL="$(realpath --relative-to="$ROOT" "$BOARD_DIR")"
( sleep 1; cd "$BOARD_DIR"; ./board.sh restart-api >>"$BOARD_DIR/.logs/store-update.log" 2>&1 ) >/dev/null 2>&1 &
printf "{\"updated\":\"board\",\"tag\":\"%s\",\"previous_revision\":\"%s\",\"pinned_revision\":\"%s\",\"path\":\"%s\",\"restart\":\"scheduled\"}\n" "$TAG" "$OLD" "$REV" "$REL"
