"""Markdown-file storage for the revision board.

每张任务卡 = 一个带 YAML frontmatter 的 markdown 文件,存放在
`revision_plan/cards/<group>/<id>_<slug>.md`。

设计原则(见 revision_plan/BOARD_PROTOCOL.md):
- 磁盘上的 markdown 文件是唯一事实来源;本模块每次请求都重新扫描,
  所以人/agent 直接编辑文件后,前端 5s 轮询内即可看到(双向同步)。
- 没有数据库。可编辑性 > 性能;任务量在几百以内,全量扫描足够快。
"""
from __future__ import annotations

import os
import re
import time
from dataclasses import dataclass, field
from pathlib import Path

import yaml

# revision_board/backend/app/store.py -> repo root = parents[3]
REPO_ROOT = Path(__file__).resolve().parents[3]
CARDS_DIR = Path(os.environ.get("REVISION_CARDS_DIR", REPO_ROOT / "revision_plan" / "cards"))

VALID_MODES = {"experiment", "text_simple", "text_tradeoff", "mixed"}
VALID_STATUS = {"todo", "doing", "done", "deferred", "cancelled"}
VALID_PRIORITY = {"P0", "P1", "P2"}
VALID_VERDICT = {None, "positive", "negative_writable", "negative_unwritable"}
VALID_GTD = {"inbox", "next", "waiting", "someday"}
# 论文部位(文字卡归类到改哪一部分;None = 未归类)
VALID_SECTION = {
    None, "abstract", "intro", "related_work", "method",
    "experiments", "conclusion", "appendix", "figures", "global",
}

# 卡片的来源类型(origin)。这是**描述性事实**,不是优先级:
# 哪种来源更可信由各项目在 BOARD.md 的 origin_priority 里排序,不写死在代码里。
VALID_ORIGIN = {
    None,
    "human_direct",              # 人类直接写入
    "human_agent_dialog",        # 人类与 agent 讨论几轮后, agent 受权写入(最常见)
    "human_meeting_ai_summary",  # 人类会议/口述, 由 AI 总结录入
    "human_review_summary",      # 真实审稿人意见, 经总结录入
    "ai_review_bench",           # 自动审稿子系统的产出
    "agent_self_check",          # agent 自查发现
}

# origin_priority 的缺省顺序: 越靠前越先做。这只是一个出厂默认值,
# 各项目应在 BOARD.md 里按自己的实际情况重排(例如人类亲手写的卡往往较散,
# 与 agent 讨论过几轮的反而更可执行, 所以默认没有把 human_direct 排在最前)。
DEFAULT_ORIGIN_PRIORITY = [
    "human_agent_dialog",
    "human_direct",
    "human_review_summary",
    "human_meeting_ai_summary",
    "ai_review_bench",
    "agent_self_check",
]

DEFAULT_GROUP = "90_inbox"

FRONTMATTER_RE = re.compile(r"\A---\s*\n(.*?)\n---\s*\n?", re.DOTALL)

# frontmatter 中的字段写入顺序(可读性)
META_ORDER = [
    "id", "title", "status", "priority", "mode", "section", "gtd", "order",
    "verdict", "milestone", "due", "due_at", "parent", "depends_on", "origin", "source",
    "created", "updated",
    "done", "commits",
]


def now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def slugify(title: str, max_len: int = 40) -> str:
    """保留中英文与数字,其余折叠为连字符;用于生成可读文件名。"""
    s = re.sub(r"[^\w一-鿿]+", "-", title).strip("-")
    return s[:max_len].rstrip("-") or "card"


@dataclass
class Card:
    meta: dict
    body: str
    path: Path

    @property
    def id(self) -> int:
        return int(self.meta["id"])

    def to_api(self, all_cards: dict[int, "Card"]) -> dict:
        m = self.meta
        rel = self.path.relative_to(CARDS_DIR)
        children = sorted(
            (c for c in all_cards.values() if c.meta.get("parent") == self.id),
            key=lambda c: (c.meta.get("order") or 0, c.id),
        )
        return {
            "id": self.id,
            "title": m.get("title", ""),
            "status": m.get("status", "todo"),
            "priority": m.get("priority", "P1"),
            "mode": m.get("mode", "text_simple"),
            "section": m.get("section"),
            "gtd": m.get("gtd", "next"),
            "order": m.get("order", 0),
            "verdict": m.get("verdict"),
            "milestone": m.get("milestone"),
            "due": m.get("due"),
            "due_at": m.get("due_at"),
            "parent": m.get("parent"),
            "depends_on": list(m.get("depends_on") or []),
            "origin": m.get("origin"),
            "source": m.get("source", ""),
            "created": m.get("created"),
            "updated": m.get("updated"),
            "done": m.get("done"),
            "commits": list(m.get("commits") or []),
            "body": self.body,
            "path": str(rel),
            "group": rel.parts[0] if len(rel.parts) > 1 else "",
            "blocks": sorted(
                c.id for c in all_cards.values()
                if self.id in (c.meta.get("depends_on") or [])
            ),
            "children": [c.id for c in children],
        }


