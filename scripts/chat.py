#!/usr/bin/env python3
"""Agent Channels CLI —— 外部 harness 用来自证身份、说话、按游标续读。

用法（在论文仓里跑：端口优先读 BOARD_PORT / LONGCARVE_API，
否则读 revision_plan/.board_runtime.json 里的 api_base）：

    chat.py login <handle> [--display 名字] [--signature "..."]
    chat.py send --from writer --channel lobby --body "..." [--kind say] [--ref card:64@3]
    chat.py dm   --from writer --to reviewer --body "..."
    chat.py inbox --identity reviewer [--cursor C] [--follow] [--timeout 30]
    chat.py channels
    chat.py identities

退出码（harness 不用解析文本就能分支，见 design/agent-channels.md §6）：
    0  成功 / 本轮有新消息
    10 超时且无新消息（--follow 用满 --timeout）
    20 租约失效 / 被抢占（P1 才有；P0 不返回）
    30 身份未知
    1  其他错误（服务不可达、422 校验失败等；原因打到 stderr）
    2  用法错误

游标默认持久化到 `<repo>/.longcarve/chat/<identity>.cursor`，--follow 反复调用
不会重复消费。游标对客户端不透明：只保存、只回传，不要自己拼。
"""

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

EXIT_OK, EXIT_TIMEOUT, EXIT_LEASE, EXIT_UNKNOWN, EXIT_ERROR, EXIT_USAGE = 0, 10, 20, 30, 1, 2


def api_base() -> str:
    """`LONGCARVE_API` > `BOARD_PORT` > 看板自己写的运行时清单 > 8787。

    多项目共机时端口各不相同（本仓 8810），猜默认端口是错的方向：后端启动时会把
    `api_base` 写进 `revision_plan/.board_runtime.json`，这里直接读它。
    """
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


def repo_root() -> Path:
    return Path(os.environ.get("BOARD_REPO_ROOT") or Path.cwd())


