#!/usr/bin/env python3
"""Agent Channels P0 验收：两身份在 #lobby 互发、DM、schema 硬约束、游标续读。

可重复跑：每轮用一组临时身份（probe-a-<ts> / probe-b-<ts>），往真实 #lobby
里发三条，断言 seq 连续递增而不是从 1 开始，所以不会因为历史消息而失败。

    BOARD_PORT=8810 longcarve/board/scripts/comms_accept.py

"kill 后按游标续读"要重启进程，脚本跑不了；手工两步：

    C=$(curl -s "localhost:$PORT/api/chat/inbox?identity=reviewer" | jq -r .next_cursor)
    ./board.sh restart-api
    curl -s "localhost:$PORT/api/chat/inbox?identity=reviewer&cursor=$C"   # 只应多出重启后的新消息
"""

import json
import os
import sys
import time
import urllib.error
import urllib.request

BASE = os.environ.get("LONGCARVE_API") or f"http://127.0.0.1:{os.environ.get('BOARD_PORT', '8787')}"
TS = str(int(time.time()))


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


def main():
    a, b = f"probe-a-{TS}", f"probe-b-{TS}"

    for h, d in [(a, "写作大师"), (b, "评审专家")]:
        st, body = req("POST", "/api/chat/identities",
                       {"handle": h, "display": d, "kind": "agent", "signature_md": "验收用临时身份"})
        must(st in (200, 409), f"create {h} -> {st} {body}")
    st, _ = req("POST", "/api/chat/identities", {"handle": a, "kind": "agent"})
    must(st == 409, f"dup identity should 409, got {st}")

    seqs = []
    msgs = [(a, "say", "P0 验收：lobby 第一条。"),
            (b, "ask", "schema 过了吗？"),
            (a, "report", "过了：card ref 必须 @rev。", [{"type": "card", "id": "77", "rev": 1}])]
    for m in msgs:
        payload = {"from": m[0], "kind": m[1], "body_md": m[2]}
        if len(m) > 3:
            payload["refs"] = m[3]
        st, body = req("POST", "/api/chat/channels/lobby/messages", payload)
        must(st == 200, f"post -> {st} {body}")
        seqs.append(body["seq"])
    must(seqs[1] == seqs[0] + 1 and seqs[2] == seqs[1] + 1, f"seq 不连续：{seqs}")

    st, body = req("GET", f"/api/chat/channels/lobby/messages?after={seqs[0] - 1}&limit=3")
    must(st == 200 and [m["seq"] for m in body["messages"]] == seqs, f"history {st} {body}")

    st, body = req("POST", "/api/chat/channels", {"kind": "dm", "members": [b, a]})
    must(st == 200 and body["slug"] == f"dm-{min(a, b)}-{max(a, b)}", f"dm create {st} {body}")
    st, body = req("POST", f"/api/chat/channels/{body['slug']}/messages",
                   {"from": a, "kind": "say", "body_md": "私信一条"})
    must(st == 200 and body["seq"] == 1, f"dm post {st} {body}")

    st, body = req("GET", f"/api/chat/inbox?identity={b}&limit=200")
    must(st == 200, f"inbox {st} {body}")
    cur = body["next_cursor"]
    ids = [m["id"] for m in body["messages"]]
    must(len(ids) == len(set(ids)), "inbox 有重复消息")
    st, body2 = req("GET", f"/api/chat/inbox?identity={b}&cursor={cur}")
    must(st == 200 and body2["messages"] == [], f"cursor 续读应为空 {st} {body2}")
    st, _ = req("GET", f"/api/chat/inbox?identity={b}&cursor=zzz")
    must(st == 400, f"坏游标应 400，得到 {st}")

    st, body = req("POST", "/api/chat/channels/lobby/messages",
                   {"from": a, "kind": "say", "body_md": "x", "refs": [{"type": "card", "id": "64"}]})
    must(st == 422, f"card 无 rev 应 422，得到 {st}")
    st, body = req("POST", "/api/chat/channels/lobby/messages",
                   {"from": a, "kind": "decide", "body_md": "定 acmart"})
    must(st == 422, f"decide 无卡应 422，得到 {st}")
    st, _ = req("GET", "/api/chat/inbox?identity=ghost")
    must(st == 404, f"未知身份应 404，得到 {st}")

    # ---- P1 lease：同一身份一个席位，旧持有者的 fencing 必须被 409 ----
    st, body = req("POST", f"/api/chat/identities/{a}/claim",
                   {"runtime_id": "accept-A", "ttl_s": 60})
    must(st == 200 and body["lease"]["fencing"] == 1, f"claim A {st} {body}")
    st, body = req("POST", f"/api/chat/identities/{a}/claim",
                   {"runtime_id": "accept-B", "ttl_s": 60})
    must(st == 409, f"无 force 抢占应 409，得到 {st}")
    st, body = req("POST", f"/api/chat/identities/{a}/claim",
                   {"runtime_id": "accept-B", "ttl_s": 60, "force": True})
    must(st == 200 and body["lease"]["fencing"] == 2, f"force claim {st} {body}")
    st, body = req("POST", "/api/chat/channels/lobby/messages",
                   {"from": a, "kind": "say", "body_md": "旧持有者", "fencing": 1})
    must(st == 409, f"旧 fencing 应 409，得到 {st}")
    st, body = req("POST", "/api/chat/channels/lobby/messages",
                   {"from": a, "kind": "say", "body_md": "新持有者", "fencing": 2})
    must(st == 200, f"新 fencing 应 200，得到 {st} {body}")
    st, body = req("POST", "/api/chat/channels/lobby/messages",
                   {"from": a, "kind": "say", "body_md": "没有 fencing"})
    must(st == 409, f"租约活跃但缺 fencing 应 409，得到 {st}")
    st, body = req("GET", f"/api/chat/identities/{a}/brief")
    must(st == 200 and body["lease_valid"] is True, f"brief {st} {body}")
    lease_id = body["lease"]["lease_id"]
    st, body = req("POST", f"/api/chat/identities/{a}/heartbeat",
                   {"lease_id": lease_id, "ttl_s": 120})
    must(st == 200, f"heartbeat {st} {body}")
    st, body = req("POST", f"/api/chat/identities/{a}/release", {"lease_id": lease_id})
    must(st == 200, f"release {st} {body}")
    st, body = req("POST", "/api/chat/channels/lobby/messages",
                   {"from": a, "kind": "say", "body_md": "释放后", "fencing": 2})
    must(st == 409, f"释放后旧 fencing 应 409，得到 {st}")
    st, body = req("POST", f"/api/chat/identities/{a}/claim",
                   {"runtime_id": "accept-C", "ttl_s": 60})
    must(st == 200 and body["lease"]["fencing"] == 3, f"re-claim {st} {body}")

    print(f"OK comms P0+P1：seq {seqs}、DM seq 1、游标续读、schema、lease 1→2→3 "
          f"且旧 fencing 409、brief/heartbeat/release")
    return 0


if __name__ == "__main__":
    sys.exit(main())
