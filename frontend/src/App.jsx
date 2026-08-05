import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from './api.js'
import { buildBrief } from './brief.js'

const STATUS_COLUMNS = [
  ['todo', '待办', 'To Do'],
  ['doing', '进行中', 'In Press'],
  ['done', '完成', 'Approved'],
  ['deferred', '推迟', 'Held Over'],
]

function deadlineMs(issue) {
  if (issue.due_at) return Date.parse(issue.due_at)
  if (issue.due) return Date.parse(`${issue.due}T23:59:59`)
  return NaN
}

function daysUntil(issue) {
  return Math.max(0, (deadlineMs(issue) - Date.now()) / 86400000)
}

function formatDeadline(issue) {
  const ms = deadlineMs(issue)
  if (Number.isNaN(ms)) return ''
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date(ms))
}
const MODE_LABEL = {
  experiment: '实验',
  text_simple: '文字·简单',
  text_tradeoff: '文字·取舍',
  mixed: '混合',
}
const VERDICT_LABEL = {
  positive: 'Positive',
  negative_writable: 'Negative·可写',
  negative_unwritable: 'Negative·不可写',
}
const GTD_LABEL = { inbox: 'Inbox', next: 'Next', waiting: 'Waiting', someday: 'Someday' }
// 论文部位(对应 sections/*.tex 的结构)
const SECTION_LABEL = {
  abstract: '摘要',
  intro: '引言',
  related_work: '相关工作',
  method: '方法',
  experiments: '实验',
  conclusion: '结论',
  appendix: '附录',
  figures: '图表',
  global: '全文',
}

// 实验/混合卡 → 远端实验机;纯文字卡 → 本地
const targetOf = (mode) => (mode === 'experiment' || mode === 'mixed' ? 'remote' : 'local')

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    let ok = false
    try { ok = document.execCommand('copy') } catch { ok = false }
    ta.remove()
    return ok
  }
}

// 选中卡内部按依赖拓扑排序(被依赖者在前);基序: 批次 -> 优先级 -> order -> id
function topoSort(cards) {
  const inSel = new Map(cards.map((c) => [c.id, c]))
  const base = [...cards].sort((a, b) =>
    (a.group || '').localeCompare(b.group || '') ||
    a.priority.localeCompare(b.priority) ||
    (a.order - b.order) || (a.id - b.id))
  const seen = new Set()
  const out = []
  const visit = (c) => {
    if (seen.has(c.id)) return
    seen.add(c.id)
    for (const d of c.depends_on || []) if (inSel.has(d)) visit(inSel.get(d))
    out.push(c)
  }
  base.forEach(visit)
  return out
}

function Badge({ cls, children }) {
  return <span className={`badge ${cls || ''}`}>{children}</span>
}

function groupLabel(g) {
  return g.replace(/^\d+_/, '')
}

function Card({ issue, byId, onOpen, onToggle, selected, onSelect, onShowRaw, onCopyRaw, onDragStart, dragging }) {
  const blockers = issue.depends_on.filter((d) => byId[d] && byId[d].status !== 'done')
  const subDone = issue.children.filter((c) => byId[c]?.status === 'done').length
  return (
    <div
      className={`card ${blockers.length ? 'blocked' : ''} ${issue.status === 'done' ? 'done-card' : ''} ${selected ? 'selected' : ''} ${dragging ? 'dragging' : ''}`}
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData('text/plain', String(issue.id))
        e.dataTransfer.effectAllowed = 'move'
        onDragStart(issue.id)
      }}
      onDragEnd={() => onDragStart(null)}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey) onSelect(issue.id)
        else onOpen(issue.id)
      }}
    >
      <div className="card-tools" onClick={(e) => e.stopPropagation()}>
        <button
          className={`tool select-tool ${selected ? 'on' : ''}`}
          title="选入执行书(⌘/Ctrl+点击卡片亦可)"
          onClick={() => onSelect(issue.id)}
        >{selected ? '✓' : '＋'}</button>
        <button className="tool" title="查看原始 markdown" onClick={() => onShowRaw(issue.id)}>MD</button>
        <button className="tool" title="复制原始 markdown" onClick={() => onCopyRaw(issue.id)}>⧉</button>
      </div>
      <div className="card-top">
        <input
          type="checkbox"
          checked={issue.status === 'done'}
          onClick={(e) => e.stopPropagation()}
          onChange={() => onToggle(issue.id)}
        />
        <div className="card-title">
          <span className="idno">No.{issue.id}</span>
          <span className="t">{issue.title}</span>
        </div>
      </div>
      <div className="badges">
        <Badge cls={issue.priority.toLowerCase()}>{issue.priority}</Badge>
        <Badge cls={issue.mode}>{MODE_LABEL[issue.mode]}</Badge>
        {issue.section && <Badge cls="section-badge">§{SECTION_LABEL[issue.section] || issue.section}</Badge>}
        {issue.gtd !== 'next' && <Badge>{GTD_LABEL[issue.gtd]}</Badge>}
        {issue.milestone && <Badge cls="section-badge">里程碑 {issue.milestone}</Badge>}
        {(issue.due_at || issue.due) && (
          <Badge cls={deadlineMs(issue) < Date.now() && issue.status !== 'done' ? 'overdue-badge' : ''}>
            截止 {formatDeadline(issue)}
          </Badge>
        )}
        {issue.verdict && <Badge cls={`verdict-${issue.verdict}`}>{VERDICT_LABEL[issue.verdict]}</Badge>}
        {blockers.length > 0 && <Badge cls="blocked-badge">被 {blockers.map((b) => `#${b}`).join(' ')} 阻塞</Badge>}
        {issue.children.length > 0 && (
          <Badge cls="subtask">子任务 {subDone}/{issue.children.length}</Badge>
        )}
        {issue.commits.length > 0 && <Badge cls="commit-badge">{issue.commits.length} commit</Badge>}
      </div>
    </div>
  )
}

