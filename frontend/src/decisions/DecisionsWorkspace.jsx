import { useCallback, useEffect, useMemo, useState } from 'react'
import { request } from '../http.js'
import './decisions.css'

const GROUPS = [
  ['pending', '待拍板', 'Open'],
  ['accepted', '已同意', 'Accepted'],
  ['rejected', '已拒绝', 'Rejected'],
]

function statusOf(item) {
  const status = item.status || 'pending'
  if (status === 'superseded') return 'rejected'
  return status
}

function Score({ value, onChange }) {
  return (
    <div className="dec-score" role="group" aria-label="给这条决策打分 1-5">
      {[1, 2, 3, 4, 5].map((score) => (
        <button
          key={score}
          type="button"
          className={value === score ? 'is-on' : ''}
          aria-pressed={value === score}
          onClick={() => onChange(score)}
        >
          {score}
        </button>
      ))}
    </div>
  )
}

function DecisionCard({ item, onDecide, busy }) {
  const [score, setScore] = useState(item.score || 0)
  const [note, setNote] = useState(item.note || '')
  const [open, setOpen] = useState(false)
  const pending = statusOf(item) === 'pending'
  return (
    <article className={'dec-card is-' + statusOf(item)}>
      <header className="dec-card-head">
        <span className="dec-id">#{item.id}</span>
        <strong>{item.title || '(无标题决策)'}</strong>
        {!pending && <span className="dec-status">{statusOf(item) === 'accepted' ? '已同意' : '已拒绝'}</span>}
      </header>
      {item.summary && <p className="dec-summary">{item.summary}</p>}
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
      {item.note && !open && <p className="dec-note">{item.note}</p>}
      {open && (
        <textarea
          className="dec-note-input"
          value={note}
          maxLength={2000}
          placeholder="一句话说明理由或修改意见；细节放到链接里的卡片/代码。"
          onChange={(event) => setNote(event.target.value)}
        />
      )}
      <footer className="dec-card-foot">
        <Score value={score} onChange={setScore} />
        <div className="dec-actions">
          <button type="button" className="dec-ghost" onClick={() => setOpen((value) => !value)}>
            {open ? '收起意见' : '写意见'}
          </button>
          {pending ? (
            <>
              <button type="button" className="dec-reject" disabled={busy}
                onClick={() => onDecide(item.id, { status: 'rejected', score, note })}>拒绝</button>
              <button type="button" className="dec-accept" disabled={busy}
                onClick={() => onDecide(item.id, { status: 'accepted', score, note })}>同意</button>
            </>
          ) : (
            <button type="button" className="dec-ghost" disabled={busy}
              onClick={() => onDecide(item.id, { status: 'pending', score, note })}>重新打开</button>
          )}
        </div>
      </footer>
    </article>
  )
}

export default function DecisionsWorkspace() {
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(0)

  const load = useCallback(async () => {
    try {
      const result = await request('GET', '/api/decisions')
      setData(result)
      setError('')
    } catch (cause) {
      setError(cause.message)
    }
  }, [])

  useEffect(() => { load() }, [load])

  const grouped = useMemo(() => {
    const map = { pending: [], accepted: [], rejected: [] }
    for (const item of data?.decisions || []) map[statusOf(item)]?.push(item)
    return map
  }, [data])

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
          <p>短决策也是一张卡。正文只写结论和链接，细节回到共识文档 / 代码路径。</p>
        </div>
        <button type="button" onClick={load}>刷新</button>
      </header>
      {error && <p className="dec-error" role="alert">{error}</p>}
      {!data && !error && <p className="dec-muted">正在读取决策卡…</p>}
      {data && !data.decisions.length && (
        <div className="dec-empty">
          <h3>还没有决策卡</h3>
          <p>让 agent 建一张 <code>kind: doc</code>、<code>doc_type: decision</code> 的卡片：
            标题就是待拍板的问题，正文一句话写清选项与建议，细节用链接指向共识文档或代码。</p>
          <p className="dec-muted">不再使用根目录的 <code>OPEN_DECISIONS.md</code>。</p>
        </div>
      )}
      <div className="dec-columns">
        {GROUPS.map(([key, label, en]) => (
          <section className="dec-column" key={key}>
            <div className="dec-column-head">
              <span>{label}</span>
              <small>{en}</small>
              <b>{grouped[key].length}</b>
            </div>
            <div className="dec-column-body">
              {grouped[key].map((item) => (
                <DecisionCard key={item.id} item={item} busy={busy === item.id} onDecide={decide} />
              ))}
              {!grouped[key].length && <p className="dec-muted dec-column-empty">暂无</p>}
            </div>
          </section>
        ))}
      </div>
    </section>
  )
}
