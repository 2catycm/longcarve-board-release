"""番茄钟 / 聚焦模式 — 状态存在 revision_plan/.board_focus.json。

只有一份"当前会话"状态(单人使用),因此用一个小 JSON 文件即可;任务卡本身
仍然是唯一事实来源,这里只存"此刻在做哪张卡、番茄钟什么时候开始的、
agent 给人的下一步指令、人给 agent 的一句话反馈"。
"""
from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path

from . import store

STATE_PATH = store.CARDS_DIR.parent / ".board_focus.json"

CHEERS = [
    "删掉一段比写一段更能提分。",
    "现在这一格 25 分钟,只碰这一张卡。",
    "页数是硬约束,措辞是送分题,别去修理论。",
    "写不顺就先写中文白话,翻译是机械劳动。",
    "师兄要看的是收敛的版本,不是完整的版本。",
    "每个新术语都是一个新的攻击面。",
    "一格只推一张卡,推完就落一句进度。",
    "先让它编译通过,再让它好看。",
    "困了就去睡,凌晨写的句子明天要重写两遍。",
]

EMPTY = {
    "issue_id": None,
    "phase": "idle",          # idle | work | break
    "minutes": 25,
    "started_at": None,
    "goal": "",               # 本格要达成什么(agent 分配)
    "assignment": "",         # agent 给人的下一步指令(markdown)
    "pomodoros": 0,
    "log": [],                # [{at, kind, issue_id, text}]
}


def _now() -> datetime:
    return datetime.now(timezone.utc)


def load() -> dict:
    if not STATE_PATH.exists():
        return dict(EMPTY)
    try:
        data = json.loads(STATE_PATH.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return dict(EMPTY)
    return {**EMPTY, **data}


def save(state: dict) -> dict:
    STATE_PATH.write_text(
        json.dumps(state, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    return state


def cheer() -> str:
    return CHEERS[int(_now().timestamp() // 60) % len(CHEERS)]


def remaining_seconds(state: dict) -> int | None:
    if state["phase"] == "idle" or not state["started_at"]:
        return None
    started = datetime.fromisoformat(state["started_at"])
    elapsed = (_now() - started).total_seconds()
    return int(state["minutes"] * 60 - elapsed)


def append_log(state: dict, kind: str, text: str) -> dict:
    state["log"] = (state["log"] or [])[-49:] + [
        {
            "at": store.now_iso(),
            "kind": kind,
            "issue_id": state.get("issue_id"),
            "text": text,
        }
    ]
    return state
