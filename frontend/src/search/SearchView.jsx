import { useEffect, useRef, useState } from 'react'
import { request } from '../http.js'
import './search.css'

// 卡片检索页。
//
// 后端 /api/search 是 BM25(词法) + bge-m3(向量) 的混合检索,RRF 融合,
// 响应里的 mode 永远说这次实际用了哪一路(ollama 没起时会落到 bm25,不是报错)。
// 这里只做展示: 输入 -> 结果 -> 点开抽屉。别把排序逻辑搬到前端来,两边会漂。

const STATUS_LABEL = {
  todo: '待办',
  doing: '进行中',
  done: '完成',
  deferred: '推迟',
  rejected: '拒绝',
  cancelled: '取消',
}

const EXAMPLES = [
  '学习率审计',
  'LoRA 基线公平性',
  '审稿人说实验不够',
  '为什么图太小',
  '附录交叉引用',
]

function Snippet({ text, spans }) {
  if (!text) return null
  if (!spans || !spans.length) return <span>{text}</span>
  const chars = Array.from(text)
  const out = []
  let cur = 0
  spans.forEach(([a, b], i) => {
    if (a > cur) out.push(chars.slice(cur, a).join(''))
    out.push(<mark key={`${a}-${i}`}>{chars.slice(a, b).join('')}</mark>)
    cur = Math.max(cur, b)
  })
  if (cur < chars.length) out.push(chars.slice(cur).join(''))
  return <span>{out}</span>
}

