import { useCallback, useEffect, useMemo, useState } from 'react'
import { request } from '../http.js'
import './decisions.css'

const STATUS = {
  proposed: ['待定', 'Proposed'],
  deferred: ['暂缓', 'Deferred'],
  accepted: ['已拍板', 'Accepted'],
  rejected: ['否决', 'Rejected'],
  obsolete: ['已过时', 'Obsolete'],
  moot: ['无意义', 'Moot'],
  superseded: ['被取代', 'Superseded'],
}

const CONSENT = [
  ['block', '反对', '有实质理由不能这么做，必须写理由'],
  ['concern', '有保留', '可以执行，但我预期有风险'],
  ['abstain', '不表态', '信息不足或不相关，不等于反对'],
  ['approve', '支持', '认可，无保留'],
  ['endorse', '强烈支持', '我会主动帮它落地'],
]

const REVERSE = {
  'one-way': '单向门',
  'two-way': '双向门',
}

const FILTERS = [
  ['queue', '待拍板'],
  ['accepted', '已拍板'],
  ['deferred', '暂缓'],
  ['rejected', '否决'],
  ['obsolete', '已过时'],
  ['moot', '无意义'],
  ['superseded', '被取代'],
  ['review', '该复查'],
  ['all', '全部'],
]

const consentLabel = (key) => CONSENT.find(([value]) => value === key)?.[1] || '未表态'

function consentIndex(key) {
  const index = CONSENT.findIndex(([value]) => value === key)
  return index < 0 ? 3 : index
}

function Consenter({ value, onChange }) {
  const index = consentIndex(value)
  const [, label, hint] = CONSENT[index]
  return (
    <div className="dec-consent">
      <div className="dec-consent-head">
        <span>我有多认可</span>
        <strong>{label}</strong>
      </div>
      <input
        type="range"
        min="0"
        max="4"
        step="1"
        value={index}
        aria-label="同意程度：反对 / 有保留 / 不表态 / 支持 / 强烈支持"
        onChange={(event) => onChange(CONSENT[Number(event.target.value)][0])}
      />
      <div className="dec-consent-scale" aria-hidden="true">
        {CONSENT.map(([key, text], position) => (
          <span key={key} className={position === index ? 'is-on' : ''}>{text}</span>
        ))}
      </div>
      <p className="dec-consent-hint">{hint}</p>
    </div>
  )
}

