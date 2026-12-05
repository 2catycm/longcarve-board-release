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
import datetime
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
        data = json.loads(manifest.read_text())
    except (OSError, ValueError):
        return "http://127.0.0.1:8787"

    base = data.get("api_base")
    pid = data.get("pid")
    if not base:
        return "http://127.0.0.1:8787"
    # 清单会过期：上一次 board.sh up 写下的 pid 早就没了，端口也可能已经换了人。
    # 直接用它只会得到一句 Connection refused，看不出是「清单过期」还是「后端挂了」。
    if pid and not _pid_alive(pid):
        sys.exit(
            f"运行时清单指向 {base}，但 pid {pid} 已经不在了（上一轮 board.sh 留下的）。\n"
            f"当前后端可能换了端口：先 ./board.sh status，或用 BOARD_PORT=<端口> 重跑本命令。"
        )
    if not _port_open(base):
        sys.exit(
            f"运行时清单指向 {base}（pid {pid} 活着），但这个地址连不上。\n"
            f"后端可能正在重启：./board.sh status；或用 LONGCARVE_API=<url> 覆盖。"
        )
    return base


def _pid_alive(pid: int) -> bool:
    try:
        os.kill(int(pid), 0)
        return True
    except (OSError, ValueError):
        return False


def _port_open(base: str, timeout: float = 0.4) -> bool:
    import socket
    from urllib.parse import urlparse

    u = urlparse(base)
    if not u.hostname:
        return False
    try:
        with socket.create_connection((u.hostname, u.port or 80), timeout=timeout):
            return True
    except OSError:
        return False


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
    caps = list(dict.fromkeys(a.capability or []))
    st, body = call("GET", f"/api/chat/identities")
    if st != 200:
        return fail(st, body)
    if not any(i["handle"] == a.handle for i in body):
        payload = {
            "handle": a.handle,
            "display": a.display or a.handle,
            "kind": a.kind,
            "signature_md": a.signature or "",
        }
        if caps:
            payload["capabilities"] = caps
        st, body = call("POST", "/api/chat/identities", payload)
        if st != 200:
            return fail(st, body)
    else:
        # 已存在：只把显式给出的字段补/改上去，不覆盖没提的字段。
        patch = {}
        if a.signature:
            patch["signature_md"] = a.signature
        if caps:
            patch["capabilities"] = caps
        if a.display:
            patch["display"] = a.display
        if patch:
            st, body = call("PATCH", f"/api/chat/identities/{a.handle}", patch)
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


def cmd_capture(a) -> int:
    """人类口述入库（逐字节保真）。给 tmux / 终端里的口述用；群聊发消息由后端自动捕获。"""
    if a.file:
        raw = Path(a.file).read_bytes()
    elif a.body is not None:
        raw = a.body.encode("utf-8")
    else:
        if sys.stdin.isatty():
            print("从 stdin 读原话（Ctrl-D 结束）；也可以 --body 或 --file", file=sys.stderr)
        raw = sys.stdin.buffer.read()
    if not raw:
        print("原话是空的：空输入不是一句话", file=sys.stderr)
        return EXIT_USAGE
    payload = {"speaker": a.from_, "channel": a.channel, "body_hex": raw.hex()}
    st, body = call("POST", "/api/utterances", payload)
    if st != 200:
        return fail(st, body)
    u = body["utterance"]
    print(json.dumps({"id": u["id"], "sha256": u["sha256"], "bytes": u["bytes"],
                      "channel": u["channel"]}, ensure_ascii=False))
    print(f"# 回链：在卡 frontmatter 写 `derived_from: {u['id']}`（列表也可以）", file=sys.stderr)
    return EXIT_OK


