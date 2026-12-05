import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api, setActiveApi, localApiRelated, setReadOnly } from './api.js'
import { buildBrief } from './brief.js'
import { renderMd } from './md.js'
import { renderMermaids } from './mermaid-render.js'
import { renderPseudocode } from './pseudocode-render.js'
import { findMentions, buildLabelIndex, resolveMention, applyReplacement, numberFor } from './refs.js'
import { startNoise, stopNoise } from './noise.js'
import { queryClient, ISSUES, TIMELINES, BOARD, statsKey, patchLocalIssue } from './boardQuery.js'
import { outbox, flushOutbox, setOnFail, withPendingOverlay } from './outbox.js'
import { makeZip } from './zip.js'
import { readUser, writeUser, clearUser, normalizeUser, GUEST, USER_MAX } from './user.js'
import ReviewWorkspace from './review/ReviewWorkspace.jsx'
import PapersWorkspace from './papers/PapersWorkspace.jsx'
import DecisionsWorkspace from './decisions/DecisionsWorkspace.jsx'
import ThemePicker from './theme.jsx'
import { AuthMenu } from './auth.jsx'
import SearchView from './search/SearchView.jsx'
import PluginStore from './plugins/PluginStore.jsx'
import Comms from './comms/Comms.jsx'
import Utterances from './Utterances.jsx'
// skill 包原文(?raw = 打包时把文件内容内联进来)。「文档」页给人看、给 agent 下载,
// 内容始终跟仓库里那两份真实文件一致,不另抄一份免得两边漂移。
import SKILL_MD from '../../docs/card-skill/SKILL.md?raw'
import BOARD_CARD_PY from '../../docs/card-skill/board_card.py?raw'

const STATUS_COLUMNS = [
  ['todo', '待办', 'To Do'],
  ['doing', '进行中', 'In Press'],
  ['done', '完成', 'Approved'],
  ['deferred', '推迟', 'Held Over'],
  ['rejected', '拒绝', 'Rejected'],
]

// 顶层导航: 各视图是独立页面,互不堆砌
const NAV_VIEWS = [
  ['board', '看板', 'Board'],
  ['comms', '群聊', 'Comms'],
  ['utterances', '原话', 'Utterances'],
  ['knowledge', '共识文档', 'Consensus'],
  ['decisions', '决策', 'Decisions'],
  ['search', '检索', 'Search'],
  ['papers', '论文', 'Papers'],
  ['review', '审稿', 'Review'],
  ['docs', '文档', 'Docs'],
  ['plugins', '插件', 'Plugins'],
]