function RawModal({ issueId, onClose, notify }) {
  const [data, setData] = useState(null)
  const [err, setErr] = useState('')
  useEffect(() => {
    setData(null)
    setErr('')
    api.rawIssue(issueId).then(setData).catch((e) => setErr(e.message))
  }, [issueId])
  return (
    <>
      <div className="sheet-mask" onClick={onClose} />
      <div className="sheet">
        <div className="sheet-header">
          <div>
            <h2>原稿 <span className="en-sub">Raw Manuscript</span></h2>
            <div className="muted mono">{data ? `revision_plan/cards/${data.path}` : `#${issueId}`}</div>
          </div>
          <span className="sheet-stamp">原件</span>
        </div>
        {err && <div className="error-banner">{err}</div>}
        <pre className="sheet-pre">{data ? data.raw : '读取中…'}</pre>
        <div className="sheet-actions">
          <button
            className="primary"
            disabled={!data}
            onClick={() => copyText(data.raw).then((ok) => notify(ok ? `已复制 #${issueId} 原始 markdown` : '复制失败'))}
          >⧉ 复制全文</button>
          <button onClick={onClose}>关闭</button>
        </div>
      </div>
    </>
  )
}

function BriefModal({ docs, onClose, notify }) {
  const [tab, setTab] = useState(0)
  const doc = docs[Math.min(tab, docs.length - 1)]
  const download = () => {
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([doc.content], { type: 'text/markdown' }))
    a.download = `dispatch_${doc.key}_${new Date().toISOString().slice(0, 10)}.md`
    a.click()
    URL.revokeObjectURL(a.href)
  }
  return (
    <>
      <div className="sheet-mask" onClick={onClose} />
      <div className="sheet sheet-wide">
        <div className="sheet-header">
          <div>
            <h2>任务执行书 <span className="en-sub">Dispatch Order</span></h2>
            <div className="muted mono">规则式拼接 · 上下文完整 · 复制后直接交给 Claude Code</div>
          </div>
          <span className="sheet-stamp red">派工</span>
        </div>
        {docs.length > 1 && (
          <div className="sheet-tabs">
            {docs.map((d, i) => (
              <button key={d.key} className={`sheet-tab ${i === tab ? 'active' : ''}`} onClick={() => setTab(i)}>
                {d.label}
              </button>
            ))}
          </div>
        )}
        <pre className="sheet-pre">{doc.content}</pre>
        <div className="sheet-actions">
          <span className="muted mono grow">{doc.label} · {doc.count} 张卡 · {doc.content.length} 字符</span>
          <button className="primary" onClick={() => copyText(doc.content).then((ok) => notify(ok ? `已复制「${doc.label}」执行书` : '复制失败'))}>
            ⧉ 复制全文
          </button>
          <button onClick={download}>↓ 下载 .md</button>
          <button onClick={onClose}>关闭</button>
        </div>
      </div>
    </>
  )
}

