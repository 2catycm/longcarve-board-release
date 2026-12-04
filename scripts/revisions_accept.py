#!/usr/bin/env python3
"""Agent Channels P2 验收：卡片修订 / validated_against / stale / drift。

在真实看板上创建一张临时 probe 卡，做完即删；修订日志保留作为记录。
每轮用不同的 probe 文件名，可重复跑。

    BOARD_PORT=8810 longcarve/board/scripts/revisions_accept.py
"""

import hashlib
import json
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

BASE = os.environ.get("LONGCARVE_API") or f"http://127.0.0.1:{os.environ.get('BOARD_PORT', '8787')}"
ROOT = Path(os.environ.get("BOARD_REPO_ROOT") or Path.cwd())
TS = int(time.time())
PROBE = f"experiments/ase-2027/e2e-probe-{TS}.txt"


def req(method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    r = urllib.request.Request(BASE + path, data=data, method=method,
                               headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(r) as resp:
            return resp.status, json.loads(resp.read().decode() or "null")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read().decode() or "null")


def must(cond, msg):
    if not cond:
        print("FAIL:", msg)
        sys.exit(1)


def sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main():
    probe = ROOT / PROBE
    probe.parent.mkdir(parents=True, exist_ok=True)
    probe.write_text("v1\n")

    st, card = req("POST", "/api/issues", {
        "title": f"E2E revision probe {TS}（跑完即删）",
        "group": "90_inbox", "kind": "dev", "mode": "text_simple",
        "creator": "reviewer", "body": "P2 acceptance probe。",
    })
    must(st == 201, f"create {st} {card}")
    cid = card["id"]

    st, body = req("GET", f"/api/issues/{cid}/revisions")
    must(st == 200 and body["current_rev"] == 1, f"create revision {st} {body}")

    st, body = req("PATCH", f"/api/issues/{cid}", {
        "body": "P2 acceptance probe v2。",
        "author": "reviewer",
        "validated_against": [{"type": "path", "path": PROBE, "sha256": sha(probe)}],
    })
    must(st == 200, f"patch1 {st} {body}")
    st, body = req("GET", f"/api/issues/{cid}/revisions")
    must(st == 200 and body["current_rev"] == 2, f"patch1 rev {st} {body}")
    must(body["revisions"][1]["validated_against"][0]["status"] == "fresh",
         f"assertion should be fresh: {body['revisions'][1]}")

    st, body = req("PATCH", f"/api/issues/{cid}", {
        "body": "P2 acceptance probe v3。", "author": "reviewer",
    })
    must(st == 200, f"patch2 {st} {body}")

    st, body = req("POST", "/api/chat/channels/lobby/messages", {
        "from": "reviewer", "kind": "say",
        "body_md": f"引用 probe #{cid}@r2",
        "refs": [{"type": "card", "id": str(cid), "rev": 2}],
    })
    must(st == 200, f"post ref {st} {body}")
    seq = body["seq"]
    st, body = req("GET", f"/api/chat/channels/lobby/messages?after={seq - 1}&limit=1")
    must(st == 200, f"read ref {st} {body}")
    ref = body["messages"][0]["refs"][0]
    must(ref.get("rev_now") == 3 and ref.get("drift") is True,
         f"drift should be true at head r3: {ref}")

    probe.write_text("v2\n")
    st, body = req("GET", f"/api/issues/{cid}/revisions")
    must(body["revisions"][1]["validated_against"][0]["status"] == "stale",
         f"assertion should be stale: {body['revisions'][1]}")
    probe.unlink()
    st, body = req("GET", f"/api/issues/{cid}/revisions")
    must(body["revisions"][1]["validated_against"][0]["status"] == "orphan",
         f"assertion should be orphan: {body['revisions'][1]}")

    req("DELETE", f"/api/issues/{cid}")
    print(f"OK comms P2：#{cid} rev 1→2→3；ref @r2 在 r3 显示 drift；"
          f"validated_against fresh→stale→orphan；probe 已删")
    return 0


if __name__ == "__main__":
    sys.exit(main())