// 卡片编号冲突横幅: 后端 /api/stats 的 id_conflicts 非空时出现。同屏列出撞号的所有文件,
// 一键「自动修复」(保留最早创建的,其余重编号到新号)。意外撞号时人能立刻看到并解决,
// 不至于某张卡被静默忽略。
function ConflictBanner({ conflicts, refresh, notify }) {
  const [busy, setBusy] = useState(false)
  if (!conflicts || conflicts.length === 0) return null

  const fixOne = (id) => {
    setBusy(true)
    // 默认: 保留最早创建的(后端按 created 升序,不传 keep 即保留第一个),其余重编号
    api.resolveConflict({ id })
      .then((r) => {
        const n = (r.resolved || []).length
        notify(`#${id} 冲突已修复: ${n} 张卡重新编号`)
        refresh()
      })
      .catch((e) => notify(`修复失败: ${e.message}`))
      .finally(() => setBusy(false))
  }
  const fixAll = () => {
    setBusy(true)
    Promise.all(conflicts.map((c) => api.resolveConflict({ id: c.id }).catch(() => null)))
      .then(() => { notify('已尝试修复全部编号冲突'); refresh() })
      .finally(() => setBusy(false))
  }

  return (
    <div className="conflict-bar" role="alert">
      <div className="conflict-head">
        ⚠ 发现 {conflicts.length} 组卡片编号冲突 —— 同一编号被多个文件占用,被忽略的卡等于不存在。
        <button className="primary" disabled={busy} onClick={fixAll}>一键全部修复</button>
      </div>
      {conflicts.map((c) => (
        <div className="conflict-group" key={c.id}>
          <div className="conflict-id">
            #{c.id}
            <button disabled={busy} onClick={() => fixOne(c.id)}>修复本组(保留最早,其余重编号)</button>
          </div>
          <ul>
            {c.files.map((f) => (
              <li key={f.rel} className={f.kept ? 'kept' : 'dupe'}>
                {f.kept ? '✓ 保留 ' : '↻ 重编 '}
                <code>{f.rel}</code>
                {f.title ? <span className="muted"> — {f.title}</span> : null}
                {f.created ? <span className="muted mono"> · {f.created.slice(0, 10)}</span> : null}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  )
}

// 后端不可用时(切换后端、重启、断网),人点的操作进了本机账本。
// 这条横幅负责把这件事说清楚: 不是"点了没反应",而是"记下了,后端回来就补上"。
function SyncBar({ notify }) {
  const [n, setN] = useState(() => outbox.size())
  const [online, setOnline] = useState(() => navigator.onLine)

  useEffect(() => {
    const unsub = outbox.subscribe(setN)
    const on = () => setOnline(true)
    const off = () => setOnline(false)
    window.addEventListener('online', on)
    window.addEventListener('offline', off)
    return () => {
      unsub()
      window.removeEventListener('online', on)
      window.removeEventListener('offline', off)
    }
  }, [])

  const tryFlush = useCallback(async () => {
    const done = await flushOutbox()
    if (done) notify(`后端回来了,已补同步 ${done} 项操作`)
  }, [notify])

  // 一有积压就试着重放;之后每 5s 再试,直到队列空了横幅自己消失
  useEffect(() => { if (n) tryFlush() }, [n, tryFlush])
  useEffect(() => {
    if (!n) return undefined
    const t = setInterval(tryFlush, 5000)
    return () => clearInterval(t)
  }, [n, tryFlush])

  if (!n) return null
  return (
    <div className="sync-bar" role="status">
      <span className="sync-dot" />
      {online ? '后端没连上' : '网络断了'} · {n} 项操作已记在本机,恢复后自动补同步
      <button type="button" className="link" onClick={tryFlush}>现在重试</button>
    </div>
  )
}

function deadlineMs(issue) {
  if (issue.due_at) return Date.parse(issue.due_at)
  if (issue.due) return Date.parse(`${issue.due}T23:59:59`)
  return NaN
}

// 计算相对时间 (刚刚/几分钟前/几小时前/几天前)。模块级,PapersView 的 pathEditor 等处都能用。
function formatTimeAgo(ms) {
  if (!ms) return '未知'
  const diff = Date.now() - ms
  if (diff < 60000) return '刚刚'
  if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`
  if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`
  return `${Math.floor(diff / 86400000)} 天前`
}

function daysUntilMs(ms) {
  if (Number.isNaN(ms)) return 0
  return Math.max(0, (ms - Date.now()) / 86400000)
}

function daysUntil(issue) {
  return daysUntilMs(deadlineMs(issue))
}

function formatDateMs(ms) {
  if (Number.isNaN(ms)) return ''
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date(ms))
}

function formatDateOnly(ms) {
  if (Number.isNaN(ms)) return ''
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric',
  }).format(new Date(ms))
}

function formatDeadline(issue) {
  return formatDateMs(deadlineMs(issue))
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
// 任务来源三档(老板 2026-09-25 定义,卡 #359):
//   human_l1 = 一级人类问题: 人直接在看板前端亲手打字写出来
//   human_l2 = 二级人类问题: 人看论文看出/会上讨论/口述让 agent 代建卡/聊天里让 agent 改
//   agent    = AI 问题: agent 自己发现或推断、人类尚未确认的(可能是幻觉)
const ORIGIN_LABEL = {
  human_l1: '人类问题·一级(亲手打字)',
  human_l2: '人类问题·二级(口述/会议)',
  agent: 'AI 问题(未确认)',
}
const ORIGIN_SHORT = { human_l1: '★ 人类问题·一级', human_l2: '人类问题·二级', agent: 'AI 问题' }
// 悬停说明: 提醒 AI 问题尚未经人类确认,不要照单全收
const ORIGIN_HINT = {
  human_l1: '人直接在看板前端亲手打字写出的问题。最高优先级,agent 不得降级或搁置。',
  human_l2: '人自己看论文看出/会上讨论/口述让 agent 代建卡/聊天里让 agent 改。人确认过问题存在。',
  agent: 'AI 问题: agent 自己发现或推断、人类尚未确认。有审阅价值,但常因缺信息而短浅,可能是幻觉;核实后再动手。',
}
// 排序权重: 一级 > 二级 > AI 问题
const ORIGIN_RANK = { human_l1: 0, human_l2: 1, agent: 2 }
const originRank = (issue) => ORIGIN_RANK[issue?.origin] ?? 2
const isHuman = (issue) => originRank(issue) < 2
// 需求类型三档(老板 2026-09-25 定义,卡 #405;doc 为 2026-10-05 新增):
//   paper = 论文需求: 改正文/附录/图表、跑实验、写 rebuttal —— 看板的主业,默认显示。
//   dev   = 开发需求: 雕龙看板自身、工具链、仓库基建,与论文内容无关,默认隐藏。
//   doc   = 知识文档: 算法定义/方法论文档,不是任务,不占看板列,在顶部「知识文档」视图单独看。
// 名字不能叫 KIND_LABEL: 番茄记录那块已经有一个(日志类型),会撞。
const NEED_LABEL = { paper: '论文需求', dev: '开发需求', doc: '知识文档' }
const NEED_HINT = {
  paper: '论文需求: 改正文/附录/图表、跑实验、写 rebuttal。看板的主业,始终显示。',
  dev: '开发需求: 雕龙看板自身、工具链、仓库基建,与论文内容无关。默认隐藏,点顶部「开发需求」开关才显示。',
  doc: '知识文档: 算法定义/方法论文档,不是任务。不进看板列,在顶部「知识文档」视图单独查看。',
}
// 老卡没有 kind 字段 → 一律按论文需求处理
const kindOf = (issue) => (issue?.kind === 'dev' ? 'dev' : issue?.kind === 'doc' ? 'doc' : 'paper')
const isDev = (issue) => kindOf(issue) === 'dev'
const isDoc = (issue) => kindOf(issue) === 'doc'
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

function Badge({ cls, children, title }) {
  return <span className={`badge ${cls || ''}`} title={title}>{children}</span>
}

// 工作区切换器(联邦): 本项目 + BOARD.md related 声明的关联项目。
//   - 关联项目 alive(对方 board 起着): 点选 = 切到对方工作区(只读内嵌,L2);
//     旁边「解锁」切成可写(L3),「↗」在新标签打开对方原生看板(L1)。
//   - 关联项目 not alive(对方没起): 只给占位 + 禁用,提示去起对方 board。
function WorkspaceSwitcher({ ws, related, onSwitch }) {
  if (!related || related.length === 0) {
    // 没声明关联项目: 整个切换器不渲染,看板跟改动前完全一样。
    return ws.name === 'local' ? null : null
  }
  return (
    <div className="ws-switcher" title="工作区: 本项目与关联项目(联邦)">
      <button
        className={`ws-chip ${ws.name === 'local' ? 'active' : ''}`}
        onClick={() => onSwitch({ name: 'local', apiBase: '', readOnly: false, title: '' })}
      >本项目</button>
      {related.map((r) => {
        const active = ws.name === r.name
        // 标签优先用 BOARD.md 里配的 name(人配的、唯一);对方 title 拿到了当 tooltip 补充。
        // 不拿 title 当主标签: 对方 BOARD.md 没写 frontmatter 时 title 会是通用默认值,反而糊。
        const label = r.name
        // 关键: api_base 用「当前页面的 hostname」+ 对方后端口 拼出来 —— 后端只给端口,
        // 不给 host。因为浏览器访问看板用的是哪个 host(localhost / 局域网 IP / 转发域名),
        // 对方后端就得用同一个 host 才连得上。后端写死的 127.0.0.1 对浏览器是「用户自己机器」。
        const apiBase = r.alive && r.api_port != null
          ? `${window.location.protocol}//${window.location.hostname}:${r.api_port}`
          : ''
        const webUrl = r.alive && r.web_port != null
          ? `${window.location.protocol}//${window.location.hostname}:${r.web_port}`
          : ''
        return (
          <span key={r.name} className={`ws-item ${r.alive ? '' : 'offline'}`}>
            <button
              className={`ws-chip ${active ? 'active' : ''}`}
              disabled={!r.alive}
              title={r.alive
                ? `切到「${label}」(只读浏览,解锁后可编辑)`
                : `「${label}」的看板后端没起 —— 先在那边 ./board.sh up,或点 ↗ 打开其原生入口`}
              onClick={() => r.alive && onSwitch({
                name: r.name, apiBase, readOnly: true, title: label,
              })}
            >
              <span className={`ws-dot ws-dot-${r.name}`} />{label}{r.alive ? '' : ' ·离线'}
            </button>
            {active && r.alive && (
              <button
                className={`ws-chip ws-unlock ${ws.readOnly ? '' : 'unlocked'}`}
                title={ws.readOnly ? '当前只读 —— 点此解锁,可在该项目建卡/改卡' : '当前可编辑 —— 点此重新上锁'}
                onClick={() => onSwitch({ ...ws, readOnly: !ws.readOnly })}
              >{ws.readOnly ? '🔒 只读' : '✎ 可编辑'}</button>
            )}
            {webUrl && (
              <a className="ws-ext" href={webUrl} target="_blank" rel="noreferrer"
                title={`在新标签打开「${label}」的原生看板`}>↗</a>
            )}
          </span>
        )
      })}
    </div>
  )
}

function groupLabel(g) {
  return g.replace(/^\d+_/, '')
}

/* ---------------- 折叠区 ----------------
   手机端/窄窗口下,时间线、筛选器、新建栏会把卡片区挤到看不见(看板整屏 100dvh,
   上面的区块是硬占高度)。统一用 Fold 包一层:点标题栏收起,偏好记 localStorage,
   窄屏默认收起,宽屏默认展开;另有「收起全部」一键广播。 */
const NARROW_MQ = '(max-width: 860px)'
const isNarrow = () => !!(window.matchMedia && window.matchMedia(NARROW_MQ).matches)
const foldKey = (id) => `board.fold.${id}`
const FOLD_ALL_EVENT = 'board:fold-all'
// 一键收起/展开: 广播给当前挂载的 Fold(未挂载的区不受影响,挂载时按 localStorage 恢复)
const foldAll = (open) => window.dispatchEvent(new CustomEvent(FOLD_ALL_EVENT, { detail: !!open }))

function Fold({ id, title, en, summary, narrowCollapse = true, defaultCollapsed = false, className = '', children }) {
  const [open, setOpen] = useState(() => {
    const saved = localStorage.getItem(foldKey(id))
    if (saved === '1') return true
    if (saved === '0') return false
    return defaultCollapsed ? false : (narrowCollapse ? !isNarrow() : true)
  })
  useEffect(() => {
    const onAll = (e) => {
      const v = !!e.detail
      localStorage.setItem(foldKey(id), v ? '1' : '0')
      setOpen(v)
    }
    window.addEventListener(FOLD_ALL_EVENT, onAll)
    return () => window.removeEventListener(FOLD_ALL_EVENT, onAll)
  }, [id])
  return (
    <div className={`fold ${open ? 'open' : 'closed'} ${className}`}>
      <button
        className="fold-head"
        aria-expanded={open}
        title={open ? '收起这一块' : '展开这一块'}
        onClick={() => setOpen((v) => {
          localStorage.setItem(foldKey(id), v ? '0' : '1')
          return !v
        })}
      >
        <span className="fold-caret">{open ? '▾' : '▸'}</span>
        <span className="fold-title">{title}{en ? <span className="en">{en}</span> : null}</span>
        <span className="fold-summary">{summary}</span>
      </button>
      {open && <div className="fold-body">{children}</div>}
    </div>
  )
}

// 「收起全部 / 展开全部」: 手机端一键把卡片区顶上来
function FoldAllButton() {
  const [collapsed, setCollapsed] = useState(() => isNarrow())
  return (
    <button
      className="fold-all"
      title="一键收起/展开所有折叠区(时间线·筛选·新建栏…),手机端先看见卡片"
      onClick={() => { const v = !collapsed; foldAll(!v); setCollapsed(v) }}
    >
      {collapsed ? '⇲ 展开全部' : '⇱ 收起全部'}
    </button>
  )
}

// 大会目标时间线: 一条横排关键日期条,当前(下一)日期高亮并展开该阶段目标/里程碑
function TimelineStrip({ timeline }) {
  if (!timeline) return null
  const now = Date.now()
  const next = timeline.dates.find((d) => d.id === timeline.next_date_id) || null
  // 收起时也要看得见最关键的一行: 下一关键日期与剩余天数
  const summary = next
    ? `${timeline.venue || ''} · ${next.label} ${formatDateMs(Date.parse(next.date))} · 剩 ${daysUntilMs(Date.parse(next.date)).toFixed(1)} 天`
    : `${timeline.venue || ''} · 全部日期已过`
  return (
    <Fold id="timeline" className="timeline-fold" title="时间线" en="Timeline" summary={summary}>
    <div className="timeline-bar">
      <div className="timeline-goal">{timeline.goal || timeline.venue}</div>
      <div className="timeline-track">
        {timeline.dates.map((d) => {
          const ms = Date.parse(d.date)
          const past = ms < now
          const current = d.id === timeline.next_date_id
          return (
            <div
              key={d.id}
              className={`tl-point ${past ? 'past' : ''} ${current ? 'now' : ''}`}
              title={`${d.label} · ${d.goal || ''}`}
            >
              <span className="tl-date">{formatDateOnly(ms)}</span>
              <span className="tl-label">{d.label}</span>
              {current && <span className="tl-days">剩 {daysUntilMs(ms).toFixed(1)} 天</span>}
            </div>
          )
        })}
      </div>
      {next && (next.goal || (next.milestones || []).length > 0) && (
        <div className="timeline-detail">
          {next.goal && <span className="tl-goal">本阶段目标: {next.goal}</span>}
          {(next.milestones || []).length > 0 && (
            <ul className="tl-milestones">
              {next.milestones.map((m, i) => <li key={i}>{m}</li>)}
            </ul>
          )}
        </div>
      )}
    </div>
    </Fold>
  )
}

function Card({ issue, byId, onOpen, onToggle, selected, onSelect, onShowRaw, onCopyRaw, onDragStart, dragging, onReject, onPomo, wsBadge }) {
  const blockers = issue.depends_on.filter((d) => byId[d] && byId[d].status !== 'done')
  const subDone = issue.children.filter((c) => byId[c]?.status === 'done').length
  const human = isHuman(issue)
  const dev = isDev(issue)
  return (
    <div
      className={`card origin-${issue.origin || 'agent'} ${human ? 'human-card' : ''} ${dev ? 'dev-card' : ''} ${blockers.length ? 'blocked' : ''} ${issue.status === 'done' ? 'done-card' : ''} ${issue.status === 'rejected' ? 'rejected-card' : ''} ${selected ? 'selected' : ''} ${dragging ? 'dragging' : ''}`}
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
        {!['done', 'rejected'].includes(issue.status) && (
          <button
            className="pomo-btn"
            title="开始番茄钟(绑定本卡)"
            onClick={(e) => { e.stopPropagation(); onPomo(issue.id) }}
          >▶</button>
        )}
        {!['done', 'rejected'].includes(issue.status) && (
          <button
            className="reject-btn"
            title="拒绝执行(填写原因)"
            onClick={(e) => { e.stopPropagation(); onReject(issue.id) }}
          >✕</button>
        )}
        <div className="card-title">
          <span className="idno">{wsBadge && <span className={`ws-dot ws-dot-${wsBadge.name}`} title={`来自关联项目「${wsBadge.title}」`} />}No.{issue.id}</span>
          <span className="t">{issue.title}</span>
        </div>
      </div>
      <div className="badges">
        <Badge
          cls={`origin-${issue.origin || 'agent'}`}
          title={ORIGIN_HINT[issue.origin || 'agent']}
        >{ORIGIN_SHORT[issue.origin || 'agent']}</Badge>
        <Badge cls={issue.priority.toLowerCase()}>{issue.priority}</Badge>
        <Badge cls={issue.mode}>{MODE_LABEL[issue.mode]}</Badge>
        {/* 开发需求只在打开开关时才出现在看板上,所以必须带徽章,免得看错成论文任务 */}
        {dev && <Badge cls="dev-kind" title={NEED_HINT.dev}>开发需求</Badge>}
        {issue.section && <Badge cls="section-badge">§{SECTION_LABEL[issue.section] || issue.section}</Badge>}
        {issue.gtd !== 'next' && <Badge>{GTD_LABEL[issue.gtd]}</Badge>}
        {issue.milestone && <Badge cls="section-badge">里程碑 {issue.milestone}</Badge>}
        {(issue.due_at || issue.due) && (
          <Badge cls={deadlineMs(issue) < Date.now() && !['done', 'rejected'].includes(issue.status) ? 'overdue-badge' : ''}>
            截止 {formatDeadline(issue)}
          </Badge>
        )}
        {issue.verdict && <Badge cls={`verdict-${issue.verdict}`}>{VERDICT_LABEL[issue.verdict]}</Badge>}
        {issue.requires_commit === false && (
          <Badge cls="section-badge" title="纯记录卡: 已豁免 commit 回链,无代码改动也可完成">纯记录卡·免 commit</Badge>
        )}
        {issue.commit_pending && (
          <Badge cls="pending-commit-badge" title="「稍后补 commit」: 改动还没提交就先标完成了,这笔账记在卡上,之后可以攒几张一起补">
            ⏳ 欠 commit
          </Badge>
        )}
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

// 打钩被后端完成条件拦下时弹出来说明原因,并给出能立刻走通的出路。
// 以前只把错误写进顶部横幅(下一次轮询就清掉),看起来像"点了没反应"。
function GuardModal({ issue, reason, onClose, onOpen, onForceDone, onDeferCommit, onAiCommit, aiBusy }) {
  if (!issue) return null
  const needsCommit = /commit/i.test(reason)
  const needsVerdict = /verdict/i.test(reason)
  return (
    <>
      <div className="sheet-mask" onClick={onClose} />
      <div className="reject-dialog">
        <div className="sheet-header">
          <div>
            <h2>还不能标完成 <span className="en-sub">Blocked</span></h2>
            <div className="muted mono">#{issue.id} {issue.title}</div>
          </div>
          <span className="sheet-stamp red">被拦下</span>
        </div>
        <p className="reject-hint">{reason}</p>
        {needsCommit && (
          <p className="reject-hint">
            这张卡还没有回链 commit。<b>不必现在停下来向 git 妥协</b>,挑一条最省事的路:
          </p>
        )}
        {needsCommit && (
          <div className="guard-choices">
            <button className="primary" disabled={aiBusy} onClick={() => onAiCommit(issue.id)}>
              🤖 让 AI 后台去 commit
            </button>
            <span>
              你继续干活,后台 codewhale agent 会挑相关文件提交并回链(只碰这张卡相关的文件,不 push),
              完事儿自动回到卡上。
            </span>
            <button disabled={aiBusy} onClick={() => onDeferCommit(issue.id)}>
              ⏳ 稍后补 commit
            </button>
            <span>
              直接标完成,这笔账记在卡上(<span className="mono">commit_pending: true</span>),
              以后攒几张一起补。
            </span>
            <button className="ghost" disabled={aiBusy} onClick={() => onForceDone(issue.id)}>
              纯记录卡(无需 commit)
            </button>
            <span>这张卡确实没有可提交的东西(只记录决策/沟通),留痕豁免。</span>
          </div>
        )}
        {needsVerdict && (
          <p className="reject-hint">实验卡要先定 verdict(结论),再标完成。可在卡片里的 Verdict 一栏直接选。</p>
        )}
        <div className="sheet-actions">
          <button onClick={() => onOpen(issue.id)}>打开卡片补条件…</button>
          <button onClick={onClose}>关闭(先不改)</button>
        </div>
      </div>
    </>
  )
}

function RejectModal({ issue, onClose, confirm }) {
  const [reason, setReason] = useState('')
  const [composing, setComposing] = useState(false)
  if (!issue) return null
  return (
    <>
      <div className="sheet-mask" onClick={onClose} />
      <div className="reject-dialog">
        <div className="sheet-header">
          <div>
            <h2>拒绝执行 <span className="en-sub">Reject</span></h2>
            <div className="muted mono">#{issue.id} {issue.title}</div>
          </div>
          <span className="sheet-stamp red">拒绝</span>
        </div>
        <p className="reject-hint">
          现实情况已变化,不再按此任务执行。原因可选,填写后会以 <span className="mono">- [拒绝 日期]</span> 追加进卡片正文留痕。
        </p>
        <textarea
          autoFocus
          placeholder="可选: 填写拒绝原因,例如: 该实验已被 #123 替代 / 会议规则变化不再需要…"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={() => setComposing(false)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !composing) confirm(issue, reason.trim())
          }}
        />
        <div className="sheet-actions">
          <button className="primary" onClick={() => confirm(issue, reason.trim())}>
            ✕ 确认拒绝
          </button>
          <button onClick={onClose}>取消</button>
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

// AI 补全的应用快照: 模块级保存,关掉抽屉再打开也能撤销
const aiUndoStore = new Map()
// AI 可以动的字段(与后端 ai_fill.AI_FIELDS 对齐);status / origin 不在其中
const AI_FIELD_LABEL = {
  title: '标题', body: '描述', mode: '模式', priority: '优先级',
  section: '论文部位', gtd: 'GTD', order: '排序', milestone: '里程碑',
}
const aiDisplay = (field, v) => {
  if (v === null || v === undefined || v === '') return '(空)'
  if (field === 'mode') return MODE_LABEL[v] || v
  if (field === 'section') return SECTION_LABEL[v] || v
  if (field === 'gtd') return GTD_LABEL[v] || v
  return String(v)
}

// 阶段提示: 让人知道"还在跑"而不是卡住了
const AI_STAGE_TEXT = {
  idle: '',
  start: '正在连模型服务…',
  thinking: '已连上模型,它在想…(还没开始写)',
  generating: '模型正在写…',
  parsing: '写完了,正在整理成可勾选的字段…',
}

function AiAssist({ issue, act, notify }) {
  const [phase, setPhase] = useState('idle')   // idle | running | error
  const [stage, setStage] = useState('')
  const [elapsed, setElapsed] = useState(0)
  const [streamText, setStreamText] = useState('')
  const [err, setErr] = useState('')
  const [hint, setHint] = useState('')
  const [preview, setPreview] = useState(null)
  const [picked, setPicked] = useState({})
  const [lastScope, setLastScope] = useState('all')
  const streamRef = useRef(null)
  const timerRef = useRef(null)
  const streamBoxRef = useRef(null)
  const busy = phase === 'running'
  const canUndo = aiUndoStore.has(issue.id)

  const stopTimers = () => {
    if (timerRef.current) {
      clearInterval(timerRef.current)
      timerRef.current = null
    }
  }

  useEffect(() => () => { stopTimers(); streamRef.current?.abort() }, [])

  // 流式输出框自动滚到底,人才看得到最新那几行
  useEffect(() => {
    const box = streamBoxRef.current
    if (box) box.scrollTop = box.scrollHeight
  }, [streamText])

  const run = (scope) => {
    streamRef.current?.abort()
    stopTimers()
    setLastScope(scope)
    setPhase('running')
    setErr('')
    setPreview(null)
    setStreamText('')
    setStage(AI_STAGE_TEXT.start)
    setElapsed(0)
    const t0 = performance.now()
    timerRef.current = setInterval(() => setElapsed((performance.now() - t0) / 1000), 200)
    streamRef.current = api.aiEnrichStream(issue.id, scope, hint, {
      onStage: (p) => setStage(AI_STAGE_TEXT[p.stage] || ''),
      onDelta: (_piece, full) => setStreamText(full),
      onDone: (r) => {
        stopTimers()
        const fields = Object.keys(r.suggestion || {}).filter((k) => k in AI_FIELD_LABEL)
        setPreview({ ...r, fields })
        setPicked(Object.fromEntries(fields.map((k) => [k, true])))
        setElapsed(r.elapsed ?? elapsed)
        setPhase('idle')
        setStreamText('')
        if (!fields.length) setErr('AI 没有给出可用建议(可能信息不足),卡片保持原样')
      },
      onError: (msg) => {
        stopTimers()
        setErr(msg)
        setPhase('error')
        setStreamText('')
      },
      onAbort: () => {
        stopTimers()
        setPhase('idle')
        setErr('')
        setStreamText('')
      },
    })
  }

  const stop = () => {
    streamRef.current?.abort()
    streamRef.current = null
  }

  const apply = () => {
    const s = preview.suggestion
    const patch = {}
    const snapshot = {}
    for (const k of preview.fields) {
      if (!picked[k]) continue
      snapshot[k] = issue[k] ?? ''
      if (k === 'section') patch.section = s.section
      else if (k === 'milestone') patch.milestone = s.milestone
      else patch[k] = s[k]
    }
    if (!Object.keys(patch).length) return
    aiUndoStore.set(issue.id, snapshot)
    setPreview(null)
    act(() => api.patchIssue(issue.id, patch))
      .then(() => notify('已应用 AI 补全;要还原就点「↩ 撤销上一次 AI 补全」'))
  }

  const undo = () => {
    const snap = aiUndoStore.get(issue.id)
    if (!snap) return
    const patch = {}
    for (const [k, v] of Object.entries(snap)) {
      if (k === 'section') { if (v) patch.section = v; else patch.clear_section = true }
      else if (k === 'milestone') { if (v) patch.milestone = v; else patch.clear_milestone = true }
      else patch[k] = v
    }
    aiUndoStore.delete(issue.id)
    act(() => api.patchIssue(issue.id, patch)).then(() => notify('已撤销上一次 AI 补全'))
  }

  return (
    <div className="ai-assist">
      <div className="inline-form">
        <input
          className="grow"
          value={hint}
          placeholder="给 AI 的额外指示(可留空,例如:这是某某老师的意见)"
          onChange={(e) => setHint(e.target.value)}
        />
        <button className="primary" disabled={busy} onClick={() => run('all')}>
          {busy ? '生成中…' : '✨ 补全并改写'}
        </button>
        <button disabled={busy} onClick={() => run('rewrite')}>✍ 只优化文字</button>
        <button disabled={busy} onClick={() => run('meta')}>🏷 只补元信息</button>
        {busy && <button onClick={stop}>■ 停止</button>}
      </div>
      <div className="muted small">
        AI 只出建议、不直接改文件;你勾选确认后才写入,写错了可以撤销。AI 不会动状态与提出者。
      </div>
      {busy && (
        <div className="ai-progress">
          <span className="ai-spinner" />
          <span>{stage || '模型正在写…'}</span>
          <span className="ai-clock">已用 {elapsed.toFixed(1)}s</span>
          {streamText && (
            <pre ref={streamBoxRef} className="ai-stream">{streamText}<span className="ai-caret">▌</span></pre>
          )}
        </div>
      )}
      {err && (
        <div className="ai-error">
          <div>{err}</div>
          <div className="inline-form">
            <button onClick={() => run(lastScope)}>⟳ 重试</button>
            <span className="small">一直失败就检查后端能不能读到 ~/.codewhale 的配置(默认用 IDE 里那个模型),或显式设 BOARD_AI_BASE_URL / BOARD_AI_KEY</span>
          </div>
        </div>
      )}
      {preview && (
        <div className="ai-preview">
          {preview.suggestion.rationale && (
            <div className="ai-rationale">AI 说明: {preview.suggestion.rationale}</div>
          )}
          <table className="ai-diff">
            <tbody>
              {preview.fields.map((k) => (
                <tr key={k}>
                  <td className="ai-pick">
                    <input
                      type="checkbox"
                      checked={!!picked[k]}
                      onChange={(e) => setPicked((p) => ({ ...p, [k]: e.target.checked }))}
                    />
                  </td>
                  <td className="ai-field">{AI_FIELD_LABEL[k]}</td>
                  <td className="ai-old">{aiDisplay(k, issue[k])}</td>
                  <td className="ai-arrow">→</td>
                  <td className="ai-new">{aiDisplay(k, preview.suggestion[k])}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {!!(preview.suggestion.checklist || []).length && (
            <ul className="ai-checklist">
              {preview.suggestion.checklist.map((c, i) => <li key={i}>{c}</li>)}
            </ul>
          )}
          <div className="inline-form">
            <button className="primary" onClick={apply}>应用选中</button>
            <button onClick={() => setPreview(null)}>取消(不改)</button>
            <span className="muted small">
              模型 {preview.model}{preview.elapsed ? ` · 耗时 ${preview.elapsed}s` : ''}
            </span>
          </div>
        </div>
      )}
      {canUndo && !preview && (
        <div className="inline-form">
          <button onClick={undo}>↩ 撤销上一次 AI 补全</button>
        </div>
      )}
    </div>
  )
}

/* ---------------- 抽屉拖拽改大小 ----------------
   详情抽屉默认固定宽、通栏到顶到底:改长描述/调属性时想看宽一点(表格不折行),
   又不想占满整屏把后面的看板全挡住。给三条扶手:左边缘拉宽、下边缘拉高、
   左下角同时拉;尺寸记 localStorage,下次打开还是这么大;双击扶手复位。 */
const DRAWER_SIZE_KEY = 'board.drawerSize'
const DRAWER_MIN_W = 360
const DRAWER_MIN_H = 260

function readDrawerSize() {
  try {
    const raw = JSON.parse(localStorage.getItem(DRAWER_SIZE_KEY) || 'null')
    if (!raw) return {}
    const out = {}
    if (Number(raw.w) > 0) out.w = Math.max(DRAWER_MIN_W, Number(raw.w))
    if (Number(raw.h) > 0) out.h = Math.max(DRAWER_MIN_H, Number(raw.h))
    return out
  } catch {
    return {}
  }
}

// dir: 'w' 左边缘 / 's' 下边缘 / 'sw' 左下角。用 pointer 事件,鼠标触屏都能拖。
function useDrawerSize() {
  const [size, setSize] = useState(readDrawerSize)

  const startResize = (e, dir) => {
    e.preventDefault()
    e.stopPropagation()
    const box = e.currentTarget.closest('.drawer')?.getBoundingClientRect()
    const startW = box?.width ?? 0
    const startH = box?.height ?? 0
    const startX = e.clientX
    const startY = e.clientY
    document.body.classList.add('drawer-rz', `drawer-rz-${dir}`)

    const onMove = (ev) => {
      setSize((prev) => {
        const next = { ...prev }
        // 抽屉贴右、贴顶:往左拖变宽,往下拖变高
        if (dir.includes('w')) next.w = Math.max(DRAWER_MIN_W, Math.min(window.innerWidth - 8, startW - (ev.clientX - startX)))
        if (dir.includes('s')) next.h = Math.max(DRAWER_MIN_H, Math.min(window.innerHeight - 8, startH + (ev.clientY - startY)))
        return next
      })
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      document.body.classList.remove('drawer-rz', `drawer-rz-${dir}`)
      setSize((prev) => {
        try { localStorage.setItem(DRAWER_SIZE_KEY, JSON.stringify(prev)) } catch { /* 无痕模式: 本次会话内照样生效 */ }
        return prev
      })
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }

  const resetSize = () => {
    setSize({})
    try { localStorage.removeItem(DRAWER_SIZE_KEY) } catch { /* 同上 */ }
  }

  return [size, startResize, resetSize]
}

/* ---------------- 手写编号 → label 的建议条 ----------------
   卡里写 "Tab. 6" 是个坑: 一重排附录编号就漂,而读卡的人无从判断它指的是哪张表。
   所以打字时就把手写的编号认出来,建议换成 `Tab.~\ref{tab:special_kernels}` ——
   编号是编译产物派生的视图,label 才是真身。
   建议只是建议: 历史卡是记录,改错等于伪造历史。歧义的让人自己挑,未知的干脆不改。 */
function RefHints({ text, index, onApply, primary, externalTerms }) {
  const hits = useMemo(() => {
    if (!index || !index.byKindNum.size) return []
    return findMentions(text, externalTerms)
      .filter((m) => !m.external) // 别人的论文里的 Table 8 不是我们的表
      .map((m) => ({ m, r: resolveMention(m, index) }))
  }, [text, index, externalTerms])

  if (!hits.length) return null
  return (
    <div className="ref-hints">
      <div className="ref-hints-head">
        认出手写的编号 —— 换成 label 后重排也不会漂
        {primary && <span className="muted"> (编号取自 {primary} 最近一次编译)</span>}
      </div>
      {hits.map(({ m, r }) => (
        <div className="ref-hint" key={`${m.start}:${m.raw}`}>
          {r.state === 'ok' && (
            <>
              <code>{m.raw}</code> → <code>{r.label}</code>
              <button className="tool" title={`把这句换成 ${r.label} 的 \\ref 引用`}
                onClick={() => onApply(applyReplacement(text, m, r.label))}>用 label</button>
            </>
          )}
          {r.state === 'ambiguous' && (
            <>
              <code>{m.raw}</code> 在这份编译里指 {r.candidates.length} 个对象,你说是哪个:
              {r.candidates.map((l) => (
                <button key={l} className="tool" onClick={() => onApply(applyReplacement(text, m, l))}>{l}</button>
              ))}
            </>
          )}
          {r.state === 'unknown' && (
            <span className="muted">
              <code>{m.raw}</code> 在当前编译里没有对应 label(多半是已经删掉的对象),先不动
            </span>
          )}
        </div>
      ))}
    </div>
  )
}

function Drawer({ issueId, byId, refresh, onClose, onOpen, onShowRaw, onCopyRaw, notify, onToggle, onAiCommit, refIndex, refLabels, externalTerms }) {
  const issue = byId[issueId]
  // 点正文里的 label: 原地弹个气泡说"现在是几",不跳走、不弹 toast
  const [refPop, setRefPop] = useState(null)
  useEffect(() => {
    if (!refPop) return
    const close = () => setRefPop(null)
    window.addEventListener('scroll', close, true)
    window.addEventListener('resize', close)
    return () => {
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('resize', close)
    }
  }, [refPop])
  const [depInput, setDepInput] = useState('')
  const [subInput, setSubInput] = useState('')
  // mermaid: 正文渲染后把 .mermaid-pending 占位节点渲成 SVG;
  // pseudocode: 把 .pseudocode-pending(latex 算法伪代码)渲成 HTML。
  const descMdRef = useRef(null)
  useEffect(() => {
    if (descMdRef.current) {
      renderMermaids(descMdRef.current)
      renderPseudocode(descMdRef.current)
    }
  }, [issue?.body])
  const [shaInput, setShaInput] = useState('')
  const [msgInput, setMsgInput] = useState('')
  const [bodyDraft, setBodyDraft] = useState(null)
  const [titleDraft, setTitleDraft] = useState(null)
  const [size, startResize, resetSize] = useDrawerSize()
  const resized = !!(size.w || size.h)

  if (!issue) return null

  const act = (fn) => fn().then(refresh).catch((e) => alert(e.message))

  // 正文里的 label chip: 点一下原地弹"现在是几"。走事件委托 —— 正文是
  // dangerouslySetInnerHTML 灌进去的,chip 上挂不了 React 事件。
  const onDescClick = (e) => {
    const el = e.target.closest?.('[data-ref]')
    if (!el) { setRefPop(null); return }
    const label = el.getAttribute('data-ref')
    const r = el.getBoundingClientRect()
    setRefPop((prev) => (prev && prev.label === label ? null : {
      label,
      x: Math.max(8, Math.min(r.left, window.innerWidth - 300)),
      y: r.bottom + 6,
    }))
  }

  const saveTitle = () => {
    const v = (titleDraft || '').trim()
    if (!v || v === issue.title) { setTitleDraft(null); return }
    act(() => api.patchIssue(issue.id, { title: v })).then(() => setTitleDraft(null))
  }

  return (
    <>
      <div className="drawer-mask" onClick={onClose} />
      <div
        className={`drawer ${resized ? 'resized' : ''}`}
        style={{
          '--drawer-w': size.w ? `${size.w}px` : undefined,
          '--drawer-h': size.h ? `${size.h}px` : undefined,
        }}
      >
        {/* 拖拽扶手必须排在 mask 之后的 drawer 内部:抽屉 z-index 更高,伸出边界的 4px 也能接到事件 */}
        <div className="drawer-resizer left" title="左右拖动调整宽度(双击复位)" onPointerDown={(e) => startResize(e, 'w')} onDoubleClick={resetSize} />
        <div className="drawer-resizer bottom" title="上下拖动调整高度(双击复位)" onPointerDown={(e) => startResize(e, 's')} onDoubleClick={resetSize} />
        <div className="drawer-resizer corner" title="拖动调整宽高(双击复位)" onPointerDown={(e) => startResize(e, 'sw')} onDoubleClick={resetSize} />
        <div className="drawer-header">
          {titleDraft === null ? (
            <h2>
              <span className="idno">No.{issue.id}</span>
              {issue.title}
              <button
                className="tool"
                title="改标题(只改 frontmatter 里的 title;卡片的身份是 id,文件名不变)"
                onClick={() => setTitleDraft(issue.title)}
              >✎ 改标题</button>
            </h2>
          ) : (
            <div className="title-edit">
              <input
                autoFocus
                value={titleDraft}
                placeholder="一句话说清这个问题"
                onChange={(e) => setTitleDraft(e.target.value)}
                onCompositionStart={() => setComposing(true)}
                onCompositionEnd={() => setComposing(false)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !composing && titleDraft.trim()) saveTitle()
                  if (e.key === 'Escape') setTitleDraft(null)
                }}
              />
              <button className="primary" onClick={saveTitle}>保存</button>
              <button onClick={() => setTitleDraft(null)}>取消</button>
            </div>
          )}
          {resized && (
            <button className="tool" title="把抽屉恢复默认大小(590px 宽、通栏到顶到底);双击任一扶手同效" onClick={resetSize}>⇹ 复位尺寸</button>
          )}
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
            <select value={issue.status} onChange={(e) => {
              const v = e.target.value
              // 从拒绝/取消「复活」是人类的显式决定: 带 force_revive 越过后端的终态保护闸。
              // (后端默认拦住把 rejected/cancelled 自动改回别的状态,防新 agent 误用过时卡)
              const reviving = (issue.status === 'rejected' || issue.status === 'cancelled') && v !== issue.status
              act(() => api.patchIssue(issue.id, reviving ? { status: v, force_revive: true } : { status: v }))
              if (v === 'rejected') notify('已移入拒绝栏;建议在描述里记一句拒绝原因')
              else if (reviving) notify(`已复活为「${v}」;请确认拒绝原因不再成立`)
            }}>
              {['todo', 'doing', 'done', 'deferred', 'rejected'].map((s) => <option key={s}>{s}</option>)}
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
            <label>需求类型</label>
            <select
              value={kindOf(issue)}
              onChange={(e) => act(() => api.patchIssue(issue.id, { kind: e.target.value }))}
              title="论文需求/开发需求/知识文档;知识文档不是任务,不进看板列,在「知识文档」视图查看"
            >
              {Object.entries(NEED_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
            <span className={`origin-note ${isDev(issue) ? 'ai' : 'human'}`}>{NEED_HINT[kindOf(issue)]}</span>
          </div>
          <div className="field-row">
            <label>提出者</label>
            <select
              value={issue.origin || 'agent'}
              onChange={(e) => act(() => api.patchIssue(issue.id, { origin: e.target.value }))}
              title="一级: 人在前端亲手打字; 二级: 人看论文/开会/口述,由 agent 代建; AI 问题: agent 自己发现、人类尚未确认"
            >
              {Object.entries(ORIGIN_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
            <span className={`origin-note ${isHuman(issue) ? 'human' : 'ai'}`}>{ORIGIN_HINT[issue.origin || 'agent']}</span>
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
          <div className="field-row">
            <label>完成条件</label>
            <label className="check-line" title="默认要回链 commit。纯记录/决策卡没有东西可提交时,取消勾选后可以直接打钩完成,并在卡上留 requires_commit: false">
              <input
                type="checkbox"
                checked={issue.requires_commit !== false}
                disabled={issue.status === 'done' && (issue.commits || []).length === 0}
                onChange={(e) => act(() => e.target.checked
                  ? api.patchIssue(issue.id, { clear_requires_commit: true })
                  : api.patchIssue(issue.id, { requires_commit: false }))}
              />
              需要 commit 回链
            </label>
            <span className="muted">取消勾选 = 纯记录卡(只记录决策/沟通,没有代码改动)</span>
          </div>
          {issue.source && (
            <div className="muted">来源: {issue.source}</div>
          )}
          {/* 建卡人: 只有登录过才会写;游客建的卡没有这一行(后端对空值不落盘) */}
          {issue.creator && (
            <div className="muted">建卡人: <span className="creator-tag">{issue.creator}</span></div>
          )}
          {issue.parent && (
            <div className="muted">
              父任务: <a href="#" onClick={(e) => { e.preventDefault(); onOpen(issue.parent) }}>#{issue.parent} {byId[issue.parent]?.title}</a>
            </div>
          )}
          {issue.derived_from?.length > 0 && (
            <div className="muted">
              原话: {issue.derived_from.map((h) => (
                <a key={h} className="mono" href={`#/utterances/${h}`}
                   onClick={(e) => { e.preventDefault(); history.replaceState(null, '', `#/utterances/${h}`); setView('utterances') }}>
                  {h}
                </a>
              ))}
            </div>
          )}

          <h3>描述(markdown 正文)</h3>
          {bodyDraft === null ? (
            <>
              {issue.body
                ? <div className="desc-md" ref={descMdRef} onClick={onDescClick} dangerouslySetInnerHTML={{ __html: renderMd(issue.body) }} />
                : <div className="muted">(空)</div>}
              <div className="inline-form"><button onClick={() => setBodyDraft(issue.body)}>编辑描述</button></div>
            </>
          ) : (
            <>
              <textarea value={bodyDraft} onChange={(e) => setBodyDraft(e.target.value)} />
              <RefHints text={bodyDraft} index={refIndex} onApply={setBodyDraft} primary={refLabels?.primary} externalTerms={externalTerms} />
              <div className="inline-form">
                <button className="primary" onClick={() => act(() => api.patchIssue(issue.id, { body: bodyDraft })).then(() => setBodyDraft(null))}>保存(写回文件)</button>
                <button onClick={() => setBodyDraft(null)}>取消</button>
              </div>
            </>
          )}

          <h3>AI 补全 <span className="en-sub">Draft with AI</span></h3>
          <AiAssist issue={issue} act={act} notify={notify} />

          <h3>子任务 ({issue.children.length})</h3>
          <ul className="subtask-list">
            {issue.children.map((cid) => {
              const c = byId[cid]
              if (!c) return null
              return (
                <li key={cid}>
                  <input type="checkbox" checked={c.status === 'done'} onChange={() => onToggle(cid)} />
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
              onCompositionStart={() => setComposing(true)}
              onCompositionEnd={() => setComposing(false)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !composing && subInput.trim()) {
                  // 子任务随父卡的需求类型: 开发需求的子任务也该藏起来,别混进论文看板
                  act(() => api.createIssue({ title: subInput.trim(), parent: issue.id, mode: issue.mode, priority: issue.priority, kind: kindOf(issue) }))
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
          <div className="inline-form">
            <button onClick={() => onAiCommit(issue.id)}>🤖 让 AI 后台去 git commit 并回链</button>
            <span className="muted small">
              点完立刻返回,后台 codewhale agent 挑这张卡相关的文件提交(不碰无关文件、不 push);
              你继续干活。这里<b>不会</b>顺手把卡标完成 —— 完没完成你自己打钩。
            </span>
          </div>
        </div>
      </div>

      {/* label 的原地提示: 点正文里的 chip 弹出来,告诉人当前最新编译里它是几 */}
      {refPop && <RefPop pop={refPop} index={refIndex} primary={refLabels?.primary} onClose={() => setRefPop(null)} />}
    </>
  )
}

function RefPop({ pop, index, primary, onClose }) {
  const hit = numberFor(pop.label, index)
  return (
    <div className="ref-pop" style={{ left: pop.x, top: pop.y }} onClick={(e) => e.stopPropagation()}>
      <div className="ref-pop-head">
        <code>{pop.label}</code>
        <button className="tool" onClick={onClose} title="关掉">×</button>
      </div>
      {hit ? (
        <div className="ref-pop-num">
          当前{primary ? ` ${primary} ` : ''}编译里是 <b>{hit.word}. {hit.number}</b>
        </div>
      ) : (
        <div className="ref-pop-num warn">
          这个 label 不在当前编译产物里 —— 正文会渲染成 <code>??</code>
        </div>
      )}
      {hit?.aliasOf && <div className="muted small">别名,正主是 <code>{hit.aliasOf}</code></div>}
      {index?.generatedAt && (
        <div className="muted small">编译产物生成于 {new Date(index.generatedAt).toLocaleString('zh-CN', { hour12: false })}</div>
      )}
    </div>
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

const KIND_LABEL = {
  start: '开始', break: '休息', stop: '停表',
  progress: '进度', blocker: '卡点', done: '收尾', partial: '部分完成', assign: '派工',
}
const fmtLogTime = (iso) => {
  if (!iso) return ''
  return new Date(iso).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
}

function FocusPanel({ onOpen, notify, refresh, byId, onReject, pomoEpoch, hidden, onToggleDone, pickFrom }) {
  const [focus, setFocus] = useState(null)
  const [nextView, setNextView] = useState(null)
  const [left, setLeft] = useState(null)
  const [note, setNote] = useState('')
  const [minutes, setMinutes] = useState(25)
  const [pickerQ, setPickerQ] = useState('')
  const [pickerOpen, setPickerOpen] = useState(false)
  const [noiseKind, setNoiseKind] = useState(() => localStorage.getItem('board-noise') || '')
  const firedRef = useRef(false)

  // 白噪声: 选择即生效,偏好记 localStorage;仅在番茄钟视图可见时播放
  useEffect(() => {
    localStorage.setItem('board-noise', noiseKind)
    if (!hidden && noiseKind) startNoise(noiseKind, 0.12)
    else stopNoise()
    return () => stopNoise()
  }, [noiseKind, hidden])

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

  // 卡片上的番茄钟按钮启动后,重新拉取(持久化在后端,刷新页面也会自动恢复)
  useEffect(() => {
    if (pomoEpoch > 0) pull()
  }, [pomoEpoch, pull])

  // 任务选择器: 从待办/进行中卡里搜索,点击即绑定并开始番茄钟。
  // pickFrom = 当前可见的那批(默认不含开发需求),所以开发卡不会混进论文聚焦。
  const pickerResults = useMemo(() => {
    const q = pickerQ.trim().toLowerCase()
    return (pickFrom || Object.values(byId))
      .filter((c) => ['todo', 'doing'].includes(c.status))
      .filter((c) => !q || `#${c.id} ${c.title}`.toLowerCase().includes(q))
      .sort((a, b) => originRank(a) - originRank(b) || a.priority.localeCompare(b.priority) || a.id - b.id)
      .slice(0, 12)
  }, [byId, pickerQ])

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
    <div className={`focus-panel ${hidden ? 'hidden' : 'page'} ${phase} ${overdue ? 'overdue' : ''}`}>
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
          ) : <span className="muted">未指定(从下方选一张)</span>}
        </div>

        <div className="focus-picker">
          <input
            placeholder="搜索并选择番茄钟任务(#id 或标题)…"
            value={pickerQ}
            onChange={(e) => { setPickerQ(e.target.value); setPickerOpen(true) }}
            onFocus={() => setPickerOpen(true)}
            onBlur={() => setTimeout(() => setPickerOpen(false), 150)}
          />
          {pickerOpen && (
            <div className="picker-list">
              {pickerResults.length === 0 && <div className="picker-empty">无匹配的待办/进行中卡</div>}
              {pickerResults.map((c) => (
                <button
                  key={c.id}
                  className={`picker-item ${card?.id === c.id ? 'on' : ''} ${isHuman(c) ? 'human' : ''}`}
                  onMouseDown={() => {
                    act(api.focusStart({ issue_id: c.id, minutes }))
                    setPickerOpen(false); setPickerQ('')
                  }}
                >
                  <span className="q-id">{isHuman(c) ? '★ ' : ''}#{c.id}</span>
                  <span className="q-title">{c.title}</span>
                  <span className="q-pr">{c.priority}</span>
                </button>
              ))}
            </div>
          )}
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
          <span className="focus-noise">
            <span className="focus-label">白噪</span>
            <select value={noiseKind} onChange={(e) => setNoiseKind(e.target.value)}>
              <option value="">关</option>
              <option value="white">白噪声</option>
              <option value="pink">粉噪声</option>
              <option value="brown">布朗噪声</option>
            </select>
          </span>
        </div>

        {card && (
          <div className="focus-card-ops">
            <span className="focus-label">本卡操作</span>
            {card.status !== 'done' && (
              <button onClick={() => { onToggleDone(card.id); setTimeout(pull, 500) }}>✓ 完成</button>
            )}
            {!['done', 'rejected'].includes(card.status) && (
              <button onClick={() => onReject(card.id)}>✕ 拒绝</button>
            )}
            {!['done', 'rejected'].includes(card.status) && (
              <button onClick={() => {
                const text = note.trim() || '本格推进,尚未收尾'
                act(api.focusNote(text, 'partial'))
                setNote('')
                notify(`#${card.id} 已记部分完成`)
              }}>◐ 部分完成</button>
            )}
            {card.status !== 'todo' && (
              <button onClick={() => api.patchIssue(card.id, { status: 'todo' })
                .then(() => { pull(); refresh(); notify(`#${card.id} 退回待办`) })
                .catch((e) => notify(e.message))}>
                ↺ 退回待办
              </button>
            )}
          </div>
        )}

        <div className="focus-note">
          <input
            placeholder="一句话说进度/卡点/补充信息(回车提交,会写进卡片正文)"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={() => setComposing(false)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !composing && note.trim()) {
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
        <Fold id="pomo-queue" title="下一格队列" en="Up Next" summary={`${(nextView?.items || []).length} 张可开工`} narrowCollapse={false}>
          <div className="focus-queue">
            {(nextView?.items || []).map((q) => (
              <button
                key={q.id}
                className={`queue-item ${card?.id === q.id ? 'on' : ''} ${isHuman(q) ? 'human' : ''}`}
                title="无未完成依赖，可设为聚焦卡"
                onClick={() => act(api.focusStart({ issue_id: q.id, minutes }))}
              >
                <span className="q-id">{isHuman(q) ? '★ ' : ''}#{q.id}</span>
                <span className="q-title">{q.title}</span>
                <span className="q-pr">{q.priority}</span>
              </button>
            ))}
          </div>
        </Fold>

        <div className="focus-history">
          <Fold id="pomo-log" title="番茄记录" en="Log" summary={`${focus.log?.length || 0} 条`} narrowCollapse={false}>
            <div className="focus-history-list">
              {(focus.log || []).slice(-8).reverse().map((e, i) => (
                <div key={i} className={`hist-item kind-${e.kind}`}>
                  <span className="hist-time">{fmtLogTime(e.at)}</span>
                  <span className="hist-kind">{KIND_LABEL[e.kind] || e.kind}</span>
                  {e.issue_id ? (
                    byId[e.issue_id]
                      ? <a className="hist-card" href="#" onClick={(ev) => { ev.preventDefault(); onOpen(e.issue_id) }}>#{e.issue_id}</a>
                      : <span className="hist-card">#{e.issue_id}</span>
                  ) : null}
                  <span className="hist-text">{e.text}</span>
                </div>
              ))}
            </div>
          </Fold>
        </div>
      </div>
    </div>
  )
}

// 本地时区日期键(YYYY-MM-DD)
const localDateKey = (d) => {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${dd}`
}

// 今日视图的一行(提到模块级: 若写在 TodayView 内部,每次刷新都会重建组件类型,
// 导致 Fold 的折叠状态被重置)
function TodayRow({ issue, onOpen, onToggle, onReject, onPomo }) {
  const now = new Date()
  const dl = (i) => {
    if (i.due_at) { const d = new Date(i.due_at); return Number.isNaN(d.getTime()) ? null : d }
    if (i.due) { const d = new Date(`${i.due}T23:59:59`); return Number.isNaN(d.getTime()) ? null : d }
    return null
  }
  return (
    <div className={`today-row ${isHuman(issue) ? 'human-row' : ''}`}>
      <input
        type="checkbox"
        checked={issue.status === 'done'}
        onClick={(e) => e.stopPropagation()}
        onChange={() => onToggle(issue.id)}
      />
      <a className="grow today-link" href="#" onClick={(e) => { e.preventDefault(); onOpen(issue.id) }}>
        <span className="q-id">#{issue.id}</span> {issue.title}
      </a>
      {isHuman(issue) && (
        <Badge cls={`origin-${issue.origin}`} title={ORIGIN_HINT[issue.origin]}>
          {ORIGIN_SHORT[issue.origin]}
        </Badge>
      )}
      <Badge cls={issue.priority.toLowerCase()}>{issue.priority}</Badge>
      {issue.milestone && <Badge cls="section-badge">{issue.milestone}</Badge>}
      {issue.due_at || issue.due
        ? <span className={`today-due ${dl(issue) < now ? 'over' : ''}`}>截止 {formatDeadline(issue)}</span>
        : null}
      {!['done', 'rejected'].includes(issue.status) && (
        <>
          <button className="tool" title="开始番茄钟" onClick={(e) => { e.stopPropagation(); onPomo(issue.id) }}>▶</button>
          <button className="tool" title="拒绝" onClick={(e) => { e.stopPropagation(); onReject(issue.id) }}>✕</button>
        </>
      )}
    </div>
  )
}

// 今日视图的一段: 可折叠,收起后只留标题行(手机端能一口气看到全部六段)
function TodaySection({ id, title, items, empty, onOpen, onToggle, onReject, onPomo }) {
  return (
    <section className="today-section">
      <Fold id={`today-${id}`} title={title} summary={`${items.length} 项`} narrowCollapse={false}>
        {items.length === 0
          ? <div className="today-empty">{empty}</div>
          : items.map((i) => (
            <TodayRow key={i.id} issue={i} onOpen={onOpen} onToggle={onToggle} onReject={onReject} onPomo={onPomo} />
          ))}
      </Fold>
    </section>
  )
}

// 「今日」视图: 逾期 / 今天到期 / 进行中 / 今日番茄 / P0 待办
function TodayView({ issues, byId, onOpen, onToggle, onReject, onPomo }) {
  const [focus, setFocus] = useState(null)
  useEffect(() => {
    const pull = () => api.focus().then(setFocus).catch(() => {})
    pull()
    const t = setInterval(pull, 30000)
    return () => clearInterval(t)
  }, [])

  const now = new Date()
  const today = localDateKey(now)
  const deadlineOf = (i) => {
    if (i.due_at) { const d = new Date(i.due_at); return Number.isNaN(d.getTime()) ? null : d }
    if (i.due) { const d = new Date(`${i.due}T23:59:59`); return Number.isNaN(d.getTime()) ? null : d }
    return null
  }
  const open = issues.filter((i) => ['todo', 'doing'].includes(i.status))
  const withDl = open.map((i) => ({ i, d: deadlineOf(i) }))
  const overdue = withDl.filter((x) => x.d && x.d < now).sort((a, b) => a.d - b.d || a.i.id - b.i.id).map((x) => x.i)
  const dueToday = withDl.filter((x) => x.d && localDateKey(x.d) === today).sort((a, b) => a.d - b.d || a.i.id - b.i.id).map((x) => x.i)
  const doing = issues.filter((i) => i.status === 'doing').sort((a, b) => a.id - b.id)
  const pomoIds = new Set((focus?.log || [])
    .filter((e) => e.kind === 'start' && e.issue_id && localDateKey(new Date(e.at)) === today)
    .map((e) => e.issue_id))
  const pomoCards = [...pomoIds].map((id) => byId[id]).filter(Boolean).sort((a, b) => a.id - b.id)
  const p0 = issues.filter((i) => i.status === 'todo' && i.priority === 'P0').sort((a, b) => a.id - b.id)
  // 人类提出的问题置顶(一级 > 二级): 这些人确认过问题存在,比 AI 问题更重要
  const humanOpen = open
    .filter(isHuman)
    .sort((a, b) => originRank(a) - originRank(b) || a.priority.localeCompare(b.priority) || a.id - b.id)

  return (
    <div className="today-view">
      <TodaySection id="human" title="★ 人类问题(未完成,一级优先)" items={humanOpen} empty="没有人类提出的未完成任务"
        onOpen={onOpen} onToggle={onToggle} onReject={onReject} onPomo={onPomo} />
      <TodaySection id="overdue" title="已逾期" items={overdue} empty="没有逾期的卡,很好"
        onOpen={onOpen} onToggle={onToggle} onReject={onReject} onPomo={onPomo} />
      <TodaySection id="duetoday" title="今天到期" items={dueToday} empty="今天没有到期项"
        onOpen={onOpen} onToggle={onToggle} onReject={onReject} onPomo={onPomo} />
      <TodaySection id="doing" title="进行中" items={doing} empty="没有进行中的卡"
        onOpen={onOpen} onToggle={onToggle} onReject={onReject} onPomo={onPomo} />
      <TodaySection id="pomo" title="今日番茄" items={pomoCards} empty="今天还没开番茄钟"
        onOpen={onOpen} onToggle={onToggle} onReject={onReject} onPomo={onPomo} />
      <TodaySection id="p0" title="P0 待办" items={p0} empty="没有 P0 待办"
        onOpen={onOpen} onToggle={onToggle} onReject={onReject} onPomo={onPomo} />
    </div>
  )
}

// 知识文档视图: kind=doc 的算法定义/方法论文档,不是任务,不进看板列。
// done/doing 正常展示(不加删除线 —— 文档"完成"代表定稿有效,不是任务消失);
// rejected = 已被新版本替代的过时文档,单独归档弱化展示。点击走既有抽屉看全文。
function DocRow({ issue, onOpen }) {
  return (
    <div className={`kb-row ${issue.status === 'rejected' ? 'kb-row-stale' : ''}`} onClick={() => onOpen(issue.id)}>
      <span className="q-id">#{issue.id}</span>
      <span className="kb-title">{issue.title}</span>
      <span className="kb-meta">
        {issue.section && <Badge cls="section-badge">§{SECTION_LABEL[issue.section] || issue.section}</Badge>}
        <Badge cls={issue.priority.toLowerCase()}>{issue.priority}</Badge>
        {issue.status === 'doing' && <Badge cls="kb-st-drafting" title="仍在编写中">编写中</Badge>}
        {issue.status === 'done' && <Badge cls="kb-st-valid" title="内容定稿,当前有效">有效</Badge>}
        {issue.status === 'rejected' && <Badge cls="kb-st-stale" title="已被新版本替代,仅留档">已作废</Badge>}
      </span>
    </div>
  )
}

function KbSection({ id, title, hint, items, empty, onOpen }) {
  return (
    <section className="today-section">
      <Fold id={`kb-${id}`} title={title} summary={hint ? `${items.length} 篇 · ${hint}` : `${items.length} 篇`} narrowCollapse={false}>
        {items.length === 0
          ? <div className="today-empty">{empty}</div>
          : items.map((i) => <DocRow key={i.id} issue={i} onOpen={onOpen} />)}
      </Fold>
    </section>
  )
}

function KnowledgeView({ issues, onOpen }) {
  const docs = useMemo(() => issues.filter(isDoc).sort((a, b) => a.id - b.id), [issues])
  const doing = docs.filter((i) => i.status === 'todo' || i.status === 'doing')
  const done = docs.filter((i) => i.status === 'done')
  const stale = docs.filter((i) => i.status === 'rejected')
  return (
    <div className="knowledge-view">
      <div className="kb-summary">
        共 {docs.length} 篇知识文档 · 有效 {doing.length + done.length} 篇 · 已作废 {stale.length} 篇
        <span className="muted"> · 点卡片可查看全文(含算法伪代码与流程图)</span>
      </div>
      <KbSection id="active" title="进行中" items={doing} empty="没有进行中的文档" onOpen={onOpen} />
      <KbSection id="done" title="已定稿" items={done} empty="暂无定稿文档" onOpen={onOpen} />
      <KbSection id="stale" title="已作废" items={stale} empty="没有过时文档" onOpen={onOpen} />
    </div>
  )
}

/* ---------------- 身份: 不鉴权,只记名字 ----------------

/* ---------------- 身份: 不鉴权,只记名字 ----------------
   默认游客;右上角点一下填个名字,存进 cookie(1 年),下次打开还是你。
   目前它的唯一作用就是"界面上知道现在是谁",不参与任何后端判断 ——
   将来要拿它做什么(记 operator / 隔离番茄钟 / 认领卡片)见看板上的 dev 卡。 */
function UserChip({ user, onPick }) {
  return (
    <button
      className={`user-chip ${user ? 'on' : ''}`}
      title={user ? `当前身份: ${user}。点这里改名或退出` : `当前是${GUEST}。点这里填自己的名字(不设密码)`}
      onClick={onPick}
    >
      <span className="user-avatar">{user ? user.slice(0, 1) : '游'}</span>
      <span className="user-name">{user || GUEST}</span>
    </button>
  )
}

function LoginModal({ user, onClose, onSave, onLogout }) {
  const [name, setName] = useState(user || '')
  const [composing, setComposing] = useState(false)
  const clean = normalizeUser(name)
  const commit = () => { if (clean) onSave(clean) }
  return (
    <>
      <div className="sheet-mask" onClick={onClose} />
      <div className="reject-dialog">
        <div className="sheet-header">
          <div>
            <h2>你是谁 <span className="en-sub">Identity</span></h2>
            <div className="muted mono">只记名字,不设密码</div>
          </div>
          <span className="sheet-stamp">{user ? '切换身份' : '游客'}</span>
        </div>
        <p className="reject-hint">
          填一个能认出你的名字(姓名拼音 / 昵称都行)。它会存在这台浏览器的 cookie 里,
          下次打开不用再填。<b>目前它只显示在右上角</b>,不影响任何后端判断 ——
          将来要拿它做什么是另一回事,先记下来。
        </p>
        <input
          autoFocus
          value={name}
          maxLength={USER_MAX}
          placeholder="例如: canming"
          onChange={(e) => setName(e.target.value)}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={() => setComposing(false)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !composing) commit()
            if (e.key === 'Escape') onClose()
          }}
        />
        <div className="sheet-actions">
          <button className="primary" disabled={!clean} onClick={commit}>以这个身份继续</button>
          {user && <button onClick={onLogout}>退出(回到{GUEST})</button>}
          <button onClick={onClose}>取消</button>
        </div>
      </div>
    </>
  )
}

/* ---------------- 文档视图 ----------------
   看板不只是给人点的: agent 也要靠 API 读写卡片。以前这套口径只写在
   revision_plan/BOARD_PROTOCOL.md 和 .claude/skills 里,人想看只能在仓库里翻。
   这一页把它搬到界面上: 基址 / 接口速查(每行都能复制 curl) / 字段取值 /
   agent 的 skill 包下载。改后端路由(backend-rs/src/main.rs)请同步 API_DOCS。 */
const API_DOCS = [
  {
    title: '卡片 · 读',
    items: [
      { m: 'GET', p: '/api/issues', d: '列卡片。可筛 ?status=todo&kind=paper&priority=P0&origin=human_l2&section=intro&group=90_inbox&q=关键词&commit_pending=1' },
      { m: 'GET', p: '/api/issues/{id}', d: '单张卡(含 children / depends_on / commits)' },
      { m: 'GET', p: '/api/issues/{id}/raw', d: '卡的原始 markdown(frontmatter + 正文)。改卡前先看这个' },
      { m: 'GET', p: '/api/next', d: '下一张该做的: 按截止排序,并排除依赖未完成的' },
      { m: 'GET', p: '/api/stats', d: '看板概览: 按状态/批次/里程碑/优先级计数' },
      { m: 'GET', p: '/api/groups', d: '所有批次目录名' },
    ],
  },
  {
    title: '检索 · 找旧卡/定案',
    items: [
      { m: 'GET', p: '/api/search?q=学习率审计&k=20', d: '混合检索(BM25 词法 + bge-m3 向量, RRF 融合)。可加 mode=auto|bm25|semantic|hybrid, 过滤 status/kind/group/priority/section/milestone/origin(逗号分隔)。返回 hit 的 snippet + highlights, 以及 bm25_rank / semantic_rank。' },
      { m: 'GET', p: '/api/search/status', d: '索引状态: 卡片数、词元数、向量覆盖率、embedding 端点/模型、state(ready/building/partial/unavailable)、builds/build_waits(重建次数与合并掉的并发重建)' },
      { m: 'GET', p: '/api/issues/524/similar?k=8', d: '相关卡(查「同一件事以前怎么定的」): 用这张卡自己的向量/正文去检索, 排除自己' },
    ],
  },
  {
    title: '卡片 · 写',
    items: [
      { m: 'POST', p: '/api/issues', d: '建卡。kind 不写=论文需求;dev(看板自身/工具链)默认不在看板上显示', body: { title: '一句话问题', origin: 'human_l2', group: '90_inbox' } },
      { m: 'PATCH', p: '/api/issues/{id}', d: '改字段。清空用 clear_verdict / clear_due / clear_due_at / clear_parent / clear_section / clear_milestone', body: { status: 'doing' } },
      { m: 'DELETE', p: '/api/issues/{id}', d: '归档(不是删除: 文件移到 cards/_archive/)' },
      { m: 'POST', p: '/api/issues/{id}/toggle', d: '打钩/退回。缺 commit 会被拦下: ?allow_no_commit=1(纯记录卡)或 ?defer_commit=1(记账,稍后补)' },
      { m: 'POST', p: '/api/issues/{id}/dependencies', d: '加依赖(这张得先做完)', body: { depends_on_id: 42 } },
      { m: 'DELETE', p: '/api/issues/{id}/dependencies/{dep}', d: '移除依赖' },
      { m: 'POST', p: '/api/issues/{id}/commits', d: '回链 commit', body: { sha: '$(git rev-parse HEAD)', message: 'feat: ...' } },
      { m: 'DELETE', p: '/api/issues/{id}/commits/{sha}', d: '取消回链' },
    ],
  },
  {
    title: '群聊 · Agent Channels',
    items: [
      { m: 'GET', p: '/api/chat/identities', d: '列身份（handle/display/kind/signature/lease/prompt_sha）' },
      { m: 'POST', p: '/api/chat/identities', d: '建身份。kind 只能是 agent|human；重名 409。人类身份不需要租约', body: { handle: 'ye', display: '叶璨铭', kind: 'human', signature_md: '项目所有者' } },
      { m: 'GET', p: '/api/chat/channels', d: '列频道；members[].last_read_seq 就是你的未读边界' },
      { m: 'POST', p: '/api/chat/channels', d: '建频道。group 必须给 topic；dm 恰好两名成员', body: { kind: 'group', slug: 'rq1-writing', topic: 'RQ1 一节怎么写' } },
      { m: 'GET', p: '/api/chat/channels/{slug}/messages', d: '按频道内 seq 增量读，?after=<seq>&limit=200' },
      { m: 'POST', p: '/api/chat/channels/{slug}/messages', d: '发言。group 发言即入群；卡片引用必须带 rev；被租约挡住 409', body: { from: 'ye', kind: 'say', body_md: '这条结论我落成卡了', refs: [{ type: 'card', id: '98', rev: 1 }] } },
      { m: 'GET', p: '/api/chat/inbox', d: '跨频道收件箱，?identity=&cursor=。next_cursor 不透明，原样回传，按消息 id 去重' },
      { m: 'POST', p: '/api/chat/inbox/ack', d: '记读到哪（只用于未读展示）', body: { identity: 'ye', channel: 'lobby', seq: 17 } },
      { m: 'POST', p: '/api/chat/identities/{handle}/claim', d: '领席位 → {lease_id,fencing,expires_at}；之后写入必须带 fencing', body: { runtime_id: 'host:pid', ttl_s: 600 } },
      { m: 'POST', p: '/api/chat/identities/{handle}/heartbeat', d: '续租；过期 409' },
      { m: 'POST', p: '/api/chat/identities/{handle}/release', d: '交还；fencing 不回退，旧 lease 永久失效' },
      { m: 'GET', p: '/api/chat/identities/{handle}/brief', d: '接管前看：签名、各频道未读、最后一条、租约是否有效' },
    ],
  },
  {
    title: '审稿 · 原始与回复',
    items: [
      { m: 'GET', p: '/api/review/workspace', d: '所有审稿讨论卡: card_id / revision / review / review_messages。写回复前必须先取这里的 revision。' },
      { m: 'GET', p: '/api/review/meta', d: '审稿原文快照与主题索引；未挂载时 404，可用 REVIEW_META_FILE 指定' },
      { m: 'POST', p: '/api/review/comments', d: '追加回复到已有审稿卡；省略 card_id 则新建卡片。message.id 建议自带 UUID，重试幂等', body: { card_id: 491, revision: '<workspace 里的 revision>', message: { id: '<client-uuid>', role: 'ai', text: '回应草稿…', state: 'draft', submitted: false } } },
      { m: 'PATCH', p: '/api/review/comments/{id}', d: '编辑消息正文/定稿/粘贴状态与 title/readers/signatures；必须带 card_id + revision，过期返回 409', body: { card_id: 491, revision: '<latest>', patch: { state: 'final', text: '…' } } },
      { m: 'PATCH', p: '/api/review/cards/{id}', d: '改回复卡组织字段 title/covers/order/scope/plan_id/kind；原始批注字段不可改', body: { revision: '<latest>', patch: { title: 'Response to 8WWr', covers: ['8WWr|critical_weaknesses|1'] } } },
      { m: 'POST', p: '/api/review/translate', d: 'Board AI 翻译，原文 SHA-256 缓存；默认不重译，force=true 才覆盖', body: { text: 'English review text', force: false } },
    ],
  },
  {
    title: 'AI',
    items: [
      { m: 'POST', p: '/api/issues/{id}/ai/enrich', d: 'AI 补全建议(只返回建议,不写文件)', body: { scope: 'all', hint: '' } },
      { m: 'POST', p: '/api/issues/{id}/ai/enrich/stream', d: '同上但 SSE 流式: event 为 stage / delta / done / error' },
      { m: 'POST', p: '/api/issues/{id}/ai-commit', d: '派后台 agent 去 commit + 回链,202 立刻返回;GET 同一路径查进度', body: { hint: '只提交 31_motivation.tex', also_finish: true } },
      { m: 'GET', p: '/api/ai-commit', d: '后台 agent 任务列表(?only_running=1)' },
      { m: 'POST', p: '/api/ai-commit/batch', d: '批量派活', body: { hint: '', also_finish: false, limit: 10 } },
    ],
  },
  {
    title: '时间线 / 番茄钟',
    items: [
      { m: 'GET', p: '/api/timelines', d: '大会时间线(决定看板顶部倒计时)' },
      { m: 'POST', p: '/api/timelines', d: '建时间线' },
      { m: 'PATCH', p: '/api/timelines/{id}', d: '改时间线' },
      { m: 'DELETE', p: '/api/timelines/{id}', d: '删时间线' },
      { m: 'GET', p: '/api/focus', d: '当前番茄钟状态' },
      { m: 'POST', p: '/api/focus/start', d: '开始(可带 issue_id 绑定卡片)' },
      { m: 'POST', p: '/api/focus/break', d: '休息', body: { minutes: 5 } },
      { m: 'POST', p: '/api/focus/stop', d: '停表' },
      { m: 'POST', p: '/api/focus/note', d: '记一笔', body: { text: '进展…', kind: 'progress' } },
    ],
  },
]

// curl 得直连后端 8787: 前端 5188 是 dev server,/api 是它转过去的,别的机器访问不到
const curlOf = (base, it) => {
  const path = it.p.replace('{id}', '123').replace('{dep}', '42').replace('{sha}', '$(git rev-parse HEAD)')
  let c = `curl -s${it.m === 'GET' ? '' : ` -X ${it.m}`} ${base}${path}`
  if (it.body) c += ` \\\n  -H 'Content-Type: application/json' \\\n  -d '${JSON.stringify(it.body)}'`
  return c
}

const DOCS_MD = (base) => [
  `# 雕龙看板 API(${base})`,
  '',
  '卡片即 revision_plan/cards/**.md;下面每条都能直接跑。',
  '',
  ...API_DOCS.flatMap((g) => [`## ${g.title}`, '', ...g.items.map((it) => `- \`${it.m} ${it.p}\` — ${it.d}`), '']),
  `# 复制 curl 示例请在看板「文档」页点每行右侧的 ⧉`,
].join('\n')

function AiConfigPanel({ notify }) {
  const [cfg, setCfg] = useState(null)
  const [baseUrl, setBaseUrl] = useState('')
  const [model, setModel] = useState('')
  const [key, setKey] = useState('')
  const [saving, setSaving] = useState(false)
  const load = useCallback(() => {
    api.aiConfig()
      .then((c) => {
        setCfg(c)
        setBaseUrl(c.base_url || '')
        setModel(c.model || '')
        setKey('') // key 永不回填明文,留空表示不改
      })
      .catch(() => setCfg({ error: true }))
  }, [])
  useEffect(() => { load() }, [load])

  const save = () => {
    setSaving(true)
    // key 留空 = 不改动已有 key(后端保留旧值)
    const body = { base_url: baseUrl.trim(), model: model.trim() }
    if (key.trim()) body.key = key.trim()
    api.saveAiConfig(body)
      .then((c) => { setCfg(c); setKey(''); notify('AI 配置已保存') })
      .catch((e) => notify(`保存失败: ${e.message}`))
      .finally(() => setSaving(false))
  }

  return (
    <Fold id="docs-aiconfig" title="AI 模型配置" en="AI Config" summary="配置 AI 补全/改写用的模型端点与 key">
      <div className="ai-config">
        <p className="docs-desc">
          看板的 AI 补全/改写(卡片抽屉里的「AI 补全」)调用一个 OpenAI 兼容的 <code>/v1/chat/completions</code> 端点。
          这里配的会写进 <code>revision_plan/.board_ai_config.json</code>(不进 git)。
          优先级: <code>BOARD_AI_*</code> 环境变量 &gt; 这里配的 &gt; <code>~/.codewhale</code> &gt; <code>ANTHROPIC_*</code>。
        </p>
        {cfg && !cfg.error && (
          <div className="docs-line">
            <span className="docs-k">当前生效</span>
            <code>{cfg.base_url || '(未配置)'}</code>
            <span className="muted">model: {cfg.model}</span>
            <span className="muted">{cfg.key_set ? `key: ${cfg.key_masked}` : 'key: 未设置'}</span>
            {!cfg.from_file && cfg.key_set && <span className="muted">(来自环境变量/codewhale 兜底)</span>}
          </div>
        )}
        <div className="ai-config-form">
          <label>
            <span>Base URL</span>
            <input
              placeholder="例如 https://api.openai.com/v1 或 https://oneapi.xxx/v1"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
            />
          </label>
          <label>
            <span>模型名</span>
            <input
              placeholder="例如 gpt-4o / DeepSeek-V4-Flash-0731"
              value={model}
              onChange={(e) => setModel(e.target.value)}
            />
          </label>
          <label>
            <span>API Key</span>
            <input
              type="password"
              placeholder={cfg?.key_set ? '留空=保留现有 key;要换填新值' : 'sk-...'}
              value={key}
              onChange={(e) => setKey(e.target.value)}
            />
          </label>
          <div className="sheet-actions">
            <button className="primary" onClick={save} disabled={saving}>
              {saving ? '保存中…' : '保存配置'}
            </button>
            <button onClick={load} disabled={saving}>重新加载</button>
          </div>
        </div>
      </div>
    </Fold>
  )
}

function DocsView({ notify }) {
  const host = window.location.hostname || '127.0.0.1'
  const base = `http://${host}:8787`
  const copy = (text, what) => copyText(text).then((ok) => notify(ok ? `已复制${what}` : '复制失败'))
  const download = (blob, name) => {
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = name
    a.click()
    URL.revokeObjectURL(a.href)
  }
  const downloadSkill = () => {
    download(
      makeZip([
        { name: 'revision-board-cards/SKILL.md', text: SKILL_MD },
        { name: 'revision-board-cards/board_card.py', text: BOARD_CARD_PY },
      ]),
      'revision-board-cards.zip',
    )
    notify('已下载 skill 包(解压后放进 .claude/skills/ 或 ~/.claude/skills/ 即可)')
  }
  const downloadFile = (text, name) => {
    download(new Blob([text], { type: 'text/plain;charset=utf-8' }), name)
    notify(`已下载 ${name}`)
  }

  // /docs 是 FastAPI 自带的 Swagger UI,只有 Python 后端才有;当前默认跑的 Rust 后端
  // 没实现 /docs 和 /openapi.json(实测 404)。所以先探一下,别给人一个开过去就是
  // 404 的按钮 —— 探不到就把话说明白,并给出切回 Python 后端的命令。
  const [swagger, setSwagger] = useState(null)
  useEffect(() => {
    let alive = true
    // 探的是「当前这个后端」,不要写死 8787 —— 局域网/反代/映射端口时会打到别的服务。
    fetch('/openapi.json')
      .then((r) => { if (alive) setSwagger(r.ok) })
      .catch(() => { if (alive) setSwagger(false) })
    return () => { alive = false }
  }, [base])

  return (
    <div className="docs">
      <Fold id="docs-base" title="连上后端" en="Connect" summary="基址 / 交互文档 / 启停">
        <div className="docs-hero">
          <div className="docs-line">
            <span className="docs-k">后端基址</span>
            <code>{base}</code>
            <button className="tool" onClick={() => copy(base, '后端基址')}>⧉</button>
          </div>
          <div className="docs-line">
            <span className="docs-k">交互文档</span>
            {swagger === null && <span className="muted">探测 {base}/docs …</span>}
            {swagger === true && (
              <>
                <code>{base}/docs</code>
                <button className="tool" onClick={() => window.open(`${base}/docs`, '_blank', 'noopener')}>↗ 打开 Swagger</button>
                <code>{base}/openapi.json</code>
              </>
            )}
            {swagger === false && (
              <span className="docs-desc">
                当前后端没有 Swagger(Rust 后端未实现 <code>/docs</code> 和 <code>/openapi.json</code>,
                实测 404;带 Swagger 的那套 Python/FastAPI 实现已于 2026-09-26 归档,不再维护)。
                本页这份速查就是等价物。
              </span>
            )}
          </div>
          <div className="docs-line">
            <span className="docs-k">启停</span>
            <code>./board.sh up-api</code>
            <button className="tool" onClick={() => copy('./board.sh up-api', '启停命令')}>⧉</button>
          </div>
          <div className="docs-note">
            前端(5188)只是给人看的界面,它把 <code>/api</code> 转给后端 8787。
            <b>agent 直接调 8787</b>,不要绕前端 —— 前端是 dev server,局域网里能开,但传不了大 body、也没有 SSE 之外的保证。
          </div>
        </div>
      </Fold>

      <Fold id="docs-comms" title="群聊怎么用" en="Comms" narrowCollapse={false} summary="三步开始 / kind / 芯片为什么变黄 / 409">
        <div className="docs-note">
          顶部导航的「群聊」页(<a href="#/comms">打开 →</a>)把多个 agent 和一个人放进同一条时间线。
          <b>聊天不 binding，决定要落卡</b>：群里的「那就用 acmart」不算数，得有人写成卡。
        </div>
        <div className="docs-group">
          <div className="docs-line"><span className="docs-k">人</span><span className="docs-desc">
            左栏「以谁的身份看」→ 没有你就点 <code>＋ 新建人类身份</code>（handle + 显示名，人类身份不需要租约）；
            在 <code>lobby</code> 或某个群底部输入，<code>Cmd/Ctrl+Enter</code> 发送；
            <code>＋ 新群</code> 必须填话题，<code>＋ 私信</code> 选一个对象即可。
          </span></div>
          <div className="docs-line"><span className="docs-k">agent</span><span className="docs-desc">
            <code>scripts/chat.py login</code> → <code>claim</code>（长任务领租约）→ <code>send</code> /
            <code>dm</code> → <code>inbox</code>（游标自动存，别自己数 seq）。
            外部 harness 也可以直接调本页下面的群聊端点。
          </span></div>
          <div className="docs-line"><span className="docs-k">kind</span><span className="docs-desc">
            <code>say</code> 普通发言；<code>ask</code> 要人回答；<code>report</code> 阶段汇报（做了什么、证据在哪）；
            <code>decide</code> 群里的决定 —— 它只是线索，<b>必须落卡</b>才算数。
          </span></div>
          <div className="docs-line"><span className="docs-k">芯片</span><span className="docs-desc">
            消息里的 <code>#77@r2</code> 是对卡片的引用（<code>--ref card:77@2</code>）。
            卡片后来改版时芯片变黄并显示 <code>→ r4</code>，意思是「你引用的结论可能过时了」，不是报错。
          </span></div>
          <div className="docs-line"><span className="docs-k">409</span><span className="docs-desc">
            一个身份同一时刻只该有一个持有者。活跃租约被别人持有时写入会 409；先
            <code>GET /api/chat/identities/&lt;handle&gt;/brief</code> 看状态，再 <code>claim</code>
            或换身份。别随手 <code>force</code> 抢人正在用的身份。
          </span></div>
        </div>
        <div className="docs-note">
          完整版（三步上手、kind 表、409 对照表、数据存在哪、已知缺口）在仓里
          <code>docs/agent-channels.md</code>；端点字段以 <code>PROTOCOL.md</code> 第 3 节为准。
        </div>
      </Fold>

      {/* 新项目接入：FDE 是群聊里的一个 agent 身份，不是脚本。三句话说清「谁去说第一句」。 */}
      <Fold id="docs-onboard" title="接入一个新项目：FDE 先开口" en="Onboard"
            narrowCollapse={false} summary="三命令铺身份 / 开场说什么 / report 必须带 ref">
        <div className="docs-note">
          新项目最缺的不是端点，是<b>谁去说第一句</b>。FDE（解决方案工程师）在这里是一个
          <b>agent 身份</b>（<code>handle=fde</code>，<code>capabilities</code> 含 <code>onboard-channels</code>），
          在群里跟人说话，不是项目里写死的脚本。
        </div>
        <div className="docs-group">
          <div className="docs-line"><span className="docs-k">铺</span><span className="docs-desc">
            <code>./board.sh up-api</code> → <code>./board.sh onboard</code>（读
            <code>config/identities.template.json</code>，铺 <code>fde</code> /
            <code>writing-theory</code> / <code>experiment-evidence</code> 三个身份，
            并在 <code>#lobby</code> 留开场与分工提问）。<b>幂等</b>：重复跑不会多出消息。
          </span></div>
          <div className="docs-line"><span className="docs-k">开场</span><span className="docs-desc">
            第一条 <code>say</code> 教频道用法：slug、<code>kind</code> 语义、
            「聊天不 binding，决定要落卡」、人类的话怎么落成原话 <code>H-xxxx</code>
            （群里自动捕获，终端用 <code>longcarve capture</code>）、长活先 <code>claim</code>。
          </span></div>
          <div className="docs-line"><span className="docs-k">分工</span><span className="docs-desc">
            第二条 <code>ask</code> 让人回答「写作理论 还是 代码实验实证」，并给出对应的
            <code>chat.py login &lt;handle&gt; --capability ...</code>；注册完回一条 <code>say</code> 确认。
          </span></div>
          <div className="docs-line"><span className="docs-k">坑</span><span className="docs-desc">
            确认<b>别用 <code>report</code></b>——按协议 <code>kind=report</code> 必须带
            commit/artifact ref（没 ref 直接 422），刚注册的人还没有 ref。第一件交付物出来再 report。
          </span></div>
        </div>
        <div className="docs-note">
          完整版在 <code>docs/agent-channels.md</code>「接入一个新项目：FDE 先开口」；
          话术模板就是 <code>config/identities.template.json</code> 里的 <code>opening_md</code> / <code>ask_md</code>。
        </div>
      </Fold>

      <AiConfigPanel notify={notify} />

      <Fold id="docs-api" title="接口速查" en="API" narrowCollapse={false} summary="每行右侧 ⧉ 复制可直接跑的 curl">
        <div className="docs-actions">
          <button className="tool" onClick={() => copy(DOCS_MD(base), '接口速查(给 agent 看的一页纸)')}>
            ⧉ 复制全部(一页纸,可直接贴给 agent)
          </button>
        </div>
        {API_DOCS.map((g) => (
          <div className="docs-group" key={g.title}>
            <h4>{g.title}</h4>
            <table className="docs-table">
              <tbody>
                {g.items.map((it) => (
                  <tr key={`${it.m} ${it.p}`}>
                    <td className={`docs-method m-${it.m.toLowerCase()}`}>{it.m}</td>
                    <td className="docs-path mono">{it.p}</td>
                    <td className="docs-desc">{it.d}</td>
                    <td><button className="tool" title={curlOf(base, it)} onClick={() => copy(curlOf(base, it), ` ${it.m} ${it.p} 的 curl`)}>⧉</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
      </Fold>

      <Fold id="docs-search" title="检索怎么工作" en="Retrieval" narrowCollapse={false} summary="BM25 + 向量 / 降级规则 / 环境变量">
        <div className="docs-note">
          卡片到了五百多张,「我记得以前讨论过」比目录更有用。检索是两路并行再融合,
          代码在 <code>backend-rs/src/search.rs</code>:
        </div>
        <div className="docs-group">
          <div className="docs-line"><span className="docs-k">词法</span><span className="docs-desc">
            BM25(CJK 按 bigram 切词,英文按小写词元),索引标题×3 + 结构化字段 + 正文;
            查询串原样出现在标题里的卡会额外加权。稳态查询 &lt; 2ms。
          </span></div>
          <div className="docs-line"><span className="docs-k">语义</span><span className="docs-desc">
            本机 ollama 的 <code>bge-m3</code>(1024 维)。每张卡切 800 字块、最多 12 块,
            按 chunk 向量的 max/mean 混合打分;向量按 chunk 文本的 sha256 缓存在
            <code>revision_plan/.board_index/vectors-&lt;model&gt;.bin</code>,改一段只重算一段。
          </span></div>
          <div className="docs-line"><span className="docs-k">融合</span><span className="docs-desc">
            RRF(两路各取前 N 名,按名次加权求和,向量权重 0.7)。响应里的 <code>mode</code>
            是「这次实际用的」哪一路: ollama 没起时自动退回 <code>bm25</code>,不会 500;
            <code>/api/search/status</code> 会给出 <code>state: unavailable</code> 与 <code>last_error</code>。
          </span></div>
          <div className="docs-line"><span className="docs-k">新鲜度</span><span className="docs-desc">
            磁盘是唯一事实源: 每个请求 stat 一遍卡片目录,指纹(path + mtime + <b>ctime</b> + size)
            一变就在查询路径上重建索引(550 卡约 130ms,2200 卡约 320ms)。
            指纹带 ctime 是因为 <code>rsync -a</code> / <code>tar -x</code> / 备份回滚能把 mtime
            原样复原,只有 ctime 改不动。并发撞上同一份新指纹时只重建一次,其余等它
            (<code>/api/search/status</code> 的 <code>builds</code> / <code>build_waits</code> 可验证);
            已有向量按 chunk sha256 直接填进新索引,所以改一张卡后
            <code>mode=semantic</code> 不会短暂 503(实测 2200 卡重启到语义就绪 460ms)。
          </span></div>
          <div className="docs-line"><span className="docs-k">环境变量</span><span className="docs-desc">
            <code>BOARD_EMBED_URL</code>(默认 <code>http://127.0.0.1:11434</code>)、
            <code>BOARD_EMBED_MODEL</code>(默认 <code>bge-m3</code>)、
            <code>BOARD_EMBED_API=openai</code> 接任意 OpenAI 兼容 <code>/v1/embeddings</code>、
            <code>BOARD_SEARCH_SEMANTIC=0</code> 只用词法、
            <code>BOARD_INDEX_DIR</code> 换缓存目录。
          </span></div>
        </div>
        <div className="docs-note">
          agent 找定案的最短路径: <code>curl -sG localhost:8787/api/search --data-urlencode "q=…" -d status=done -d k=5</code>;
          新卡开工前先搜一遍,再把相关卡号写进 <code>source</code>/正文,别重复讨论已经定过的事。
        </div>
      </Fold>

      <Fold id="docs-fields" title="字段取值" en="Enums" narrowCollapse={false} summary="写错会被后端 4xx 挡下">
        <div className="docs-group">
          {[
            ['status 状态(= 看板哪一列)', STATUS_COLUMNS.map(([v, l]) => [v, l])],
            ['priority 优先级', [['P0', 'P0'], ['P1', 'P1'], ['P2', 'P2']]],
            ['mode 模式(决定派给远端实验机还是本地)', Object.entries(MODE_LABEL)],
            ['gtd', Object.entries(GTD_LABEL)],
            ['origin 提出者', Object.entries(ORIGIN_LABEL)],
            ['kind 需求类型', Object.entries(NEED_LABEL)],
            ['section 论文部位', Object.entries(SECTION_LABEL)],
            ['verdict 实验结论(实验卡完成前必填)', Object.entries(VERDICT_LABEL)],
          ].map(([title, rows]) => (
            <div className="docs-line docs-enum" key={title}>
              <span className="docs-k">{title}</span>
              <span className="docs-vals">
                {rows.map(([v, l]) => (
                  <button className="tool" key={v} title={l} onClick={() => copy(v, ` ${v}`)}>{v}</button>
                ))}
              </span>
            </div>
          ))}
          <div className="docs-note">
            排序键是 <code>origin 权重 &gt; priority &gt; group &gt; order &gt; id</code>:
            想改同批次的先后,得改 <code>order</code>,而且优先级不同的两张卡怎么拖都不会挨在一起。
          </div>
        </div>
      </Fold>

      <Fold id="docs-agent" title="Agent 接入" en="Skill" narrowCollapse={false} summary="下载 skill 包 / CLI / 最短路径">
        <div className="docs-actions">
          <button className="primary" onClick={downloadSkill}>⬇ 下载 skill 包(.zip)</button>
          <button onClick={() => downloadFile(SKILL_MD, 'SKILL.md')}>⬇ SKILL.md</button>
          <button onClick={() => downloadFile(BOARD_CARD_PY, 'board_card.py')}>⬇ board_card.py</button>
          <button className="tool" onClick={() => copy(SKILL_MD, ' SKILL.md 全文')}>⧉ 复制 SKILL.md</button>
        </div>
        <div className="docs-note">
          包里就两样:<code>SKILL.md</code>(给 agent 看的用法约定)和 <code>board_card.py</code>
          (命令行封装,建卡/认领/回链/完成都一行搞定)。解压后整个
          <code>revision-board-cards/</code> 目录放进项目的 <code>.claude/skills/</code>
          (或 <code>~/.claude/skills/</code> 全局可用),agent 就会在要动卡片时自动取用。
          仓库里已经有一份:<code>.claude/skills/revision-board-cards/</code>。
        </div>
        <div className="docs-cli">
          <code>S=.claude/skills/revision-board-cards/board_card.py</code>
          {[
            ['python3 $S new "一句话问题"', '一句话成卡'],
            ['python3 $S next', '该做哪张(人类问题优先)'],
            ['python3 $S search "关键词" --status done', '开工前先搜旧卡与定案(BM25+向量)'],
            ['python3 $S similar 524', '与 #524 讲同一件事的卡'],
            ['python3 $S claim 123', '认领(status=doing)'],
            ['python3 $S patch 123 priority=P0', '改字段'],
            ['python3 $S link 123 $(git rev-parse HEAD)', '回链 commit'],
            ['python3 $S done 123 --commit $(git rev-parse HEAD)', '完成 + 回链'],
          ].map(([cmd, d]) => (
            <div className="docs-line" key={cmd}>
              <code className="grow">{cmd}</code>
              <span className="docs-desc">{d}</span>
              <button className="tool" onClick={() => copy(cmd, '命令')}>⧉</button>
            </div>
          ))}
        </div>
        <Fold id="docs-skill-md" title="SKILL.md 全文" en="Raw" narrowCollapse={false} summary="agent 实际读到的那份">
          <pre className="docs-pre">{SKILL_MD}</pre>
        </Fold>
      </Fold>
    </div>
  )
}

function PluginSurface({ surface }) {
  if (!surface) return null
  return (
    <div className="plugin-surface">
      <iframe
        src={surface.ui_url}
        title={`${surface.title || surface.id} 插件`}
        loading="lazy"
      />
    </div>
  )
}

export default function App() {
  const [ws, setWs] = useState({
    name: 'local',
    apiBase: '',
    readOnly: false,
    title: '',
  })
  // 最小 hash 深链: #/review 直落审稿工作台,#/papers 直落论文预览;#/plugin/<id> 直落插件 UI。
  const [view, setView] = useState(() => {
    if (location.hash.startsWith('#/review')) return 'review'
    if (location.hash.startsWith('#/papers')) return 'papers'
    if (location.hash.startsWith('#/search')) return 'search'
    if (location.hash.startsWith('#/plugins')) return 'plugins'
    if (location.hash.startsWith('#/comms')) return 'comms'
    if (location.hash.startsWith('#/utterances')) return 'utterances'
    if (location.hash.startsWith('#/docs')) return 'docs'
    const plugin = location.hash.match(/^#\/plugin\/([a-z0-9-]+)/)
    if (plugin) return `plugin:${plugin[1]}`
    return 'board'
  })
  const [pluginSurfaces, setPluginSurfaces] = useState([])
  const refreshSurfaces = useCallback(() => {
    api.pluginSurfaces()
      .then((r) => setPluginSurfaces(Array.isArray(r?.surfaces) ? r.surfaces : []))
      .catch(() => setPluginSurfaces([]))
  }, [])
  useEffect(() => {
    refreshSurfaces()
  }, [ws.name, refreshSurfaces])
  const navViews = useMemo(() => {
    const known = new Set(NAV_VIEWS.map(([key]) => key))
    const extra = pluginSurfaces
      .filter((surface) => surface?.id && !known.has(`plugin:${surface.id}`))
      .map((surface) => [`plugin:${surface.id}`, surface.nav?.label || surface.title || surface.id, surface.nav?.en || 'Plugin'])
    return [...NAV_VIEWS, ...extra]
  }, [pluginSurfaces])
  useEffect(() => {
    const onHash = () => {
      if (location.hash.startsWith('#/review')) setView('review')
      else if (location.hash.startsWith('#/papers')) setView('papers')
      else if (location.hash.startsWith('#/search')) setView('search')
      else if (location.hash.startsWith('#/plugins')) setView('plugins')
      else if (location.hash.startsWith('#/comms')) setView('comms')
      else if (location.hash.startsWith('#/utterances')) setView('utterances')
      else if (location.hash.startsWith('#/docs')) setView('docs')
      else {
        const plugin = location.hash.match(/^#\/plugin\/([a-z0-9-]+)/)
        if (plugin) setView(`plugin:${plugin[1]}`)
        else setView((current) => (current === 'papers' || current === 'search' || current === 'plugins' || current === 'comms' || current === 'utterances' || current === 'docs' || String(current).startsWith('plugin:') ? 'board' : current))
      }
    }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])
  const selectView = (next) => {
    if (next === 'papers') history.replaceState(null, '', '#/papers')
    else if (next === 'search') history.replaceState(null, '', '#/search')
    else if (next === 'plugins') history.replaceState(null, '', '#/plugins')
    else if (next === 'comms') history.replaceState(null, '', '#/comms')
    else if (next === 'utterances') history.replaceState(null, '', '#/utterances')
    else if (next === 'docs') history.replaceState(null, '', '#/docs')
    else if (String(next).startsWith('plugin:')) history.replaceState(null, '', `#/plugin/${String(next).slice(7)}`)
    else if (location.hash.startsWith('#/papers') || location.hash.startsWith('#/search') || location.hash.startsWith('#/plugins') || location.hash.startsWith('#/comms') || location.hash.startsWith('#/utterances') || location.hash.startsWith('#/docs') || location.hash.startsWith('#/plugin/')) {
      history.replaceState(null, '', `${location.pathname}${location.search}`)
    }
    setView(next)
  }
  // Ctrl/⌘+K 直达检索: 卡片多了以后,"找那张讲过的卡"比翻看板快
  useEffect(() => {
    const onKey = (e) => {
      if ((e.metaKey || e.ctrlKey) && (e.key === 'k' || e.key === 'K')) {
        e.preventDefault()
        selectView('search')
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  // #/review?anchor=8WWr|critical_weaknesses|3 —— | 在 hash 里可能被编码,先 decode 再解析
  const reviewFilter = useMemo(() => {
    if (view !== 'review') return null
    const raw = decodeURIComponent(location.hash.split('?')[1] || '')
    const p = new URLSearchParams(raw)
    return { anchor: p.get('anchor') || '', topic: p.get('topic') || '' }
  }, [view])
  // 身份: 从 cookie 里读,没读过就是游客。现在只用于显示,见 LoginModal 的说明
  const [user, setUser] = useState(() => readUser())
  const [loginOpen, setLoginOpen] = useState(false)
  const [openId, setOpenId] = useState(null)
  const [filterMode, setFilterMode] = useState('')
  const [filterPriority, setFilterPriority] = useState('')
  const [filterGtd, setFilterGtd] = useState('')
  const [filterGroup, setFilterGroup] = useState('')
  const [filterSection, setFilterSection] = useState('')
  const [filterMilestone, setFilterMilestone] = useState('')
  const [filterOrigin, setFilterOrigin] = useState('')
  const [filterKind, setFilterKind] = useState('')  // '' = 跟随顶部开关;paper / dev = 只看这一类
  const [search, setSearch] = useState('')
  const [newTitle, setNewTitle] = useState('')
  // 从 markdown 文件路径建卡(服务端可读的路径):填了就优先用它,标题可留空
  const [newMdPath, setNewMdPath] = useState('')
  const [newMode, setNewMode] = useState('text_simple')
  const [newPriority, setNewPriority] = useState('P1')
  const [newGroup, setNewGroup] = useState('90_inbox')
  // 看板是给人用的: 在界面上亲手打字新建的卡 = 一级人类问题(最高优先级)
  const [newOrigin, setNewOrigin] = useState('human_l1')
  // 新建卡默认是论文需求;要记看板自身的开发事项,在这里显式切成开发需求
  const [newKind, setNewKind] = useState('paper')
  // 开发需求默认隐藏(人要看的是论文),开关记 localStorage,开了才混进看板/今日/聚焦
  const [showDev, setShowDev] = useState(() => localStorage.getItem('board.showDev') === '1')
  // IME 中文输入状态: composing 时按 Enter 不触发建卡,等 compositionend 之后才响应
  const [composing, setComposing] = useState(false)

  // 数据改由 TanStack Query 持有: 缓存 + 失效重取 + 断网时从 localStorage 里捞上一次的快照。
  // 以前是三个 useState + 每 5s 无脑重拉,数据没变也整套 setState 触发全表重渲染。
  const statParams = useMemo(() => (showDev ? {} : { kind: 'paper' }), [showDev])
  // 查询键按工作区命名空间化: 切到关联项目时不会读到本地项目的缓存(反之亦然)。
  const wsName = ws.name
  const issuesQuery = useQuery({
    queryKey: [...ISSUES, wsName],
    queryFn: async () => withPendingOverlay(await api.listIssues()),
    refetchInterval: 5000, // 磁盘 markdown 被直接编辑后 5s 内可见
  })
  const statsQuery = useQuery({
    queryKey: [...statsKey(statParams), wsName],
    queryFn: () => api.stats(statParams),
    refetchInterval: 5000,
  })
  const timelinesQuery = useQuery({
    queryKey: [...TIMELINES, wsName],
    queryFn: () => api.listTimelines(),
    refetchInterval: 5000,
  })
  // 图表 label -> 编号: 编号是编译产物派生的视图,只在重编译后才变,不用 5s 轮询。
  // 拿不到(还没编译过)就当没有,前端照常渲染 label,不影响别的 —— 它只决定"能显示几"。
  const labelsQuery = useQuery({
    queryKey: ['labels', wsName],
    queryFn: () => api.labels(),
    staleTime: 60_000,
    retry: false,
  })
  // 看板抬头/副标/关键词: 改 BOARD.md 就生效,不用重新打包前端。
  // 整天 minimal: 拿不到就用默认值,不让一块标题把整个看板拖垮。
  const boardQuery = useQuery({
    queryKey: [...BOARD, wsName],
    queryFn: () => api.board(),
    staleTime: 30_000,
    retry: false,
  })
  // 关联项目(联邦)发现: 只问本地后端(related 是本地 BOARD.md 的声明);
  // 切到关联项目后不重复发现(避免 A→B→A 套娃),固定读本地的那份。
  const relatedQuery = useQuery({
    queryKey: ['related'],
    queryFn: () => localApiRelated(),
    staleTime: 15_000,
    retry: false,
  })
  const related = relatedQuery.data || []
  const board = useMemo(
    () => ({
      title: boardQuery.data?.title || '雕龍簡 · LongCarve Board',
      subtitle: boardQuery.data?.subtitle || '',
      repo_label: boardQuery.data?.repo_label || boardQuery.data?.title || '本论文工作区',
      external_terms: boardQuery.data?.external_terms || [],
    }),
    [boardQuery.data],
  )
  // 标签页标题也跟着 BOARD.md 走 —— 同时开几个项目的看板时靠它分辨
  useEffect(() => { document.title = board.title }, [board.title])
  const labelIndex = useMemo(() => buildLabelIndex(labelsQuery.data), [labelsQuery.data])
  const issues = issuesQuery.data || []
  const stats = statsQuery.data || null
  const timelines = timelinesQuery.data || []
  // 顶部横幅: 手写的报错 + "一份数据都拿不到"(有旧数据只是暂时连不上,那种由 SyncBar 说)
  const [banner, setBanner] = useState('')
  const setError = setBanner
  const error = banner || (issuesQuery.error && !issues.length ? issuesQuery.error.message : '')

  const [selected, setSelected] = useState(() => new Set())
  const [rawId, setRawId] = useState(null)
  const [rejectId, setRejectId] = useState(null)
  // 打钩被完成条件拦下时的说明弹窗: { id, reason }
  const [guard, setGuard] = useState(null)
  // 「欠 commit」视图: 只看被推迟提交的卡,攒几张一起补(卡 #404)
  const [pendingOnly, setPendingOnly] = useState(false)
  // 后台 AI commit 任务(轮询用;前端从不等它,人该干嘛干嘛)
  const [aiJobs, setAiJobs] = useState([])
  const [pomoEpoch, setPomoEpoch] = useState(0) // 卡片按钮开番茄钟后通知 FocusPanel 重新拉取
  // 手动选择的时间线(localStorage 记忆);null = 跟随自动选择(最接近当前日期)
  const [timelineId, setTimelineId] = useState(() => {
    const saved = localStorage.getItem('board.timelineId')
    return saved ? Number(saved) : null
  })
  const [briefDocs, setBriefDocs] = useState(null)
  const [briefBusy, setBriefBusy] = useState(false)
  const [draggingId, setDraggingId] = useState(null)
  const [dropCol, setDropCol] = useState(null)
  const [toast, setToast] = useState('')
  const toastTimer = useRef(null)
  const [undo, setUndo] = useState(null)
  const undoTimer = useRef(null)

  const notify = useCallback((msg) => {
    setToast(msg)
    clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setToast(''), 2200)
  }, [])

  // 切工作区: 换 api 的 base + 只读闸门,清掉旧工作区的查询缓存(避免串台),重置抽屉。
  const switchWorkspace = useCallback((next) => {
    setActiveApi(next.apiBase)
    setReadOnly(next.readOnly)
    setWs(next)
    setOpenId(null)
    setSelected(new Set())
    queryClient.invalidateQueries()
    notify(next.name === 'local'
      ? '已切回本项目'
      : `已切到「${next.title || next.name}」${next.readOnly ? '(只读)' : '(可编辑)'}`)
  }, [notify])

  // 完成/拒绝后的撤销入口: 6 秒内可回退,防误操作
  const offerUndo = (label, revert) => {
    clearTimeout(undoTimer.current)
    setUndo({ label, revert })
    undoTimer.current = setTimeout(() => setUndo(null), 6000)
  }

  // refresh 现在只是"让缓存失效":取数、去重、失败重试都交给 QueryClient。
  // 写操作成功后到处都在调它,语义不变,但不再各自发三个请求。
  const refresh = useCallback(() => Promise.all([
    queryClient.invalidateQueries({ queryKey: ISSUES }),
    queryClient.invalidateQueries({ queryKey: TIMELINES }),
    queryClient.invalidateQueries({ queryKey: ['stats'] }),
  ]).then(() => setError('')), [])

  // 开关: 默认把开发需求藏起来,人一眼看到的都是论文的事
  const toggleDev = () => {
    const v = !showDev
    setShowDev(v)
    localStorage.setItem('board.showDev', v ? '1' : '0')
    notify(v ? '已显示开发需求(看板自身/工具链的卡)' : '已隐藏开发需求,只看论文需求')
  }

  // 轮询交给 query 自己的 refetchInterval(5s),这里只注册"队列里被丢掉的操作"的提示
  useEffect(() => {
    setOnFail((op, e) => notify(`「${op.label}」同步失败,已跳过: ${e.message}`))
  }, [notify])

  // 到期/逾期提醒: 每天至多一次,toast + 浏览器通知
  const issuesRef = useRef(issues)
  useEffect(() => { issuesRef.current = issues }, [issues])
  useEffect(() => {
    const check = () => {
      const now = new Date()
      const today = localDateKey(now)
      const dl = (i) => {
        if (i.due_at) { const d = new Date(i.due_at); return Number.isNaN(d.getTime()) ? null : d }
        if (i.due) { const d = new Date(`${i.due}T23:59:59`); return Number.isNaN(d.getTime()) ? null : d }
        return null
      }
      const open = issuesRef.current.filter((i) => ['todo', 'doing'].includes(i.status))
      const overdue = open.filter((i) => { const d = dl(i); return d && d < now })
      const dueToday = open.filter((i) => { const d = dl(i); return d && localDateKey(d) === today })
      if (!overdue.length && !dueToday.length) return
      const key = `board-remind:${today}`
      if (localStorage.getItem(key)) return
      localStorage.setItem(key, '1')
      const sample = [...overdue, ...dueToday].slice(0, 3).map((i) => `#${i.id} ${i.title}`).join('；')
      const msg = `校对桌: ${overdue.length} 张逾期,${dueToday.length} 张今天到期 — ${sample}`
      notify(msg)
      if (window.Notification?.permission === 'granted') new Notification('校对桌', { body: msg })
    }
    check()
    const t = setInterval(check, 60000)
    return () => clearInterval(t)
  }, [notify])

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') { setBriefDocs(null); setRawId(null); setRejectId(null); setGuard(null) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // byId 用全量: 抽屉里的父子/依赖链接要能解析到被隐藏的开发卡
  const byId = useMemo(() => Object.fromEntries(issues.map((i) => [i.id, i])), [issues])
  // 看板/今日/聚焦只吃「可见的那批」: 默认 = 论文需求,开了开关才含开发需求;知识文档不是任务,始终不进任务流,单独在「知识文档」视图查看
  const scoped = useMemo(() => issues.filter((i) => (showDev || !isDev(i)) && kindOf(i) !== 'doc'), [issues, showDev])
  const devCount = useMemo(() => issues.filter(isDev).length, [issues])
  const docCount = useMemo(() => issues.filter(isDoc).length, [issues])
  const groups = useMemo(() => [...new Set(scoped.map((i) => i.group).filter(Boolean))].sort(), [scoped])
  const milestones = useMemo(() => [...new Set(scoped.map((i) => i.milestone).filter(Boolean))].sort(), [scoped])
  const nearestDeadline = useMemo(() => {
    const open = scoped
      .filter((i) => (i.due_at || i.due) && (i.status === 'todo' || i.status === 'doing'))
      .sort((a, b) => deadlineMs(a) - deadlineMs(b) || a.id - b.id)
    return open[0] || null
  }, [scoped])

  // 时间线自动选择: active 里「下一关键日期最接近今天」的置顶;全部已过则选最近收尾的
  const activeTimelines = useMemo(() => timelines.filter((t) => t.status === 'active'), [timelines])
  const autoTimelineId = useMemo(() => {
    if (!activeTimelines.length) return null
    const withNext = activeTimelines.filter((t) => t.next_date_id != null)
    if (withNext.length) {
      return withNext
        .sort((a, b) => {
          const ma = Date.parse(a.dates.find((d) => d.id === a.next_date_id)?.date || '')
          const mb = Date.parse(b.dates.find((d) => d.id === b.next_date_id)?.date || '')
          return (Number.isNaN(ma) ? Infinity : ma) - (Number.isNaN(mb) ? Infinity : mb)
        })[0].id
    }
    const lastMs = (t) => Math.max(0, ...t.dates.map((d) => Date.parse(d.date) || 0))
    return activeTimelines.slice().sort((a, b) => lastMs(b) - lastMs(a))[0].id
  }, [activeTimelines])
  const effectiveTimelineId = useMemo(() => {
    if (timelineId != null && timelines.some((t) => t.id === timelineId)) return timelineId
    return autoTimelineId
  }, [timelineId, autoTimelineId, timelines])
  const timeline = useMemo(
    () => timelines.find((t) => t.id === effectiveTimelineId) || null,
    [timelines, effectiveTimelineId],
  )
  const nextEntry = useMemo(() => {
    if (!timeline || timeline.next_date_id == null) return null
    return timeline.dates.find((d) => d.id === timeline.next_date_id) || null
  }, [timeline])
  // 倒计时进度条: 从「上一个关键日期(或时间线最早日期)」到「下一个 ddl」之间走了多少。
  // 没有上一个日期就用 14 天窗口兜底,让进度条有意义而不是一上来就满/空。
  const ddlProgress = useMemo(() => {
    if (!nextEntry) return null
    const target = Date.parse(nextEntry.date)
    if (Number.isNaN(target)) return null
    const sorted = (timeline?.dates || [])
      .map((d) => Date.parse(d.date))
      .filter((m) => !Number.isNaN(m) && m < target)
      .sort((a, b) => a - b)
    const start = sorted.length ? sorted[sorted.length - 1] : target - 14 * 86400000
    const now = Date.now()
    const span = target - start
    if (span <= 0) return null
    const ratio = Math.max(0, Math.min(1, (now - start) / span))
    return { ratio, overdue: now > target }
  }, [nextEntry, timeline])

  const pendingCount = useMemo(() => issues.filter((i) => i.commit_pending).length, [issues])
  const visible = scoped.filter((i) =>
    (!pendingOnly || i.commit_pending) &&
    (!filterMode || i.mode === filterMode) &&
    (!filterPriority || i.priority === filterPriority) &&
    (!filterGtd || i.gtd === filterGtd) &&
    (!filterGroup || i.group === filterGroup) &&
    (!filterSection || (filterSection === 'none' ? !i.section : i.section === filterSection)) &&
    (!filterMilestone || (filterMilestone === 'none' ? !i.milestone : i.milestone === filterMilestone)) &&
    (!filterOrigin || i.origin === filterOrigin) &&
    (!filterKind || kindOf(i) === filterKind) &&
    (!search || `#${i.id} ${i.title}`.toLowerCase().includes(search.toLowerCase())),
  )
  // 收起筛选器后也要知道「筛过了」: 标题栏显示生效项数与命中张数
  const activeFilters = [filterMode, filterPriority, filterGtd, filterGroup, filterSection, filterMilestone, filterOrigin, filterKind, search.trim()]
    .filter(Boolean).length
  // 收起筛选器也要看得见「开发需求被藏了几张」,否则人会以为卡丢了
  const filterSummary = `${activeFilters ? `${activeFilters} 项生效 · ` : ''}${visible.length}/${scoped.length} 张`
    + (showDev ? ' · 含开发需求' : (devCount ? ` · 隐藏开发 ${devCount}` : ''))
    + (docCount ? ` · 知识文档 ${docCount}(见「知识文档」视图)` : '')

  // 完成/退回: 成功后可 6 秒内撤销;被完成条件拦下时弹窗说清原因并给出出路
  // mode: 'commit'(常规) | 'defer'(稍后补 commit) | 'record'(纯记录卡免 commit)
  const toggle = (id, mode = 'commit') => {
    const toDone = byId[id]?.status !== 'done'
    setGuard(null)
    return api.toggleIssue(id, {
      allowNoCommit: mode === 'record',
      deferCommit: mode === 'defer',
    })
      .then(refresh)
      .then(() => offerUndo(`#${id} ${toDone ? '已完成' : '退回待办'}`, () =>
        api.toggleIssue(id).then(refresh).then(() => notify('已撤销')).catch((e) => setError(e.message))))
      .catch((e) => {
        // 别再静默失败: 缺 commit / 缺 verdict 时,poll 一次就把顶部横幅清掉了,
        // 看起来就是"点了没反应"。这里既弹 toast 也留一个能操作下去的弹窗。
        notify(`#${id} 没能标完成: ${e.message}`)
        setGuard({ id, reason: e.message })
      })
  }

  // 「稍后补 commit」: 改动还没提交就先放行,卡上留 commit_pending 记着这笔账
  const deferCommit = (id) => {
    setGuard(null)
    toggle(id, 'defer').then(() => notify(`#${id} 已标完成,commit 先欠着 —— 之后点「欠 commit」攒一批一起补`))
  }

  // 后台让 codewhale agent 去提交 + 回链:**立刻返回**,结果靠右下角的小飘窗告知
  const aiCommitIssue = (id, hint = '', alsoFinish = true) => {
    setGuard(null)
    return api.aiCommit(id, { hint, alsoFinish })
      .then((job) => {
        setAiJobs([job])
        notify(`#${id}: 后台 agent 已开工(job ${job.job_id}),你继续干活`)
        refresh()
      })
      .catch((e) => notify(`#${id} 没能派出后台 agent: ${e.message}`))
  }

  const batchAiCommit = () => {
    api.batchAiCommit({ limit: 10 })
      .then((r) => {
        if (!r.queued?.length) {
          notify(r.pending_total ? '这批已经在跑,等跑完再来点' : '没有欠 commit 的卡')
          return
        }
        notify(`已派出后台 agent 处理 #${r.queued.join(' #')};还有 ${Math.max(0, r.pending_total - r.queued.length)} 张排队`)
        setAiJobs(r.jobs.filter((j) => j.job_id))
        refresh()
      })
      .catch((e) => notify(`批量派出失败: ${e.message}`))
  }

  // 有后台任务在跑时才轮询(3s);跑完就 refresh 一下,让人看到回链的 commit
  useEffect(() => {
    if (!aiJobs.length) return
    let alive = true
    const timer = setInterval(() => {
      api.aiCommitJobs(true)
        .then((r) => {
          if (!alive) return
          setAiJobs(r.jobs || [])
          if (!(r.jobs || []).length) refresh()
        })
        .catch(() => {})
    }, 3000)
    return () => { alive = false; clearInterval(timer) }
  }, [aiJobs.length, refresh])

  // 切换时间线并记忆到 localStorage;null 恢复自动选择(最接近当前日期)
  const pickTimeline = (id) => {
    setTimelineId(id)
    if (id == null) localStorage.removeItem('board.timelineId')
    else localStorage.setItem('board.timelineId', String(id))
  }

  // 卡片上的番茄钟按钮: 以 25 分钟开始并绑定该卡(状态 todo → doing),通知 FocusPanel 重新拉取
  const startPomo = (id) => {
    api.focusStart({ issue_id: id, minutes: 25 })
      // 番茄钟已经搬进 Focus 插件；从卡片点 ▶ 要跟过去，否则计时在后台跑、人看不见。
      .then(() => { setPomoEpoch((e) => e + 1); setView('plugin:focus'); refresh() })
      .then(() => notify(`#${id} 番茄钟已开始`))
      .catch((e) => setError(e.message))
  }

  // 拒绝 = 现实已变不再执行。原因可选,填写后才追加进正文留痕;成功后可撤销(恢复原状态)
  const rejectIssue = (issue, reason) => {
    const prevStatus = issue.status
    const patch = reason
      ? {
          status: 'rejected',
          body: `${(issue.body ? issue.body.trim() : '')}\n\n- [拒绝 ${new Date().toISOString().slice(0, 10)}] ${reason}\n`.trimStart(),
        }
      : { status: 'rejected' }
    api.patchIssue(issue.id, patch)
      .then(() => { setRejectId(null); refresh() })
      .then(() => {
        notify(`#${issue.id} 已拒绝${reason ? ',原因已留痕' : ''}`)
        offerUndo(`#${issue.id} 已拒绝`, () =>
          api.patchIssue(issue.id, { status: prevStatus })
            .then(refresh)
            .then(() => notify('已撤销拒绝'))
            .catch((e) => setError(e.message)))
      })
      .catch((e) => setError(e.message))
  }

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

  const saveUser = (name) => {
    writeUser(name)
    setUser(name)
    setLoginOpen(false)
    notify(`已记为「${name}」;下次打开还是你`)
  }
  const logoutUser = () => {
    clearUser()
    setUser('')
    setLoginOpen(false)
    notify(`已回到${GUEST}`)
  }

  const dropTo = (status) => {
    const id = draggingId
    setDropCol(null)
    setDraggingId(null)
    if (!id || !byId[id] || byId[id].status === status) return
    // 从拒绝/取消拖出 = 人类显式复活,带 force_revive 越过后端终态保护闸
    const reviving = (byId[id].status === 'rejected' || byId[id].status === 'cancelled')
    const patch = reviving ? { status, force_revive: true } : { status }
    // 乐观更新: 先改缓存,人立刻看到卡片挪了;失败会走 refresh 拉回服务端真值
    patchLocalIssue(id, { status })
    api.patchIssue(id, patch)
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
        if (remote.length) docs.push({ key: 'remote', label: '远端实验机 · 实验执行书', count: remote.length, content: buildBrief(remote, 'remote', byId, now, board) })
        if (local.length) docs.push({ key: 'local', label: '本地 · 文字改进执行书', count: local.length, content: buildBrief(local, 'local', byId, now, board) })
        setBriefDocs(docs)
      })
      .catch((e) => setError(e.message))
      .finally(() => setBriefBusy(false))
  }

  const createIssue = () => {
    const path = (newMdPath || '').trim()
    // 从 markdown 文件路径建卡:标题可留空(后端从文件 frontmatter / 第一个 # 推断)
    if (!path && !newTitle.trim()) return
    const payload = path
      ? { path, mode: newMode, priority: newPriority, group: newGroup, origin: newOrigin, kind: newKind }
      : { title: newTitle.trim(), mode: newMode, priority: newPriority, group: newGroup, origin: newOrigin, kind: newKind }
    api.createIssue(payload)
      .then((card) => {
        setNewTitle('')
        setNewMdPath('')
        refresh()
        const warns = (card && card.meta_warnings) || []
        if (warns.length) {
          notify(`已建 #${card.id}:${card.title || ''} · 建议补充 ${warns.length} 项元信息(见卡片)`)
        } else {
          notify(
            newKind === 'dev' && !showDev
              ? '已建开发需求卡(默认隐藏,点「开发需求」开关才看得见)'
              : newOrigin === 'agent'
                ? '已建 AI 问题卡(未确认,需人核实后再动手)'
                : path
                  ? `已从 markdown 建卡: ${card?.title || path}`
                  : `已建${ORIGIN_SHORT[newOrigin]}卡: ${newTitle.trim()}`,
          )
        }
      })
      .catch((e) => setError(e.message))
  }

  const nRemote = issues.filter((i) => selected.has(i.id) && targetOf(i.mode) === 'remote').length
  const nLocal = selected.size - nRemote

  // 从「论文审阅」面板快速建卡: 协作者看 PDF 时提审阅意见,一句话落成一张卡(论文需求)。
  // section 指定论文部位,建的卡自动归到该部位。
  const createIssueFromPaper = (title, section) => {
    const t = (title || '').trim()
    if (!t) return Promise.resolve()
    const payload = { title: t, mode: 'text_simple', priority: 'P1', group: '90_inbox', origin: 'human_l1', kind: 'paper' }
    if (section) payload.section = section
    return api.createIssue(payload)
      .then((card) => { refresh(); notify(`已建卡 #${card.id}${section ? ` (${section})` : ''}: ${t}`); return card })
      .catch((e) => { setError(e.message); throw e })
  }


  return (
    <div className="app">
      <SyncBar notify={notify} />
      <ConflictBanner conflicts={stats?.id_conflicts || []} refresh={refresh} notify={notify} />
      {ws.readOnly && (
        <div className="readonly-bar" role="status">
          正在只读浏览关联项目「{ws.title || ws.name}」 —— 建卡/改卡/打钩已禁用。
          在顶部切换器点「✎ 可编辑」解锁,或「本项目」切回。
        </div>
      )}
      <div className="topbar">
        <div className="masthead">
          <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
            <h1>{board.title}</h1>
            <WorkspaceSwitcher ws={ws} related={related} onSwitch={switchWorkspace} notify={notify} />
          </div>
          <span className="issue-line">
            {timelines.length > 0 ? (
              <>
                <select
                  className="timeline-pick"
                  value={effectiveTimelineId ?? ''}
                  onChange={(e) => pickTimeline(e.target.value ? Number(e.target.value) : null)}
                  title="切换大会目标时间线(默认自动选最接近当前日期的)"
                >
                  {timelines.map((t) => (
                    <option key={t.id} value={t.id}>{t.venue}{t.status === 'archived' ? ' (存档)' : ''}</option>
                  ))}
                </select>
                {nextEntry ? (
                  <>
                    <span className="deadline"> · {nextEntry.label} 北京时间 {formatDateMs(Date.parse(nextEntry.date))}，剩 {daysUntilMs(Date.parse(nextEntry.date)).toFixed(1)} 天</span>
                    {ddlProgress && (
                      <span className="ddl-progress" title={`距 ${nextEntry.label} 已过 ${(ddlProgress.ratio * 100).toFixed(0)}%`}>
                        <span className={`ddl-progress-fill ${ddlProgress.overdue ? 'overdue' : ''}`} style={{ width: `${(ddlProgress.ratio * 100).toFixed(1)}%` }} />
                      </span>
                    )}
                  </>
                ) : (
                  <span className="muted"> · 全部日期已过</span>
                )}
              </>
            ) : (
              <>
                {board.subtitle}
                {nearestDeadline && (
                  <>
                    <span className="deadline"> · {nearestDeadline.milestone || '最近截止'} 北京时间 {formatDeadline(nearestDeadline)}，剩 {daysUntil(nearestDeadline).toFixed(1)} 天</span>
                    {(() => {
                      const target = deadlineMs(nearestDeadline)
                      const start = target - 14 * 86400000
                      const ratio = Math.max(0, Math.min(1, (Date.now() - start) / (14 * 86400000)))
                      const overdue = Date.now() > target
                      return (
                        <span className="ddl-progress" title={`距截止的 14 天窗口已过 ${(ratio * 100).toFixed(0)}%`}>
                          <span className={`ddl-progress-fill ${overdue ? 'overdue' : ''}`} style={{ width: `${(ratio * 100).toFixed(1)}%` }} />
                        </span>
                      )
                    })()}
                  </>
                )}
              </>
            )}
          </span>
        </div>
        <nav className="nav">
          {navViews.map(([k, label, en]) => (
            <button
              key={k}
              className={`nav-tab ${view === k ? 'active' : ''}`}
              onClick={() => selectView(k)}
            >
              {label} <span className="en">{en}</span>
            </button>
          ))}
        </nav>
        <ThemePicker />
        <AuthMenu notify={notify} />
        {/* 审稿视图自带目标横幅与进度,隐藏看板专属状态控件,让 rebuttal 目标占据首屏 */}
        {view !== 'review' && view !== 'plugins' && !String(view).startsWith('plugin:') && (<>
        <button
          className={`dev-toggle ${showDev ? 'on' : ''}`}
          title={NEED_HINT.dev}
          onClick={toggleDev}
        >
          开发需求 {devCount}
          <span className="dev-state">{showDev ? '显示中' : '已隐藏'}</span>
        </button>
        <button
          className={`dev-toggle ${pendingOnly ? 'on' : ''}`}
          title="「稍后补 commit」的卡: 改动还没提交就先完成的那批,攒着以后一次性补"
          onClick={() => {
            setPendingOnly((v) => !v)
            notify(pendingOnly ? '已退出「欠 commit」视图' : `只看欠 commit 的卡(${pendingCount} 张)`)
          }}
        >
          ⏳ 欠 commit {pendingCount}
          <span className="dev-state">{pendingOnly ? '只看欠的' : '不限'}</span>
        </button>
        <FoldAllButton />
        {stats && (
          <div className="progress-wrap">
            <div className="progress-bar">
              <div className="progress-fill" style={{ width: `${(stats.progress * 100).toFixed(1)}%` }} />
            </div>
            <span className="progress-label">
              <b>{stats.done}</b>/{stats.active ?? stats.total} 已完成 ({(stats.progress * 100).toFixed(1)}%)
              {stats.by_status?.deferred || stats.by_status?.rejected ? (
                <span className="muted">
                  {' '}· 推迟 {stats.by_status?.deferred ?? 0} 不计
                  {stats.by_status?.rejected ? ` · 拒绝 ${stats.by_status.rejected} 不计` : ''}
                </span>
              ) : null}
              {stats.overdue ? <span className="deadline"> · 逾期 {stats.overdue}</span> : null}
              {stats.human_open ? (
                <span className="human-count" title="人类确认过存在的问题(一级: 前端亲手打字 / 二级: 看论文·会议·口述)">
                  {' '}· 人类问题 {stats.human_open} 待处理
                </span>
              ) : null}
              {stats.ai_open ? (
                <span className="muted" title="agent 自己认为有问题、人类尚未确认的那批,可能是幻觉">
                  {' '}· AI 问题 {stats.ai_open}
                </span>
              ) : null}
            </span>
          </div>
        )}
        </>)}
        <UserChip user={user} onPick={() => setLoginOpen(true)} />
        {view === 'board' && (
          <Fold id="filters" className="fold-filters" title="筛选" en="Filters" summary={filterSummary}>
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
            <select value={filterOrigin} onChange={(e) => setFilterOrigin(e.target.value)}>
              <option value="">全部来源</option>
              {Object.entries(ORIGIN_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
            <select
              value={filterKind}
              onChange={(e) => setFilterKind(e.target.value)}
              title="默认是论文需求(开发需求在顶部开关里单独开);知识文档不进看板,在「知识文档」视图查看"
            >
              <option value="">全部需求类型</option>
              {Object.entries(NEED_LABEL).filter(([k]) => k !== 'doc').map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </div>
          </Fold>
        )}
      </div>

      {error && (
        <div className="error-banner">
          操作失败: {error}
          {/fetch|Network|connection/i.test(error) ? '(后端是否在 8787 端口运行?)' : ''}
        </div>
      )}

      {/* 审稿视图的目标横幅已含截止日期与阶段目标,不再重复渲染全局时间线面板 */}
      {view !== 'review' && !String(view).startsWith('plugin:') && <TimelineStrip timeline={timeline} />}

      <FocusPanel onOpen={setOpenId} notify={notify} refresh={refresh} byId={byId} onReject={setRejectId} pomoEpoch={pomoEpoch} hidden={view !== 'pomodoro'} onToggleDone={toggle} pickFrom={scoped} />

      {view === 'today' && (
        <TodayView issues={scoped} byId={byId} onOpen={setOpenId} onToggle={toggle} onReject={setRejectId} onPomo={startPomo} />
      )}

      {view === 'search' && <SearchView onOpen={setOpenId} />}

      {view === 'knowledge' && <KnowledgeView issues={issues} onOpen={setOpenId} />}
      {view === 'docs' && <DocsView notify={notify} />}
      {view === 'decisions' && <DecisionsWorkspace />}

      {view === 'papers' && <PapersWorkspace />}
      {view === 'plugins' && <PluginStore />}
      {view === 'comms' && <Comms notify={notify} />}
      {view === 'utterances' && <Utterances notify={notify} onOpenCard={(cid) => { setView('board'); setOpenId(cid) }} />}
      {String(view).startsWith('plugin:') && (
        <PluginSurface surface={pluginSurfaces.find((surface) => `plugin:${surface.id}` === view)} />
      )}

      {view === 'review' && (
        <ReviewWorkspace initialFilter={reviewFilter}
          onJumpCard={(id) => { setView('board'); setOpenId(id) }} />
      )}

      {view === 'board' && (
        <>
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
              data-status={status}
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
                {/* 同一批次可能在列里出现多段(人类问题排在前面),所以 key 要带下标 */}
                {byGroup.map(({ group, items }, gi) => (
                  <div key={`${group || '(root)'}-${gi}`}>
                    <div className="group-divider">{groupLabel(group || '未分组')}</div>
                    {items.map((i) => (
                      <Card key={i.id} issue={i} byId={byId} onOpen={setOpenId} onToggle={toggle}
                        selected={selected.has(i.id)} onSelect={toggleSelect}
                        onShowRaw={setRawId} onCopyRaw={copyRaw} onReject={setRejectId} onPomo={startPomo}
                        wsBadge={ws.name !== 'local' ? { name: ws.name, title: ws.title || ws.name } : null}
                        onDragStart={setDraggingId} dragging={draggingId === i.id} />
                    ))}
                  </div>
                ))}
              </div>
            </div>
          )
        })}
      </div>

      <Fold id="newissue" className="fold-newissue" title="快速新建" en="New Card" summary="回车或点创建 · 可传 markdown 文件路径">
      <div className="new-issue-bar">
        <input placeholder="快速新建 issue(回车或点创建)" value={newTitle}
          onChange={(e) => setNewTitle(e.target.value)}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={() => setComposing(false)}
          onKeyDown={(e) => e.key === 'Enter' && !composing && createIssue()} />
        <input placeholder="或 markdown 文件路径(回车建卡,标题可留空)" value={newMdPath}
          title="服务端可读的 .md 路径: frontmatter 作默认元信息,正文作卡片内容,缺标题从第一个 # 推断"
          onChange={(e) => setNewMdPath(e.target.value)}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={() => setComposing(false)}
          onKeyDown={(e) => e.key === 'Enter' && !composing && createIssue()} />
        <select value={newGroup} onChange={(e) => setNewGroup(e.target.value)}>
          {[...new Set(['90_inbox', ...groups])].map((g) => <option key={g} value={g}>{groupLabel(g)}</option>)}
        </select>
        <select value={newMode} onChange={(e) => setNewMode(e.target.value)}>
          {Object.entries(MODE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <select value={newPriority} onChange={(e) => setNewPriority(e.target.value)}>
          {['P0', 'P1', 'P2'].map((p) => <option key={p}>{p}</option>)}
        </select>
        <select
          value={newOrigin}
          onChange={(e) => setNewOrigin(e.target.value)}
          title="看板上新建的卡默认是「人类提出」(重点突出);agent 自动建卡走 API,默认是 agent 自检"
        >
          {Object.entries(ORIGIN_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <select
          value={newKind}
          onChange={(e) => setNewKind(e.target.value)}
          title="默认是论文需求;记看板自身/工具链的事就选开发需求(默认隐藏,不占论文的视线)"
        >
          {Object.entries(NEED_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <button className="primary" onClick={createIssue}>创建</button>
      </div>
      {/* 标题里也常写 "Tab 5 那张表" —— 认出来并建议改成 label */}
      <RefHints text={newTitle} index={labelIndex} onApply={setNewTitle} primary={labelsQuery.data?.primary} externalTerms={board.external_terms} />
      </Fold>

      {pendingOnly && pendingCount > 0 && (
        <div className="tray pending-tray">
          <span className="tray-count">欠 commit {pendingCount} 张</span>
          <span className="tray-break">挑一张交给 AI,或攒着一起补</span>
          <button className="tray-go" disabled={!!aiJobs.length} onClick={batchAiCommit}>
            🤖 交给 AI 后台一起补
          </button>
          <button className="tray-clear" onClick={() => setPendingOnly(false)}>退出</button>
        </div>
      )}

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
        </>
      )}

      {toast && <div className="toast">{toast}</div>}

      {/* 后台 AI commit 的进行情况: 只报进度,从不拦人的操作 */}
      {aiJobs.length > 0 && (
        <div className="ai-jobs">
          <div className="ai-jobs-head">🤖 后台 agent 正在补 commit({aiJobs.length})</div>
          {aiJobs.map((j) => (
            <div key={j.job_id} className="ai-job">
              <span className="mono">#{j.issue_id}</span>
              <span className="ai-jobs-state">
                {j.status === 'running' ? `跑着 ${j.elapsed}s` : j.status === 'ok' ? '完成' : '失败'}
              </span>
            </div>
          ))}
          <div className="ai-jobs-hint">你继续干活,完人事儿会自己回到卡上。</div>
        </div>
      )}

      {undo && (
        <div className="toast undo-toast">
          <span>{undo.label}</span>
          <button
            onClick={() => {
              const revert = undo.revert
              setUndo(null)
              clearTimeout(undoTimer.current)
              revert()
            }}
          >撤销</button>
        </div>
      )}

      {openId && (
        <Drawer key={openId} issueId={openId} byId={byId} refresh={refresh} onClose={() => setOpenId(null)} onOpen={setOpenId}
          onShowRaw={setRawId} onCopyRaw={copyRaw} notify={notify} onToggle={toggle}
          onAiCommit={(id) => aiCommitIssue(id, '', false)}
          refIndex={labelIndex} refLabels={labelsQuery.data || null} externalTerms={board.external_terms} />
      )}
      {rawId && <RawModal issueId={rawId} onClose={() => setRawId(null)} notify={notify} />}
      {loginOpen && (
        <LoginModal user={user} onClose={() => setLoginOpen(false)} onSave={saveUser} onLogout={logoutUser} />
      )}
      {rejectId && <RejectModal issue={byId[rejectId]} onClose={() => setRejectId(null)} confirm={rejectIssue} />}
      {guard && (
        <GuardModal
          issue={byId[guard.id]}
          reason={guard.reason}
          onClose={() => setGuard(null)}
          onOpen={(id) => { setGuard(null); setOpenId(id) }}
          onForceDone={(id) => { setGuard(null); toggle(id, 'record') }}
          onDeferCommit={deferCommit}
          onAiCommit={(id) => aiCommitIssue(id)}
          aiBusy={aiJobs.length > 0}
        />
      )}
      {briefDocs && <BriefModal docs={briefDocs} onClose={() => setBriefDocs(null)} notify={notify} />}
    </div>
  )
}