function Drawer({ issueId, byId, refresh, onClose, onOpen, onShowRaw, onCopyRaw }) {
  const issue = byId[issueId]
  const [depInput, setDepInput] = useState('')
  const [subInput, setSubInput] = useState('')
  const [shaInput, setShaInput] = useState('')
  const [msgInput, setMsgInput] = useState('')
  const [bodyDraft, setBodyDraft] = useState(null)

  if (!issue) return null

  const act = (fn) => fn().then(refresh).catch((e) => alert(e.message))

  return (
    <>
      <div className="drawer-mask" onClick={onClose} />
      <div className="drawer">
        <div className="drawer-header">
          <h2>
            <span className="idno">No.{issue.id}</span>
            {issue.title}
          </h2>
          <button className="danger" onClick={() => { if (confirm('删除该 issue 及其全部子任务?(会删除对应 markdown 文件)')) act(() => api.deleteIssue(issue.id)).then(onClose) }}>删除</button>
          <button onClick={onClose}>关闭</button>
        </div>
        <div className="drawer-body">
          <div className="file-line">
            <span className="muted mono grow">📄 revision_plan/cards/{issue.path}(可直接在编辑器中修改,双向同步)</span>
            <button className="tool" onClick={() => onShowRaw(issue.id)}>MD</button>
            <button className="tool" onClick={() => onCopyRaw(issue.id)}>⧉ 复制原文</button>
          </div>

          <h3>属性</h3>
          <div className="field-row">
            <label>状态</label>
            <select value={issue.status} onChange={(e) => act(() => api.patchIssue(issue.id, { status: e.target.value }))}>
              {['todo', 'doing', 'done', 'deferred', 'cancelled'].map((s) => <option key={s}>{s}</option>)}
            </select>
            <label>优先级</label>
            <select value={issue.priority} onChange={(e) => act(() => api.patchIssue(issue.id, { priority: e.target.value }))}>
              {['P0', 'P1', 'P2'].map((s) => <option key={s}>{s}</option>)}
            </select>
          </div>
          <div className="field-row">
            <label>模式</label>
            <select value={issue.mode} onChange={(e) => act(() => api.patchIssue(issue.id, { mode: e.target.value }))}>
              {Object.entries(MODE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
            <label>GTD</label>
            <select value={issue.gtd} onChange={(e) => act(() => api.patchIssue(issue.id, { gtd: e.target.value }))}>
              {Object.entries(GTD_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </div>
          <div className="field-row">
            <label>论文部位</label>
            <select
              value={issue.section || ''}
              onChange={(e) =>
                act(() =>
                  e.target.value
                    ? api.patchIssue(issue.id, { section: e.target.value })
                    : api.patchIssue(issue.id, { clear_section: true }),
                )
              }
            >
              <option value="">未归类</option>
              {Object.entries(SECTION_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </div>
          <div className="field-row">
            <label>里程碑</label>
            <input
              key={`milestone-${issue.id}-${issue.milestone || ''}`}
              defaultValue={issue.milestone || ''}
              placeholder="例如 supplement-0801"
              onBlur={(e) => {
                const value = e.target.value.trim()
                if (value === (issue.milestone || '')) return
                act(() => value
                  ? api.patchIssue(issue.id, { milestone: value })
                  : api.patchIssue(issue.id, { clear_milestone: true }))
              }}
            />
            <label>截止日期</label>
            <input
              type="date"
              value={issue.due || ''}
              onChange={(e) => act(() => e.target.value
                ? api.patchIssue(issue.id, { due: e.target.value })
                : api.patchIssue(issue.id, { clear_due: true }))}
            />
            <label>精确时刻</label>
            <input
              type="datetime-local"
              value={issue.due_at ? new Date(issue.due_at).toISOString().slice(0, 16) : ''}
              onChange={(e) => act(() => e.target.value
                ? api.patchIssue(issue.id, { due_at: new Date(e.target.value).toISOString() })
                : api.patchIssue(issue.id, { clear_due_at: true }))}
            />
          </div>
          {issue.mode === 'experiment' && (
            <div className="field-row">
              <label>Verdict</label>
              <select
                value={issue.verdict || ''}
                onChange={(e) =>
                  act(() =>
                    e.target.value
                      ? api.patchIssue(issue.id, { verdict: e.target.value })
                      : api.patchIssue(issue.id, { clear_verdict: true }),
                  )
                }
              >
                <option value="">未判定</option>
                {Object.entries(VERDICT_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
            </div>
          )}
          {issue.source && (
            <div className="muted">来源: {issue.source}</div>
          )}
          {issue.parent && (
            <div className="muted">
              父任务: <a href="#" onClick={(e) => { e.preventDefault(); onOpen(issue.parent) }}>#{issue.parent} {byId[issue.parent]?.title}</a>
            </div>
          )}

          <h3>描述(markdown 正文)</h3>
          {bodyDraft === null ? (
            <>
              <div className="desc-pre">{issue.body || '(空)'}</div>
              <div className="inline-form"><button onClick={() => setBodyDraft(issue.body)}>编辑描述</button></div>
            </>
          ) : (
            <>
              <textarea value={bodyDraft} onChange={(e) => setBodyDraft(e.target.value)} />
              <div className="inline-form">
                <button className="primary" onClick={() => act(() => api.patchIssue(issue.id, { body: bodyDraft })).then(() => setBodyDraft(null))}>保存(写回文件)</button>
                <button onClick={() => setBodyDraft(null)}>取消</button>
              </div>
            </>
          )}

          <h3>子任务 ({issue.children.length})</h3>
          <ul className="subtask-list">
            {issue.children.map((cid) => {
              const c = byId[cid]
              if (!c) return null
              return (
                <li key={cid}>
                  <input type="checkbox" checked={c.status === 'done'} onChange={() => act(() => api.toggleIssue(cid))} />
                  <span className={`grow ${c.status === 'done' ? 'done' : ''}`}>
                    <a href="#" onClick={(e) => { e.preventDefault(); onOpen(cid) }}>#{cid}</a> {c.title}
                  </span>
                  <Badge cls={c.priority.toLowerCase()}>{c.priority}</Badge>
                </li>
              )
            })}
          </ul>
          <div className="inline-form">
            <input placeholder="新子任务标题,回车创建" value={subInput}
              onChange={(e) => setSubInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && subInput.trim()) {
                  act(() => api.createIssue({ title: subInput.trim(), parent: issue.id, mode: issue.mode, priority: issue.priority }))
                  setSubInput('')
                }
              }} />
          </div>

          <h3>依赖(先做完这些才能做本任务)</h3>
          <ul className="dep-list">
            {issue.depends_on.map((d) => (
              <li key={d}>
                <span className="grow">
                  <a href="#" onClick={(e) => { e.preventDefault(); onOpen(d) }}>#{d}</a> {byId[d]?.title}
                  {byId[d]?.status === 'done' ? ' ✓' : ' (未完成)'}
                </span>
                <button onClick={() => act(() => api.removeDependency(issue.id, d))}>移除</button>
              </li>
            ))}
          </ul>
          {issue.blocks.length > 0 && (
            <div className="muted">本任务阻塞着: {issue.blocks.map((b) => `#${b}`).join(', ')}</div>
          )}
          <div className="inline-form">
            <input placeholder="依赖的 issue ID" value={depInput} onChange={(e) => setDepInput(e.target.value)} />
            <button onClick={() => { const n = parseInt(depInput, 10); if (n) { act(() => api.addDependency(issue.id, n)); setDepInput('') } }}>添加依赖</button>
          </div>

          <h3>关联 Commit ({issue.commits.length})</h3>
          <ul className="commit-list">
            {issue.commits.map((c) => (
              <li key={c.sha}>
                <span className="mono">{c.sha.slice(0, 10)}</span>
                <span className="grow">{c.message}</span>
                <span className="muted">{c.linked_at}</span>
                <button onClick={() => act(() => api.unlinkCommit(issue.id, c.sha))}>移除</button>
              </li>
            ))}
          </ul>
          <div className="inline-form">
            <input placeholder="commit sha" value={shaInput} onChange={(e) => setShaInput(e.target.value)} />
            <input placeholder="message(可选)" value={msgInput} onChange={(e) => setMsgInput(e.target.value)} />
            <button onClick={() => { if (shaInput.trim()) { act(() => api.linkCommit(issue.id, shaInput.trim(), msgInput.trim())); setShaInput(''); setMsgInput('') } }}>关联</button>
          </div>
        </div>
      </div>
    </>
  )
}

function fmtClock(sec) {
  const s = Math.max(0, sec | 0)
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}

function beep() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)()
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.connect(gain); gain.connect(ctx.destination)
    osc.frequency.value = 880
    gain.gain.setValueAtTime(0.15, ctx.currentTime)
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.6)
    osc.start(); osc.stop(ctx.currentTime + 0.6)
  } catch { /* 静音环境忽略 */ }
}

function FocusPanel({ onOpen, notify, refresh }) {
  const [focus, setFocus] = useState(null)
  const [nextView, setNextView] = useState(null)
  const [left, setLeft] = useState(null)
  const [note, setNote] = useState('')
  const [minutes, setMinutes] = useState(25)
  const firedRef = useRef(false)

  const pull = useCallback(
    () => Promise.all([api.focus(), api.next({ limit: 6 })])
      .then(([f, next]) => { setFocus(f); setNextView(next); setLeft(f.remaining_seconds) })
      .catch(() => {}),
    [],
  )

  useEffect(() => {
    pull()
    if (window.Notification?.permission === 'default') Notification.requestPermission()
    const t = setInterval(pull, 15000)   // 与后端对时,避免标签页休眠后跑偏
    return () => clearInterval(t)
  }, [pull])

  useEffect(() => {
    if (left === null) return
    const t = setInterval(() => setLeft((v) => (v === null ? v : v - 1)), 1000)
    return () => clearInterval(t)
  }, [left === null])

  const phase = focus?.phase || 'idle'
  useEffect(() => { firedRef.current = false }, [focus?.started_at])
  useEffect(() => {
    if (left === null || left > 0 || firedRef.current || phase === 'idle') return
    firedRef.current = true
    beep()
    const msg = phase === 'work' ? '番茄钟到,起来走 5 分钟' : '休息结束,回来开下一格'
    notify(msg)
    if (window.Notification?.permission === 'granted') new Notification('校对桌', { body: msg })
  }, [left, phase, notify])

  const act = (p) => p.then((f) => { setFocus(f); setLeft(f.remaining_seconds); refresh() }).catch((e) => notify(e.message))

  if (!focus) return null
  const card = focus.card
  const pr = focus.progress
  const overdue = left !== null && left <= 0

  return (
    <div className={`focus-panel ${phase} ${overdue ? 'overdue' : ''}`}>
      <div className="focus-clock">
        <div className="clock-num">{left === null ? '--:--' : fmtClock(left)}</div>
        <div className="clock-phase">
          {phase === 'work' ? '专注中' : phase === 'break' ? '休息' : '未开始'}
          <span className="muted"> · 今日 {focus.pomodoros} 个番茄</span>
        </div>
      </div>

      <div className="focus-main">
        <div className="focus-card-line">
          <span className="focus-label">聚焦卡</span>
          {card ? (
            <a href="#" onClick={(e) => { e.preventDefault(); onOpen(card.id) }}>
              #{card.id} {card.title}
            </a>
          ) : <span className="muted">未指定(从队列里挑一张)</span>}
        </div>
        {focus.goal && <div className="focus-goal">本格目标: {focus.goal}</div>}
        {focus.assignment && <div className="focus-assign">{focus.assignment}</div>}
        <div className="focus-cheer">「{focus.cheer}」</div>

        <div className="focus-actions">
          <select value={minutes} onChange={(e) => setMinutes(Number(e.target.value))}>
            {[15, 25, 45, 50].map((m) => <option key={m} value={m}>{m} 分钟</option>)}
          </select>
          <button className="primary" onClick={() => act(api.focusStart({ minutes, issue_id: card?.id }))}>
            {phase === 'work' ? '重开一格' : '开始专注'}
          </button>
          <button onClick={() => act(api.focusBreak(5))}>休息 5 分钟</button>
          <button onClick={() => act(api.focusStop())}>停表</button>
          {card && card.status !== 'done' && (
            <button onClick={() => api.toggleIssue(card.id)
              .then(() => { pull(); refresh(); notify(`#${card.id} 已完成`) })
              .catch((e) => notify(e.message))}>
              ✓ 这张卡做完了
            </button>
          )}
        </div>

        <div className="focus-note">
          <input
            placeholder="一句话说进度或卡点(回车提交,会写进卡片正文)"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && note.trim()) {
                act(api.focusNote(note.trim(), 'progress')); setNote('')
              }
            }}
          />
          <button
            disabled={!note.trim()}
            onClick={() => { act(api.focusNote(note.trim(), 'blocker')); setNote('') }}
          >标记为卡点</button>
        </div>
      </div>

      <div className="focus-side">
        <div className="focus-progress-label">
          有效进度(忽略推迟) <b>{pr.done}</b>/{pr.active} · 剩 {pr.open} 张
        </div>
        <div className="progress-bar"><div className="progress-fill" style={{ width: `${(pr.ratio * 100).toFixed(1)}%` }} /></div>
        {nextView?.wip.exceeded && (
          <div className="error-banner">WIP {nextView.wip.doing}/{nextView.wip.limit}，先收尾进行中任务</div>
        )}
        <div className="focus-queue">
          {(nextView?.items || []).map((q) => (
            <button
              key={q.id}
              className={`queue-item ${card?.id === q.id ? 'on' : ''}`}
              title="无未完成依赖，可设为聚焦卡"
              onClick={() => act(api.focusStart({ issue_id: q.id, minutes }))}
            >
              <span className="q-id">#{q.id}</span>
              <span className="q-title">{q.title}</span>
              <span className="q-pr">{q.priority}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}

export default function App() {
  const [issues, setIssues] = useState([])
  const [stats, setStats] = useState(null)
  const [error, setError] = useState('')
  const [openId, setOpenId] = useState(null)
  const [filterMode, setFilterMode] = useState('')
  const [filterPriority, setFilterPriority] = useState('')
  const [filterGtd, setFilterGtd] = useState('')
  const [filterGroup, setFilterGroup] = useState('')
  const [filterSection, setFilterSection] = useState('')
  const [filterMilestone, setFilterMilestone] = useState('')
  const [search, setSearch] = useState('')
  const [newTitle, setNewTitle] = useState('')
  const [newMode, setNewMode] = useState('text_simple')
  const [newPriority, setNewPriority] = useState('P1')
  const [newGroup, setNewGroup] = useState('90_inbox')

  const [selected, setSelected] = useState(() => new Set())
  const [rawId, setRawId] = useState(null)
  const [briefDocs, setBriefDocs] = useState(null)
  const [briefBusy, setBriefBusy] = useState(false)
  const [board, setBoard] = useState(null)
  const [draggingId, setDraggingId] = useState(null)
  const [dropCol, setDropCol] = useState(null)
  const [toast, setToast] = useState('')
  const toastTimer = useRef(null)

  const notify = useCallback((msg) => {
    setToast(msg)
    clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setToast(''), 2200)
  }, [])

  const refresh = useCallback(() => {
    return Promise.all([api.listIssues(), api.stats()])
      .then(([is, st]) => { setIssues(is); setStats(st); setError('') })
      .catch((e) => setError(e.message))
  }, [])

  // 看板标题与说明来自 BOARD.md(见后端 /api/board),改文件即改标题,不用碰环境变量。
  useEffect(() => { api.board().then(setBoard).catch(() => {}) }, [])

  useEffect(() => {
    refresh()
    const t = setInterval(refresh, 5000) // 磁盘 markdown 被直接编辑后 5s 内可见
    return () => clearInterval(t)
  }, [refresh])

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') { setBriefDocs(null); setRawId(null) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const byId = useMemo(() => Object.fromEntries(issues.map((i) => [i.id, i])), [issues])
  const groups = useMemo(() => [...new Set(issues.map((i) => i.group).filter(Boolean))].sort(), [issues])
  const milestones = useMemo(() => [...new Set(issues.map((i) => i.milestone).filter(Boolean))].sort(), [issues])
  const nearestDeadline = useMemo(() => {
    const open = issues
      .filter((i) => (i.due_at || i.due) && (i.status === 'todo' || i.status === 'doing'))
      .sort((a, b) => deadlineMs(a) - deadlineMs(b) || a.id - b.id)
    return open[0] || null
  }, [issues])

  const visible = issues.filter((i) =>
    (!filterMode || i.mode === filterMode) &&
    (!filterPriority || i.priority === filterPriority) &&
    (!filterGtd || i.gtd === filterGtd) &&
    (!filterGroup || i.group === filterGroup) &&
    (!filterSection || (filterSection === 'none' ? !i.section : i.section === filterSection)) &&
    (!filterMilestone || (filterMilestone === 'none' ? !i.milestone : i.milestone === filterMilestone)) &&
    (!search || `#${i.id} ${i.title}`.toLowerCase().includes(search.toLowerCase())),
  )

  const toggle = (id) => api.toggleIssue(id).then(refresh).catch((e) => setError(e.message))

  const toggleSelect = (id) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const copyRaw = (id) =>
    api.rawIssue(id)
      .then((r) => copyText(r.raw))
      .then((ok) => notify(ok ? `已复制 #${id} 原始 markdown` : '复制失败'))
      .catch((e) => setError(e.message))

  const dropTo = (status) => {
    const id = draggingId
    setDropCol(null)
    setDraggingId(null)
    if (!id || !byId[id] || byId[id].status === status) return
    // 乐观更新,PATCH 失败再回滚到服务器状态
    setIssues((prev) => prev.map((i) => (i.id === id ? { ...i, status } : i)))
    api.patchIssue(id, { status })
      .then(refresh)
      .then(() => notify(`#${id} → ${STATUS_COLUMNS.find(([s]) => s === status)?.[1] || status}`))
      .catch((e) => { setError(e.message); refresh() })
  }

  const generateBrief = () => {
    const sel = issues.filter((i) => selected.has(i.id))
    if (!sel.length) return
    setBriefBusy(true)
    Promise.all(sel.map((i) => api.rawIssue(i.id).then((r) => ({ ...i, raw: r.raw }))))
      .then((cards) => {
        const now = new Date().toISOString().slice(0, 19).replace('T', ' ')
        const docs = []
        const remote = topoSort(cards.filter((c) => targetOf(c.mode) === 'remote'))
        const local = topoSort(cards.filter((c) => targetOf(c.mode) === 'local'))
        if (remote.length) docs.push({ key: 'remote', label: '远端实验机 · 实验执行书', count: remote.length, content: buildBrief(remote, 'remote', byId, now) })
        if (local.length) docs.push({ key: 'local', label: '本地 · 文字改进执行书', count: local.length, content: buildBrief(local, 'local', byId, now) })
        setBriefDocs(docs)
      })
      .catch((e) => setError(e.message))
      .finally(() => setBriefBusy(false))
  }

  const createIssue = () => {
    if (!newTitle.trim()) return
    api.createIssue({ title: newTitle.trim(), mode: newMode, priority: newPriority, group: newGroup })
      .then(() => { setNewTitle(''); refresh() })
      .catch((e) => setError(e.message))
  }

  const nRemote = issues.filter((i) => selected.has(i.id) && targetOf(i.mode) === 'remote').length
  const nLocal = selected.size - nRemote

  return (
    <div className="app">
      <div className="topbar">
        <div className="masthead">
          <h1 title={board?.path ? `标题与说明来自 ${board.path}` : ''}>
            {board?.title || '雕龍簡 · LongCarve Board'}
          </h1>
          <span className="issue-line">
            {board?.subtitle || ''}
            {nearestDeadline && (
              <span className="deadline"> · {nearestDeadline.milestone || '最近截止'} 北京时间 {formatDeadline(nearestDeadline)}，剩 {daysUntil(nearestDeadline).toFixed(1)} 天</span>
            )}
          </span>
        </div>
        {stats && (
          <div className="progress-wrap">
            <div className="progress-bar">
              <div className="progress-fill" style={{ width: `${(stats.progress * 100).toFixed(1)}%` }} />
            </div>
            <span className="progress-label">
              <b>{stats.done}</b>/{stats.active ?? stats.total} 已完成 ({(stats.progress * 100).toFixed(1)}%)
              {stats.by_status?.deferred ? <span className="muted"> · 推迟 {stats.by_status.deferred} 不计</span> : null}
              {stats.overdue ? <span className="deadline"> · 逾期 {stats.overdue}</span> : null}
            </span>
          </div>
        )}
        <div className="filters">
          <input placeholder="搜索标题/#id" value={search} onChange={(e) => setSearch(e.target.value)} />
          <select value={filterGroup} onChange={(e) => setFilterGroup(e.target.value)}>
            <option value="">全部批次</option>
            {groups.map((g) => <option key={g} value={g}>{groupLabel(g)}</option>)}
          </select>
          <select value={filterMilestone} onChange={(e) => setFilterMilestone(e.target.value)}>
            <option value="">全部里程碑</option>
            {milestones.map((m) => <option key={m} value={m}>{m}</option>)}
            <option value="none">无里程碑</option>
          </select>
          <select value={filterMode} onChange={(e) => setFilterMode(e.target.value)}>
            <option value="">全部模式</option>
            {Object.entries(MODE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
          <select value={filterSection} onChange={(e) => setFilterSection(e.target.value)}>
            <option value="">全部部位</option>
            {Object.entries(SECTION_LABEL).map(([k, v]) => <option key={k} value={k}>§{v}</option>)}
            <option value="none">未归类</option>
          </select>
          <select value={filterPriority} onChange={(e) => setFilterPriority(e.target.value)}>
            <option value="">全部优先级</option>
            {['P0', 'P1', 'P2'].map((p) => <option key={p}>{p}</option>)}
          </select>
          <select value={filterGtd} onChange={(e) => setFilterGtd(e.target.value)}>
            <option value="">全部 GTD</option>
            {Object.entries(GTD_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </div>
      </div>

      {error && <div className="error-banner">API 错误: {error}(后端是否在 8787 端口运行?)</div>}

      <FocusPanel onOpen={setOpenId} notify={notify} refresh={refresh} />

      <div className="board">
        {STATUS_COLUMNS.map(([status, label, en]) => {
          const cards = visible.filter((i) => i.status === status)
          // 层次分明: 列内按 批次目录 -> 优先级 -> order 分段展示
          const byGroup = []
          for (const c of cards) {
            const last = byGroup[byGroup.length - 1]
            if (!last || last.group !== c.group) byGroup.push({ group: c.group, items: [c] })
            else last.items.push(c)
          }
          return (
            <div
              className={`column ${dropCol === status && draggingId ? 'drop-over' : ''}`}
              key={status}
              onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; if (dropCol !== status) setDropCol(status) }}
              onDragLeave={(e) => { if (e.currentTarget.contains(e.relatedTarget)) return; setDropCol((c) => (c === status ? null : c)) }}
              onDrop={(e) => { e.preventDefault(); dropTo(status) }}
            >
              <div className="column-header">
                <span className="column-title">
                  {label}
                  <span className="en">{en}</span>
                </span>
                <span className="column-count">{cards.length}</span>
              </div>
              <div className="column-body">
                {byGroup.map(({ group, items }) => (
                  <div key={group || '(root)'}>
                    <div className="group-divider">{groupLabel(group || '未分组')}</div>
                    {items.map((i) => (
                      <Card key={i.id} issue={i} byId={byId} onOpen={setOpenId} onToggle={toggle}
                        selected={selected.has(i.id)} onSelect={toggleSelect}
                        onShowRaw={setRawId} onCopyRaw={copyRaw}
                        onDragStart={setDraggingId} dragging={draggingId === i.id} />
                    ))}
                  </div>
                ))}
              </div>
            </div>
          )
        })}
      </div>

      <div className="new-issue-bar">
        <input placeholder="快速新建 issue(回车或点创建)" value={newTitle}
          onChange={(e) => setNewTitle(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && createIssue()} />
        <select value={newGroup} onChange={(e) => setNewGroup(e.target.value)}>
          {[...new Set(['90_inbox', ...groups])].map((g) => <option key={g} value={g}>{groupLabel(g)}</option>)}
        </select>
        <select value={newMode} onChange={(e) => setNewMode(e.target.value)}>
          {Object.entries(MODE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <select value={newPriority} onChange={(e) => setNewPriority(e.target.value)}>
          {['P0', 'P1', 'P2'].map((p) => <option key={p}>{p}</option>)}
        </select>
        <button className="primary" onClick={createIssue}>创建</button>
      </div>

      {selected.size > 0 && (
        <div className="tray">
          <span className="tray-count">已选 {selected.size} 张</span>
          <span className="tray-break">实验/混合 {nRemote} · 文字 {nLocal}</span>
          <button className="tray-go" disabled={briefBusy} onClick={generateBrief}>
            {briefBusy ? '拼接中…' : '⚙ 生成任务执行书'}
          </button>
          <button className="tray-clear" onClick={() => setSelected(new Set())}>清空</button>
        </div>
      )}

      {toast && <div className="toast">{toast}</div>}

      {openId && (
        <Drawer issueId={openId} byId={byId} refresh={refresh} onClose={() => setOpenId(null)} onOpen={setOpenId}
          onShowRaw={setRawId} onCopyRaw={copyRaw} />
      )}
      {rawId && <RawModal issueId={rawId} onClose={() => setRawId(null)} notify={notify} />}
      {briefDocs && <BriefModal docs={briefDocs} onClose={() => setBriefDocs(null)} notify={notify} />}
    </div>
  )
}
