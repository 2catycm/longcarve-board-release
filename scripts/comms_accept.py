#!/usr/bin/env python3
"""Agent Channels P0 验收：两身份互发、DM、schema 硬约束、游标续读、席位租约。

**不碰 #lobby。** 每轮建一个临时频道 `accept-<ts>`（topic 写明"验收临时频道"），
所有断言都在里面做，跑完把频道与两个 probe 身份一并归档（`--keep` 才留）。
群聊是给人看的：验收不该往人的注意力预算里塞字（2026-12-05 卡 #99）。

因为频道是新建的，seq 可以从 1 起断言——比"在 lobby 里断言连续递增"更强也更干净。

    BOARD_PORT=8810 longcarve/board/scripts/comms_accept.py
    BOARD_PORT=8810 longcarve/board/scripts/comms_accept.py --keep   # 留着现场排查

"kill 后按游标续读"要重启进程，脚本跑不了；手工两步：

    C=$(curl -s "localhost:$PORT/api/chat/inbox?identity=reviewer" | jq -r .next_cursor)
    ./board.sh restart-api
    curl -s "localhost:$PORT/api/chat/inbox?identity=reviewer&cursor=$C"   # 只应多出重启后的新消息
"""

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request

BASE = os.environ.get("LONGCARVE_API") or f"http://127.0.0.1:{os.environ.get('BOARD_PORT', '8787')}"
TS = str(int(time.time()))
LOBBY = "lobby"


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


def counts():
    """当前（不含归档）身份数、频道数、lobby 消息数。"""
    _, ids = req("GET", "/api/chat/identities")
    _, chs = req("GET", "/api/chat/channels")
    _, msgs = req("GET", f"/api/chat/channels/{LOBBY}/messages?after=0&limit=500")
    return len(ids or []), len(chs or []), len((msgs or {}).get("messages", []))


