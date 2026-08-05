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

DEFAULT_GROUP = "90_inbox"

FRONTMATTER_RE = re.compile(r"\A---\s*\n(.*?)\n---\s*\n?", re.DOTALL)

# frontmatter 中的字段写入顺序(可读性)
META_ORDER = [
    "id", "title", "status", "priority", "mode", "section", "gtd", "order",
    "verdict", "milestone", "due", "due_at", "parent", "depends_on", "source", "created", "updated",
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


def scan() -> dict[int, Card]:
    """全量扫描卡片目录。id 冲突时保留先扫到的并忽略后者(文件名排序稳定)。"""
    cards: dict[int, Card] = {}
    if not CARDS_DIR.exists():
        return cards
    for path in sorted(CARDS_DIR.rglob("*.md")):
        if path.name.upper() == "README.MD":
            continue
        card = parse_card(path)
        if card is None:
            continue
        if card.id not in cards:
            cards[card.id] = card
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