function DecisionCard({ item, onDecide, busy }) {
  const status = item.status || 'proposed'
  const open = status === 'proposed' || status === 'deferred'
  const [option, setOption] = useState(item.option || '')
  const [consent, setConsent] = useState(item.consent || 'approve')
  const [note, setNote] = useState(item.note || '')
  const [editing, setEditing] = useState(false)
  const [extra, setExtra] = useState('')
  const [supersededBy, setSupersededBy] = useState('')
  const options = item.options || []
  const canSettle = !options.length || options.some((choice) => choice.id === option)

  const decide = (patch) => onDecide(item.id, { consent, note, ...patch })

  return (
    <article className={'dec-card is-' + status}>
      <header className="dec-card-head">
        <span className="dec-id">#{item.id}</span>
        <strong>{item.title || '(无标题决策)'}</strong>
        <span className={'dec-status is-' + status}>{STATUS[status]?.[0] || status}</span>
        {REVERSE[item.reverse] && (
          <span className={'dec-tag' + (item.reverse === 'one-way' ? ' is-warn' : '')}>
            {REVERSE[item.reverse]}
          </span>
        )}
        {item.needs_review && <span className="dec-tag is-warn">该复查</span>}
      </header>

      {item.summary && <p className="dec-summary">{item.summary}</p>}

      {!!options.length && (
        <div className="dec-options" role="radiogroup" aria-label="方案">
          {options.map((choice) => {
            const chosen = open ? option === choice.id : item.option === choice.id
            return (
              <button
                key={choice.id}
                type="button"
                role="radio"
                aria-checked={chosen}
                disabled={busy || !open}
                className={'dec-option' + (chosen ? ' is-on' : '')}
                onClick={() => setOption(choice.id)}
              >
                <b>{choice.id}</b>
                <span>
                  {choice.label}
                  {choice.tradeoff && <em>{choice.tradeoff}</em>}
                </span>
              </button>
            )
          })}
        </div>
      )}

      {!!item.links?.length && (
        <div className="dec-links">
          {item.links.map((link) => (
            <a key={link} href={/^https?:/.test(link) ? link : '#'} title={link}
              onClick={(event) => { if (!/^https?:/.test(link)) event.preventDefault() }}>
              {link}
            </a>
          ))}
        </div>
      )}

      {!open && (
        <p className="dec-outcome">
          {item.option ? `选定 ${item.option}` : '未选方案'}
          {' · '}{consentLabel(item.consent)}
          {item.decided_at && <> · {item.decided_at.slice(0, 10)}</>}
          {item.decided_by && <> · {item.decided_by}</>}
          {status === 'superseded' && item.superseded_by && <> · 由 #{item.superseded_by} 取代</>}
        </p>
      )}

      {open && <Consenter value={consent} onChange={setConsent} />}

      {item.note && !editing && <p className="dec-note">{item.note}</p>}
      {editing && (
        <textarea
          className="dec-note-input"
          value={note}
          maxLength={2000}
          autoFocus
          placeholder="一句话说明理由；细节放到上面的链接里。"
          onChange={(event) => setNote(event.target.value)}
        />
      )}

      {(item.signal || item.review_at) && !open && (
        <p className="dec-signal">
          {item.signal && <>预期信号：{item.signal} </>}
          {item.review_at && <>复查日：{item.review_at}</>}
        </p>
      )}
      {status === 'deferred' && item.wake_when && (
        <p className="dec-signal">重启条件：{item.wake_when}</p>
      )}

      <footer className="dec-card-foot">
        <div className="dec-actions">
          <button type="button" className="dec-ghost" onClick={() => setEditing((value) => !value)}>
            {editing ? '收起意见' : item.note ? '改意见' : '写意见'}
          </button>
          {open ? (
            <>
              <button type="button" className="dec-ghost" disabled={busy}
                onClick={() => decide({ status: 'deferred' })}>暂缓</button>
              <button type="button" className="dec-reject" disabled={busy}
                onClick={() => decide({ status: 'rejected' })}>否决</button>
              <button type="button" className="dec-accept" disabled={busy || !canSettle}
                title={canSettle ? '' : '先在方案里选一个'}
                onClick={() => decide({ status: 'accepted', option })}>拍板</button>
              <button type="button" className="dec-ghost" disabled={busy}
                aria-expanded={extra !== ''}
                onClick={() => setExtra(extra ? '' : 'more')}>更多</button>
            </>
          ) : (
            <button type="button" className="dec-ghost" disabled={busy}
              onClick={() => decide({ status: 'proposed' })}>重新打开</button>
          )}
        </div>
        {extra === 'more' && (
          <div className="dec-more">
            <span>不拍板，但这条记录要结掉：</span>
            <button type="button" disabled={busy}
              onClick={() => decide({ status: 'obsolete' })}>已过时</button>
            <button type="button" disabled={busy}
              onClick={() => decide({ status: 'moot' })}>无意义</button>
            <button type="button" disabled={busy}
              onClick={() => setExtra('superseded')}>被取代</button>
          </div>
        )}
        {extra === 'superseded' && (
          <div className="dec-more">
            <span>被哪张决策卡取代？</span>
            <input
              type="number"
              min="1"
              value={supersededBy}
              placeholder="卡片编号"
              onChange={(event) => setSupersededBy(event.target.value)}
            />
            <button type="button" disabled={busy || !supersededBy}
              onClick={() => decide({ status: 'superseded', superseded_by: Number(supersededBy) })}>
              确认取代
            </button>
          </div>
        )}
      </footer>
    </article>
  )
}

export default function DecisionsWorkspace() {
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(0)
  const [filter, setFilter] = useState('queue')

  const load = useCallback(async () => {
    try {
      setData(await request('GET', '/api/decisions'))
      setError('')
    } catch (cause) {
      setError(cause.message)
    }
  }, [])

  useEffect(() => { load() }, [load])

  const decisions = data?.decisions || []
  const counts = useMemo(() => {
    const map = { queue: 0, all: decisions.length, review: 0 }
    for (const item of decisions) {
      map[item.status] = (map[item.status] || 0) + 1
      if (item.status === 'proposed' || item.status === 'deferred') map.queue += 1
      if (item.needs_review) map.review += 1
    }
    return map
  }, [decisions])

  const visible = useMemo(() => decisions.filter((item) => {
    if (filter === 'all') return true
    if (filter === 'queue') return item.status === 'proposed' || item.status === 'deferred'
    if (filter === 'review') return item.needs_review
    return item.status === filter
  }), [decisions, filter])

  const decide = async (id, patch) => {
    setBusy(id)
    try {
      await request('PATCH', `/api/decisions/${id}`, patch)
      await load()
    } catch (cause) {
      setError(cause.message)
    } finally {
      setBusy(0)
    }
  }

  return (
    <section className="dec-root" aria-label="决策">
      <header className="dec-head">
        <div>
          <span className="dec-kicker">DECISIONS · 卡片即决策</span>
          <h2>决策</h2>
          <p>
            一张卡 = 一个问题。方案可以有 A/B/C/D，<b>拍板、否决、暂缓、已过时、无意义、被取代</b>
            是记录的生命周期；同意程度单独用滑条记。细节一律走链接，别写成长文。
          </p>
        </div>
        <button type="button" onClick={load}>刷新</button>
      </header>

      {error && <p className="dec-error" role="alert">{error}</p>}
      {!data && !error && <p className="dec-muted">正在读取决策卡…</p>}

      {data && (
        <div className="dec-filters" role="tablist" aria-label="决策状态">
          {FILTERS.map(([key, label]) => (
            <button key={key} type="button" role="tab" aria-selected={filter === key}
              className={filter === key ? 'is-on' : ''} onClick={() => setFilter(key)}>
              {label}<b>{counts[key] || 0}</b>
            </button>
          ))}
        </div>
      )}

      {data && !decisions.length && (
        <div className="dec-empty">
          <h3>还没有决策卡</h3>
          <p>让 agent 建一张 <code>kind: doc</code>、<code>doc_type: decision</code> 的卡片：
            标题就是待拍板的问题，正文写一句结论 + <code>## 选项</code>（A/B/C/D 各一行，
            用 <code>——</code> 隔开取舍），细节用链接指向共识文档或代码。</p>
          <p className="dec-muted">不再使用根目录的 <code>OPEN_DECISIONS.md</code>。</p>
        </div>
      )}

      {data && decisions.length > 0 && (
        <div className="dec-list">
          {visible.map((item) => (
            <DecisionCard key={item.id} item={item} busy={busy === item.id} onDecide={decide} />
          ))}
          {!visible.length && <p className="dec-muted">这个状态下没有卡片。</p>}
        </div>
      )}
    </section>
  )
}
