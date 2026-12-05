#!/usr/bin/env python3
"""新项目接入：把 FDE 与两个 capacity 身份铺好，并在 #lobby 留下开场与分工提问。

为什么要一个脚本，而不是让人照着文档敲三条命令：身份模板（谁该叫什么、签什么名、
挂哪些 capability）是**项目级的默认值**，散在文档里就会三种写法；FDE 的开场话术
更是每次都不一样，新 agent 只能靠猜。脚本把这两样都变成可重放的同一份东西
（`config/identities.template.json`），跑两次结果一样。

它做的事（幂等）：
  1. 确保频道存在（默认 #lobby，group 必须有 topic）；
  2. 按模板建/更新 `fde`、`writing-theory`、`experiment-evidence` 三个身份；
  3. 以 fde 的身份发两条消息：开场（频道用法 + 铁律）与分工提问（回 `report` 就算注册完成）。
     已经发过（按正文里的标记认）就不再发，免得每跑一次多两条噪声。

用法：
  python3 longcarve/board/scripts/onboard.py                 # 用本仓后端（读 .board_runtime.json）
  LONGCARVE_API=http://127.0.0.1:8810 python3 .../onboard.py # 指定后端
  python3 .../onboard.py --dry-run                            # 只说要做什么
  python3 .../onboard.py --no-post                            # 只建身份，不发言

退出码 0=完成，2=后端不可用/模板坏了。
"""
import argparse
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import chat  # noqa: E402  （复用 api_base / call / fail：同一套端口发现与错误话术）

TEMPLATE = Path(__file__).resolve().parents[1] / "config" / "identities.template.json"
OPEN_MARK = "【FDE 开场】"
ASK_MARK = "【FDE 开场·分工】"


