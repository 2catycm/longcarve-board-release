#!/usr/bin/env python3
"""雕龙看板(revision_board)的命令行小助手 —— 只依赖标准库。

给人(和 agent)用的最短路径: 一句话建卡 → 认领 → 做完 → 回链 commit。
所有写操作都走后端 REST API(不会绕过校验),后端再写回 markdown 文件。

    python3 .claude/skills/revision-board-cards/board_card.py <cmd> [args]

常用:
    new     "一句话问题" [--origin human_l2] [--kind dev] [--mode text_simple] [--priority P1]
            [--group 90_inbox] [--body "..."] [--parent 123]
    list    [--status todo] [--origin human_l2] [--group 14_writing] [--limit 20]
    next    [--limit 5] [--mode experiment]
    search  "关键词/一句话" [--status done] [--kind paper] [--mode bm25|semantic|hybrid]
            卡片属性都能当筛子(逗号分隔多值,none=该字段为空):
            [--group G] [--priority P0] [--section method] [--milestone M] [--origin agent]
            [--card-mode experiment] [--gtd next] [--verdict positive] [--creator X]
            [--source 审稿意见] [--parent 126|none] [--depends-on 158|none]
            [--requires-commit 1] [--commit-pending 1]
            [--created-after D] [--created-before D] [--updated-after D] [--updated-before D]
            [--done-after D] [--done-before D] [--due-after D] [--due-before D]
    similar ID [--limit 8]          # 这张卡和哪些卡讲的是同一件事
    show    ID
    claim   ID                      # 认领: status=doing
    patch   ID title=... priority=P0 [--dry]
    enrich  ID [--scope all|rewrite|meta] [--hint "..."] [--apply]
    link    ID <sha> ["commit message"]
    done    ID --commit <sha> | --no-commit
    review  list [--anchor KEY] [--reviewer 8WWr]
    review  add --anchor KEY --role ai --text "..." [--parent MSGID]
    review  edit MSGID --state final
    review  translate "English text"
    stats
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
import uuid

BASE = os.environ.get("BOARD_API") or "http://127.0.0.1:8787"
# AI 可以动的字段(与后端 ai_fill.AI_FIELDS 一致);status / origin 不许 AI 碰
AI_FIELDS = ("title", "body", "mode", "priority", "section", "gtd", "order", "milestone")


def req(method: str, path: str, body: dict | None = None) -> dict:
    data = json.dumps(body).encode() if body is not None else None
    r = urllib.request.Request(
        f"{BASE}{path}",
        data=data,
        headers={"Content-Type": "application/json"} if data else {},
        method=method,
    )
    try:
        with urllib.request.urlopen(r, timeout=120) as resp:
            raw = resp.read().decode()
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as e:
        detail = e.read().decode()
        try:
            detail = json.loads(detail).get("detail", detail)
        except Exception:
            pass
        sys.exit(f"✗ {e.code}: {detail}")
    except urllib.error.URLError as e:
        sys.exit(f"✗ 连不上看板后端 {BASE}({e.reason})。先跑: ./longcarve/board/board.sh up-api")


def get(path: str) -> dict:
    return req("GET", path)


def git_out(args: list[str]) -> str:
    out = subprocess.run(["git", *args], capture_output=True, text=True)
    if out.returncode != 0:
        sys.exit(f"✗ git {' '.join(args)} 失败: {out.stderr.strip()}")
    return out.stdout.strip()


def line(c: dict) -> str:
    dev = "[开发] " if c.get("kind") == "dev" else ""
    return f"#{c['id']:<4} [{c['status']:<8}] {c['priority']} {c['origin']:<9} {dev}{c['title']}"


def cmd_new(a) -> None:
    body = {"title": a.title, "mode": a.mode, "priority": a.priority, "origin": a.origin, "kind": a.kind}
    for k in ("group", "body", "parent", "section", "gtd", "milestone"):
        v = getattr(a, k, None)
        if v is not None:
            body[k] = v
    c = req("POST", "/api/issues", body)
    print(f"✓ 建卡 #{c['id']}  {c['title']}")
    print(f"  文件: revision_plan/cards/{c['path']}")
    print(f"  看板: {BASE.replace('8787', '5188')}  (搜索 #{c['id']})")


def cmd_list(a) -> None:
    p = {k: v for k, v in (("status", a.status), ("origin", a.origin), ("group", a.group),
                           ("kind", getattr(a, "kind", None))) if v}
    cards = get(f"/api/issues?{urllib.parse.urlencode(p)}")
    for c in cards[: a.limit]:
        print(line(c))
    print(f"— 共 {len(cards)} 张")


def _print_hits(d: dict, snippet: bool = True) -> None:
    print(f"mode={d.get('mode')} · {d.get('count')}/{d.get('cards', '?')} 张 · {d.get('took_ms')}ms")
    if d.get("filters"):
        # matched = 通过过滤面的卡片数(与关键词无关)。它是 0 就说明条件本身没人满足
        # (值写错/组合太窄),不是"没搜到" —— 这个区分能省掉一轮瞎猜。
        print(f"过滤: {d['filters']} · 满足条件 {d.get('matched')} 张")
    if d.get("note"):
        print(f"注: {d['note']}")
    for h in d.get("hits", []):
        print(f"#{h['id']:<4} [{h['status']:<8}] {h['priority']} {h['title']}")
        if snippet and h.get("snippet"):
            print(f"       {h['snippet'][:160]}")


#: /api/search 的过滤面,与卡片 frontmatter 同名。唯一不同名的是卡片的 `mode`
#: (工作模式)在这里叫 `card_mode` —— `mode` 已经被"检索方式"占用了。
#: 后端加一个面,这里加一行 + 下面 add_argument 一行即可。
SEARCH_FACETS = (
    "status", "kind", "group", "priority", "section", "milestone", "origin",
    "card_mode", "gtd", "verdict", "creator", "source", "parent", "depends_on",
    "requires_commit", "commit_pending",
    "created_after", "created_before", "updated_after", "updated_before",
    "done_after", "done_before", "due_after", "due_before",
)


def cmd_search(a) -> None:
    p = {"q": a.query, "k": str(a.limit)}
    if a.mode:
        p["mode"] = a.mode
    for k in SEARCH_FACETS:
        v = getattr(a, k, None)
        if v:
            p[k] = v
    _print_hits(get(f"/api/search?{urllib.parse.urlencode(p)}"), snippet=not a.no_snippet)


def cmd_similar(a) -> None:
    _print_hits(get(f"/api/issues/{a.id}/similar?k={a.limit}"))


def cmd_next(a) -> None:
    p = {"limit": str(a.limit)}
    if a.mode:
        p["mode"] = a.mode
    d = get(f"/api/next?{urllib.parse.urlencode(p)}")
    for c in d.get("items", []):
        print(line(c))
    if not d.get("items") and d.get("dev_available"):
        print(f"注: 还有 {d['dev_available']} 张 dev 卡在队列里（去掉 include_dev=0 才看得到）")
    if d.get("note"):
        print(f"注: {d['note']}")


def cmd_show(a) -> None:
    c = get(f"/api/issues/{a.id}")
    print(json.dumps(c, ensure_ascii=False, indent=2))


def cmd_claim(a) -> None:
    c = req("PATCH", f"/api/issues/{a.id}", {"status": "doing"})
    print(f"✓ 已认领 #{c['id']} {c['title']}  (status=doing)")


def cmd_patch(a) -> None:
    body = {}
    for kv in a.assign:
        k, _, v = kv.partition("=")
        body[k] = int(v) if v.lstrip("-").isdigit() else v
    if a.dry:
        print(f"(dry-run) PATCH /api/issues/{a.id} {json.dumps(body, ensure_ascii=False)}")
        return
    c = req("PATCH", f"/api/issues/{a.id}", body)
    print(f"✓ 已改 #{c['id']}: " + ", ".join(body.keys()))


def cmd_enrich(a) -> None:
    cur = get(f"/api/issues/{a.id}")
    r = req("POST", f"/api/issues/{a.id}/ai/enrich", {"scope": a.scope, "hint": a.hint})
    s = r.get("suggestion") or {}
    print(f"模型 {r.get('model')} · scope={r.get('scope')} · 只建议,未落盘")
    if s.get("rationale"):
        print(f"AI 说明: {s['rationale']}")
    fields = [k for k in s if k in AI_FIELDS]
    if not fields:
        print("(没有可用建议,卡片保持原样)")
        return
    for k in fields:
        print(f"  {k:<9} {cur.get(k) or '(空)'}  →  {s[k]}")
    for c in s.get("checklist", []):
        print(f"  · {c}")
    if not a.apply:
        print("\n要应用就重跑一遍加 --apply(会打印撤销命令)。")
        return
    body = {k: s[k] for k in fields}
    undo = {}
    for k in fields:
        v = cur.get(k)
        undo[k] = v if v else None
    req("PATCH", f"/api/issues/{a.id}", body)
    print(f"\n✓ 已应用: {', '.join(fields)}")
    undo_args = " ".join(
        f"{(k + '=' + str(v)) if v else ('clear_' + k + '=1')}" for k, v in undo.items()
    )
    print(f"撤销: python3 .claude/skills/revision-board-cards/board_card.py patch {a.id} {undo_args}")


def cmd_link(a) -> None:
    sha = a.sha or git_out(["rev-parse", "HEAD"])
    msg = a.message or git_out(["log", "-1", "--format=%s"])
    c = req("POST", f"/api/issues/{a.id}/commits", {"sha": sha, "message": msg})
    pending = " · 这笔「稍后补 commit」的账已销" if c.get("commit_pending") is False else ""
    print(f"✓ #{c['id']} 已回链 commit {sha[:8]}{pending}")


def cmd_done(a) -> None:
    if a.defer:  # 「稍后补 commit」: 改动先不提交,先放行,欠款记在卡上
        c = req("POST", f"/api/issues/{a.id}/toggle?defer_commit=1", {})
        print(f"✓ #{c['id']} 已完成,commit 先欠着(卡上留 commit_pending: true)")
        return
    if a.commit:
        req("PATCH", f"/api/issues/{a.id}", {"status": "done"})
        req("POST", f"/api/issues/{a.id}/commits", {"sha": a.commit, "message": a.message or ""})
        print(f"✓ #{a.id} 已完成并回链 {a.commit[:8]}")
    else:
        c = req("POST", f"/api/issues/{a.id}/toggle?allow_no_commit=1", {})
        print(f"✓ #{c['id']} 已完成(纯记录卡,豁免 commit 回链,卡上留了 requires_commit: false)")


def _review_cards() -> list[dict]:
    return get("/api/review/workspace").get("cards", [])


def _review_card(anchor: str | None = None, card_id: int | None = None) -> dict:
    cards = _review_cards()
    if card_id is not None:
        hit = next((c for c in cards if c.get("card_id") == card_id), None)
    elif anchor:
        matches = [c for c in cards if (c.get("review") or {}).get("key") == anchor]
        if len(matches) > 1:
            ids = ", ".join(f"#{c['card_id']}" for c in matches)
            sys.exit(f"✗ anchor {anchor} 对应多张卡（{ids}）；请用 --card-id 明确目标，"
                     "并优先在 Board 中合并重复批注卡")
        hit = matches[0] if matches else None
    else:
        hit = None
    if not hit:
        sys.exit("✗ 找不到审稿卡；先用 review list 查看 anchor 与 card_id")
    return hit


def cmd_review(a) -> None:
    action = a.action
    if action == "list":
        cards = _review_cards()
        if a.anchor:
            cards = [c for c in cards if (c.get("review") or {}).get("key") == a.anchor]
        if a.reviewer:
            cards = [c for c in cards
                     if (c.get("review") or {}).get("reviewer") == a.reviewer
                     or str((c.get("review") or {}).get("key", "")).split("|")[0] == a.reviewer]
        for c in cards[: a.limit]:
            r = c.get("review") or {}
            print(f"#{c['card_id']:<4} [{r.get('kind', 'annotation'):<10}] {r.get('key', '')}  {r.get('title', '')}")
            print(f"      revision={c.get('revision', '')[:12]}")
            for m in c.get("messages") or []:
                flags = f"{m.get('role')}/{m.get('state')}" + ("/submitted" if m.get("submitted") else "")
                print(f"      - {m.get('id', '')[:8]} {flags:<18} {str(m.get('text', '')).replace(chr(10), ' ')[:100]}")
        print(f"— 共 {len(cards)} 张审稿卡")
        return

    if action == "add":
        card = _review_card(anchor=a.anchor, card_id=a.card_id)
        text = a.text or (open(a.file, encoding="utf-8").read() if a.file else "")
        if not text.strip():
            sys.exit("✗ 需要 --text 或 --file")
        if a.role == "ai" and a.submitted:
            sys.exit("✗ AI 消息不能标记 submitted=true；只有作者定稿后才能标记已贴 OpenReview")
        message = {
            "id": str(uuid.uuid4()),
            "role": a.role,
            "text": text,
            "state": "final" if (a.role == "reviewer" or a.submitted) else a.state,
            "submitted": bool(a.submitted),
        }
        if a.parent:
            message["parent_id"] = a.parent
        res = req("POST", "/api/review/comments", {
            "card_id": card["card_id"], "revision": card["revision"], "message": message,
        })
        print(f"✓ 已追加到审稿卡 #{res['card_id']}  消息 {message['id']}")
        print(f"  {a.role}/{message['state']} · revision 已更新，继续写请重新 review list")
        return

    if action == "edit":
        cards = _review_cards()
        found = next(((c, m) for c in cards for m in (c.get("messages") or []) if m.get("id") == a.id), None)
        if not found:
            sys.exit(f"✗ 找不到消息 {a.id}")
        card, msg = found
        patch = {}
        if a.text is not None:
            patch["text"] = a.text
        if a.state:
            patch["state"] = a.state
        if a.submitted:
            patch["submitted"] = True
        if a.unsubmitted:
            patch["submitted"] = False
        if not patch:
            sys.exit("✗ 没有要改的字段（--text/--state/--submitted/--unsubmitted）")
        if msg.get("role") == "ai" and patch.get("submitted"):
            sys.exit("✗ AI 消息不能标记 submitted=true")
        req("PATCH", f"/api/review/comments/{a.id}", {
            "card_id": card["card_id"], "revision": card["revision"], "patch": patch,
        })
        print(f"✓ 已更新消息 {a.id[:8]}：{', '.join(patch)}")
        return

    if action == "translate":
        res = req("POST", "/api/review/translate", {"text": a.text, "force": a.force})
        print(("缓存命中" if res.get("cached") else "AI 新译") + f" · {res.get('model', '')}")
        print(res.get("zh", ""))
        return

    sys.exit(f"✗ 未知 review 动作 {action}")


def cmd_stats(_a) -> None:
    s = get("/api/stats")
    print(
        f"总 {s['total']} · 完成 {s['done']} ({s['progress']:.0%}) · 逾期 {s['overdue']}\n"
        f"来源 {s.get('by_origin')} · 人类问题未完成 {s.get('human_open')} · AI 问题未完成 {s.get('ai_open')}",
    )


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("new", help="一句话建卡")
    p.add_argument("title")
    p.add_argument("--origin", default="human_l2",
                   choices=["human_l1", "human_l2", "agent"],
                   help="转述人类意见用 human_l2;自己在前端打字才 human_l1;agent 自查默认 agent")
    p.add_argument("--mode", default="text_simple",
                   choices=["experiment", "text_simple", "text_tradeoff", "mixed"])
    p.add_argument("--priority", default="P1", choices=["P0", "P1", "P2"])
    p.add_argument("--kind", default="paper", choices=["paper", "dev"],
                   help="paper=论文需求(缺省);dev=开发需求(看板自身/工具链,默认不显示在看板上)")
    p.add_argument("--group", default="90_inbox")
    p.add_argument("--body", default="")
    p.add_argument("--parent", type=int)
    p.add_argument("--section")
    p.add_argument("--gtd")
    p.add_argument("--milestone")
    p.set_defaults(fn=cmd_new)

    p = sub.add_parser("list")
    p.add_argument("--status"); p.add_argument("--origin"); p.add_argument("--group")
    p.add_argument("--kind", choices=["paper", "dev"], help="只看论文需求/开发需求(缺省全部)")
    p.add_argument("--limit", type=int, default=20)
    p.set_defaults(fn=cmd_list)

    p = sub.add_parser("next", help="按重要程度推荐下一批(人类问题优先,其次截止时间)")
    p.add_argument("--limit", type=int, default=5)
    p.add_argument("--mode")
    p.set_defaults(fn=cmd_next)

    p = sub.add_parser("show"); p.add_argument("id", type=int); p.set_defaults(fn=cmd_show)

    p = sub.add_parser("claim"); p.add_argument("id", type=int); p.set_defaults(fn=cmd_claim)

    p = sub.add_parser("patch", help="改字段: patch 123 title=... priority=P0")
    p.add_argument("id", type=int)
    p.add_argument("assign", nargs="+")
    p.add_argument("--dry", action="store_true")
    p.set_defaults(fn=cmd_patch)

    p = sub.add_parser("enrich", help="AI 补全/改写(默认只打印建议)")
    p.add_argument("id", type=int)
    p.add_argument("--scope", default="all", choices=["all", "rewrite", "meta"])
    p.add_argument("--hint", default="")
    p.add_argument("--apply", action="store_true")
    p.set_defaults(fn=cmd_enrich)

    # sha 省略时默认取 git HEAD,résumé 一行不那么麻烦(后台 AI agent 也靠这条)
    p = sub.add_parser("link", help="回链 commit(sha 省略则用 HEAD)")
    p.add_argument("id", type=int)
    p.add_argument("sha", nargs="?", default="")
    p.add_argument("message", nargs="?", default="")
    p.set_defaults(fn=cmd_link)

    p = sub.add_parser("done", help="完成并回链 commit")
    p.add_argument("id", type=int)
    p.add_argument("--commit")
    p.add_argument("--message", default="")
    p.add_argument("--defer", action="store_true", help="稍后补 commit: 欠款记卡上,现在就放行")
    p.set_defaults(fn=cmd_done)

    # 卡片五百多张以后,开工前先搜旧卡: 同一件事可能早就定过了(AGENTS.md 的要求)
    p = sub.add_parser("search", help="混合检索(BM25+向量): 找旧卡/定案,开工前先搜一遍")
    p.add_argument("query")
    p.add_argument("--limit", type=int, default=10)
    p.add_argument("--mode", choices=["auto", "bm25", "semantic", "hybrid"], default="auto",
                   help="检索方式(不是卡片的工作模式,那个是 --card-mode)")
    # ---- 过滤面: 等值类都支持逗号分隔多值,`none` = 该字段为空 ----
    p.add_argument("--status", help="todo/doing/done/deferred/rejected/cancelled;找定案用 done")
    p.add_argument("--kind", choices=["paper", "dev"])
    p.add_argument("--group", help="批次目录,如 90_inbox / 02_rebuttal_1107")
    p.add_argument("--priority", help="P0/P1/P2")
    p.add_argument("--section", help="abstract/intro/method/…;none=没标部位")
    p.add_argument("--milestone")
    p.add_argument("--origin", help="human_l1/human_l2/agent/…(谁提的)")
    p.add_argument("--card-mode", dest="card_mode",
                   help="卡片工作模式 experiment/text_simple/text_tradeoff/mixed")
    p.add_argument("--gtd", help="inbox/next/waiting/someday")
    p.add_argument("--verdict", help="positive/negative_writable/negative_unwritable")
    p.add_argument("--creator")
    p.add_argument("--source", help="自由文本,子串匹配,如 '审稿意见 R2'")
    p.add_argument("--parent", help="父卡号;none=顶层卡")
    p.add_argument("--depends-on", dest="depends_on", help="依赖的卡号;none=没有依赖")
    p.add_argument("--requires-commit", dest="requires_commit", help="1=必须回链 / 0=已豁免")
    p.add_argument("--commit-pending", dest="commit_pending", help="1=还欠着 commit")
    # ---- 时间面: 只给到天(YYYY-MM-DD)时含当天 ----
    for f, zh in (("created", "建卡"), ("updated", "最后改动"), ("done", "完成"), ("due", "截止")):
        p.add_argument(f"--{f}-after", dest=f"{f}_after", help=f"{zh}时间不早于,如 2026-11-01")
        p.add_argument(f"--{f}-before", dest=f"{f}_before", help=f"{zh}时间不晚于,如 2026-11-30")
    p.add_argument("--no-snippet", action="store_true")
    p.set_defaults(fn=cmd_search)

    p = sub.add_parser("similar", help="找相关卡: 这张卡和哪些卡讲的是同一件事")
    p.add_argument("id", type=int)
    p.add_argument("--limit", type=int, default=8)
    p.set_defaults(fn=cmd_similar)

    p = sub.add_parser("review", help="审稿讨论：list / add 回复 / edit 定稿 / translate")
    rv = p.add_subparsers(dest="action", required=True)
    q = rv.add_parser("list", help="列出审稿卡与消息 anchor/card_id/revision")
    q.add_argument("--anchor")
    q.add_argument("--reviewer")
    q.add_argument("--limit", type=int, default=20)
    q.set_defaults(fn=cmd_review)

    q = rv.add_parser("add", help="向审稿卡追加 AI/作者/审稿人消息")
    q.add_argument("--anchor", help="原始意见 key，如 8WWr|critical_weaknesses|1")
    q.add_argument("--card-id", type=int)
    q.add_argument("--role", default="ai", choices=["ai", "author", "reviewer"])
    q.add_argument("--state", default="draft", choices=["draft", "final"])
    q.add_argument("--text")
    q.add_argument("--file")
    q.add_argument("--parent", help="同一卡片内的父消息 id")
    q.add_argument("--submitted", action="store_true", help="仅作者定稿，确认已贴 OpenReview")
    q.set_defaults(fn=cmd_review)

    q = rv.add_parser("edit", help="改消息正文/定稿/粘贴状态")
    q.add_argument("id")
    q.add_argument("--text")
    q.add_argument("--state", choices=["draft", "final"])
    q.add_argument("--submitted", action="store_true")
    q.add_argument("--unsubmitted", action="store_true")
    q.set_defaults(fn=cmd_review)

    q = rv.add_parser("translate", help="Board AI 翻译（默认走 SHA-256 缓存）")
    q.add_argument("text")
    q.add_argument("--force", action="store_true")
    q.set_defaults(fn=cmd_review)

    p = sub.add_parser("stats"); p.set_defaults(fn=cmd_stats)

    a = ap.parse_args()
    a.fn(a)


if __name__ == "__main__":
    main()
