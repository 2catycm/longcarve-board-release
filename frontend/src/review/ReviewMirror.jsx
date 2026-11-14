// OpenReview 原始镜像 —— 与主题整理并行的另一套索引。
// 保留每位审稿人的原始表达顺序: Summary → Strengths → Weaknesses → Questions → Rating → Comments。
// 中心双语逐段对照; W/Q 的完整原文与译文来自 meta.items, 不用整理摘要替代。
// 翻译策略: 有译文默认保留; 新出现的缺译文本自动调用 Board AI; 手动“重译”才覆盖同 hash 缓存。

import { useEffect, useMemo, useRef, useState } from 'react'
import { renderMd } from '../md.js'
import { ratingInfo, subInfo, confidenceInfo, shortRef } from './reviewPolicy.js'
import { translateReviewText } from './reviewApi.js'

const cardReviewer = (card) => card?.review?.reviewer || String(card?.review?.key || '').split('|')[0]
const truncate = (s, n) => { const t = String(s ?? ''); return t.length > n ? `${t.slice(0, n)}…` : t }

function RefBadge({ k }) {
  const isW = String(k).includes('critical_weaknesses')
  return <span className={`rv-refbadge ${isW ? 'rv-ref-w' : 'rv-ref-q'}`} title={k}>{shortRef(k)}</span>
}

function CardLink({ card, onJump, label = '原卡' }) {
  if (!card) return null
  return (
    <button type="button" className="rv-cardjump" onClick={() => onJump(card.card_id)}
      title={`在 Board 打开卡片 #${card.card_id}`}>{label} #{card.card_id} ↗</button>
  )
}

// 双语分栏拖拽手柄: 比例 20%–80%，支持 Pointer 与键盘方向键。
function DualResizer({ split, onChange }) {
  const drag = useRef(null)
  const update = (clientX) => {
    if (!drag.current) return
    const { left, width } = drag.current
    const next = ((clientX - left) / width) * 100
    onChange(Math.min(80, Math.max(20, next)))
  }
  return (
    <div
      className="rv-dual-resizer"
      role="separator"
      aria-label="拖动调整英文与中文分栏宽度"
      aria-orientation="vertical"
      aria-valuenow={Math.round(split)}
      aria-valuemin={20}
      aria-valuemax={80}
      tabIndex={0}
      title="左右拖动调整英中文宽度；也可使用方向键"
      onPointerDown={(e) => {
        e.preventDefault()
        const rect = e.currentTarget.parentElement.getBoundingClientRect()
        drag.current = { left: rect.left, width: rect.width }
        e.currentTarget.setPointerCapture(e.pointerId)
      }}
      onPointerMove={(e) => update(e.clientX)}
      onPointerUp={(e) => { drag.current = null; e.currentTarget.releasePointerCapture(e.pointerId) }}
      onPointerCancel={() => { drag.current = null }}
      onKeyDown={(e) => {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault()
          const delta = e.key === 'ArrowLeft' ? -5 : 5
          onChange(Math.min(80, Math.max(20, split + delta)))
        }
      }}
    ><span aria-hidden="true" /></div>
  )
}

// 双语文本块: 原文永远完整保留; 译文缺失时自动补, 也可对已有译文手动重译。
function DualText({ unit, translation, pending, error, onRetranslate, split, onSplitChange }) {
  const zh = translation?.source === unit.en ? translation.zh : unit.zh
  return (
    <div className="rv-dual" style={{ '--rv-split-left': `${split}fr`, '--rv-split-right': `${100 - split}fr` }}>
      <div className="rv-dual-cell rv-dual-original">
        <div className="rv-dual-lang">EN · 原文</div>
        <div className="rv-markdown" dangerouslySetInnerHTML={{ __html: renderMd(unit.en) }} />
      </div>
      <DualResizer split={split} onChange={onSplitChange} />
      <div className="rv-dual-cell rv-dual-translation">
        <div className="rv-dual-lang">
          中文 · 对齐
          <button type="button" className="rv-retranslate" disabled={pending}
            title="使用 Board 已配置的 AI 重新翻译；默认不会重译已有内容"
            onClick={onRetranslate}>{pending ? '翻译中…' : zh ? '重译' : '翻译'}</button>
        </div>
        {zh ? (
          <div className="rv-markdown" dangerouslySetInnerHTML={{ __html: renderMd(zh) }} />
        ) : (
          <div className="rv-translation-missing">
            {pending ? '正在使用 Board AI 补译…' : error ? `自动补译失败：${error}` : '此段尚未翻译，点击“翻译”或等待自动补译。'}
          </div>
        )}
      </div>
    </div>
  )
}

