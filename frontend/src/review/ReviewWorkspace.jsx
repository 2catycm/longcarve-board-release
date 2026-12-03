// 审稿工作台模块 —— longcarve board 前端子模块。
// 数据源: 后端 /api/review/*(TanStack Query 5s 轮询) + /api/timelines(截止日期)。
// 信息架构(2026-11-14 重设计): 目标横幅 → 三视图(总览矩阵 / 聚焦队列 / 主题分组列表)
//   → 详情抽屉。长列表不再平铺: 议题按主题折叠为摘要行, 线程在抽屉里渐进披露。
// 视觉双轨: data-skin="longcarve"(融入 board)| "paper"(旧版亮纸), 见 review.css 头注。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { renderMd } from '../md.js'
import {
  fetchReviewMeta,
  fetchReviewWorkspace,
  addReviewComment,
  patchReviewComment,
} from './reviewApi.js'
import { ratingInfo, subInfo, confidenceInfo, COMMENT, shortRef, buildSuggestedPlan } from './reviewPolicy.js'
import ResponsePlan from './ResponsePlan.jsx'
import ReviewMirror from './ReviewMirror.jsx'
import CommentComposer from './CommentComposer.jsx'
import './review.css'

const WS_KEY = ['review', 'workspace']
const META_KEY = ['review', 'meta']
const TL_KEY = ['review', 'timelines']

const FIELD = {
  paper_summary: '论文概述',
  critical_strengths: '主要优点',
  critical_weaknesses: '主要弱点',
  questions_for_authors: '给作者的问题',
  rating: '评分',
  confidence: '信心',
  presentation: '呈现',
  soundness: '严谨性',
  informativeness: '信息量',
}
const ROLES = { author: '作者', reviewer: '审稿人', ai: 'AI 助手' }
const TABS = [
  ['all', '全部'],
  ['draft', '待定稿'],
  ['final', '已定稿'],
  ['submitted', '已粘贴'],
]
// 议题推进阶段: 未开始 → 讨论中 → 定稿待贴 → 已粘贴(作者确认贴到 OpenReview)
const STAGE = {
  todo: { label: '未开始', cls: 'rv-st-todo', hint: '还没有任何讨论' },
  active: { label: '讨论中', cls: 'rv-st-active', hint: '有草稿/评论，尚未定稿' },
  final: { label: '定稿待贴', cls: 'rv-st-final', hint: '已有作者定稿，待复制到 OpenReview' },
  submitted: { label: '已粘贴', cls: 'rv-st-done', hint: '作者确认已贴到 OpenReview' },
}
const STAGE_ORDER = ['todo', 'active', 'final', 'submitted']
const VIEWS = [
  ['mirror', '原文镜像', 'OpenReview 原始顺序与中心双语对照'],
  ['overview', '总览', '审稿人 × 主题级 comment 回复矩阵'],
  ['plan', '回复', '按 Q↔W 对应关系合并出的 comment 与覆盖映射'],
  ['focus', '聚焦', '只处理需要发布的 comment'],
  ['list', 'Q/W 索引', '原始意见证据与编号索引（非待办）'],
]
const SKIN_KEY = 'board.reviewSkin'
const VIEW_KEY = 'board.reviewView'

const stamp = (v) => {
  if (!v) return ''
  const d = new Date(v)
  return Number.isNaN(d.valueOf()) ? String(v) : d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}
const cardReviewer = (card) => card?.review?.reviewer || String(card?.review?.key || '').split('|')[0]
const messagesOf = (card) => (Array.isArray(card?.messages) ? card.messages : [])
const topicsFor = (key, topics) => topics.filter((t) => (t.keys || []).includes(key))
// 一条意见可能挂在多个主题下; 列表分组只归入第一个主题, 避免重复出现
const primaryTopic = (key, topics) => topics.find((t) => (t.keys || []).includes(key)) || null
const originalFor = (key, items) => items.find((i) => i.key === key)
const firstClause = (zh) => String(zh || '').split(/[、：，]/)[0]
const truncate = (s, n) => {
  const t = String(s ?? '')
  return t.length > n ? `${t.slice(0, n)}…` : t
}
const cardTitle = (card, items) => {
  const review = card?.review || {}
  const item = originalFor(review.key, items)
  return review.title || item?.zh || review.quote || review.text || '后续讨论'
}
const stageOf = (card) => {
  const list = messagesOf(card)
  if (list.some((m) => m.role === 'author' && m.submitted)) return 'submitted'
  if (list.some((m) => m.role === 'author' && m.state === 'final')) return 'final'
  if (list.length) return 'active'
  return 'todo'
}
const lastActivity = (card) => {
  const times = messagesOf(card).map((m) => m.time || m.created_at).filter(Boolean)
  return times.length ? times[times.length - 1] : card?.review?.time || ''
}

// 回复树: 根消息先按原顺序,DFS 展开(最深一层,不无限缩进);孤儿消息兜底追加
function orderedThread(list) {
  const ordered = []
  const seen = new Set()
  const visit = (m, depth) => {
    if (seen.has(m.id)) return
    seen.add(m.id)
    ordered.push({ m, depth })
    list.filter((x) => x.parent_id === m.id).forEach((x) => visit(x, Math.min(depth + 1, 1)))
  }
  list.filter((m) => !m.parent_id || !list.some((x) => x.id === m.parent_id)).forEach((m) => visit(m, 0))
  list.forEach((m) => visit(m, 0))
  return ordered
}

/* ---------------- 阶段徽标 / 迷你进度 ---------------- */

function StagePill({ stage, count }) {
  const s = STAGE[stage] || STAGE.todo
  return <span className={`rv-pill rv-stage ${s.cls}`} title={s.hint}>{s.label}{count > 1 ? ` ×${count}` : ''}</span>
}

// 分段进度条: 已粘贴(绿) / 定稿待贴(蓝) / 讨论中(琥珀) / 未开始(灰)
function SegBar({ counts, total, tall = false }) {
  const t = total || 1
  return (
    <div className={`rv-segbar ${tall ? 'rv-segbar-tall' : ''}`} role="img"
      aria-label={`已粘贴 ${counts.submitted}，定稿待贴 ${counts.final}，讨论中 ${counts.active}，未开始 ${counts.todo}`}>
      {STAGE_ORDER.slice().reverse().map((k) => (
        counts[k] > 0 ? (
          <span key={k} className={`rv-seg ${STAGE[k].cls}`} style={{ width: `${(counts[k] / t) * 100}%` }}
            title={`${STAGE[k].label} ${counts[k]}`} />
        ) : null
      ))}
    </div>
  )
}

const countStages = (cards) => {
  const c = { todo: 0, active: 0, final: 0, submitted: 0 }
  cards.forEach((card) => { c[stageOf(card)] += 1 })
  return c
}

/* ---------------- 消息 ---------------- */

function MessageView({ m, parent, depth, saving, onAction }) {
  const role = ROLES[m.role] || '作者'
  return (
    <article className={`rv-message rv-${m.role}${depth ? ' rv-reply' : ''}`}>
      <div className="rv-message-top">
        <span className="rv-avatar">{m.role === 'ai' ? 'AI' : m.role === 'reviewer' ? 'R' : 'AU'}</span>
        <span className="rv-name">{role}</span>
        {m.role === 'reviewer' ? (
          <span className="rv-pill rv-amber">审稿人新回复</span>
        ) : (
          <span className={`rv-pill ${m.state === 'final' ? 'rv-blue' : 'rv-amber'}`}>{m.state === 'final' ? '定稿' : '草稿'}</span>
        )}
        {m.submitted ? <span className="rv-pill rv-green">已粘贴 OpenReview</span> : null}
        <time>{stamp(m.time || m.created_at)}</time>
      </div>
      {parent && (
        <div className="rv-reply-hint">
          回复 {ROLES[parent.role] || '作者'} · {truncate(parent.text, 55)}
        </div>
      )}
      <div className="rv-markdown" dangerouslySetInnerHTML={{ __html: renderMd(m.text) }} />
      <div className="rv-message-actions">
        <button onClick={() => onAction('reply', m)}>↳ 回复</button>
        <button onClick={() => onAction('edit', m)}>编辑</button>
        {m.role === 'ai' && (
          <button className="rv-copy-final" onClick={() => onAction('author-final', m)}>转为作者定稿</button>
        )}
        {m.role === 'author' && (
          <button disabled={saving} onClick={() => onAction('toggle-final', m)}>
            {m.state === 'final' ? '退回草稿' : '设为定稿'}
          </button>
        )}
        {m.state === 'final' && m.role === 'author' && (
          <>
            <button className="rv-copy-final" onClick={() => onAction('copy', m)}>⧉ 复制定稿</button>
            <button disabled={saving} onClick={() => onAction('submitted', m)}>
              {m.submitted ? '撤销已粘贴标记' : '标记已粘贴 OpenReview'}
            </button>
          </>
        )}
      </div>
    </article>
  )
}

