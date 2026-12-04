#!/usr/bin/env python3
"""Card context CLI —— 读卡之前先看它断言过什么，以及现在还成不成立。

    context.py <card_id>            # 修订史 + 每条断言的 fresh/stale/orphan
    context.py <card_id> --raw      # 裸正文（明确绕过 freshness 视图）
    context.py <card_id> --json     # 给 harness 的结构化输出

退出码：0 全部 fresh（或没有断言）/ 10 有 stale / 20 有 orphan / 1 服务错误。

这是 design/agent-channels.md §4 的 `board context <card> --verify`：默认带
`as_of` 与 stale 标注，`--raw` 才给裸文本。错误默认值会把 agent 训练成盲信。
"""

import argparse
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path


def repo_root() -> Path:
    return Path(os.environ.get("BOARD_REPO_ROOT") or Path.cwd())


def api_base() -> str:
    if os.environ.get("LONGCARVE_API"):
        return os.environ["LONGCARVE_API"]
    if os.environ.get("BOARD_PORT"):
        return f"http://127.0.0.1:{os.environ['BOARD_PORT']}"
    manifest = repo_root() / "revision_plan" / ".board_runtime.json"
    try:
        base = json.loads(manifest.read_text()).get("api_base")
        if base:
            return base
    except (OSError, ValueError):
        pass
    return "http://127.0.0.1:8787"


def get(path: str):
    req = urllib.request.Request(api_base() + path)
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return r.status, json.loads(r.read().decode() or "null")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read().decode() or "null")
        except Exception:
            return e.code, {"detail": "非 JSON 响应"}
    except urllib.error.URLError as e:
        return 0, {"detail": f"服务不可达：{e.reason}（先 ./board.sh up-api）"}


def main() -> int:
    p = argparse.ArgumentParser(description="卡片修订与 freshness")
    p.add_argument("card", type=int)
    p.add_argument("--raw", action="store_true", help="只打印裸正文，不做 freshness 检查")
    p.add_argument("--json", action="store_true", help="输出结构化 JSON")
    a = p.parse_args()

    if a.raw:
        st, body = get(f"/api/issues/{a.card}/raw")
        if st != 200:
            print(f"[{st}] {body}", file=sys.stderr)
            return 1
        print(body["raw"], end="")
        return 0

    st, body = get(f"/api/issues/{a.card}/revisions")
    if st != 200:
        print(f"[{st}] {body}", file=sys.stderr)
        return 1
    if a.json:
        print(json.dumps(body, ensure_ascii=False, indent=2))
        return 0

    stale = orphan = 0
    print(f"#{body['card_id']} [{body.get('status', '')}] {body.get('title', '')}")
    print(f"current_rev: r{body['current_rev']}  revisions: {len(body['revisions'])}")
    for r in body["revisions"]:
        print(f"\nr{r['rev']}  {r['at']}  {r['author'] or '-'}  fields={','.join(r['fields']) or '-'}")
        print(f"  sha256 {r['sha256'][:16]}…")
        for c in r.get("validated_against", []):
            status = c.get("status", "?")
            if status == "stale":
                stale += 1
            if status == "orphan":
                orphan += 1
            print(f"  [{status.upper():6s}] {c['type']}:{c['path']}")
    if stale or orphan:
        print(f"\nWARNING: {stale} stale, {orphan} orphan 断言；先核对再引用这张卡。")
    return 20 if orphan else (10 if stale else 0)


if __name__ == "__main__":
    sys.exit(main())