def parse_card(path: Path) -> Card | None:
    text = path.read_text(encoding="utf-8")
    m = FRONTMATTER_RE.match(text)
    if not m:
        return None
    try:
        meta = yaml.safe_load(m.group(1))
    except yaml.YAMLError:
        return None
    if not isinstance(meta, dict) or "id" not in meta:
        return None
    body = text[m.end():].strip("\n")
    return Card(meta=meta, body=body, path=path)


# 最近一次 scan() 里解析失败或 id 撞车的文件。静默丢掉一张任务卡是很危险的
# (YAML 里一个没引号的冒号就够了), 所以记下来交给 /api/stats 报出来。
LAST_SCAN_PROBLEMS: list[dict] = []


def scan() -> dict[int, Card]:
    """全量扫描卡片目录。id 冲突时保留先扫到的并忽略后者(文件名排序稳定)。"""
    cards: dict[int, Card] = {}
    problems: list[dict] = []
    if not CARDS_DIR.exists():
        LAST_SCAN_PROBLEMS.clear()
        return cards
    for path in sorted(CARDS_DIR.rglob("*.md")):
        if path.name.upper() == "README.MD":
            continue
        card = parse_card(path)
        if card is None:
            problems.append({
                "path": str(path.relative_to(CARDS_DIR)),
                "reason": "frontmatter 解析失败或缺少 id(常见原因: YAML 值里有未加引号的冒号)",
            })
            continue
        if card.id in cards:
            problems.append({
                "path": str(path.relative_to(CARDS_DIR)),
                "reason": f"id {card.id} 与 {cards[card.id].path.name} 重复, 本文件被忽略",
            })
            continue
        cards[card.id] = card
    LAST_SCAN_PROBLEMS[:] = problems
    return cards


DEFAULTS = {"status": "todo", "priority": "P1", "mode": "text_simple", "gtd": "next", "order": 0}


def dump_card(card: Card) -> str:
    meta: dict = {}
    for k in META_ORDER:
        v = card.meta.get(k)
        if k in DEFAULTS:
            # 这些字段即使是默认值也写出来,方便人手工编辑时一目了然
            meta[k] = v if v is not None else DEFAULTS[k]
        elif v not in (None, [], ""):
            meta[k] = v
    fm = yaml.safe_dump(meta, allow_unicode=True, sort_keys=False, width=88).strip()
    body = card.body.strip("\n")
    return f"---\n{fm}\n---\n\n{body}\n" if body else f"---\n{fm}\n---\n"


def write_card(card: Card) -> None:
    card.path.parent.mkdir(parents=True, exist_ok=True)
    card.path.write_text(dump_card(card), encoding="utf-8")


def next_id(cards: dict[int, Card]) -> int:
    return (max(cards) + 1) if cards else 1


def card_filename(card_id: int, title: str) -> str:
    return f"{card_id:03d}_{slugify(title)}.md"


def create_card(meta: dict, body: str, group: str | None) -> Card:
    cards = scan()
    cid = next_id(cards)
    meta = dict(meta)
    meta["id"] = cid
    meta.setdefault("created", now_iso())
    meta["updated"] = now_iso()
    group_dir = (group or DEFAULT_GROUP).strip().strip("/")
    path = CARDS_DIR / group_dir / card_filename(cid, meta.get("title", ""))
    card = Card(meta=meta, body=body, path=path)
    write_card(card)
    return card


# ---------- 看板配置(BOARD.md) ----------
# 配置走 markdown 而不是环境变量: 人、agent、普通用户都知道怎么打开和改。
BOARD_MD = CARDS_DIR.parent / "BOARD.md"

DEFAULT_BOARD = {
    "title": "雕龍簡 · LongCarve Board",
    "subtitle": "",
    "origin_priority": DEFAULT_ORIGIN_PRIORITY,
}


def board_config() -> dict:
    """读 `<cards_dir>/../BOARD.md` 的 frontmatter 作为看板配置,正文作为看板说明。

    文件不存在或写坏了都回退到默认值,不让看板起不来。
    """
    cfg = dict(DEFAULT_BOARD)
    cfg["intro"] = ""
    cfg["path"] = str(BOARD_MD)
    cfg["exists"] = BOARD_MD.exists()
    if not cfg["exists"]:
        return cfg
    text = BOARD_MD.read_text(encoding="utf-8")
    m = FRONTMATTER_RE.match(text)
    if not m:
        cfg["intro"] = text.strip("\n")
        return cfg
    try:
        meta = yaml.safe_load(m.group(1)) or {}
    except yaml.YAMLError:
        meta = {}
    if isinstance(meta, dict):
        for key in ("title", "subtitle"):
            if isinstance(meta.get(key), str) and meta[key].strip():
                cfg[key] = meta[key].strip()
        order = meta.get("origin_priority")
        if isinstance(order, list):
            kept = [o for o in order if o in VALID_ORIGIN and o]
            # 没在配置里点名的来源接在后面,不会因为漏写而排序不稳定
            cfg["origin_priority"] = kept + [o for o in DEFAULT_ORIGIN_PRIORITY if o not in kept]
    cfg["intro"] = text[m.end():].strip("\n")
    return cfg