/* ---------------- 议题线程(抽屉内) ---------------- */

function ThreadView({ card, topics, items, saving, onAction, hideHead = false }) {
  const review = card.review || {}
  const item = originalFor(review.key, items)
  const list = messagesOf(card)
  const rvw = cardReviewer(card) || '未关联'
  const title = cardTitle(card, items)
  const ordered = orderedThread(list)
  const parents = useMemo(() => new Map(list.map((m) => [m.id, m])), [list])
  return (
    <section className="rv-thread">
      {!hideHead && (
        <div className="rv-thread-head">
          <span className="rv-avatar">{String(rvw).slice(0, 2)}</span>
          <div className="rv-thread-title">
            <h3>{truncate(title, 120)}</h3>
            <small>Reviewer {rvw} · {FIELD[item?.field] || '后续讨论'} · #{card.card_id}</small>
          </div>
          <StagePill stage={stageOf(card)} />
        </div>
      )}
      <div className="rv-source">
        {topics.map((t) => (
          <span key={t.id} className="rv-pill rv-topic-chip" style={{ '--rv-topic': t.color || 'var(--rv-accent)' }} title={t.zh}>
            {t.id} · {firstClause(t.zh)}
          </span>
        ))}
        {item && (
          <details>
            <summary>查看对应审稿原文与翻译</summary>
            <blockquote>
              <div className="rv-text rv-en">{item.en}</div>
              <div className="rv-text rv-zh">{item.zh}</div>
            </blockquote>
          </details>
        )}
        {!item && review.quote ? <div className="rv-text rv-quote" style={{ marginTop: 8 }}>{review.quote}</div> : null}
        {review.text && (
          <div className="rv-annot">
            <span className="rv-pill">{review.author === 'ai' ? 'AI 内部批注' : '内部批注'}</span>
            {review.verdict ? <span className="rv-pill"> {review.verdict}</span> : null}
            {review.disposition ? <span className="rv-pill"> {review.disposition}</span> : null}
            <div className="rv-markdown" dangerouslySetInnerHTML={{ __html: renderMd(review.text) }} />
          </div>
        )}
        {review.draft && (
          <details>
            <summary>历史回应草稿</summary>
            <div className="rv-markdown" dangerouslySetInnerHTML={{ __html: renderMd(review.draft) }} />
            <button style={{ marginTop: 9, fontSize: 10 }} onClick={() => onAction('adopt-draft', null)}>
              继续编辑为回应
            </button>
          </details>
        )}
        {review.evidence?.length ? (
          <details>
            <summary>证据与参考 ({review.evidence.length})</summary>
            <div className="rv-text" style={{ marginTop: 8 }}>
              {typeof review.evidence === 'string'
                ? review.evidence
                : review.evidence.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join('\n')}
            </div>
          </details>
        ) : null}
      </div>
      {ordered.map(({ m, depth }) => (
        <MessageView
          key={m.id}
          m={m}
          depth={depth}
          parent={parents.get(m.parent_id)}
          saving={saving}
          onAction={(a, msg) => onAction(a, msg)}
        />
      ))}
      {!ordered.length && <div className="rv-empty rv-empty-thread">从一条思路或一份回复草稿开始。</div>}
      <div className="rv-thread-foot">
        <button onClick={() => onAction('comment', null)}>＋ 写评论 / 回应</button>
        <button onClick={() => onAction('paste-reviewer', null)}>粘贴审稿人新回复</button>
        <button className="rv-path" title={`${card.path || ''} · 点击复制卡片路径`} onClick={() => onAction('path', null)}>
          {card.path || '卡片路径暂不可用'}
        </button>
      </div>
    </section>
  )
}

/* ---------------- 编辑对话框(写作 + Markdown 预览双 tab) ---------------- */

function EditorForm({ editing, reviewers, saving, error, onClose, onSave, onDirty }) {
  const [text, setText] = useState(editing.initialText || '')
  const [role, setRole] = useState(editing.role || 'author')
  const [state, setState] = useState(editing.state || 'draft')
  const [rev, setRev] = useState(editing.reviewer || reviewers[0]?.id || '')
  const [preview, setPreview] = useState(false)
  const textRef = useRef(null)
  useEffect(() => { textRef.current?.focus() }, [])
  const isReviewerPaste = role === 'reviewer'
  const locked = !!editing.card_id || !!editing.item || !!editing.message_id
  return (
    <div className="rv-dialog" role="dialog" aria-modal="true" aria-label={editing.title}>
      <div className="rv-dialog-head">
        <h2>{editing.title}</h2>
        <button type="button" className="rv-dialog-close" onClick={onClose} aria-label="关闭">×</button>
      </div>
      <div className="rv-dialog-body">
        {editing.parent && (
          <div className="rv-reply-context">回复 {ROLES[editing.parent.role] || '作者'}：{editing.parent.text}</div>
        )}
        {!editing.parent && editing.item && (
          <div className="rv-reply-context">审稿意见：{editing.item.zh}</div>
        )}
        <div className="rv-form-row">
          <label>
            审稿人
            <select value={rev} disabled={locked} onChange={(e) => setRev(e.target.value)}>
              {reviewers.map((r) => (
                <option key={r.id} value={r.id}>Reviewer {r.id}</option>
              ))}
            </select>
          </label>
          <label>
            身份
            <select value={role} disabled={!!editing.message_id} onChange={(e) => setRole(e.target.value)}>
              <option value="author">作者 · 人类</option>
              <option value="ai">AI 助手</option>
              <option value="reviewer">审稿人 · 粘贴新回复</option>
            </select>
          </label>
          <label>
            写作状态
            <select value={state} disabled={isReviewerPaste} onChange={(e) => setState(e.target.value)}>
              <option value="draft">草稿</option>
              <option value="final">定稿</option>
            </select>
          </label>
        </div>
        <label className="rv-form-label">讨论内容 / 回应正文</label>
        <div className="rv-editor-tabs" role="tablist" aria-label="写作与预览">
          <button type="button" className={preview ? '' : 'active'} onClick={() => setPreview(false)}>写作</button>
          <button type="button" className={preview ? 'active' : ''} onClick={() => setPreview(true)}>Markdown 预览</button>
        </div>
        {preview ? (
          <div
            className="rv-preview rv-markdown"
            dangerouslySetInnerHTML={{
              __html: renderMd(text) || '<p class="rv-muted">写下内容后，在这里预览排版。</p>',
            }}
          />
        ) : (
          <textarea
            ref={textRef}
            rows="8"
            value={text}
            placeholder="支持 Markdown：加粗、列表、表格、代码与引用。保存与复制都会保留原始格式…"
            onChange={(e) => { setText(e.target.value); onDirty() }}
          />
        )}
        <p className="rv-dialog-note">
          {isReviewerPaste
            ? '请粘贴审稿人的实际回复原文。保存为审稿人消息，并与作者草稿明确区分。'
            : '保存到本地卡片。定稿后可复制，再到 OpenReview 手动发布。'}
        </p>
        {error && <div className="rv-dialog-error" role="alert">{error}</div>}
        <div className="rv-dialog-footer">
          <button type="button" onClick={onClose}>保留输入并关闭</button>
          <button
            type="button"
            className="rv-primary"
            disabled={saving}
            onClick={() => onSave({ text, role, state, reviewer: rev })}
          >
            {saving ? '正在保存…' : '保存到卡片'}
          </button>
        </div>
      </div>
    </div>
  )
}

/* ---------------- 摘要行(列表/聚焦共用) ---------------- */

function IssueRow({ entry, topics, items, onOpen, onJump }) {
  const isCard = entry.type === 'card'
  const card = entry.card
  const item = isCard ? originalFor(card.review?.key, items) : entry.item
  const key = isCard ? card.review?.key : item.key
  const rvw = isCard ? cardReviewer(card) : item.reviewer
  const topic = primaryTopic(key, topics)
  const stage = isCard ? stageOf(card) : 'todo'
  const msgs = isCard ? messagesOf(card).length : 0
  const title = isCard ? cardTitle(card, items) : item.zh
  return (
    <div className={`rv-row ${STAGE[stage].cls}`} onClick={onOpen} role="button" tabIndex={0}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen() } }}
      aria-label={`${STAGE[stage].label} · Reviewer ${rvw} · ${truncate(title, 60)}`}>
      <span className="rv-row-dot" style={{ background: topic?.color || 'var(--rv-muted)' }} aria-hidden="true" />
      <span className="rv-row-rvw" title={`Reviewer ${rvw}`}>{String(rvw).slice(0, 2)}</span>
      {/critical_weaknesses|questions_for_authors/.test(key || '') && (
        <span className={`rv-refbadge ${String(key).includes('critical_weaknesses') ? 'rv-ref-w' : 'rv-ref-q'}`} title={key}>
          {shortRef(key)}
        </span>
      )}
      <span className="rv-row-main">
        <span className="rv-row-title">{truncate(title, 90)}</span>
        <span className="rv-row-meta">
          {topic ? `${topic.id} · ${firstClause(topic.zh)}` : '未归类'}
          {msgs ? ` · ${msgs} 条消息` : ''}
          {isCard && lastActivity(card) ? ` · ${stamp(lastActivity(card))}` : ''}
        </span>
      </span>
      <StagePill stage={stage} />
      {isCard && (
        <button type="button" className="rv-cardjump" title={`在 Board 中打开卡片 #${card.card_id}`}
          onClick={(e) => { e.stopPropagation(); onJump?.(card.card_id) }}>卡 #{card.card_id} ↗</button>
      )}
      <span className="rv-row-go" aria-hidden="true">→</span>
    </div>
  )
}

