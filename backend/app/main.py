"""Revision Board API — markdown 文件版。

每张任务卡是 `revision_plan/cards/` 下的一个 markdown 文件(YAML frontmatter
存元信息,正文即任务描述)。本 API 不持有任何私有状态:每个请求都直接
读写磁盘上的 markdown,因此
- agent 可以绕过 API 直接读/改 markdown 文件(推荐读走文件,写走 API);
- 人在编辑器里改了文件,前端轮询立即可见;前端编辑也会写回文件。
没有 SQLite,没有隐藏状态。
"""
from __future__ import annotations

from datetime import date, datetime

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

from . import focus, store
from .store import (
    VALID_GTD,
    VALID_MODES,
    VALID_ORIGIN,
    VALID_PRIORITY,
    VALID_SECTION,
    VALID_STATUS,
    VALID_VERDICT,
    Card,
    now_iso,
)

app = FastAPI(title="Revision Board (markdown)", version="0.2.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


# ---------- models ----------

class IssueIn(BaseModel):
    title: str
    body: str = ""
    mode: str = "text_simple"
    priority: str = "P1"
    status: str = "todo"
    gtd: str = "next"
    order: int = 0
    verdict: str | None = None
    milestone: str | None = None
    due: str | None = None
    due_at: str | None = None
    section: str | None = None  # 论文部位: intro/method/experiments...
    parent: int | None = None
    origin: str | None = None  # 来源类型, 见 store.VALID_ORIGIN
    source: str = ""
    group: str | None = None  # cards/ 下的子目录,决定层次归属


class IssuePatch(BaseModel):
    title: str | None = None
    body: str | None = None
    mode: str | None = None
    priority: str | None = None
    status: str | None = None
    gtd: str | None = None
    order: int | None = None
    verdict: str | None = None
    clear_verdict: bool = False
    milestone: str | None = None
    clear_milestone: bool = False
    due: str | None = None
    clear_due: bool = False
    due_at: str | None = None
    clear_due_at: bool = False
    section: str | None = None
    clear_section: bool = False
    parent: int | None = None
    clear_parent: bool = False
    origin: str | None = None
    clear_origin: bool = False
    source: str | None = None


class CommitIn(BaseModel):
    sha: str
    message: str = ""
    # "." = 本仓；submodule 化后填挂载点相对路径(如 "revision_board")，
    # 这样落在子仓历史里的改动也能被父仓的卡片回链(卡 #334)。
    repo: str = "."


class DependencyIn(BaseModel):
    depends_on_id: int


# ---------- helpers ----------

def _validate(field: str, value, allowed: set) -> None:
    if value not in allowed:
        raise HTTPException(
            422, f"invalid {field}: {value!r}; allowed: {sorted(str(v) for v in allowed)}"
        )


def _get_or_404(cards: dict[int, Card], issue_id: int) -> Card:
    card = cards.get(issue_id)
    if card is None:
        raise HTTPException(404, f"issue {issue_id} not found")
    return card


def _would_cycle(cards: dict[int, Card], issue_id: int, depends_on_id: int) -> bool:
    stack, seen = [depends_on_id], set()
    while stack:
        cur = stack.pop()
        if cur == issue_id:
            return True
        if cur in seen or cur not in cards:
            continue
        seen.add(cur)
        stack.extend(cards[cur].meta.get("depends_on") or [])
    return False


def _validate_due(value: str | None) -> None:
    if value is None:
        return
    try:
        date.fromisoformat(value)
    except ValueError as exc:
        raise HTTPException(422, "due must be an ISO date (YYYY-MM-DD)") from exc


def _validate_due_at(value: str | None) -> None:
    if value is None:
        return
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError as exc:
        raise HTTPException(422, "due_at must be an ISO datetime") from exc
    if parsed.tzinfo is None:
        raise HTTPException(422, "due_at must include a timezone offset")


def _validate_completion(card: Card) -> None:
    """Prevent closing a card without its experiment conclusion or code trace."""
    if card.meta.get("mode") == "experiment" and not card.meta.get("verdict"):
        raise HTTPException(422, "experiment cards require verdict before status=done")
    if not (card.meta.get("commits") or []):
        raise HTTPException(422, "cards require at least one linked commit before status=done")


def _set_status(card: Card, status: str) -> None:
    if status == "done":
        _validate_completion(card)
        card.meta["done"] = now_iso()
    else:
        card.meta.pop("done", None)
    card.meta["status"] = status


def _save(card: Card) -> None:
    card.meta["updated"] = now_iso()
    store.write_card(card)


# ---------- issues CRUD ----------

@app.get("/api/issues")
def list_issues(
    status: str | None = None,
    mode: str | None = None,
    priority: str | None = None,
    gtd: str | None = None,
    group: str | None = None,
    section: str | None = None,
    milestone: str | None = None,
    parent: int | None = None,
    top_level: bool = False,
) -> list[dict]:
    cards = store.scan()
    out = []
    for card in cards.values():
        api = card.to_api(cards)
        if status and api["status"] != status:
            continue
        if mode and api["mode"] != mode:
            continue
        if priority and api["priority"] != priority:
            continue
        if gtd and api["gtd"] != gtd:
            continue
        if group and api["group"] != group:
            continue
        if section and api["section"] != (None if section == "none" else section):
            continue
        if milestone and api["milestone"] != (None if milestone == "none" else milestone):
            continue
        if parent is not None and api["parent"] != parent:
            continue
        if top_level and api["parent"] is not None:
            continue
        out.append(api)
    out.sort(key=lambda a: (a["priority"], a["group"], a["order"], a["id"]))
    return out


@app.post("/api/issues", status_code=201)
def create_issue(body: IssueIn) -> dict:
    _validate("mode", body.mode, VALID_MODES)
    _validate("status", body.status, VALID_STATUS)
    _validate("priority", body.priority, VALID_PRIORITY)
    _validate("verdict", body.verdict, VALID_VERDICT)
    _validate("section", body.section, VALID_SECTION)
    _validate("gtd", body.gtd, VALID_GTD)
    _validate("origin", body.origin, VALID_ORIGIN)
    _validate_due(body.due)
    _validate_due_at(body.due_at)
    if body.milestone is not None and not body.milestone.strip():
        raise HTTPException(422, "milestone cannot be empty")
    if body.status == "done":
        raise HTTPException(422, "create the card first, link a commit, then set status=done")
    cards = store.scan()
    group = body.group
    if body.parent is not None:
        parent_card = _get_or_404(cards, body.parent)
        if group is None:  # 子任务默认与父任务同目录
            group = parent_card.to_api(cards)["group"]
    meta = {
        "title": body.title,
        "status": body.status,
        "priority": body.priority,
        "mode": body.mode,
        "section": body.section,
        "gtd": body.gtd,
        "order": body.order,
        "verdict": body.verdict,
        "milestone": body.milestone.strip() if body.milestone else None,
        "due": body.due,
        "due_at": body.due_at,
        "parent": body.parent,
        "origin": body.origin,
        "source": body.source,
    }
    card = store.create_card(meta, body.body, group)
    cards = store.scan()
    return card.to_api(cards)


@app.get("/api/issues/{issue_id}")
def get_issue(issue_id: int) -> dict:
    cards = store.scan()
    return _get_or_404(cards, issue_id).to_api(cards)


@app.get("/api/issues/{issue_id}/raw")
def get_issue_raw(issue_id: int) -> dict:
    """卡片 markdown 文件的原始全文(frontmatter + 正文),即磁盘上的字节。"""
    cards = store.scan()
    card = _get_or_404(cards, issue_id)
    return {
        "id": issue_id,
        "path": str(card.path.relative_to(store.CARDS_DIR)),
        "raw": card.path.read_text(encoding="utf-8"),
    }


@app.patch("/api/issues/{issue_id}")
def patch_issue(issue_id: int, body: IssuePatch) -> dict:
    cards = store.scan()
    card = _get_or_404(cards, issue_id)
    changed = False

    for field, allowed in (
        ("mode", VALID_MODES), ("status", VALID_STATUS),
        ("priority", VALID_PRIORITY), ("gtd", VALID_GTD),
    ):
        val = getattr(body, field)
        if val is not None:
            _validate(field, val, allowed)
            card.meta[field] = val
            changed = True
    if body.title is not None:
        card.meta["title"] = body.title
        changed = True
    if body.body is not None:
        card.body = body.body
        changed = True
    if body.order is not None:
        card.meta["order"] = body.order
        changed = True
    if body.verdict is not None:
        _validate("verdict", body.verdict, VALID_VERDICT)
        card.meta["verdict"] = body.verdict
        changed = True
    if body.clear_verdict:
        card.meta.pop("verdict", None)
        changed = True
    if body.milestone is not None:
        if not body.milestone.strip():
            raise HTTPException(422, "milestone cannot be empty")
        card.meta["milestone"] = body.milestone.strip()
        changed = True
    if body.clear_milestone:
        card.meta.pop("milestone", None)
        changed = True
    if body.due is not None:
        _validate_due(body.due)
        card.meta["due"] = body.due
        changed = True
    if body.clear_due:
        card.meta.pop("due", None)
        changed = True
    if body.due_at is not None:
        _validate_due_at(body.due_at)
        card.meta["due_at"] = body.due_at
        changed = True
    if body.clear_due_at:
        card.meta.pop("due_at", None)
        changed = True
    if body.section is not None:
        _validate("section", body.section, VALID_SECTION)
        card.meta["section"] = body.section
        changed = True
    if body.clear_section:
        card.meta.pop("section", None)
        changed = True
    if body.parent is not None:
        if body.parent == issue_id:
            raise HTTPException(422, "issue cannot be its own parent")
        _get_or_404(cards, body.parent)
        card.meta["parent"] = body.parent
        changed = True
    if body.clear_parent:
        card.meta.pop("parent", None)
        changed = True
    if body.origin is not None:
        _validate("origin", body.origin, VALID_ORIGIN)
        card.meta["origin"] = body.origin
        changed = True
    if body.clear_origin:
        card.meta.pop("origin", None)
        changed = True
    if body.source is not None:
        card.meta["source"] = body.source
        changed = True
    if not changed:
        raise HTTPException(422, "empty patch")

    if (
        card.meta.get("status") == "done"
        and card.meta.get("mode") == "experiment"
        and not card.meta.get("verdict")
    ):
        raise HTTPException(422, "done experiment cards cannot clear verdict")
    if body.status is not None:
        _set_status(card, body.status)
    _save(card)
    cards = store.scan()
    return _get_or_404(cards, issue_id).to_api(cards)


@app.post("/api/issues/{issue_id}/toggle")
def toggle_issue(issue_id: int) -> dict:
    """打钩/取消打钩: done <-> todo。"""
    cards = store.scan()
    card = _get_or_404(cards, issue_id)
    _set_status(card, "todo" if card.meta.get("status") == "done" else "done")
    _save(card)
    cards = store.scan()
    return _get_or_404(cards, issue_id).to_api(cards)


@app.delete("/api/issues/{issue_id}", status_code=204)
def delete_issue(issue_id: int) -> None:
    """删除卡片文件(级联删除子任务),并清理其他卡对它的依赖引用。"""
    cards = store.scan()
    _get_or_404(cards, issue_id)
    doomed = {issue_id}
    while True:
        more = {
            c.id for c in cards.values()
            if c.meta.get("parent") in doomed and c.id not in doomed
        }
        if not more:
            break
        doomed |= more
    for cid in doomed:
        cards[cid].path.unlink(missing_ok=True)
    for card in cards.values():
        if card.id in doomed:
            continue
        deps = card.meta.get("depends_on") or []
        kept = [d for d in deps if d not in doomed]
        if kept != deps:
            card.meta["depends_on"] = kept
            _save(card)


# ---------- dependencies ----------

@app.post("/api/issues/{issue_id}/dependencies", status_code=201)
def add_dependency(issue_id: int, body: DependencyIn) -> dict:
    cards = store.scan()
    card = _get_or_404(cards, issue_id)
    _get_or_404(cards, body.depends_on_id)
    if issue_id == body.depends_on_id:
        raise HTTPException(422, "issue cannot depend on itself")
    if _would_cycle(cards, issue_id, body.depends_on_id):
        raise HTTPException(422, "dependency would create a cycle")
    deps = card.meta.get("depends_on") or []
    if body.depends_on_id not in deps:
        card.meta["depends_on"] = deps + [body.depends_on_id]
        _save(card)
    cards = store.scan()
    return _get_or_404(cards, issue_id).to_api(cards)


@app.delete("/api/issues/{issue_id}/dependencies/{depends_on_id}", status_code=204)
def remove_dependency(issue_id: int, depends_on_id: int) -> None:
    cards = store.scan()
    card = _get_or_404(cards, issue_id)
    deps = card.meta.get("depends_on") or []
    if depends_on_id in deps:
        card.meta["depends_on"] = [d for d in deps if d != depends_on_id]
        _save(card)


# ---------- commits ----------

def _normalize_repo(repo: str) -> str:
    """Keep repo a relative in-tree path so cards stay portable across clones."""
    value = (repo or ".").strip()
    if not value or value == "./":
        return "."
    if value.startswith("/") or ".." in value.split("/"):
        raise HTTPException(422, "repo must be '.' or a relative path inside the worktree")
    return value.rstrip("/")


@app.post("/api/issues/{issue_id}/commits", status_code=201)
def link_commit(issue_id: int, body: CommitIn) -> dict:
    cards = store.scan()
    card = _get_or_404(cards, issue_id)
    repo = _normalize_repo(body.repo)
    commits = card.meta.get("commits") or []
    # 同一个 sha 可能在父仓与子仓各出现一次(gitlink 提交)，所以按 (repo, sha) 去重。
    if not any(c.get("sha") == body.sha and (c.get("repo") or ".") == repo for c in commits):
        entry = {"sha": body.sha, "message": body.message, "linked_at": now_iso()}
        if repo != ".":
            entry["repo"] = repo
        commits.append(entry)
        card.meta["commits"] = commits
        _save(card)
    cards = store.scan()
    return _get_or_404(cards, issue_id).to_api(cards)


@app.delete("/api/issues/{issue_id}/commits/{sha}", status_code=204)
def unlink_commit(issue_id: int, sha: str, repo: str | None = None) -> None:
    cards = store.scan()
    card = _get_or_404(cards, issue_id)
    commits = card.meta.get("commits") or []
    if repo is None:
        kept = [c for c in commits if c.get("sha") != sha]
    else:
        target = _normalize_repo(repo)
        kept = [c for c in commits if not (c.get("sha") == sha and (c.get("repo") or ".") == target)]
    if kept != commits:
        if card.meta.get("status") == "done" and not kept:
            raise HTTPException(422, "done cards must keep at least one linked commit")
        card.meta["commits"] = kept
        _save(card)


# ---------- groups, next view & stats ----------

@app.get("/api/next")
def next_issues(limit: int = 10, wip_limit: int = 2) -> dict:
    """Return actionable todo cards and explain current WIP pressure."""
    if limit < 1 or limit > 100:
        raise HTTPException(422, "limit must be within 1..100")
    if wip_limit < 1 or wip_limit > 20:
        raise HTTPException(422, "wip_limit must be within 1..20")
    cards = store.scan()
    candidates = []
    blocked_count = 0
    for card in cards.values():
        api = card.to_api(cards)
        if api["status"] != "todo":
            continue
        blockers = [
            dep for dep in api["depends_on"]
            if dep not in cards or cards[dep].meta.get("status") != "done"
        ]
        if blockers:
            blocked_count += 1
            continue
        candidates.append({
            "id": api["id"],
            "title": api["title"],
            "status": api["status"],
            "priority": api["priority"],
            "mode": api["mode"],
            "section": api["section"],
            "group": api["group"],
            "order": api["order"],
            "milestone": api["milestone"],
            "due": api["due"],
            "due_at": api["due_at"],
            "depends_on": api["depends_on"],
            "origin": api["origin"],
            "blockers": [],
        })
    # 来源可信度的排序由 BOARD.md 的 origin_priority 决定(项目策略), 不写死在代码里。
    origin_order = store.board_config()["origin_priority"]
    def origin_rank(origin: str | None) -> int:
        if origin in origin_order:
            return origin_order.index(origin)
        return len(origin_order)  # 未标 origin 的卡排在最后, 促使补标
    candidates.sort(key=lambda a: (
        a["due_at"] is None and a["due"] is None,
        a["due_at"] or a["due"] or "",
        a["priority"],
        origin_rank(a["origin"]),
        a["group"],
        a["order"],
        a["id"],
    ))
    doing = sum(1 for card in cards.values() if card.meta.get("status") == "doing")
    return {
        "items": candidates[:limit],
        "total_available": len(candidates),
        "blocked_todo": blocked_count,
        "wip": {
            "doing": doing,
            "limit": wip_limit,
            "exceeded": doing > wip_limit,
        },
    }


@app.get("/api/board")
def get_board() -> dict:
    """看板自身的配置与说明,来自 `<cards_dir>/../BOARD.md`(markdown 而非环境变量)。"""
    return store.board_config()


@app.get("/api/groups")
def groups() -> list[str]:
    cards = store.scan()
    return sorted({c.to_api(cards)["group"] for c in cards.values()})


@app.get("/api/stats")
def stats() -> dict:
    cards = store.scan()
    apis = [c.to_api(cards) for c in cards.values()]
    by_status: dict[str, int] = {}
    by_mode: dict[str, int] = {}
    by_priority: dict[str, int] = {}
    by_group: dict[str, int] = {}
    by_section: dict[str, int] = {}
    by_milestone: dict[str, dict[str, int]] = {}
    overdue = 0
    today = date.today().isoformat()
    now = datetime.now().astimezone()
    for a in apis:
        by_status[a["status"]] = by_status.get(a["status"], 0) + 1
        by_mode[a["mode"]] = by_mode.get(a["mode"], 0) + 1
        by_priority[a["priority"]] = by_priority.get(a["priority"], 0) + 1
        by_group[a["group"]] = by_group.get(a["group"], 0) + 1
        sec = a["section"] or "none"
        by_section[sec] = by_section.get(sec, 0) + 1
        milestone = a.get("milestone") or "none"
        bucket = by_milestone.setdefault(milestone, {"total": 0, "done": 0, "open": 0})
        bucket["total"] += 1
        if a["status"] == "done":
            bucket["done"] += 1
        if a["status"] in {"todo", "doing"}:
            bucket["open"] += 1
        deadline_passed = False
        if a.get("due_at"):
            try:
                deadline_passed = datetime.fromisoformat(a["due_at"]).astimezone() < now
            except ValueError:
                pass
        elif a.get("due"):
            deadline_passed = a["due"] < today
        if deadline_passed and a["status"] not in {"done", "deferred", "cancelled"}:
            overdue += 1
    total = len(apis)
    done = by_status.get("done", 0)
    active = total - by_status.get("cancelled", 0) - by_status.get("deferred", 0)
    return {
        "total": total,
        "done": done,
        "active": active,
        "open": by_status.get("todo", 0) + by_status.get("doing", 0),
        "progress": round(done / active, 4) if active else 0.0,
        "by_status": by_status,
        "by_mode": by_mode,
        "by_priority": by_priority,
        "by_group": by_group,
        "by_section": by_section,
        "by_milestone": by_milestone,
        "overdue": overdue,
        "today": today,
        "cards_dir": str(store.CARDS_DIR),
        # 扫描时被跳过的文件(YAML 坏了 / id 撞车)。静默丢掉一张卡很危险, 所以报出来。
        "broken_cards": list(store.LAST_SCAN_PROBLEMS),
    }


# ---------- 番茄钟 / 聚焦模式 ----------

class FocusStart(BaseModel):
    issue_id: int | None = None
    minutes: int = 25
    goal: str = ""


class FocusBreak(BaseModel):
    minutes: int = 5


class FocusNote(BaseModel):
    text: str
    kind: str = "progress"      # progress | blocker | done
    to_card: bool = True        # 是否把这句话追加到卡片正文(留痕)


class FocusAssign(BaseModel):
    """agent(LLM)派工用: 指定聚焦卡 + 写给人的下一步指令。"""
    issue_id: int | None = None
    assignment: str = ""
    goal: str = ""
    minutes: int | None = None


OPEN_STATUS = ("doing", "todo")


def _queue(cards: dict[int, Card], limit: int = 6) -> list[dict]:
    """待办队列: 只看 todo/doing(推迟与完成一律不计),被阻塞的排在后面。"""
    out = []
    for card in cards.values():
        api = card.to_api(cards)
        if api["status"] not in OPEN_STATUS:
            continue
        blocked = any(
            cards[d].meta.get("status") != "done"
            for d in (api["depends_on"] or []) if d in cards
        )
        out.append({
            "id": api["id"], "title": api["title"], "status": api["status"],
            "priority": api["priority"], "group": api["group"], "mode": api["mode"],
            "section": api["section"], "blocked": blocked,
        })
    out.sort(key=lambda a: (
        a["blocked"], a["status"] != "doing", a["priority"], a["group"], a["id"],
    ))
    return out[:limit]


def _focus_payload(state: dict) -> dict:
    cards = store.scan()
    card = cards.get(state.get("issue_id")) if state.get("issue_id") else None
    apis = [c.to_api(cards) for c in cards.values()]
    open_cards = [a for a in apis if a["status"] in OPEN_STATUS]
    done = sum(1 for a in apis if a["status"] == "done")
    active = done + len(open_cards)
    return {
        **state,
        "remaining_seconds": focus.remaining_seconds(state),
        "cheer": focus.cheer(),
        "card": card.to_api(cards) if card else None,
        "queue": _queue(cards),
        # 进度条口径: 忽略 deferred/cancelled,只算 done / (done + 未完成)
        "progress": {
            "done": done,
            "open": len(open_cards),
            "active": active,
            "ratio": round(done / active, 4) if active else 0.0,
        },
    }


@app.get("/api/focus")
def get_focus() -> dict:
    return _focus_payload(focus.load())


@app.post("/api/focus/start")
def start_focus(body: FocusStart) -> dict:
    if body.minutes < 1 or body.minutes > 180:
        raise HTTPException(422, "minutes must be within 1..180")
    state = focus.load()
    cards = store.scan()
    if body.issue_id is not None:
        card = _get_or_404(cards, body.issue_id)
        state["issue_id"] = body.issue_id
        if card.meta.get("status") == "todo":  # 开工即认领
            card.meta["status"] = "doing"
            _save(card)
    state.update(
        phase="work",
        minutes=body.minutes,
        started_at=focus._now().isoformat(),
        goal=body.goal or state.get("goal", ""),
    )
    focus.append_log(state, "start", f"开始 {body.minutes} 分钟 · {state.get('goal') or '无目标描述'}")
    return _focus_payload(focus.save(state))


@app.post("/api/focus/break")
def start_break(body: FocusBreak) -> dict:
    state = focus.load()
    if state["phase"] == "work":
        state["pomodoros"] = int(state.get("pomodoros") or 0) + 1
    state.update(phase="break", minutes=body.minutes, started_at=focus._now().isoformat())
    focus.append_log(state, "break", f"休息 {body.minutes} 分钟(累计 {state['pomodoros']} 个番茄)")
    return _focus_payload(focus.save(state))


@app.post("/api/focus/stop")
def stop_focus() -> dict:
    state = focus.load()
    state.update(phase="idle", started_at=None)
    focus.append_log(state, "stop", "停表")
    return _focus_payload(focus.save(state))


@app.post("/api/focus/note")
def add_note(body: FocusNote) -> dict:
    """人类一句话反馈(进度/卡点),同时留痕到卡片正文,agent 读卡即可看到。"""
    text = body.text.strip()
    if not text:
        raise HTTPException(422, "empty note")
    state = focus.load()
    focus.append_log(state, body.kind, text)
    issue_id = state.get("issue_id")
    if body.to_card and issue_id:
        cards = store.scan()
        card = cards.get(issue_id)
        if card is not None:
            label = {"progress": "进度", "blocker": "卡点", "done": "收尾"}.get(body.kind, "备注")
            card.body = (card.body.rstrip() + f"\n\n- [{label} {store.now_iso()}] {text}\n").lstrip("\n")
            _save(card)
    return _focus_payload(focus.save(state))


@app.post("/api/focus/assign")
def assign_focus(body: FocusAssign) -> dict:
    """LLM 派工接口: 设定聚焦卡与下一步指令(不自动启动计时)。"""
    state = focus.load()
    if body.issue_id is not None:
        cards = store.scan()
        _get_or_404(cards, body.issue_id)
        state["issue_id"] = body.issue_id
    if body.assignment:
        state["assignment"] = body.assignment
    if body.goal:
        state["goal"] = body.goal
    if body.minutes:
        state["minutes"] = body.minutes
    focus.append_log(state, "assign", body.goal or body.assignment[:80] or "派工")
    return _focus_payload(focus.save(state))