def load_template(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise SystemExit(f"模板不存在：{path}（board 装好了吗？）")
    except ValueError as exc:
        raise SystemExit(f"模板不是合法 JSON：{path}: {exc}")
    if not data.get("identities") or not data.get("channel", {}).get("slug"):
        raise SystemExit(f"模板缺 identities 或 channel.slug：{path}")
    return data


def ensure_channel(tpl: dict, dry: bool) -> str:
    slug = tpl["channel"]["slug"]
    st, body = chat.call("GET", "/api/chat/channels")
    if st != 200:
        raise SystemExit(chat.fail(st, body) or f"读频道失败：{body}")
    if any(c["slug"] == slug for c in body):
        print(f"· 频道 #{slug} 已存在")
        return slug
    if dry:
        print(f"(dry) 建频道 #{slug}：{tpl['channel'].get('topic', '')}")
        return slug
    st, body = chat.call("POST", "/api/chat/channels", {
        "slug": slug,
        "kind": "group",
        "topic": tpl["channel"].get("topic") or "全员",
    })
    if st not in (200, 201, 409):
        raise SystemExit(chat.fail(st, body) or f"建频道失败：{body}")
    print(f"· 建频道 #{slug}（{body.get('topic', '') if isinstance(body, dict) else ''}）")
    return slug


def upsert_identities(tpl: dict, dry: bool) -> list[str]:
    st, existing = chat.call("GET", "/api/chat/identities")
    if st != 200:
        raise SystemExit(chat.fail(st, existing) or f"读身份失败：{existing}")
    by_handle = {i["handle"]: i for i in existing}
    created, updated, same = [], [], []
    for spec in tpl["identities"]:
        handle = spec["handle"]
        payload = {
            "handle": handle,
            "display": spec.get("display") or handle,
            "kind": spec.get("kind") or "agent",
            "signature_md": spec.get("signature_md") or "",
            "capabilities": spec.get("capabilities") or [],
        }
        cur = by_handle.get(handle)
        if cur is None:
            if dry:
                print(f"(dry) 建身份 {handle}（{payload['kind']}，caps={payload['capabilities']}）")
            else:
                st, body = chat.call("POST", "/api/chat/identities", payload)
                if st != 200:
                    raise SystemExit(chat.fail(st, body) or f"建身份 {handle} 失败：{body}")
                print(f"· 建身份 {handle}（{payload['display']}）")
            created.append(handle)
            continue
        # 已存在：把模板与现状对齐（signature/capabilities/display），但不改 kind。
        diff = {}
        if cur.get("display") != payload["display"]:
            diff["display"] = payload["display"]
        if (cur.get("signature_md") or "") != payload["signature_md"]:
            diff["signature_md"] = payload["signature_md"]
        if sorted(cur.get("capabilities") or []) != sorted(payload["capabilities"]):
            diff["capabilities"] = payload["capabilities"]
        if cur.get("kind") != payload["kind"]:
            print(f"! {handle} 已存在但 kind={cur.get('kind')}，模板要 {payload['kind']}；不改，人工确认")
        if not diff:
            print(f"· 身份 {handle} 已与模板一致")
            same.append(handle)
        elif dry:
            print(f"(dry) 更新身份 {handle}：{sorted(diff)}")
            updated.append(handle)
        else:
            st, body = chat.call("PATCH", f"/api/chat/identities/{handle}", diff)
            if st != 200:
                raise SystemExit(chat.fail(st, body) or f"更新身份 {handle} 失败：{body}")
            print(f"· 更新身份 {handle}：{sorted(diff)}")
            updated.append(handle)
    return created + updated + same


def post_once(slug: str, speaker: str, kind: str, body: str, mark: str, dry: bool) -> bool:
    st, hist = chat.call("GET", f"/api/chat/channels/{slug}/messages?limit=200")
    if st != 200:
        raise SystemExit(chat.fail(st, hist) or f"读 #{slug} 历史失败：{hist}")
    for m in hist.get("messages", []):
        if m.get("from") == speaker and mark in (m.get("body_md") or ""):
            print(f"· 已发过「{mark}」，跳过")
            return False
    if dry:
        print(f"(dry) 以 {speaker} 发 {kind} 到 #{slug}：{body.splitlines()[0]}…")
        return False
    st, payload = chat.call("POST", f"/api/chat/channels/{slug}/messages", {
        "from": speaker, "kind": kind, "body_md": body,
    })
    if st not in (200, 201):
        raise SystemExit(chat.fail(st, payload) or f"发消息失败：{payload}")
    print(f"· {speaker} 在 #{slug} 发了 {kind}（seq={payload.get('seq')}）")
    return True


def main() -> int:
    ap = argparse.ArgumentParser(description="铺 FDE 与写作理论/实验实证身份，并留开场话术")
    ap.add_argument("--api", help="后端地址（默认读 BOARD_PORT / .board_runtime.json / 8787）")
    ap.add_argument("--template", type=Path, default=TEMPLATE)
    ap.add_argument("--channel", help="覆盖模板里的频道 slug")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--no-post", action="store_true", help="只建身份，不发开场")
    args = ap.parse_args()
    if args.api:
        os.environ["LONGCARVE_API"] = args.api

    tpl = load_template(args.template)
    if args.channel:
        tpl["channel"]["slug"] = args.channel
    if args.dry_run:
        print("(dry-run：不改任何东西)\n")

    slug = ensure_channel(tpl, args.dry_run)
    upsert_identities(tpl, args.dry_run)
    if not args.no_post:
        post_once(slug, "fde", "say", tpl.get("opening_md", ""), OPEN_MARK, args.dry_run)
        post_once(slug, "fde", "ask", tpl.get("ask_md", ""), ASK_MARK, args.dry_run)

    print("\n下一步（给被接入的人）：")
    print(f"  1) chat.py history --channel {slug} --limit 10   # 看 FDE 的两条开场")
    print("  2) 回一句「我负责写作理论 / 实验实证」，然后按 ask 里的命令 login 自己的身份")
    print("  3) 在频道回一条 report，FDE 核对签名与能力芯片")
    return 0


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