def main():
    ap = argparse.ArgumentParser(description="comms P0/P1 验收（写临时频道，跑完归档）")
    ap.add_argument("--keep", action="store_true", help="保留临时频道与身份，便于排查")
    args = ap.parse_args()

    before = counts()
    a, b = f"probe-a-{TS}", f"probe-b-{TS}"
    tmp = f"accept-{TS}"
    dm = f"dm-{min(a, b)}-{max(a, b)}"

    for h, d in [(a, "写作大师"), (b, "评审专家")]:
        st, body = req("POST", "/api/chat/identities",
                       {"handle": h, "display": d, "kind": "agent", "signature_md": "验收用临时身份"})
        must(st in (200, 409), f"create {h} -> {st} {body}")
    st, _ = req("POST", "/api/chat/identities", {"handle": a, "kind": "agent"})
    must(st == 409, f"dup identity should 409, got {st}")

    st, body = req("POST", "/api/chat/channels",
                   {"slug": tmp, "kind": "group", "created_by": a,
                    "topic": "验收临时频道：断言全在这里做，跑完归档", "members": [a, b]})
    must(st == 200, f"temp channel {st} {body}")

    seqs = []
    msgs = [(a, "say", "P0 验收：频道第一条。"),
            (b, "ask", "schema 过了吗？"),
            (a, "report", "过了：card ref 必须 @rev。", [{"type": "card", "id": "77", "rev": 1}])]
    for m in msgs:
        payload = {"from": m[0], "kind": m[1], "body_md": m[2]}
        if len(m) > 3:
            payload["refs"] = m[3]
        st, body = req("POST", f"/api/chat/channels/{tmp}/messages", payload)
        must(st == 200, f"post -> {st} {body}")
        seqs.append(body["seq"])
    must(seqs == [1, 2, 3], f"新频道 seq 应从 1 起连续，得到 {seqs}")

    st, body = req("GET", f"/api/chat/channels/{tmp}/messages?after=0&limit=3")
    must(st == 200 and [m["seq"] for m in body["messages"]] == seqs, f"history {st} {body}")

    st, body = req("POST", "/api/chat/channels", {"kind": "dm", "members": [b, a]})
    must(st == 200 and body["slug"] == dm, f"dm create {st} {body}")
    st, body = req("POST", f"/api/chat/channels/{dm}/messages",
                   {"from": a, "kind": "say", "body_md": "私信一条"})
    must(st == 200 and body["seq"] == 1, f"dm post {st} {body}")

    st, body = req("GET", f"/api/chat/inbox?identity={b}&limit=200")
    must(st == 200, f"inbox {st} {body}")
    cur = body["next_cursor"]
    uniq = [m["id"] for m in body["messages"]]
    must(len(uniq) == len(set(uniq)), "inbox 有重复消息")
    st, body2 = req("GET", f"/api/chat/inbox?identity={b}&cursor={cur}")
    must(st == 200 and body2["messages"] == [], f"cursor 续读应为空 {st} {body2}")
    st, _ = req("GET", f"/api/chat/inbox?identity={b}&cursor=zzz")
    must(st == 400, f"坏游标应 400，得到 {st}")

    st, body = req("POST", f"/api/chat/channels/{tmp}/messages",
                   {"from": a, "kind": "say", "body_md": "x", "refs": [{"type": "card", "id": "64"}]})
    must(st == 422, f"card 无 rev 应 422，得到 {st}")
    st, body = req("POST", f"/api/chat/channels/{tmp}/messages",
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
    st, body = req("POST", f"/api/chat/channels/{tmp}/messages",
                   {"from": a, "kind": "say", "body_md": "旧持有者", "fencing": 1})
    must(st == 409, f"旧 fencing 应 409，得到 {st}")
    st, body = req("POST", f"/api/chat/channels/{tmp}/messages",
                   {"from": a, "kind": "say", "body_md": "新持有者", "fencing": 2})
    must(st == 200, f"新 fencing 应 200，得到 {st} {body}")
    st, body = req("POST", f"/api/chat/channels/{tmp}/messages",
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
    st, body = req("POST", f"/api/chat/channels/{tmp}/messages",
                   {"from": a, "kind": "say", "body_md": "释放后", "fencing": 2})
    must(st == 409, f"释放后旧 fencing 应 409，得到 {st}")
    st, body = req("POST", f"/api/chat/identities/{a}/claim",
                   {"runtime_id": "accept-C", "ttl_s": 60})
    must(st == 200 and body["lease"]["fencing"] == 3, f"re-claim {st} {body}")

    # ---- 收场（#99）：验收现场不进人的群聊；归档 ≠ 删除，历史仍可读 ----
    if args.keep:
        print(f"KEEP：临时频道 {tmp} / {dm} 与身份 {a}、{b} 保留在库里（--keep）")
    else:
        for slug in (tmp, dm):
            st, body = req("POST", f"/api/chat/channels/{slug}/archive")
            must(st == 200 and body["archived_at"], f"archive {slug} {st} {body}")
        for h in (a, b):
            st, body = req("POST", f"/api/chat/identities/{h}/archive")
            must(st == 200 and body["archived_at"], f"archive {h} {st} {body}")

        after = counts()
        must(after[0] == before[0], f"身份数变了：{before[0]} -> {after[0]}（归档没生效？）")
        must(after[1] == before[1], f"频道数变了：{before[1]} -> {after[1]}")
        must(after[2] == before[2], f"#lobby 被写入：{before[2]} -> {after[2]} 条")

        st, body = req("GET", f"/api/chat/channels/{tmp}/messages?after=0&limit=3")
        must(st == 200 and [m["seq"] for m in body["messages"]] == [1, 2, 3],
             f"归档后历史应仍可读 {st}")
        st, _ = req("POST", f"/api/chat/channels/{tmp}/messages",
                    {"from": "ye", "kind": "say", "body_md": "归档后还能发吗"})
        must(st == 409, f"向归档频道发言应 409，得到 {st}")

    print(f"OK comms P0+P1：seq {seqs}（临时频道，从 1 起）、DM seq 1、游标续读、schema、"
          f"lease 1→2→3 且旧 fencing 409、brief/heartbeat/release；"
          f"lobby {before[2]} 条未动，身份 {before[0]} 个 / 频道 {before[1]} 个不变")


if __name__ == "__main__":
    sys.exit(main())