function useAutoTranslations(units) {
  const [translations, setTranslations] = useState({})
  const [pending, setPending] = useState(() => new Set())
  const [errors, setErrors] = useState({})
  const attempted = useRef(new Set())

  useEffect(() => {
    let cancelled = false
    const run = async () => {
      for (const unit of units) {
        const attemptKey = `${unit.key}:${unit.en}`
        if (cancelled || unit.zh?.trim() || attempted.current.has(attemptKey)) continue
        const existing = translations[unit.key]
        if (existing?.source === unit.en) continue
        attempted.current.add(attemptKey)
        setPending((s) => new Set(s).add(unit.key))
        try {
          const res = await translateReviewText(unit.en, false)
          if (!cancelled) {
            setTranslations((old) => ({ ...old, [unit.key]: { source: unit.en, zh: res.zh, cached: res.cached } }))
            setErrors((old) => { const n = { ...old }; delete n[unit.key]; return n })
          }
        } catch (e) {
          if (!cancelled) setErrors((old) => ({ ...old, [unit.key]: e.message }))
        } finally {
          if (!cancelled) setPending((s) => { const n = new Set(s); n.delete(unit.key); return n })
        }
      }
    }
    run()
    return () => { cancelled = true }
    // 只有原文内容变化才会触发; 已有译文不会进入自动重译。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [units])

  const retranslate = async (unit) => {
    setPending((s) => new Set(s).add(unit.key))
    setErrors((old) => { const n = { ...old }; delete n[unit.key]; return n })
    try {
      const res = await translateReviewText(unit.en, true)
      setTranslations((old) => ({ ...old, [unit.key]: { source: unit.en, zh: res.zh, cached: false } }))
    } catch (e) {
      setErrors((old) => ({ ...old, [unit.key]: e.message }))
    } finally {
      setPending((s) => { const n = new Set(s); n.delete(unit.key); return n })
    }
  }
  return { translations, pending, errors, retranslate }
}

function RatingPanel({ reviewer }) {
  const ri = ratingInfo(reviewer.rating)
  const ci = confidenceInfo(reviewer.confidence)
  return (
    <section className="rv-mirror-ratings">
      <h3>Evaluation <small>评分与信心</small></h3>
      <div className="rv-evaluation-grid">
        <div className={`rv-evaluation-main rv-tone-${ri.tone}`}>
          <small>Overall Rating</small>
          <strong>{ri.value}<span>/{ri.max}</span></strong>
          <b>{ri.zh}</b>
          <em>{ri.en}</em>
        </div>
        <div className="rv-evaluation-sub" title={ci.label}>
          <small>Confidence</small><strong>{ci.value}/{ci.max}</strong><span>{ci.label}</span>
        </div>
        {['soundness', 'presentation', 'informativeness'].map((field) => {
          const s = subInfo(field, reviewer[field])
          return s && (
            <div className="rv-evaluation-sub" key={field} title={s.label}>
              <small>{s.en} · {s.zh}</small><strong>{s.value}/{s.max}</strong><span>{s.label}</span>
            </div>
          )
        })}
      </div>
    </section>
  )
}

export default function ReviewMirror({
  reviewers, items, cards, reviewer = 'all', onLocate, onWriteComment, onReplyItem, onPasteReviewer, onJump,
}) {
  const [split, setSplit] = useState(() => {
    const saved = Number(localStorage.getItem('board.reviewSplit'))
    return Number.isFinite(saved) && saved >= 20 && saved <= 80 ? saved : 50
  })
  useEffect(() => {
    try { localStorage.setItem('board.reviewSplit', String(split)) } catch { /* 隐私模式忽略 */ }
  }, [split])
  const visibleReviewers = useMemo(
    () => reviewers.filter((r) => reviewer === 'all' || r.id === reviewer),
    [reviewers, reviewer],
  )
  const units = useMemo(() => visibleReviewers.flatMap((r) => {
    const fields = (r.fields || [])
      .filter((f) => ['paper_summary', 'critical_strengths'].includes(f.field))
      .map((f) => ({ key: `${r.id}:${f.field}`, en: f.en || '', zh: f.zh || '' }))
    const qs = items.filter((i) => i.reviewer === r.id)
      .map((i) => ({ key: i.key, en: i.en || '', zh: i.zh || '' }))
    return [...fields, ...qs]
  }), [visibleReviewers, items])
  const { translations, pending, errors, retranslate } = useAutoTranslations(units)
  const dualProps = (unit) => ({
    unit,
    translation: translations[unit.key],
    pending: pending.has(unit.key),
    error: errors[unit.key],
    onRetranslate: () => retranslate(unit),
    split,
    onSplitChange: setSplit,
  })

  return (
    <div className="rv-mirror">
      <div className="rv-mirror-intro">
        <div>
          <h2>OpenReview Mirror · 原始镜像</h2>
          <p>按审稿人原始顺序完整保留 Summary、Strengths、Weaknesses、Questions、评分与后续评论。
            这里不做主题重排；「定位到整理」只跳转到对应的主题 comment。</p>
        </div>
        <div className="rv-translation-policy">
          <strong>双语策略</strong>
          <span>新缺译自动补 · 原译文默认保留 · 手动重译才覆盖</span>
        </div>
      </div>

      {visibleReviewers.map((r) => {
        const field = (name) => (r.fields || []).find((f) => f.field === name)
        const reviewItems = items.filter((i) => i.reviewer === r.id)
        const weaknesses = reviewItems.filter((i) => i.field === 'critical_weaknesses')
        const questions = reviewItems.filter((i) => i.field === 'questions_for_authors')
        const reviewerCards = cards.filter((c) => cardReviewer(c) === r.id && c.review?.kind !== 'response')
        const comments = cards.filter((c) => cardReviewer(c) === r.id)
          .flatMap((c) => (Array.isArray(c.messages) ? c.messages : [])
            .filter((m) => m.role === 'reviewer' || (m.role === 'author' && m.submitted))
            .map((m) => ({ ...m, card: c })))
          .sort((a, b) => String(a.time || '').localeCompare(String(b.time || '')))
        const summary = field('paper_summary')
        const strengths = field('critical_strengths')
        return (
          <article className="rv-review-post" key={r.id}>
            <header className="rv-review-post-head">
              <span className="rv-avatar">{String(r.id).slice(0, 2)}</span>
              <div className="rv-review-post-title">
                <h2>Reviewer {r.id}</h2>
                <small>Official Review · {r.note || 'OpenReview'} · 原始顺序</small>
              </div>
              <span className={`rv-rating-badge rv-tone-${ratingInfo(r.rating).tone}`}>
                {ratingInfo(r.rating).value}/{ratingInfo(r.rating).max} · {ratingInfo(r.rating).zh}
              </span>
              <button type="button" className="rv-primary" onClick={() => onWriteComment(r)}>写 Official Comment</button>
            </header>

            {summary && (
              <section className="rv-mirror-field">
                <h3>{summary.label || 'Paper Summary'} <small>{summary.label_zh || '论文概述'}</small></h3>
                <DualText {...dualProps({ key: `${r.id}:paper_summary`, en: summary.en || '', zh: summary.zh || '' })} />
              </section>
            )}
            {strengths && (
              <section className="rv-mirror-field">
                <h3>{strengths.label || 'Critical Strengths'} <small>{strengths.label_zh || '主要优点'}</small></h3>
                <DualText {...dualProps({ key: `${r.id}:critical_strengths`, en: strengths.en || '', zh: strengths.zh || '' })} />
              </section>
            )}

            {[
              ['critical_weaknesses', 'Critical Weaknesses', '主要弱点', weaknesses],
              ['questions_for_authors', 'Questions For Authors', '给作者的问题', questions],
            ].map(([fieldName, label, zhLabel, list]) => (
              <section className="rv-mirror-field" key={fieldName}>
                <h3>{label} <small>{zhLabel} · 按原始顺序 {list.length} 条</small></h3>
                {list.map((item) => {
                  const card = reviewerCards.find((c) => c.review?.key === item.key)
                  return (
                    <div className="rv-mirror-item" id={`mirror-${item.key}`} key={item.key}>
                      <div className="rv-mirror-item-head">
                        <RefBadge k={item.key} />
                        <span className="rv-mirror-item-index">{item.reviewer} · {shortRef(item.key)}</span>
                        <button type="button" className="rv-locate-link" onClick={() => onLocate(item.key)}>
                          定位到整理 →
                        </button>
                        <button type="button" className="rv-locate-link" onClick={() => onReplyItem(card)}>回应</button>
                        <CardLink card={card} onJump={onJump} />
                      </div>
                      <DualText {...dualProps(item)} />
                    </div>
                  )
                })}
              </section>
            ))}

            <RatingPanel reviewer={r} />

            <section className="rv-mirror-comments">
              <div className="rv-mirror-comments-head">
                <h3>Official Comments <small>{comments.length} 条可见讨论</small></h3>
                <button type="button" onClick={() => onPasteReviewer(reviewerCards[0])}>粘贴审稿人新回复</button>
              </div>
              {comments.length ? comments.map((m) => (
                <article className={`rv-official-comment rv-${m.role}`} key={m.id}>
                  <div className="rv-official-meta">
                    <strong>{m.role === 'reviewer' ? `Reviewer ${r.id}` : 'Authors'}</strong>
                    <span>{m.time || ''}</span>
                    <CardLink card={m.card} onJump={onJump} label={m.card.review?.kind === 'response' ? '回复卡' : '原卡'} />
                  </div>
                  <div className="rv-markdown" dangerouslySetInnerHTML={{ __html: renderMd(m.text) }} />
                </article>
              )) : (
                <div className="rv-mirror-no-comment">当前镜像中没有后续公开评论。可在上方写 Official Comment，或粘贴审稿人的新回复。</div>
              )}
            </section>
          </article>
        )
      })}
    </div>
  )
}