export default function SearchView({ onOpen }) {
  const [q, setQ] = useState('')
  const [mode, setMode] = useState('auto')
  const [status, setStatus] = useState('')
  const [includeDev, setIncludeDev] = useState(false)
  const [data, setData] = useState(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [statusInfo, setStatusInfo] = useState(null)
  const inputRef = useRef(null)
  const seq = useRef(0)

  useEffect(() => {
    inputRef.current?.focus()
    request('GET', '/api/search/status')
      .then(setStatusInfo)
      .catch(() => setStatusInfo(null))
  }, [])

  const run = async (query, opts = {}) => {
    const term = (query ?? q).trim()
    if (!term) {
      setData(null)
      return
    }
    const my = ++seq.current
    setBusy(true)
    setErr('')
    try {
      const params = new URLSearchParams({
        q: term,
        k: String(opts.k || 30),
        mode: opts.mode ?? mode,
      })
      const st = opts.status ?? status
      if (st) params.set('status', st)
      if (!(opts.includeDev ?? includeDev)) params.set('kind', 'paper')
      const res = await request('GET', `/api/search?${params.toString()}`, undefined, { timeout: 30000 })
      if (my === seq.current) setData(res)
    } catch (e) {
      if (my === seq.current) setErr(e.message || String(e))
    } finally {
      if (my === seq.current) setBusy(false)
    }
  }

  // 输入即搜(防抖 220ms);回车立刻发,不等防抖
  useEffect(() => {
    const t = setTimeout(() => { if (q.trim()) run(q) }, 220)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, mode, status, includeDev])

  const sem = data?.semantic || statusInfo?.semantic
  const semReady = sem && sem.state === 'ready'
  const hits = data?.hits || []

  const pickExample = (e) => {
    setQ(e)
    run(e)
  }

  return (
    <div className="sv">
      <div className="sv-head">
        <h2>
          卡片检索 <span className="en">Search</span>
        </h2>
        <div className="sv-status mono">
          {data ? (
            <>
              <b>{data.mode}</b> · {data.count}/{data.cards} 张 · {data.took_ms}ms
              {sem && (
                <>
                  {' · '}
                  <span className={semReady ? 'sv-ok' : 'sv-warn'} title={`${sem.api} ${sem.model}`}>
                    向量 {Math.round((sem.coverage || 0) * 100)}%
                  </span>
                </>
              )}
            </>
          ) : (
            <span className="muted">BM25 + 向量混合检索 · 语义侧走本机 ollama bge-m3</span>
          )}
        </div>
      </div>

      <div className="sv-bar">
        <input
          ref={inputRef}
          className="sv-input"
          placeholder="搜卡片: 语义、关键词、卡片号(#524)都可以。回车立刻搜"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && run()}
        />
        <button className="primary" onClick={() => run()} disabled={busy || !q.trim()}>
          {busy ? '检索中…' : '检索'}
        </button>
      </div>

      <div className="sv-filters">
        <label>
          检索方式
          <select value={mode} onChange={(e) => setMode(e.target.value)}>
            <option value="auto">自动(推荐)</option>
            <option value="hybrid">混合 BM25+向量</option>
            <option value="bm25">仅词法 BM25</option>
            <option value="semantic">仅语义</option>
          </select>
        </label>
        <label>
          状态
          <select value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">全部</option>
            <option value="todo,doing">未完成</option>
            <option value="done">已定案(完成)</option>
            <option value="deferred">推迟</option>
            <option value="rejected">拒绝</option>
          </select>
        </label>
        <label className="sv-check">
          <input type="checkbox" checked={includeDev} onChange={(e) => setIncludeDev(e.target.checked)} />
          含开发卡
        </label>
        {data?.note && <span className="sv-warn">{data.note}</span>}
        {sem && sem.state !== 'ready' && (
          <span className="sv-warn" title={sem.last_error || ''}>
            语义索引 {sem.state}({sem.docs_with_vectors}/{data?.cards ?? statusInfo?.docs ?? '?'} 张),
            当前会退回词法检索
          </span>
        )}
      </div>

      {err && <div className="error-banner">检索失败: {err}</div>}

      {!data && !err && (
        <div className="sv-empty">
          <p>卡片多了以后,「我记得以前讨论过」比目录更有用。试试:</p>
          <div className="sv-examples">
            {EXAMPLES.map((e) => (
              <button key={e} className="sv-chip" onClick={() => pickExample(e)}>{e}</button>
            ))}
          </div>
          <p className="muted">
            结果按 BM25 名次 + 向量名次(RRF)融合;标题命中查询串的卡会被顶到前面。
            agent 同样可以直接调 <code>GET /api/search?q=…</code>。
          </p>
        </div>
      )}

      {data && hits.length === 0 && (
        <div className="sv-empty">
          <p>没有命中。可以: 去掉过滤条件 / 换更短的关键词 / 试 <code>mode=semantic</code>。</p>
        </div>
      )}

      <div className="sv-list">
        {hits.map((h) => (
          <div key={h.id} className="sv-hit" onClick={() => onOpen?.(h.id)}>
            <div className="sv-hit-head">
              <span className={`sv-id status-${h.status}`}>#{h.id}</span>
              <span className="sv-title">{h.title}</span>
              <span className="sv-score mono" title="RRF 融合分(两路名次的合成,不是概率)">
                {h.score.toFixed(4)}
              </span>
            </div>
            <div className="sv-hit-meta">
              <span className={`sv-badge sv-st-${h.status}`}>{STATUS_LABEL[h.status] || h.status}</span>
              <span className="sv-badge">{h.priority}</span>
              {h.kind === 'dev' && <span className="sv-badge sv-dev">dev</span>}
              {h.group && <span className="sv-meta">{h.group}</span>}
              {h.section && <span className="sv-meta">§{h.section}</span>}
              {h.bm25_rank && <span className="sv-meta">词法 #{h.bm25_rank}</span>}
              {h.semantic_rank && <span className="sv-meta">语义 #{h.semantic_rank}</span>}
            </div>
            <div className="sv-snippet">
              <Snippet text={h.snippet} spans={h.highlights} />
            </div>
          </div>
        ))}
      </div>

      {hits.length > 0 && (
        <div className="sv-foot muted">
          点任意一行打开卡片抽屉。想看「这张卡和哪些卡讲的是同一件事」,用
          <code className="mono"> /api/issues/{hits[0].id}/similar</code>。
        </div>
      )}
    </div>
  )
}