def cmd_utterance(a) -> int:
    """读一条原话 + 派生它的卡（双向可追）。"""
    st, body = call("GET", f"/api/utterances/{a.id}")
    if st != 200:
        return fail(st, body)
    u = body["utterance"]
    if a.json:
        print(json.dumps(body, ensure_ascii=False))
        return EXIT_OK
    print(f"{u['id']}  {u['speaker']} @ #{u['channel']}  {u['captured_at']}  "
          f"{u['bytes']}B  sha256:{u['sha256'][:12]}")
    if u.get("retracted_at"):
        print(f"（已撤回 {u['retracted_at']}）")
    print("--- 原话（逐字，未改写）---")
    print(u["body"], end="" if u["body"].endswith("\n") else "\n")
    cards = body.get("derived", [])
    print("--- 派生卡 ---")
    if not cards:
        print("（还没有卡从这句话派生）")
    for c in cards:
        print(f"#{c['card']}\t{c['status']}\t{c['title']}")
    return EXIT_OK


def cmd_utterances(a) -> int:
    st, body = call("GET", f"/api/utterances?limit={a.limit}")
    if st != 200:
        return fail(st, body)
    for u in body["items"]:
        first = u["body"].splitlines()[0] if u["body"].splitlines() else ""
        print(f"{u['id']}\t{u['speaker']}\t#{u['channel']}\t{u['captured_at'][:16]}\t"
              f"{len(u.get('derived', []))}卡\t{first[:60]}")
    print(f"# total={body['total']}", file=sys.stderr)
    return EXIT_OK


def cmd_channels(a) -> int:
    st, body = call("GET", "/api/chat/channels")
    if st != 200:
        return fail(st, body)
    for c in body:
        members = ",".join(m["identity"] for m in c["members"]) or "-"
        print(f"#{c['slug']}\t{c['kind']}\t{members}\t{c['topic']}")
    return EXIT_OK


def cmd_export(a) -> int:
    """把聊天记录导成可提交的 md（运行期状态不进 git，留档要靠这一步）。"""
    q = "?include_archived=1" if a.include_archived else ""
    st, chs = call("GET", f"/api/chat/channels{q}")
    if st != 200:
        return fail(st, chs)
    if a.channel:
        chs = [c for c in chs if c["slug"] == a.channel]
        if not chs:
            print(f"频道 '{a.channel}' 不存在", file=sys.stderr)
            return 2

    total = 0
    out = []
    if a.format == "md":
        stamp = datetime.datetime.now().astimezone().strftime("%Y-%m-%d %H:%M %Z")
        out.append(f"# 聊天记录导出（{stamp}）")
        out.append("")
        out.append(f"来源：`{api_base()}` · 频道 {len(chs)} 个 · 运行期数据在 `.board/comms/`（不进 git），"
                   f"这份 md 才是留档。")
        out.append("")
    for c in chs:
        st, body = call("GET", f"/api/chat/channels/{c['slug']}/messages?after=0&limit={a.limit}")
        if st != 200:
            return fail(st, body)
        msgs = body.get("messages", [])
        total += len(msgs)
        if a.format == "jsonl":
            for m in msgs:
                out.append(json.dumps(m, ensure_ascii=False))
            continue
        out.append(f"## #{c['slug']}（{c['kind']}{'，已归档' if c.get('archived_at') else ''}）")
        out.append("")
        if c.get("topic"):
            out.append(f"> {c['topic']}")
            out.append("")
        if not msgs:
            out.append("_（空）_")
            out.append("")
            continue
        for m in msgs:
            out.append(f"- **#{m['seq']} · {m['from']} · {m['kind']} · {m['created_at']}**")
            out.append("")
            for line in (m.get("body_md") or "").splitlines() or [""]:
                out.append(f"  > {line}")
            refs = m.get("refs") or []
            if refs:
                tag = ", ".join(
                    f"{r['type']} #{r['id']}" + (f"@{r['rev']}" if r.get("rev") is not None else "")
                    for r in refs)
                out.append(f"  > refs: {tag}")
            out.append("")
    if a.format == "md":
        st, utt = call("GET", "/api/utterances?limit=200")
        if st == 200 and utt.get("items"):
            out += ["## 原话（`H-xxxx`，引用它们的卡靠这份导出留档）", ""]
            for u in utt["items"]:
                derived = ", ".join(f"#{d['card']}" for d in (u.get("derived") or [])) or "—"
                out.append(f"- **{u['id']} · {u['bytes']}B · {u['captured_at']}**")
                out.append("")
                for line in (u.get("body") or "").splitlines() or [""]:
                    out.append(f"  > {line}")
                out.append(f"  > 派生卡: {derived}")
                out.append("")
    text = "\n".join(out).rstrip() + "\n"
    if a.out:
        path = Path(a.out)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
        print(f"exported {total} 条消息 -> {path}")
    else:
        sys.stdout.write(text)
    return EXIT_OK