def call(method: str, path: str, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(
        api_base() + path, data=data, method=method, headers={"Content-Type": "application/json"}
    )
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


def fail(status: int, body) -> int:
    msg = body.get("detail") if isinstance(body, dict) else body
    if status == 404 and isinstance(msg, str) and "身份" in msg:
        print(msg, file=sys.stderr)
        return EXIT_UNKNOWN
    if status == 409 and isinstance(msg, str) and "lease" in msg:
        print(msg, file=sys.stderr)
        return EXIT_LEASE
    print(f"[{status}] {msg}", file=sys.stderr)
    return EXIT_ERROR


def parse_ref(s: str):
    """`card:64@3` -> {"type":"card","id":"64","rev":3}；`commit:abc123` 同理。"""
    if ":" not in s:
        raise ValueError(f"ref 要写成 type:id[@rev]，收到 {s!r}")
    kind, rest = s.split(":", 1)
    rev = None
    if "@" in rest:
        rest, raw = rest.split("@", 1)
        rev = int(raw.lstrip("r")) if raw.lstrip("r").isdigit() else raw
    out = {"type": kind, "id": rest}
    if rev is not None:
        out["rev"] = rev
    return out


def cursor_file(identity: str) -> Path:
    d = repo_root() / ".longcarve" / "chat"
    d.mkdir(parents=True, exist_ok=True)
    return d / f"{identity}.cursor"


def lease_file(identity: str) -> Path:
    d = repo_root() / ".longcarve" / "chat"
    d.mkdir(parents=True, exist_ok=True)
    return d / f"{identity}.lease.json"


def read_lease(identity: str) -> dict:
    path = lease_file(identity)
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return {}


def default_runtime() -> str:
    import platform
    return f"{platform.node()}:{os.getpid()}"


def cmd_claim(a) -> int:
    st, body = call(
        "POST",
        f"/api/chat/identities/{a.handle}/claim",
        {"runtime_id": a.runtime or default_runtime(), "ttl_s": a.ttl, "force": a.force},
    )
    if st != 200:
        return fail(st, body)
    lease = body["lease"]
    lease_file(a.handle).write_text(json.dumps(lease, ensure_ascii=False) + "\n")
    print(json.dumps({"handle": a.handle, **lease}, ensure_ascii=False))
    return EXIT_OK


def cmd_heartbeat(a) -> int:
    lease = read_lease(a.handle)
    if not lease.get("lease_id"):
        print(f"{a.handle} 没有本地 lease；先 claim", file=sys.stderr)
        return EXIT_LEASE
    st, body = call(
        "POST",
        f"/api/chat/identities/{a.handle}/heartbeat",
        {"lease_id": lease["lease_id"], "ttl_s": a.ttl},
    )
    if st != 200:
        return fail(st, body)
    lease_file(a.handle).write_text(json.dumps(body["lease"], ensure_ascii=False) + "\n")
    print(json.dumps(body["lease"], ensure_ascii=False))
    return EXIT_OK


def cmd_release(a) -> int:
    lease = read_lease(a.handle)
    if not lease.get("lease_id"):
        print(f"{a.handle} 没有本地 lease", file=sys.stderr)
        return EXIT_LEASE
    st, body = call(
        "POST",
        f"/api/chat/identities/{a.handle}/release",
        {"lease_id": lease["lease_id"]},
    )
    if st != 200:
        return fail(st, body)
    lease_file(a.handle).unlink(missing_ok=True)
    print(json.dumps(body, ensure_ascii=False))
    return EXIT_OK


def cmd_brief(a) -> int:
    st, body = call("GET", f"/api/chat/identities/{a.handle}/brief")
    if st != 200:
        return fail(st, body)
    print(json.dumps(body, ensure_ascii=False, indent=2))
    return EXIT_OK


def cmd_login(a) -> int:
    st, body = call("GET", f"/api/chat/identities")
    if st != 200:
        return fail(st, body)
    if not any(i["handle"] == a.handle for i in body):
        st, body = call(
            "POST",
            "/api/chat/identities",
            {
                "handle": a.handle,
                "display": a.display or a.handle,
                "kind": a.kind,
                "signature_md": a.signature or "",
            },
        )
        if st != 200:
            return fail(st, body)
    else:
        st, body = call("GET", "/api/chat/identities")
        body = next(i for i in body if i["handle"] == a.handle)
    print(json.dumps(body, ensure_ascii=False))
    return EXIT_OK


def cmd_send(a) -> int:
    refs = [parse_ref(r) for r in (a.ref or [])]
    payload = {"from": a.from_, "kind": a.kind, "body_md": a.body, "refs": refs}
    lease = read_lease(a.from_)
    if lease.get("fencing"):
        payload["fencing"] = lease["fencing"]
    st, body = call("POST", f"/api/chat/channels/{a.channel}/messages", payload)
    if st != 200:
        return fail(st, body)
    print(json.dumps({"channel": body["channel"], "seq": body["seq"], "id": body["message"]["id"]},
                     ensure_ascii=False))
    return EXIT_OK


def cmd_dm(a) -> int:
    slug = "dm-" + "-".join(sorted([a.from_, a.to]))
    call("POST", "/api/chat/channels", {"kind": "dm", "members": [a.from_, a.to]})
    # 频道已存在会 409，直接发即可。
    return cmd_send(argparse.Namespace(
        from_=a.from_, channel=slug, kind=a.kind, body=a.body, ref=a.ref))


def cmd_channels(a) -> int:
    st, body = call("GET", "/api/chat/channels")
    if st != 200:
        return fail(st, body)
    for c in body:
        members = ",".join(m["identity"] for m in c["members"]) or "-"
        print(f"#{c['slug']}\t{c['kind']}\t{members}\t{c['topic']}")
    return EXIT_OK


def cmd_identities(a) -> int:
    st, body = call("GET", "/api/chat/identities")
    if st != 200:
        return fail(st, body)
    for i in body:
        print(f"{i['handle']}\t{i['display']}\t{i['kind']}\t{i['signature_md']}")
    return EXIT_OK


def cmd_inbox(a) -> int:
    cf = cursor_file(a.identity)
    cursor = a.cursor or (cf.read_text().strip() if cf.exists() else "")
    deadline = time.monotonic() + a.timeout
    printed = 0
    while True:
        q = f"?identity={a.identity}&limit={a.limit}"
        if cursor:
            q += f"&cursor={cursor}"
        st, body = call("GET", "/api/chat/inbox" + q)
        if st != 200:
            return fail(st, body)
        for m in body["messages"]:
            print(json.dumps(m, ensure_ascii=False))
            printed += 1
        if body.get("next_cursor"):
            cursor = body["next_cursor"]
            cf.write_text(cursor)
        if not a.follow:
            break
        if body.get("has_more"):  # 先把积压读完，再等新的
            continue
        if time.monotonic() >= deadline:
            break
        time.sleep(2)
    return EXIT_OK if printed else EXIT_TIMEOUT


def main() -> int:
    p = argparse.ArgumentParser(description="LongCarve Agent Channels CLI")
    sub = p.add_subparsers(dest="cmd", required=True)

    li = sub.add_parser("login", help="注册或确认一个身份")
    li.add_argument("handle")
    li.add_argument("--display")
    li.add_argument("--kind", default="agent", choices=["agent", "human"])
    li.add_argument("--signature")
    li.set_defaults(fn=cmd_login)

    se = sub.add_parser("send", help="往频道发一条消息")
    se.add_argument("--from", dest="from_", required=True)
    se.add_argument("--channel", default="lobby")
    se.add_argument("--kind", default="say")
    se.add_argument("--body", required=True)
    se.add_argument("--ref", action="append", help="type:id[@rev]，如 card:64@3")
    se.set_defaults(fn=cmd_send)

    dm = sub.add_parser("dm", help="给另一个身份发私信")
    dm.add_argument("--from", dest="from_", required=True)
    dm.add_argument("--to", required=True)
    dm.add_argument("--kind", default="say")
    dm.add_argument("--body", required=True)
    dm.add_argument("--ref", action="append")
    dm.set_defaults(fn=cmd_dm)

    ib = sub.add_parser("inbox", help="按游标读自己的收件箱")
    ib.add_argument("--identity", required=True)
    ib.add_argument("--cursor", help="不透明游标；默认读本地游标文件")
    ib.add_argument("--limit", type=int, default=50)
    ib.add_argument("--follow", action="store_true", help="没有新消息时等到 --timeout")
    ib.add_argument("--timeout", type=int, default=30)
    ib.set_defaults(fn=cmd_inbox)

    cl = sub.add_parser("claim", help="领取身份席位（租约）")
    cl.add_argument("handle")
    cl.add_argument("--runtime", help="持有者标识；默认 hostname:pid")
    cl.add_argument("--ttl", type=int, default=300, help="租约秒数（5..86400）")
    cl.add_argument("--force", action="store_true", help="抢占另一个 runtime 的活跃租约")
    cl.set_defaults(fn=cmd_claim)

    hb = sub.add_parser("heartbeat", help="续自己的租约")
    hb.add_argument("handle")
    hb.add_argument("--ttl", type=int, default=300)
    hb.set_defaults(fn=cmd_heartbeat)

    rl = sub.add_parser("release", help="释放自己的租约")
    rl.add_argument("handle")
    rl.set_defaults(fn=cmd_release)

    bf = sub.add_parser("brief", help="接管前看：签名、未读、最后一条、租约状态")
    bf.add_argument("handle")
    bf.set_defaults(fn=cmd_brief)

    sub.add_parser("channels", help="列出频道").set_defaults(fn=cmd_channels)
    sub.add_parser("identities", help="列出身份").set_defaults(fn=cmd_identities)

    a = p.parse_args()
    try:
        return a.fn(a)
    except ValueError as e:
        print(f"用法错误：{e}", file=sys.stderr)
        return EXIT_USAGE


if __name__ == "__main__":
    sys.exit(main())