/* ---------------- 总览: 审稿人卡 + 主题×审稿人矩阵 ---------------- */

function countPlanStages(entries) {
  const counts = { todo: 0, active: 0, final: 0, submitted: 0 }
  entries.forEach((e) => { counts[e.stage] += 1 })
  return counts
}

function OverviewView({ reviewers, topics, entries, reviewer, onPickReviewer, onPickCell }) {
  const allCounts = countPlanStages(entries)
  return (
    <div className="rv-overview">
      <div className="rv-rcards">
        <button type="button" className={`rv-rcard rv-rcard-all ${reviewer === 'all' ? 'active' : ''}`}
          onClick={() => onPickReviewer('all')}>
          <div className="rv-rcard-top"><span className="rv-avatar">All</span><strong>全部审稿人</strong></div>
          <div className="rv-rcard-num">{entries.length}<small> 条 comment</small></div>
          <SegBar counts={allCounts} total={entries.length} />
        </button>
        {reviewers.map((r) => {
          const rc = entries.filter((e) => e.sug.reviewer === r.id)
          const counts = countPlanStages(rc)
          const ri = ratingInfo(r.rating)
          const ci = confidenceInfo(r.confidence)
          const si = subInfo('soundness', r.soundness)
          return (
            <button type="button" key={r.id} className={`rv-rcard ${reviewer === r.id ? 'active' : ''}`}
              onClick={() => onPickReviewer(r.id)}>
              <div className="rv-rcard-top">
                <span className="rv-avatar">{String(r.id).slice(0, 2)}</span>
                <strong>Reviewer {r.id}</strong>
                <span className={`rv-rcard-rating rv-tone-${ri.tone}`} title={`${ri.en} · ${ri.value}/${ri.max}`}>{ri.value}<small>/{ri.max}</small></span>
              </div>
              <div className={`rv-rcard-verdict rv-tone-${ri.tone}`}>{ri.zh}</div>
              <div className="rv-rcard-num">{counts.submitted}<small>/{rc.length} 已粘贴</small></div>
              <SegBar counts={counts} total={rc.length} />
              <div className="rv-rcard-note">信心 {ci.value}/{ci.max} · 可靠性 {si.value}/{si.max} · 待办 {counts.todo + counts.active + counts.final}</div>
            </button>
          )
        })}
      </div>

      <div className="rv-panel rv-matrix-panel">
        <div className="rv-panel-head">
          主题 × 审稿人 回复矩阵
          <span className="rv-panel-hint">
            每个单元格都是要发布的 comment，不是原始 Q/W 数量；一条 comment 可跨多个主题，故各行列合计会重复计数
          </span>
        </div>
        <div className="rv-matrix-wrap">
          <table className="rv-matrix">
            <thead>
              <tr>
                <th className="rv-matrix-topic">主题</th>
                {reviewers.map((r) => <th key={r.id}>R·{r.id}</th>)}
                <th>合计</th>
              </tr>
            </thead>
            <tbody>
              {topics.map((t) => {
                const all = entries.filter((e) => e.sug.topicIds.includes(t.id))
                return (
                  <tr key={t.id}>
                    <th className="rv-matrix-topic" title={`${t.zh}\n${t.en || ''}`}>
                      <span className="rv-row-dot" style={{ background: t.color || 'var(--rv-accent)' }} aria-hidden="true" />
                      <span className="rv-matrix-tname"><b>{t.id}</b> {firstClause(t.zh)}</span>
                    </th>
                    {reviewers.map((r) => {
                      const cell = all.filter((e) => e.sug.reviewer === r.id)
                      const counts = countPlanStages(cell)
                      return (
                        <td key={r.id}>
                          {cell.length ? (
                            <button type="button" className="rv-cell" onClick={() => onPickCell(t.id, r.id)}
                              title={`${t.id} × ${r.id}: ${cell.length} 条 comment · 已粘贴 ${counts.submitted} · 定稿待贴 ${counts.final} · 草稿中 ${counts.active} · 未起草 ${counts.todo}`}>
                              <span className="rv-cell-frac">{counts.submitted}<small>/{cell.length}</small></span>
                              <SegBar counts={counts} total={cell.length} />
                            </button>
                          ) : <span className="rv-cell rv-cell-empty">—</span>}
                        </td>
                      )
                    })}
                    <td>
                      {all.length ? (
                        <button type="button" className="rv-cell rv-cell-total" onClick={() => onPickCell(t.id, 'all')}
                          title={`${t.id} 全部审稿人`}>
                          <span className="rv-cell-frac">{countPlanStages(all).submitted}<small>/{all.length}</small></span>
                          <SegBar counts={countPlanStages(all)} total={all.length} />
                        </button>
                      ) : <span className="rv-cell rv-cell-empty">—</span>}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        <div className="rv-matrix-legend">
          {STAGE_ORDER.map((k) => (
            <span key={k} className="rv-legend-item"><i className={`rv-seg ${STAGE[k].cls}`} />{STAGE[k].label}</span>
          ))}
          <span className="rv-legend-item rv-muted">单元格数字 = 已粘贴 / comment 数</span>
        </div>
      </div>
    </div>
  )
}

/* ---------------- 聚焦: 按阶段排队的待办 ---------------- */

function PlanFocusRow({ entry, onOpen, onJump }) {
  const { sug, card } = entry
  const reviewer = sug.scope === 'general' ? '全体审稿人' : `Reviewer ${sug.reviewer}`
  const refs = sug.scope === 'general'
    ? '共性问题与修订总览'
    : `${sug.weaknessKeys.length} 个 Weakness · ${sug.questionKeys.length} 个 Question`
  return (
    <div className={`rv-row ${STAGE[entry.stage].cls}`} onClick={onOpen} role="button" tabIndex={0}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen() } }}>
      <span className="rv-row-rvw">{sug.scope === 'general' ? 'All' : String(sug.reviewer).slice(0, 2)}</span>
      <span className="rv-row-refs" aria-label="覆盖的审稿问题编号">
        {sug.covers.map((k) => (
          <span key={k} className={`rv-refbadge ${k.includes('critical_weaknesses') ? 'rv-ref-w' : 'rv-ref-q'}`} title={k}>{shortRef(k)}</span>
        ))}
      </span>
      <span className="rv-row-main">
        <span className="rv-row-title">{sug.title}</span>
        <span className="rv-row-meta">{reviewer} · {refs}</span>
      </span>
      <StagePill stage={entry.stage} />
      {card && (
        <button type="button" className="rv-cardjump" title={`在 Board 中打开回复卡 #${card.card_id}`}
          onClick={(e) => { e.stopPropagation(); onJump?.(card.card_id) }}>回复卡 #{card.card_id} ↗</button>
      )}
      <span className="rv-row-go">{card ? '编辑' : '创建'} →</span>
    </div>
  )
}

function FocusView({ groups, onOpenEntry, onJump }) {
  const actionable = [
    ['final', '定稿待贴 · 复制到 OpenReview 并标记', groups.final],
    ['active', '草稿中 · 继续打磨成作者定稿', groups.active],
    ['todo', '未起草 · 创建主题级回复卡', groups.todo],
  ]
  const done = groups.submitted
  return (
    <div className="rv-focus">
      <div className="rv-focus-scope">
        这里只有需要发布的主题级 comment；原始 Q/W 已合并到各条评论内部，不再单独形成待办。
      </div>
      {actionable.map(([stage, label, list]) => (
        <section className={`rv-focus-group ${STAGE[stage].cls}`} key={stage}>
          <div className="rv-focus-head">
            <StagePill stage={stage} />
            <span className="rv-focus-label">{label}</span>
            <span className="rv-focus-count">{list.length}</span>
          </div>
          {list.length ? list.map((entry) => (
            <PlanFocusRow key={entry.sug.id} entry={entry} onJump={onJump}
              onOpen={() => onOpenEntry(entry)} />
          )) : <div className="rv-focus-none">这一阶段没有待办 ✓</div>}
        </section>
      ))}
      <section className="rv-focus-group rv-st-done">
        <div className="rv-focus-head">
          <StagePill stage="submitted" />
          <span className="rv-focus-label">已粘贴 · 完成</span>
          <span className="rv-focus-count">{done.length}</span>
        </div>
        {done.length ? done.map((entry) => (
          <PlanFocusRow key={entry.sug.id} entry={entry} onJump={onJump}
            onOpen={() => onOpenEntry(entry)} />
        )) : <div className="rv-focus-none">还没有已粘贴的回应</div>}
      </section>
    </div>
  )
}

/* ---------------- 列表: 主题折叠分组 ---------------- */

function ListView({ groups, topics, items, expanded, onToggle, onToggleAll, onOpen, onStart, onJump, tab, setTab, total }) {
  const allOpen = groups.length > 0 && groups.every((g) => expanded.has(g.id))
  return (
    <div className="rv-list">
      <div className="rv-focus-scope">
        这里仅用于查阅原始审稿意见、证据和卡片编号。实际发布请回到「回复」或「聚焦」处理主题级 comment。
      </div>
      <div className="rv-toolbar" role="tablist" aria-label="讨论状态">
        {TABS.map(([k, label]) => (
          <button key={k} role="tab" aria-selected={tab === k}
            className={`rv-tab ${tab === k ? 'active' : ''}`} onClick={() => setTab(k)}>
            {label}
          </button>
        ))}
        <span className="rv-list-count">{total} 条原始 Q/W · 非发布任务</span>
        <button type="button" className="rv-expand-all" onClick={onToggleAll}>
          {allOpen ? '收起全部' : '展开全部'}
        </button>
      </div>
      {groups.map((g) => {
        const open = expanded.has(g.id)
        const counts = countStages(g.cards)
        const doneCount = counts.submitted
        const totalCount = g.cards.length + g.items.length
        return (
          <section className={`rv-topic-acc ${open ? 'open' : ''}`} key={g.id}
            style={{ '--rv-topic': g.color || 'var(--rv-accent)' }}>
            <button type="button" className="rv-topic-head" onClick={() => onToggle(g.id)} aria-expanded={open}>
              <span className="rv-topic-caret" aria-hidden="true">{open ? '▾' : '▸'}</span>
              <span className="rv-topic-id">{g.id}</span>
              <span className="rv-topic-name" title={g.zh}>{g.zh}</span>
              <span className="rv-topic-progress">
                <SegBar counts={{ ...counts, todo: counts.todo + g.items.length }} total={totalCount} />
                <small>{doneCount}/{totalCount} 已粘贴</small>
              </span>
            </button>
            {open && (
              <div className="rv-topic-body">
                {g.cards.map((card) => (
                  <IssueRow key={card.card_id} entry={{ type: 'card', card }} topics={topics} items={items} onJump={onJump}
                    onOpen={() => onOpen(card)} />
                ))}
                {g.items.map((item) => (
                  <IssueRow key={item.key} entry={{ type: 'item', item }} topics={topics} items={items} onJump={onJump}
                    onOpen={() => onStart(item.key)} />
                ))}
                {!totalCount && <div className="rv-focus-none">该主题下没有符合筛选的议题</div>}
              </div>
            )}
          </section>
        )
      })}
      {!groups.length && (
        <div className="rv-panel rv-empty">没有符合筛选条件的议题。可以切换审稿人、主题或清空搜索。</div>
      )}
    </div>
  )
}

/* ============================ 主组件 ============================ */

export default function ReviewWorkspace({ initialFilter = null, onJumpCard = null } = {}) {
  const queryClient = useQueryClient()
  const jumpCard = useCallback((id) => { if (onJumpCard) onJumpCard(id) }, [onJumpCard])

  // 皮肤: localStorage 记忆,默认融入 board
  const [skin, setSkin] = useState(() => localStorage.getItem(SKIN_KEY) || 'longcarve')
  useEffect(() => { try { localStorage.setItem(SKIN_KEY, skin) } catch { /* 隐私模式就算了 */ } }, [skin])

  // 默认展示 OpenReview 原始镜像；整理/发布是围绕原文的另一套索引。
  const [view, setView] = useState(() => {
    const v = localStorage.getItem(VIEW_KEY)
    return VIEWS.some(([k]) => k === v) ? v : 'mirror'
  })
  useEffect(() => { try { localStorage.setItem(VIEW_KEY, view) } catch { /* ignore */ } }, [view])

  const [reviewer, setReviewer] = useState('all')
  const [topic, setTopic] = useState('all')
  const [tab, setTab] = useState('all')
  const [query, setQuery] = useState('')
  const [language, setLanguage] = useState('both')
  const [pageError, setPageError] = useState('')
  const [toast, setToast] = useState('')
  const [saving, setSaving] = useState(false)
  const [savingIds, setSavingIds] = useState(() => new Set())
  const [editing, setEditing] = useState(null)
  const [formError, setFormError] = useState('')
  const [composer, setComposer] = useState(null)
  const [composerError, setComposerError] = useState('')
  const [copyFallback, setCopyFallback] = useState(null)
  const [drawerId, setDrawerId] = useState(null)
  const [expanded, setExpanded] = useState(() => new Set())
  const toastTimer = useRef(null)

  const notify = useCallback((msg) => {
    setToast(msg)
    clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setToast(''), 2600)
  }, [])

  const wsQuery = useQuery({
    queryKey: WS_KEY,
    queryFn: fetchReviewWorkspace,
    refetchInterval: 5000, // 磁盘上的卡片文件被别的协作者改了,5s 内可见
    retry: false,
  })
  const metaQuery = useQuery({
    queryKey: META_KEY,
    queryFn: fetchReviewMeta,
    staleTime: 60_000, // 审稿原文是静态快照,不跟着轮询
    retry: false,
  })
  // 截止日期来自 board 时间线; 拿不到就不显示,不影响主流程
  const tlQuery = useQuery({
    queryKey: TL_KEY,
    queryFn: async () => {
      const res = await fetch('/api/timelines', { cache: 'no-store' })
      if (!res.ok) throw new Error(`timelines HTTP ${res.status}`)
      return res.json()
    },
    staleTime: 60_000,
    retry: false,
  })

  const cards = wsQuery.data?.cards || []
  const meta = metaQuery.data
  const reviewers = meta?.reviewers || []
  const topics = meta?.topics || []
  const items = meta?.items || []
  // Q↔W 边表: 由人工判读得出(一个 W 由哪几个 Q 追问), 决定 comment 的真实粒度
  const links = meta?.links || []

  const deadline = useMemo(() => {
    const list = Array.isArray(tlQuery.data) ? tlQuery.data : []
    const tl = list.find((t) => !t.all_past && t.next_date_id)
    const d = tl?.dates?.find((x) => x.id === tl.next_date_id)
    if (!d?.date) return null
    const when = new Date(d.date)
    if (Number.isNaN(when.valueOf())) return null
    const days = Math.ceil((when.valueOf() - Date.now()) / 86_400_000)
    return { label: d.label, goal: d.goal, days, when }
  }, [tlQuery.data])

  // 深链 #/review?anchor=8WWr|critical_weaknesses|3 → 在原始镜像中定位对应 W/Q
  const applyDeepLink = useCallback((anchor, topicId) => {
    if (anchor) {
      const hit = cards.find((c) => c.review?.key === anchor)
      setReviewer(anchor.split('|')[0] || 'all')
      setView('mirror')
      if (!hit) setQuery(anchor.toLowerCase())
      setTimeout(() => {
        const el = document.getElementById(`mirror-${anchor}`)
        if (el) {
          el.scrollIntoView({ block: 'center', behavior: 'smooth' })
          el.classList.add('rv-mirror-located')
          setTimeout(() => el.classList.remove('rv-mirror-located'), 2400)
        }
      }, 350)
    }
    if (topicId) {
      setTopic(topicId)
      setView('plan')
    }
  }, [cards])

  // 挂载时吃一次 initialFilter(数据就绪后)
  useEffect(() => {
    if (!initialFilter || !cards.length) return
    applyDeepLink(String(initialFilter.anchor || ''), initialFilter.topic || '')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cards.length > 0])

  // 应用内 hash 变化(不重挂载)也响应深链: 解析 #/review?anchor=...&topic=...
  useEffect(() => {
    const onHash = () => {
      const h = location.hash
      if (!h.startsWith('#/review')) return
      const raw = decodeURIComponent(h.split('?')[1] || '')
      const p = new URLSearchParams(raw)
      const anchor = p.get('anchor') || ''
      const topicId = p.get('topic') || ''
      if (anchor || topicId) applyDeepLink(anchor, topicId)
    }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [applyDeepLink])

  // 编辑器里有未保存内容时关页面前提醒
  useEffect(() => {
    if (!editing?.dirty) return undefined
    const onUnload = (e) => { e.preventDefault(); e.returnValue = '' }
    window.addEventListener('beforeunload', onUnload)
    return () => window.removeEventListener('beforeunload', onUnload)
  }, [editing?.dirty])

  // Esc 逐层关闭：编辑器/评论框优先，其次详情抽屉。避免残留遮罩拦截后续点击。
  useEffect(() => {
    if (!editing && !composer && !copyFallback) return undefined
    const onKey = (e) => {
      if (e.key !== 'Escape' || saving) return
      if (editing) setEditing(null)
      else if (composer) setComposer(null)
      else if (copyFallback) setCopyFallback(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [editing, composer, copyFallback, saving])

  useEffect(() => {
    if (drawerId == null || editing || composer) return undefined
    const onKey = (e) => { if (e.key === 'Escape') setDrawerId(null) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [drawerId, editing])

  /* ---------------- 筛选 ---------------- */

  const scopedCards = useMemo(
    // 原始 Q/W 才是议题源；合并后的回复卡只在「回复」视图管理，避免双重计数。
    () => cards.filter((card) => card.review?.kind !== 'response'
      && (reviewer === 'all' || cardReviewer(card) === reviewer)),
    [cards, reviewer],
  )
  const matchCard = useCallback((card) => {
    const list = messagesOf(card)
    if (tab !== 'all') {
      if (tab === 'draft' && !list.some((m) => m.role !== 'reviewer' && m.state !== 'final')) return false
      if (tab === 'final' && !list.some((m) => m.role === 'author' && m.state === 'final' && !m.submitted)) return false
      if (tab === 'submitted' && !list.some((m) => m.role === 'author' && m.submitted)) return false
    }
    if (topic !== 'all' && !topicsFor(card.review?.key, topics).some((t) => t.id === topic)) return false
    if (query) {
      const item = originalFor(card.review?.key, items)
      const text = [card.card_id, card.path, JSON.stringify(card.review), JSON.stringify(list), item?.en, item?.zh]
        .join(' ').toLowerCase()
      if (!text.includes(query)) return false
    }
    return true
  }, [tab, topic, query, topics, items])

  const relevantCards = useMemo(() => scopedCards.filter(matchCard), [scopedCards, matchCard])

  const untracked = useMemo(() => {
    const keys = new Set(cards.map((c) => c.review?.key))
    return items.filter((i) => !keys.has(i.key)
      && (reviewer === 'all' || i.reviewer === reviewer)
      && (topic === 'all' || topicsFor(i.key, topics).some((t) => t.id === topic))
      && (tab === 'all' || tab === 'draft')
      && (!query || `${i.en} ${i.zh}`.toLowerCase().includes(query)))
  }, [cards, items, reviewer, topic, query, tab, topics])

  // 主目标按主题级 comment 统计，而不是把每条 Q/W 当成一个必须单独发布的议题。
  const planSuggestions = useMemo(
    () => buildSuggestedPlan(reviewers, items, topics, links), [reviewers, items, topics, links],
  )
  const responseCards = useMemo(() => cards.filter((c) => c.review?.kind === 'response'), [cards])
  const goalCounts = useMemo(() => {
    const counts = countStages(responseCards)
    counts.todo = Math.max(0, planSuggestions.length - responseCards.length)
    return counts
  }, [responseCards, planSuggestions.length])
  const goalTotal = Math.max(planSuggestions.length, responseCards.length)

  // 合并出的 comment 是所有主视图的唯一工作单元；card 为空表示尚未创建回复卡。
  const planEntries = useMemo(() => {
    const entries = planSuggestions.map((sug) => {
      const card = responseCards.find((c) => c.review?.plan_id === sug.id) || null
      return { sug, card, stage: card ? stageOf(card) : 'todo' }
    })
    // 从原始镜像里就地写的自定义 Official Comment 也纳入同一工作流。
    const known = new Set(planSuggestions.map((s) => s.id))
    responseCards.filter((c) => !known.has(c.review?.plan_id)).forEach((card) => {
      const review = card.review || {}
      entries.push({
        sug: {
          id: review.plan_id || `custom-${card.card_id}`,
          scope: review.scope || 'reviewer',
          reviewer: cardReviewer(card),
          title: review.title || '自定义 Official Comment',
          topicIds: [],
          weaknessKeys: [],
          questionKeys: [],
          covers: review.covers || [],
          note: '从 OpenReview 镜像中就地创建的评论。',
        },
        card,
        stage: stageOf(card),
      })
    })
    return entries
  }, [planSuggestions, responseCards])
  const visiblePlanEntries = useMemo(() => planEntries.filter((entry) => {
    const { sug } = entry
    if (reviewer !== 'all' && sug.reviewer !== reviewer) return false
    if (topic !== 'all' && !sug.topicIds.includes(topic)) return false
    if (query) {
      const coveredText = sug.covers.map((key) => {
        const item = originalFor(key, items)
        return `${item?.en || ''} ${item?.zh || ''}`
      }).join(' ')
      const text = `${sug.title} ${sug.note} ${coveredText}`.toLowerCase()
      if (!text.includes(query)) return false
    }
    return true
  }), [planEntries, reviewer, topic, query, items])

  // 排序: 主题顺序 → 审稿人顺序 → 卡号
  const sortEntries = useCallback((entries) => {
    const tIdx = (key) => {
      const i = topics.findIndex((t) => (t.keys || []).includes(key))
      return i < 0 ? topics.length : i
    }
    const rIdx = (rvw) => {
      const i = reviewers.findIndex((r) => r.id === rvw)
      return i < 0 ? reviewers.length : i
    }
    return entries.slice().sort((a, b) => {
      const ka = a.type === 'card' ? a.card.review?.key : a.item.key
      const kb = b.type === 'card' ? b.card.review?.key : b.item.key
      const ra = a.type === 'card' ? cardReviewer(a.card) : a.item.reviewer
      const rb = b.type === 'card' ? cardReviewer(b.card) : b.item.reviewer
      return tIdx(ka) - tIdx(kb) || rIdx(ra) - rIdx(rb)
        || (a.type === 'card' ? a.card.card_id : 0) - (b.type === 'card' ? b.card.card_id : 0)
    })
  }, [topics, reviewers])

  // 聚焦队列只包含主题级 comment；原始 Q/W 留在「原始意见」供查证。
  const focusGroups = useMemo(() => {
    const groups = { todo: [], active: [], final: [], submitted: [] }
    visiblePlanEntries.forEach((entry) => { groups[entry.stage].push(entry) })
    return groups
  }, [visiblePlanEntries])

  // 列表分组: 按主题折叠; 未归类放最后
  const listGroups = useMemo(() => {
    const groups = topics.map((t) => ({ id: t.id, zh: t.zh, color: t.color, cards: [], items: [] }))
    const misc = { id: 'misc', zh: '未归类 / 后续讨论', color: null, cards: [], items: [] }
    relevantCards.forEach((card) => {
      const t = primaryTopic(card.review?.key, topics)
      ;(t ? groups.find((g) => g.id === t.id) : misc).cards.push(card)
    })
    untracked.forEach((item) => {
      const t = primaryTopic(item.key, topics)
      ;(t ? groups.find((g) => g.id === t.id) : misc).items.push(item)
    })
    const visible = topic === 'all' ? [...groups, misc] : groups.filter((g) => g.id === topic)
    return visible.filter((g) => g.cards.length + g.items.length > 0 || topic !== 'all')
  }, [relevantCards, untracked, topics, topic])

  // 抽屉内上一条/下一条只遍历原始意见卡；回复卡编辑在「回复/聚焦」中直接打开编辑器。
  const drawerSequence = useMemo(() => listGroups.flatMap((g) => g.cards), [listGroups])
  const drawerCard = drawerId != null ? cards.find((c) => c.card_id === drawerId) : null
  const drawerIdx = drawerCard ? drawerSequence.findIndex((c) => c.card_id === drawerCard.card_id) : -1

  // 搜索时自动切到列表视图,让结果可见
  const onQuery = (v) => {
    setQuery(v.trim().toLowerCase())
    if (v.trim() && ['overview', 'mirror'].includes(view)) setView('list')
    if (v.trim()) setExpanded(new Set(listGroups.map((g) => g.id)))
  }

  const toggleTopic = (id) => setExpanded((s) => {
    const n = new Set(s)
    if (n.has(id)) n.delete(id); else n.add(id)
    return n
  })
  const toggleAllTopics = () => {
    const allOpen = listGroups.length > 0 && listGroups.every((g) => expanded.has(g.id))
    setExpanded(allOpen ? new Set() : new Set(listGroups.map((g) => g.id)))
  }
  const pickReviewer = (id) => { setReviewer(id); setTopic('all') }
  const pickCell = (topicId, reviewerId) => {
    setTopic(topicId); setReviewer(reviewerId); setTab('all'); setQuery('')
    setView('plan')
  }

  /* ---------------- 写入 ---------------- */

  const findCard = useCallback(
    (id) => cards.find((c) => String(c.card_id) === String(id)),
    [cards],
  )

  // 保存成功后把返回的卡合并进缓存;形状不对就整体 refetch 兜底
  const mergeCard = useCallback((payload) => {
    const card = payload?.card || payload
    if (!card?.card_id || !Array.isArray(card.messages)) {
      queryClient.invalidateQueries({ queryKey: WS_KEY })
      return
    }
    queryClient.setQueryData(WS_KEY, (old) => {
      const list = Array.isArray(old?.cards) ? old.cards : []
      const idx = list.findIndex((c) => String(c.card_id) === String(card.card_id))
      const next = idx >= 0 ? list.map((c, i) => (i === idx ? card : c)) : [...list, card]
      return { ...(old || {}), cards: next }
    })
  }, [queryClient])

  const openEditor = useCallback(({
    card = null, message = null, parent = null, role = 'author', item = null, text = null, desiredState = 'draft',
  } = {}) => {
    const title = message
      ? '编辑消息'
      : desiredState === 'final'
        ? '确认作者定稿'
        : role === 'reviewer'
          ? '粘贴审稿人新回复'
          : parent
            ? '回复讨论'
            : card || item ? '围绕审稿意见讨论' : '新建讨论'
    setDrawerId(null) // 编辑器是全屏焦点，先撤掉详情抽屉，离开后不会留下拦截点击的遮罩
    setEditing({
      key: message
        ? `edit:${message.id}`
        : `new:${card?.card_id || item?.key || reviewer}:${parent?.id || ''}:${role}:${desiredState}`,
      card_id: card?.card_id,
      revision: card?.revision,
      message_id: message?.id,
      parent: parent || null,
      item,
      pendingId: crypto.randomUUID(),
      reviewer: cardReviewer(card || {}) || item?.reviewer || (reviewer !== 'all' ? reviewer : reviewers[0]?.id || ''),
      role: message?.role || role,
      state: message?.state || desiredState,
      initialText: message?.text || text || '',
      title,
      dirty: false,
    })
    setFormError('')
  }, [reviewer, reviewers])

  const saveEditing = useCallback(async ({ text, role, state, reviewer: rev }) => {
    if (!editing) return
    const t = String(text || '').trim()
    if (!t) return
    setFormError('')
    setSaving(true)
    try {
      let payload
      if (editing.message_id) {
        const old = messagesOf(findCard(editing.card_id)).find((m) => m.id === editing.message_id)
        if (old?.submitted && old.role !== 'reviewer' && (old.text !== t || state !== 'final')) {
          throw new Error('这条消息已标记粘贴 OpenReview。请先撤销已粘贴标记，再编辑正文或退回草稿，避免提交记录与内容不一致。')
        }
        payload = await patchReviewComment(editing.message_id, {
          card_id: editing.card_id,
          revision: editing.revision,
          patch: { text: t, state: role === 'reviewer' ? 'final' : state },
        })
      } else {
        const item = editing.item
        payload = await addReviewComment({
          ...(editing.card_id
            ? { card_id: editing.card_id, revision: editing.revision }
            : {
                review: {
                  key: item?.key || `${rev}|discussion`,
                  reviewer: rev,
                  author: role === 'ai' ? 'ai' : 'human',
                  quote: item?.en || '',
                  text: '',
                  title: item?.zh || '后续讨论',
                },
              }),
          message: {
            id: editing.pendingId,
            role,
            text: t,
            state: role === 'reviewer' ? 'final' : state,
            submitted: false,
            ...(editing.parent ? { parent_id: editing.parent.id } : {}),
          },
        })
      }
      mergeCard(payload)
      setEditing(null)
      notify('已保存到卡片')
    } catch (err) {
      setFormError(`${err.message}\n输入已保留，尚未保存。`)
      if (err.conflict) {
        await queryClient.invalidateQueries({ queryKey: WS_KEY })
        // 拿最新 revision,输入不动,人核对后重试
        queryClient.fetchQuery({ queryKey: WS_KEY, staleTime: 0 }).then((data) => {
          const fresh = (data?.cards || []).find((c) => String(c.card_id) === String(editing.card_id))
          setEditing((e) => (e ? { ...e, revision: fresh?.revision ?? e.revision } : e))
        }).catch(() => {})
      }
    } finally {
      setSaving(false)
    }
  }, [editing, findCard, mergeCard, notify, queryClient])

  const patchMessage = useCallback(async (card, message, patch) => {
    if (savingIds.size) { notify('正在保存，请稍候'); return }
    if (message.submitted && patch.state === 'draft') {
      setPageError('这条消息已标记粘贴 OpenReview。请先撤销已粘贴标记，再退回草稿。')
      return
    }
    setSavingIds((s) => new Set(s).add(message.id))
    setPageError('')
    try {
      const payload = await patchReviewComment(message.id, {
        card_id: card.card_id,
        revision: card.revision,
        patch,
      })
      mergeCard(payload)
      notify('卡片已更新')
    } catch (err) {
      setPageError(err.message)
      if (err.conflict) await queryClient.invalidateQueries({ queryKey: WS_KEY })
    } finally {
      setSavingIds((s) => {
        const n = new Set(s)
        n.delete(message.id)
        return n
      })
    }
  }, [mergeCard, notify, queryClient, savingIds.size])

  // 剪贴板失败(浏览器拒绝权限)退回 textarea 手动复制
  const copy = useCallback(async (text, label = '内容') => {
    if (!text) { notify('没有可复制的内容'); return }
    try {
      await navigator.clipboard.writeText(text)
      notify(`${label}已复制`)
    } catch {
      setCopyFallback({ text, label })
    }
  }, [notify])

  const threadAction = useCallback((card) => (action, m) => {
    switch (action) {
      case 'comment': openEditor({ card }); break
      case 'paste-reviewer': openEditor({ card, role: 'reviewer' }); break
      case 'adopt-draft': openEditor({ card, text: card.review?.draft }); break
      case 'path': copy(card.path, '卡片路径'); break
      case 'reply': if (m) openEditor({ card, parent: m }); break
      case 'edit':
        if (!m) break
        if (card.review?.kind === 'response') openComposerEdit(card, m)
        else openEditor({ card, message: m })
        break
      case 'author-final': if (m) openEditor({ card, parent: m, role: 'author', text: m.text, desiredState: 'final' }); break
      case 'copy': if (m) copy(m.text, '定稿'); break
      case 'toggle-final': if (m) patchMessage(card, m, { state: m.state === 'final' ? 'draft' : 'final' }); break
      case 'submitted': if (m) patchMessage(card, m, { submitted: !m.submitted }); break
      default: break
    }
  }, [copy, openEditor, patchMessage])

  const startDiscussion = (itemKey) => {
    const item = items.find((i) => i.key === itemKey)
    if (item) openEditor({ item })
  }
  const openCard = (card) => setDrawerId(card.card_id)

  /* ---------------- 回复规划: OpenReview 对齐的合并评论 ---------------- */

  const primaryMsg = (card) => messagesOf(card).find((m) => m.role !== 'reviewer') || messagesOf(card)[0] || null

  // 从建议分组创建一条主题级回复卡(review.kind=response, 卡片即事实源)
  const openComposerNew = useCallback((sug) => {
    setDrawerId(null)
    const refs = (sug.covers || []).map((k) => {
      const it = items.find((i) => i.key === k)
      return `${shortRef(k)} ${truncate(it?.zh || '', 40)}`
    }).join('\n')
    setComposerError('')
    setComposer({
      mode: 'create',
      title: sug.title || '',
      text: '',
      role: 'author',
      state: 'draft',
      readers: [...COMMENT.defaultReaders],
      covers: sug.covers || [],
      reviewer: sug.reviewer === 'all' ? (reviewers[0]?.id || '') : sug.reviewer,
      scope: sug.scope || 'reviewer',
      planId: sug.id,
      context: `${sug.note || ''}${refs ? `\n\n归纳意见：\n${refs}` : ''}`,
      pendingId: crypto.randomUUID(),
      dirty: false,
    })
  }, [items, reviewers])

  // 编辑已落卡回复的某条评论(默认主评论), 保留 readers/title/signatures
  const openComposerEdit = useCallback((card, message = null) => {
    setDrawerId(null)
    const msg = message || primaryMsg(card)
    if (!msg) { openComposerNew({ id: card.review?.plan_id || `${cardReviewer(card)}|custom`, title: card.review?.title, covers: card.review?.covers || [], reviewer: cardReviewer(card), scope: card.review?.scope || 'reviewer', note: '' }); return }
    setComposerError('')
    setComposer({
      mode: 'edit',
      card_id: card.card_id,
      message_id: msg.id,
      revision: card.revision,
      title: msg.title || card.review?.title || '',
      text: msg.text || '',
      role: msg.role || 'author',
      state: msg.state || 'draft',
      readers: msg.readers || [...COMMENT.defaultReaders],
      covers: card.review?.covers || [],
      reviewer: cardReviewer(card),
      context: card.review?.title || '',
      wasSubmitted: !!msg.submitted && msg.role !== 'reviewer',
      originalText: msg.text || '',
      dirty: false,
    })
  }, [])

  const saveComposer = useCallback(async (payload) => {
    if (!composer) return
    setComposerError('')
    setSaving(true)
    try {
      let result
      if (composer.mode === 'edit') {
        if (composer.wasSubmitted && (payload.text !== composer.originalText || payload.state !== 'final')) {
          throw new Error('这条评论已标记粘贴 OpenReview。请先撤销已粘贴标记，再改正文或退回草稿，避免提交记录与内容不一致。')
        }
        result = await patchReviewComment(composer.message_id, {
          card_id: composer.card_id,
          revision: composer.revision,
          patch: {
            text: payload.text, state: payload.state,
            title: payload.title, readers: payload.readers, signatures: payload.signatures,
          },
        })
      } else {
        const rev = composer.reviewer
        result = await addReviewComment({
          review: {
            kind: 'response',
            key: `${rev}|response|${composer.planId}`,
            reviewer: rev,
            title: payload.title || composer.title || 'Rebuttal 回复',
            covers: composer.covers,
            scope: composer.scope,
            plan_id: composer.planId,
            author: payload.role === 'ai' ? 'ai' : 'human',
          },
          message: {
            id: composer.pendingId,
            role: payload.role,
            text: payload.text,
            state: payload.state,
            submitted: false,
            title: payload.title,
            readers: payload.readers,
            signatures: payload.signatures,
          },
        })
      }
      mergeCard(result)
      setComposer(null)
      notify('已保存到回复卡')
    } catch (err) {
      setComposerError(`${err.message}\n输入已保留，尚未保存。`)
      if (err.conflict) {
        await queryClient.invalidateQueries({ queryKey: WS_KEY })
        queryClient.fetchQuery({ queryKey: WS_KEY, staleTime: 0 }).then((data) => {
          const fresh = (data?.cards || []).find((c) => String(c.card_id) === String(composer.card_id))
          setComposer((c) => (c ? { ...c, revision: fresh?.revision ?? c.revision } : c))
        }).catch(() => {})
      }
    } finally {
      setSaving(false)
    }
  }, [composer, mergeCard, notify, queryClient])

  // 回复规划里对主评论的快捷操作(定稿/复制/标记已粘贴)
  const planMessageAction = useCallback((card, action, m) => {
    if (action === 'copy') copy(m.text, '定稿')
    else if (action === 'toggle-final') patchMessage(card, m, { state: m.state === 'final' ? 'draft' : 'final' })
    else if (action === 'submitted') patchMessage(card, m, { submitted: !m.submitted })
  }, [copy, patchMessage])

  /* ---------------- 原始镜像 → 整理索引 / 就地回应 ---------------- */

  const locateInPlan = useCallback((key) => {
    const entry = planEntries.find((e) => e.sug.covers.includes(key))
    if (!entry) { notify('这条意见暂未归入主题 comment'); return }
    setReviewer(entry.sug.reviewer)
    setTopic(entry.sug.topicIds[0] || 'all')
    setView('plan')
    setTimeout(() => {
      const el = document.querySelector(`[data-plan-id="${CSS.escape(entry.sug.id)}"]`)
      if (el) {
        el.scrollIntoView({ block: 'center', behavior: 'smooth' })
        el.classList.add('rv-mirror-located')
        setTimeout(() => el.classList.remove('rv-mirror-located'), 2400)
      }
    }, 300)
  }, [planEntries, notify])

  const writeCommentFor = useCallback((r) => {
    openComposerNew({
      id: `${r.id}|custom-${crypto.randomUUID().slice(0, 8)}`,
      scope: 'reviewer', reviewer: r.id,
      title: `Response to Reviewer ${r.id}`,
      covers: [], weaknessKeys: [], questionKeys: [],
      note: '从 OpenReview 原始镜像就地创建；可在正文中 @ 相关 W/Q 编号。',
    })
  }, [openComposerNew])
  const replyToItem = useCallback((card) => {
    if (card) openEditor({ card })
    else notify('请先为这条原始意见建立讨论卡')
  }, [openEditor, notify])
  const pasteReviewerFollowup = useCallback((card) => {
    if (card) openEditor({ card, role: 'reviewer' })
    else notify('未找到这位审稿人的原始卡片')
  }, [openEditor, notify])

  /* ---------------- 渲染 ---------------- */

  // meta 没挂载: 引导初始化,而不是把后端路径当成 404 报错甩给用户。
  const initMeta = async () => {
    try {
      const res = await fetch('/api/review/meta/init', { method: 'POST' })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`)
      await metaQuery.refetch()
      notify('审稿数据目录已初始化，可以开始记录审稿意见了')
    } catch (error) {
      notify(`初始化失败：${error.message}`)
    }
  }

  if (meta && meta.mounted === false) {
    return (
      <div className="rv-root" data-skin={skin}>
        <div className="rv-main rv-empty-module">
          <h1>审稿工作台</h1>
          <div className="rv-panel rv-empty">
            <p>这个项目还没有审稿数据。先建立空的审稿档案，再记录审稿人意见或委员会反馈。</p>
            <p className="rv-muted">
              数据位置：<code>{meta.path}</code>（属于项目数据区，可以直接用 Git 管理）
            </p>
            <div className="rv-empty-actions">
              <button className="rv-primary" type="button" onClick={initMeta}>初始化审稿模块</button>
              <span className="rv-muted">不会生成任何虚构的审稿人或意见。</span>
            </div>
          </div>
        </div>
        {toast && <div className="rv-toast" role="status">{toast}</div>}
      </div>
    )
  }

  if (metaQuery.isError && !meta) {
    return (
      <div className="rv-root" data-skin={skin}>
        <div className="rv-main rv-empty-module">
          <h1>审稿工作台</h1>
          <div className="rv-panel rv-empty">
            <p>未挂载审稿模块：把审稿 meta JSON 放到 REVIEW_META_FILE 指向的路径。</p>
            <p className="rv-muted">（后端返回：{metaQuery.error.message}）</p>
          </div>
        </div>
        {toast && <div className="rv-toast" role="status">{toast}</div>}
      </div>
    )
  }

  const banner = pageError
    || (wsQuery.isError && !wsQuery.data
      ? `无法连接本地卡片服务。${wsQuery.error?.message || ''}\n原始审稿仍可阅读；新内容需保存成功后才会出现在讨论中。`
      : '')

  const donePct = goalTotal ? Math.round((goalCounts.submitted / goalTotal) * 100) : 0

  return (
    <div className="rv-root" data-skin={skin} data-language={language}>
      <div className="rv-main">
        {/* ---- 目标横幅: 一眼看到 rebuttal 主目标、进度与截止时间 ---- */}
        <header className="rv-goal">
          <div className="rv-goal-left">
            <div className="rv-breadcrumb">
              ICLR 2027 <span aria-hidden="true">/</span> Submission #{meta?.meta?.submission || '—'}
              <span aria-hidden="true">/</span> Rebuttal
            </div>
            <h1>Rebuttal 工作台</h1>
            <p className="rv-goal-mission">
              {deadline?.goal || '完成作者回复'}：把 {items.length} 条 Q/W 归纳为 {goalTotal} 条主题级 comment，定稿并贴到 OpenReview。
            </p>
          </div>
          <div className="rv-goal-right">
            {deadline && (
              <div className={`rv-deadline ${deadline.days <= 3 ? 'rv-deadline-hot' : ''}`}
                title={deadline.when.toLocaleString('zh-CN')}>
                <small>{deadline.label}</small>
                <strong>{deadline.days > 0 ? `剩 ${deadline.days} 天` : deadline.days === 0 ? '今天截止' : '已过期'}</strong>
              </div>
            )}
            <div className="rv-goal-progress">
              <div className="rv-goal-progress-top">
                <span>回应进度</span>
                <strong>{goalCounts.submitted}<small>/{goalTotal} · {donePct}%</small></strong>
              </div>
              <SegBar counts={goalCounts} total={goalTotal} tall />
              <div className="rv-goal-legend">
                <span><i className="rv-seg rv-st-done" />已粘贴 {goalCounts.submitted}</span>
                <span><i className="rv-seg rv-st-final" />定稿待贴 {goalCounts.final}</span>
                <span><i className="rv-seg rv-st-active" />草稿中 {goalCounts.active}</span>
                <span><i className="rv-seg rv-st-todo" />未起草 {goalCounts.todo}</span>
              </div>
            </div>
          </div>
        </header>

        {/* ---- 工具行: 搜索 / 同步 / 新建 / 皮肤 ---- */}
        <div className="rv-header-tools">
          <input
            className="rv-search"
            type="search"
            placeholder="搜索审稿意见、讨论与回复…"
            aria-label="搜索审稿意见、讨论与回复"
            value={query}
            onChange={(e) => onQuery(e.target.value)}
          />
          <button onClick={() => wsQuery.refetch()} disabled={wsQuery.isFetching}>↻ 同步</button>
          <span className={`rv-sync ${wsQuery.isError ? 'rv-off' : ''}`} role="status">
            <span className="rv-dot" />
            {wsQuery.isError
              ? '连接失败 · 未保存到服务器'
              : wsQuery.dataUpdatedAt
                ? `已同步 · ${stamp(wsQuery.dataUpdatedAt)}`
                : '连接中'}
          </span>
          {meta?.meta?.url && (
            <a className="rv-openreview" href={meta.meta.url} target="_blank" rel="noreferrer">OpenReview ↗</a>
          )}
          <button
            className="rv-skin-toggle"
            title="切换审稿模块皮肤（融入看板 / 旧版亮纸）"
            onClick={() => setSkin(skin === 'longcarve' ? 'paper' : 'longcarve')}
          >
            皮肤：{skin === 'longcarve' ? '雕龙简' : '旧纸面'}
          </button>
          <button className="rv-primary" onClick={() => openEditor()}>＋ 新建讨论</button>
        </div>

        {/* ---- 视图切换 + 审稿人筛选 ---- */}
        <div className="rv-viewbar">
          <div className="rv-viewtabs" role="tablist" aria-label="视图模式">
            {VIEWS.map(([k, label, hint]) => (
              <button key={k} role="tab" aria-selected={view === k} title={hint}
                className={`rv-viewtab ${view === k ? 'active' : ''}`} onClick={() => setView(k)}>
                {label}
                {k === 'focus' && visiblePlanEntries.some((e) => e.stage !== 'submitted') && (
                  <span className="rv-viewtab-badge">{visiblePlanEntries.filter((e) => e.stage !== 'submitted').length}</span>
                )}
              </button>
            ))}
          </div>
          <div className="rv-rstrip" role="group" aria-label="审稿人筛选">
            <button type="button" className={`rv-rchip ${reviewer === 'all' ? 'active' : ''}`} onClick={() => pickReviewer('all')}>
              全部
            </button>
            {reviewers.map((r) => {
              const ri = ratingInfo(r.rating)
              const ci = confidenceInfo(r.confidence)
              return (
                <button type="button" key={r.id} className={`rv-rchip ${reviewer === r.id ? 'active' : ''}`}
                  onClick={() => pickReviewer(r.id)} title={`${ri.zh}（${ri.en}）· 信心 ${ci.value}/${ci.max}`}>
                  {r.id}<small>{ri.value}/{ri.max}</small>
                </button>
              )
            })}
            {topic !== 'all' && (
              <button type="button" className="rv-rchip rv-topic-filter" onClick={() => setTopic('all')}
                title="清除主题筛选">
                {topic} ×<span aria-hidden="true"> 清除</span>
              </button>
            )}
          </div>
          <select
            className="rv-lang"
            aria-label="原始审稿显示语言"
            value={language}
            onChange={(e) => setLanguage(e.target.value)}
          >
            <option value="both">中英对照</option>
            <option value="en">English</option>
            <option value="zh">中文翻译</option>
          </select>
        </div>

        {banner && (
          <div className="rv-error" role="alert">
            <span>{banner}</span>
            <button onClick={() => setPageError('')}>知道了</button>
          </div>
        )}

        {/* ---- 原始镜像 + 整理/发布索引 ---- */}
        {view === 'mirror' && (
          <ReviewMirror reviewers={reviewers} items={items} cards={cards} reviewer={reviewer}
            onLocate={locateInPlan} onWriteComment={writeCommentFor}
            onReplyItem={replyToItem} onPasteReviewer={pasteReviewerFollowup} onJump={jumpCard} />
        )}
        {view === 'overview' && (
          <OverviewView reviewers={reviewers} topics={topics} entries={visiblePlanEntries}
            reviewer={reviewer} onPickReviewer={pickReviewer} onPickCell={pickCell} />
        )}
        {view === 'plan' && (
          <ResponsePlan reviewers={reviewers} items={items} topics={topics} cards={cards} links={links}
            suggestions={visiblePlanEntries.map((e) => e.sug)}
            onJump={jumpCard} onComposeNew={openComposerNew} onComposeEdit={openComposerEdit}
            onOpenThread={openCard} onMessageAction={planMessageAction} saving={savingIds.size > 0} />
        )}
        {view === 'focus' && (
          <FocusView groups={focusGroups} onJump={jumpCard}
            onOpenEntry={(entry) => (entry.card ? openComposerEdit(entry.card) : openComposerNew(entry.sug))} />
        )}
        {view === 'list' && (
          <ListView groups={listGroups} topics={topics} items={items}
            expanded={expanded} onToggle={toggleTopic} onToggleAll={toggleAllTopics}
            onOpen={openCard} onStart={startDiscussion} onJump={jumpCard}
            tab={tab} setTab={setTab} total={relevantCards.length + untracked.length} />
        )}

        <footer className="rv-foot">
          本地写作 · 卡片文件即事实源 · 每 5 秒同步 · 页面不会向 OpenReview 写入。
          原始审稿快照 {meta?.meta?.pulled || ''}。
        </footer>
      </div>

      {/* ---- 详情抽屉: 线程渐进披露 ---- */}
      {drawerCard && (
        <div className="rv-drawer-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) setDrawerId(null) }}>
          <aside className="rv-drawer" role="dialog" aria-modal="true"
            aria-label={`议题 #${drawerCard.card_id} 详情`}>
            <div className="rv-drawer-head">
              <button type="button" className="rv-drawer-nav" disabled={drawerIdx <= 0}
                onClick={() => setDrawerId(drawerSequence[drawerIdx - 1].card_id)} aria-label="上一条议题">←</button>
              <button type="button" className="rv-drawer-nav" disabled={drawerIdx < 0 || drawerIdx >= drawerSequence.length - 1}
                onClick={() => setDrawerId(drawerSequence[drawerIdx + 1].card_id)} aria-label="下一条议题">→</button>
              <div className="rv-drawer-title">
                <strong>
                  {/critical_weaknesses|questions_for_authors/.test(drawerCard.review?.key || '') && (
                    <span className={`rv-refbadge ${drawerCard.review.key.includes('critical_weaknesses') ? 'rv-ref-w' : 'rv-ref-q'}`}>
                      {shortRef(drawerCard.review.key)}
                    </span>
                  )} 原始意见
                </strong>
                <small>Reviewer {cardReviewer(drawerCard)} · 存储卡 #{drawerCard.card_id} · {drawerIdx >= 0 ? `${drawerIdx + 1}/${drawerSequence.length}` : ''}</small>
              </div>
              <StagePill stage={stageOf(drawerCard)} />
              <button type="button" className="rv-cardjump" title={`在 Board 中打开卡片 #${drawerCard.card_id}`}
                onClick={() => jumpCard(drawerCard.card_id)}>原卡 #{drawerCard.card_id} ↗</button>
              <button type="button" className="rv-dialog-close" onClick={() => setDrawerId(null)} aria-label="关闭详情">×</button>
            </div>
            <div className="rv-drawer-body">
              <ThreadView card={drawerCard} topics={topicsFor(drawerCard.review?.key, topics)} items={items}
                saving={savingIds.size > 0} onAction={threadAction(drawerCard)} hideHead />
            </div>
          </aside>
        </div>
      )}

      {editing && (
        <div
          className="rv-overlay"
          onPointerDown={(e) => { if (e.target === e.currentTarget && !saving) setEditing(null) }}
        >
          <EditorForm
            key={editing.key}
            editing={editing}
            reviewers={reviewers}
            saving={saving}
            error={formError}
            onClose={() => setEditing(null)}
            onDirty={() => setEditing((e) => (e ? { ...e, dirty: true } : e))}
            onSave={saveEditing}
          />
        </div>
      )}

      {composer && (
        <div
          className="rv-overlay"
          onPointerDown={(e) => { if (e.target === e.currentTarget && !saving) setComposer(null) }}
        >
          <CommentComposer
            key={composer.mode === 'edit' ? `edit:${composer.message_id}` : `new:${composer.planId}`}
            draft={composer}
            saving={saving}
            error={composerError}
            onClose={() => setComposer(null)}
            onDirty={() => setComposer((c) => (c ? { ...c, dirty: true } : c))}
            onSave={saveComposer}
          />
        </div>
      )}

      {copyFallback && (
        <div
          className="rv-overlay"
          onPointerDown={(e) => { if (e.target === e.currentTarget) setCopyFallback(null) }}
        >
          <div className="rv-dialog" role="dialog" aria-modal="true" aria-label={`复制${copyFallback.label}`}>
            <div className="rv-dialog-head">
              <h2>复制{copyFallback.label}</h2>
              <button type="button" className="rv-dialog-close" onClick={() => setCopyFallback(null)} aria-label="关闭">×</button>
            </div>
            <div className="rv-dialog-body">
              <p className="rv-dialog-note">浏览器未授予剪贴板权限，请按 Ctrl/Cmd + C 复制所选文字。</p>
              <textarea
                readOnly
                rows="9"
                value={copyFallback.text}
                ref={(el) => { if (el) el.select() }}
              />
              <div className="rv-dialog-footer">
                <button onClick={() => setCopyFallback(null)}>关闭</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {toast && <div className="rv-toast" role="status">{toast}</div>}
    </div>
  )
}