def cmd_archive(a) -> int:
    """收场：把验收临时频道 / 临时身份归档（历史仍可读，不能再发言）。"""
    if a.channel and a.identity:
        print("一次只能归档一个东西：--channel 或 --identity", file=sys.stderr)
        return 2
    if a.channel:
        st, body = call("POST", f"/api/chat/channels/{a.channel}/archive")
    elif a.identity:
        st, body = call("POST", f"/api/chat/identities/{a.identity}/archive")
    else:
        print("给 --channel 或 --identity", file=sys.stderr)
        return 2
    if st != 200:
        return fail(st, body)
    print(f"archived_at={body['archived_at']}\t{body.get('slug') or body.get('handle')}")
    return EXIT_OK


def cmd_history(a) -> int:
    """读频道历史（给「接活前把上下文捞回来」用）。"""
    q = f"?after={a.after}&limit={a.limit}"
    st, body = call("GET", f"/api/chat/channels/{a.channel}/messages{q}")
    if st != 200:
        return fail(st, body)
    msgs = body.get("messages", [])
    for m in msgs:
        print(json.dumps(m, ensure_ascii=False))
    return EXIT_OK if msgs else EXIT_TIMEOUT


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
    p = argparse.ArgumentParser(
        description="LongCarve Agent Channels CLI（群聊：身份 / 频道 / 消息 / 租约）",
        epilog=(
            "常见用法：\n"
            "  chat.py login writer --display 写作大师 --signature '负责正文' --capability writing-theory\n"
            "  chat.py claim writer --ttl 600        # 长任务前领席位\n"
            "  chat.py send --from writer --channel lobby --body '§3 改完了' --ref card:15@2\n"
            "  chat.py dm --from writer --to reviewer --body '帮我看第 4 段'\n"
            "  chat.py inbox --identity writer       # 游标自动存 .longcarve/chat/<id>.cursor\n"
            "群聊不 binding：决定要落卡。文档见 docs/agent-channels.md，端点见 PROTOCOL.md §3。"
        ),
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    sub = p.add_subparsers(dest="cmd", required=True)

    li = sub.add_parser("login", help="注册或确认一个身份（幂等）",
                        description="注册身份；已存在则确认并打印当前记录。重名但 kind 不同会 409。")
    li.add_argument("handle", help="身份 handle（英文小写、可带 -，如 writer / ye）")
    li.add_argument("--display", help="显示名（人看到的名字，如 写作大师）；默认等于 handle")
    li.add_argument("--kind", default="agent", choices=["agent", "human"],
                    help="agent=由 harness 认领并领租约；human=人，直接发言、不领租约（默认 agent）")
    li.add_argument("--signature", help="个性签名：擅长什么、记得什么（会显示在群聊页顶部）")
    li.add_argument("--capability", action="append", default=None, metavar="TAG",
                    help="能力标签，可重复：writing-theory / code-experiment / board-deploy …"
                         "；身份已存在时会用 PATCH 更新签名与能力，而不是静默忽略")
    li.set_defaults(fn=cmd_login)

    se = sub.add_parser("send", help="往频道发一条消息",
                        description="往群频道发言；群频道发言即入群。频道不存在会 404（lobby 例外）。",
                        epilog="例：chat.py send --from writer --channel lobby --body '§3 改完' --ref card:15@2")
    se.add_argument("--from", dest="from_", required=True, help="发送者 handle（必须是已注册身份）")
    se.add_argument("--channel", default="lobby", help="频道 slug（默认 lobby；不存在时除 lobby 外会 404）")
    se.add_argument("--kind", default="say",
                    help="消息类型：say 普通 / ask 要人回答 / report 阶段汇报 / decide 决定（决定要落卡）")
    se.add_argument("--body", required=True, help="正文（markdown）")
    se.add_argument("--ref", action="append", help="引用，可重复：card:77@2（卡片必须带 rev）或 commit:3fa9c1e")
    se.set_defaults(fn=cmd_send)

    dm = sub.add_parser("dm", help="给另一个身份发私信",
                        description="自动建/复用 dm-<a>-<b> 频道，并加入两名成员。私信只对成员开放。",
                        epilog="例：chat.py dm --from writer --to reviewer --body '第 4 段帮我看看'")
    dm.add_argument("--from", dest="from_", required=True, help="发送者 handle")
    dm.add_argument("--to", required=True, help="对方 handle")
    dm.add_argument("--kind", default="say",
                    help="消息类型：say / ask / report / decide（默认 say）")
    dm.add_argument("--body", required=True, help="正文（markdown）")
    dm.add_argument("--ref", action="append", help="引用，可重复：card:77@2 或 commit:<sha>")
    dm.set_defaults(fn=cmd_dm)

    ib = sub.add_parser("inbox", help="按游标读自己的收件箱",
                        description="跨频道收件箱。游标不透明：只用服务端回的 next_cursor，不要自己数 seq。",
                        epilog="例：chat.py inbox --identity reviewer --follow --timeout 30")
    ib.add_argument("--identity", required=True, help="读谁的信箱（handle）")
    ib.add_argument("--cursor", help="不透明游标；省略时读本地游标文件（.longcarve/chat/<handle>.cursor）")
    ib.add_argument("--limit", type=int, default=50, help="一次最多取几条（1..200，默认 50）")
    ib.add_argument("--follow", action="store_true", help="没有新消息时阻塞等待，而不是立刻返回")
    ib.add_argument("--timeout", type=int, default=30, help="--follow 时最多等多少秒（默认 30）")
    ib.set_defaults(fn=cmd_inbox)

    cap = sub.add_parser("capture", help="把人类口述逐字入库（utterance）",
                        description="入口即捕：原话不改写、不裁空白，落成 H-xxxx。群聊里人类发的消息后端已自动捕获，"
                                    "这个命令给终端/文件/stdin 的口述补同一条路。非法 UTF-8 会被拒绝并保留原始字节。",
                        epilog="例：chat.py capture --from ye --file /tmp/口述.md\n"
                               "    echo '这段话要落卡' | chat.py capture --from ye --channel manual")
    cap.add_argument("--from", dest="from_", required=True, help="说话的人类身份 handle（必须 kind=human）")
    cap.add_argument("--channel", default="manual", help="记成哪个语境的来源（默认 manual）")
    cap.add_argument("--body", help="原话文本；省略则从 --file 或 stdin 读")
    cap.add_argument("--file", help="从文件逐字节读（口述稿用它，避免 shell 转义吃掉字节）")
    cap.set_defaults(fn=cmd_capture)

    ut = sub.add_parser("utterance", help="读一条原话 + 派生卡",
                        description="回答「这句话谁、何时、在哪说的」，并列出从它派生的卡。")
    ut.add_argument("id", help="原话 id（H-0001）")
    ut.add_argument("--json", action="store_true", help="输出原始 JSON")
    ut.set_defaults(fn=cmd_utterance)

    uts = sub.add_parser("utterances", help="列最近的原话", description="最近的原话列表（新的在前）。")
    uts.add_argument("--limit", type=int, default=20, help="最多几条（1..500，默认 20）")
    uts.set_defaults(fn=cmd_utterances)

    hi = sub.add_parser("history", help="读某个频道的历史消息",
                        description="按 seq 往后读频道历史，用来在接活前把上下文捞回来（不写游标、不影响 inbox）。",
                        epilog="例：chat.py history --channel handoff --limit 20")
    hi.add_argument("--channel", required=True, help="频道 slug（如 lobby / handoff / writing）")
    hi.add_argument("--after", type=int, default=0, help="从该 seq 之后开始读（默认 0=从头）")
    hi.add_argument("--limit", type=int, default=50, help="一次最多取几条（1..200，默认 50）")
    hi.set_defaults(fn=cmd_history)

    cl = sub.add_parser("claim", help="领取身份席位（租约）",
                        description="领租约后才能带 fencing 写入。活跃租约被别人持有时会 409，除非 --force。",
                        epilog="例：chat.py claim writer --ttl 600 --runtime myagent:1234")
    cl.add_argument("handle", help="要接管的身份 handle")
    cl.add_argument("--runtime", help="持有者标识；默认 hostname:pid。brief 里显示的就是它")
    cl.add_argument("--ttl", type=int, default=300, help="租约秒数（5..86400，默认 300）")
    cl.add_argument("--force", action="store_true", help="抢占另一个 runtime 的活跃租约（对方立刻失效）")
    cl.set_defaults(fn=cmd_claim)

    hb = sub.add_parser("heartbeat", help="续自己的租约",
                        description="长任务定期续租；租约已过期或被抢会 409。")
    hb.add_argument("handle", help="身份 handle")
    hb.add_argument("--ttl", type=int, default=300, help="从现在就续多少秒（默认 300）")
    hb.set_defaults(fn=cmd_heartbeat)

    rl = sub.add_parser("release", help="释放自己的租约",
                        description="交还席位。fencing 不回退，旧 lease 永久失效。")
    rl.add_argument("handle", help="身份 handle")
    rl.set_defaults(fn=cmd_release)

    bf = sub.add_parser("brief", help="接管前看：签名、未读、最后一条、租约状态",
                        description="接手一个身份前先读这个，别猜它知道什么、读到哪了。")
    bf.add_argument("handle", help="身份 handle")
    bf.set_defaults(fn=cmd_brief)

    ex = sub.add_parser("export", help="把聊天记录导成可提交的 md",
                        description="运行期状态在 .board/comms/（gitignore），要留档就导出成 md 再提交。"
                                    "不带 --channel 则导出所有频道（含已归档）。",
                        epilog="例：chat.py export --out revision_plan/comms-history/2026-12-05.md")
    ex.add_argument("--channel", help="只导出这个频道（默认全部）")
    ex.add_argument("--format", choices=["md", "jsonl"], default="md", help="导出格式（默认 md）")
    ex.add_argument("--limit", type=int, default=500, help="每个频道最多几条（1..500，默认 500）")
    ex.add_argument("--out", help="写到文件（默认打到 stdout）")
    ex.add_argument("--include-archived", action="store_true", help="连归档频道一起导出（默认只导在场频道）")
    ex.set_defaults(fn=cmd_export)

    ar = sub.add_parser("archive", help="收场：归档一个频道或一个身份",
                        description="验收/冒烟造出来的临时频道与临时身份跑完用这个收走。归档 ≠ 删除："
                                    "历史消息仍可读，但不能再发言，也不再出现在 channels/identities 列表与前端。",
                        epilog="例：chat.py archive --channel accept-1796413289    /    chat.py archive --identity probe-a-1796413289")
    ar.add_argument("--channel", help="要归档的频道 slug")
    ar.add_argument("--identity", help="要归档的身份 handle")
    ar.set_defaults(fn=cmd_archive)

    sub.add_parser("channels", help="列出频道（slug/kind/topic/成员数）").set_defaults(fn=cmd_channels)
    sub.add_parser("identities", help="列出身份（handle/kind/签名/租约）").set_defaults(fn=cmd_identities)

    a = p.parse_args()
    try:
        return a.fn(a)
    except ValueError as e:
        print(f"用法错误：{e}", file=sys.stderr)
        return EXIT_USAGE


if __name__ == "__main__":
    # `| head` / `| grep -m1` 会提前关管道：Python 默认把 SIGPIPE 变成异常并打整段
    # traceback，看起来像脚本崩了。命令行工具被截断时安静退出才是正常行为。
    try:
        sys.exit(main())
    except BrokenPipeError:
        try:
            sys.stdout.close()
        except Exception:  # noqa: BLE001
            pass
        sys.exit(0)
