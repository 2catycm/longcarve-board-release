// 回复规划视图 —— 把原始 Q/W 按 Q↔W 二分图的连通分量归纳成 comment(8h 初步回复可达)。
// comment 粒度 = 一个连通分量: 一个 W 带多个 Q(一次答完), 或多个 W 共用一个 Q(该 Q 只答一次)。
// 原始 Q/W 编号保留并可跳转卡片。
// 建议分组未持久化; 点"创建回复卡"才落成 review.kind=response 的卡片(卡片即事实源)。
// 核心原则: 逐个 Question 明确回答(Answer), 逐个 Weakness 检查是否真正消除(Resolve), Answer ≠ Resolve。

import { Fragment, useMemo } from 'react'
import { renderMd } from '../md.js'
import {
  buildSuggestedPlan, buildQWGraph, shortRef, ratingInfo, subInfo, confidenceInfo,
} from './reviewPolicy.js'

const messagesOf = (c) => (Array.isArray(c?.messages) ? c.messages : [])
const truncate = (s, n) => { const t = String(s ?? ''); return t.length > n ? `${t.slice(0, n)}…` : t }
const respStage = (card) => {
  const list = messagesOf(card)
  if (list.some((m) => m.role === 'author' && m.submitted)) return 'submitted'
  if (list.some((m) => m.role === 'author' && m.state === 'final')) return 'final'
  if (list.length) return 'active'
  return 'todo'
}
const STAGE_LABEL = { todo: '未起草', active: '草稿中', final: '定稿待贴', submitted: '已粘贴' }
const STAGE_CLS = { todo: 'rv-st-todo', active: 'rv-st-active', final: 'rv-st-final', submitted: 'rv-st-done' }
const primaryMsg = (card) => messagesOf(card).find((m) => m.role !== 'reviewer') || messagesOf(card)[0] || null

function CardJump({ cardId, onJump, label = '卡' }) {
  if (cardId == null) return null
  return (
    <button type="button" className="rv-cardjump" title={`在 Board 中打开卡片 #${cardId}（存储定位，不是审稿问题编号）`}
      onClick={(e) => { e.stopPropagation(); onJump(cardId) }}>
      {label} #{cardId} ↗
    </button>
  )
}

// W/Q 是审稿人的问题顺序编号，是内容与回复的主引用；与存储卡片编号严格分开。
function RefBadge({ k }) {
  const isW = String(k).includes('critical_weaknesses')
  return <span className={`rv-refbadge ${isW ? 'rv-ref-w' : 'rv-ref-q'}`} title={k}>{shortRef(k)}</span>
}

// 一条原始 Q/W 的覆盖行: 醒目的审稿编号 + 中文摘要 + 弱化的存储卡片链接
function CoverRow({ k, items, keyToCard, onJump }) {
  const item = items.find((i) => i.key === k)
  const card = keyToCard.get(k)
  const isW = String(k).includes('critical_weaknesses')
  return (
    <div className={`rv-cover-row ${isW ? 'rv-cover-w' : 'rv-cover-q'}`}>
      <RefBadge k={k} />
      <span className="rv-cover-text" title={item?.zh || ''}>{truncate(item?.zh || k, 70)}</span>
      <CardJump cardId={card?.card_id} onJump={onJump} label="原卡" />
    </div>
  )
}

// Q↔W 二分图的邻接矩阵: 行 = 该审稿人的 Weakness, 列 = 他的 Question。
// 一个点 = "这条 Q 就是在追问这条 W"。同一行多点 = 一个 W 要答多个 Q；
// 同一列多点 = 多个 W 共用一个 Q（只答一次，两处都引用）。这就是合并 comment 的依据。
function BipartiteMatrix({ reviewers, items, links }) {
  const graph = useMemo(() => buildQWGraph(reviewers, items, links), [reviewers, items, links])
  const has = (a, b) => graph.edges.some((e) => e.w === a && e.q === b)
  return (
    <div className="rv-panel rv-bigraph-panel">
      <div className="rv-panel-head">
        Q ↔ W 对应关系（二分图邻接矩阵）
        <span className="rv-panel-hint">
          一行里的多个点 = 一个 Weakness 被多个 Question 追问；同列多个点 = 多个 Weakness 共用一个 Question。
          同一连通分量只写一条 comment。
        </span>
      </div>
      <div className="rv-bigraph-body">
        {graph.groups.filter((g) => g.components.some((c) => c.weaknessKeys.length || c.questionKeys.length)).map((g) => {
          const ws = g.components.flatMap((c) => c.weaknessKeys)
          const qs = g.components.flatMap((c) => c.questionKeys)
          const compOf = (k) => g.components.findIndex((c) => c.weaknessKeys.includes(k) || c.questionKeys.includes(k))
          const colors = ['#a8402f', '#4568db', '#26836b', '#a87921', '#7a3d63', '#3b6478', '#5c6b32', '#8a4b2f']
          return (
            <div className="rv-bigraph" key={g.reviewer}>
              <div className="rv-bigraph-head">
                <span className="rv-avatar">{String(g.reviewer).slice(0, 2)}</span>
                <strong>Reviewer {g.reviewer}</strong>
                <span className="rv-muted">{g.components.length} 条 comment · {ws.length} W · {qs.length} Q</span>
              </div>
              <div className="rv-bigraph-grid" style={{ gridTemplateColumns: `56px repeat(${qs.length}, minmax(38px, 1fr))` }}>
                <span className="rv-bigraph-corner" />
                {qs.map((q) => (
                  <span key={q} className="rv-bigraph-qhead" title={items.find((i) => i.key === q)?.zh}>
                    <span className="rv-refbadge rv-ref-q">{shortRef(q)}</span>
                  </span>
                ))}
                {ws.map((w) => (
                  <Fragment key={w}>
                    <span className="rv-bigraph-whead" title={items.find((i) => i.key === w)?.zh}>
                      <span className="rv-refbadge rv-ref-w">{shortRef(w)}</span>
                    </span>
                    {qs.map((q) => {
                      const on = has(w, q)
                      const same = on && compOf(w) === compOf(q)
                      return (
                        <span key={`${w}|${q}`}
                          className={`rv-bigraph-cell ${on ? 'rv-on' : ''} ${same ? 'rv-same' : ''}`}
                          style={on ? { '--rv-edge': colors[compOf(w) % colors.length] } : undefined}
                          title={on
                            ? `${shortRef(w)} ← ${shortRef(q)}：同一条 comment（#${compOf(w) + 1}）内一次答完`
                            : `${shortRef(w)} 与 ${shortRef(q)} 无直接对应`}>
                          {on ? '●' : ''}
                        </span>
                      )
                    })}
                  </Fragment>
                ))}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

function CommentCard({ sug, card, items, keyToCard, onJump, onComposeNew, onComposeEdit, onOpenThread, onMessageAction, saving }) {
  const materialized = !!card
  const stage = materialized ? respStage(card) : 'todo'
  const msg = materialized ? primaryMsg(card) : null
  const annCard = keyToCard.get(sug.covers[0])
  return (
    <section className={`rv-comment-card ${materialized ? 'rv-comment-live' : ''} ${STAGE_CLS[stage]}`} data-plan-id={sug.id}>
      <div className="rv-comment-head">
        <span className={`rv-pill rv-stage ${STAGE_CLS[stage]}`}>{materialized ? STAGE_LABEL[stage] : '建议'}</span>
        <span className="rv-comment-refs" aria-label="本条评论覆盖的审稿问题编号">
          {sug.covers.map((k) => <RefBadge key={k} k={k} />)}
        </span>
        <h3>{sug.title}</h3>
        {sug.scope === 'general'
          ? <span className="rv-pill rv-blue">所有审稿人</span>
          : <span className="rv-pill">Reviewer {sug.reviewer}</span>}
        {materialized && <CardJump cardId={card.card_id} onJump={onJump} label="回复卡" />}
      </div>

      {sug.links?.length > 0 && (
        <div className="rv-pairmap" aria-label="该 comment 内的 Q 与 W 对应关系">
          <span className="rv-pairmap-label">对应关系</span>
          {sug.links.map((e) => (
            <span key={`${e.w}|${e.q}`} className="rv-pair" title={e.why || ''}>
              <RefBadge k={e.w} /><span className="rv-pair-arrow" aria-hidden="true">←</span><RefBadge k={e.q} />
            </span>
          ))}
        </div>
      )}

      {(sug.weaknessKeys.length > 0 || sug.questionKeys.length > 0) && (
        <div className="rv-cover-map">
          {sug.weaknessKeys.length > 0 && (
            <div className="rv-cover-group">
              <div className="rv-cover-group-label">要消除的 Weakness</div>
              {sug.weaknessKeys.map((k) => <CoverRow key={k} k={k} items={items} keyToCard={keyToCard} onJump={onJump} />)}
            </div>
          )}
          {sug.questionKeys.length > 0 && (
            <div className="rv-cover-group">
              <div className="rv-cover-group-label">要回答的 Question</div>
              {sug.questionKeys.map((k) => <CoverRow key={k} k={k} items={items} keyToCard={keyToCard} onJump={onJump} />)}
            </div>
          )}
        </div>
      )}
      <p className="rv-comment-note">{sug.note}</p>

      {materialized && msg && (
        <div className="rv-comment-draft">
          <div className="rv-comment-draft-top">
            <span className="rv-name">{msg.role === 'ai' ? 'AI 草稿' : msg.role === 'reviewer' ? '审稿人' : '作者回复'}</span>
            {msg.title && <span className="rv-comment-title">{truncate(msg.title, 60)}</span>}
            {msg.submitted && <span className="rv-pill rv-green">已粘贴 OpenReview</span>}
          </div>
          <div className="rv-markdown rv-comment-body" dangerouslySetInnerHTML={{ __html: renderMd(truncate(msg.text, 400)) }} />
          <div className="rv-comment-actions">
            <button onClick={() => onComposeEdit(card)}>编辑评论</button>
            <button onClick={() => onOpenThread(card)}>查看线程</button>
            {msg.role === 'author' && (
              <button disabled={saving} onClick={() => onMessageAction(card, 'toggle-final', msg)}>
                {msg.state === 'final' ? '退回草稿' : '设为定稿'}
              </button>
            )}
            {msg.role === 'author' && msg.state === 'final' && (
              <>
                <button className="rv-copy-final" onClick={() => onMessageAction(card, 'copy', msg)}>⧉ 复制定稿</button>
                <button disabled={saving} onClick={() => onMessageAction(card, 'submitted', msg)}>
                  {msg.submitted ? '撤销已粘贴' : '标记已粘贴'}
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {!materialized && (
        <div className="rv-comment-actions">
          <button className="rv-primary" onClick={() => onComposeNew(sug)}>＋ 创建回复卡</button>
          {annCard && <span className="rv-muted rv-comment-hint">将新建一张回复卡，归纳上述 {sug.covers.length} 条意见</span>}
        </div>
      )}
    </section>
  )
}

export default function ResponsePlan({
  reviewers, items, topics, cards, links = [], suggestions = null,
  onJump, onComposeNew, onComposeEdit, onOpenThread, onMessageAction, saving,
}) {
  const computedSuggestions = useMemo(
    () => buildSuggestedPlan(reviewers, items, topics, links), [reviewers, items, topics, links],
  )
  const suggested = suggestions || computedSuggestions
  const responseCards = useMemo(() => cards.filter((c) => c.review?.kind === 'response'), [cards])
  const byPlan = useMemo(() => {
    const m = new Map()
    responseCards.forEach((c) => { if (c.review?.plan_id) m.set(c.review.plan_id, c) })
    return m
  }, [responseCards])
  const keyToCard = useMemo(() => {
    const m = new Map()
    cards.filter((c) => c.review?.kind !== 'response' && c.review?.key).forEach((c) => m.set(c.review.key, c))
    return m
  }, [cards])

  const general = suggested.filter((s) => s.scope === 'general')
  const savedCount = Math.max(0, items.filter((i) => i.field === 'questions_for_authors' || i.field === 'critical_weaknesses').length
    - suggested.filter((s) => s.scope !== 'general').length)
  const createdCount = responseCards.length
  const postedCount = responseCards.filter((c) => respStage(c) === 'submitted').length
  const avgRating = reviewers.length
    ? (reviewers.reduce((a, r) => a + Number(r.rating || 0), 0) / reviewers.length)
    : 0

  return (
    <div className="rv-plan">
      <div className="rv-plan-intro">
        <div className="rv-plan-intro-main">
          <h2>回复规划 · 一条 Comment 一个 Q↔W 连通分量</h2>
          <p>
            原始 {items.length} 条 Q/W 不必逐条单独回复——那样会发出几十条评论、涣散审稿人注意力，8 小时内也做不完。
            这里按 Q↔W 对应关系把它们归成 <b>{suggested.length}</b> 条 comment：一个 Weakness 被多个 Question 追问时一条答完，
            多个 Weakness 共用一个 Question 时该 Question 只答一次、两处 W 都引用它。
          </p>
          <p className="rv-plan-principle">
            <b>Answer ≠ Resolve：</b>逐个 Question 明确回答，再逐个 Critical Weakness 检查是否真正消除，最后从 AC 视角判断拒稿理由是否仍成立。
          </p>
        </div>
        <div className="rv-plan-stats">
          <div className="rv-plan-stat"><small>当前均分</small><strong>{avgRating.toFixed(1)}<span>/4</span></strong><em>{ratingInfo(Math.round(avgRating)).zh}</em></div>
          <div className="rv-plan-stat"><small>已建回复卡</small><strong>{createdCount}<span>/{suggested.length}</span></strong></div>
          <div className="rv-plan-stat"><small>已粘贴</small><strong>{postedCount}</strong></div>
          <div className="rv-plan-stat" title="若按一问一条回复，条数会变成这个数">
            <small>合并省下的评论</small><strong>{savedCount}</strong>
          </div>
        </div>
      </div>

      <BipartiteMatrix reviewers={reviewers} items={items} links={links} />

      {general.length > 0 && (
        <section className="rv-plan-section">
          <div className="rv-plan-section-head"><span className="rv-pill rv-blue">总回复</span> 先发一条所有审稿人可见的 General Response</div>
          {general.map((sug) => (
            <CommentCard key={sug.id} sug={sug} card={byPlan.get(sug.id)} items={items} keyToCard={keyToCard}
              onJump={onJump} onComposeNew={onComposeNew} onComposeEdit={onComposeEdit}
              onOpenThread={onOpenThread} onMessageAction={onMessageAction} saving={saving} />
          ))}
        </section>
      )}

      {reviewers.filter((r) => suggested.some((s) => s.reviewer === r.id)).map((r) => {
        const ri = ratingInfo(r.rating)
        const ci = confidenceInfo(r.confidence)
        const subs = ['soundness', 'presentation', 'informativeness'].map((f) => subInfo(f, r[f])).filter(Boolean)
        const sugs = suggested.filter((s) => s.reviewer === r.id)
        return (
          <section className="rv-plan-section" key={r.id}>
            <div className="rv-plan-reviewer-head">
              <span className="rv-avatar">{String(r.id).slice(0, 2)}</span>
              <strong>Response to Reviewer {r.id}</strong>
              <span className={`rv-rating-badge rv-tone-${ri.tone}`} title={`${ri.en} · ${ri.value}/${ri.max}`}>
                {ri.value}/{ri.max} · {ri.zh}
              </span>
              <span className="rv-plan-conf" title={ci.label}>信心 {ci.value}/{ci.max}</span>
              <span className="rv-plan-subs">
                {subs.map((s) => (
                  <span key={s.en} className="rv-subchip" title={`${s.en} ${s.value}/${s.max} · ${s.label}`}>{s.zh} {s.value}/{s.max}</span>
                ))}
              </span>
            </div>
            {sugs.map((sug) => (
              <CommentCard key={sug.id} sug={sug} card={byPlan.get(sug.id)} items={items} keyToCard={keyToCard}
                onJump={onJump} onComposeNew={onComposeNew} onComposeEdit={onComposeEdit}
                onOpenThread={onOpenThread} onMessageAction={onMessageAction} saving={saving} />
            ))}
          </section>
        )
      })}
    </div>
  )
}
