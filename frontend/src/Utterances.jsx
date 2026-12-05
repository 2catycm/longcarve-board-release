// 原话页（P0.5）：人类口述的逐字记录。见 design/agent-channels.md §3.1。
//
// 为什么单独一页：卡回答「要做什么」，原话回答「这话谁在哪说的」。
// 两者是两条平行的真相源，只在 derived_from 处相交；把原话塞进看板会把
// 「未被解释过的输入」和「已经解释过的任务」混成一种东西。
//
// 深链：#/utterances 列表；#/utterances/H-0001 单条（含派生卡）。
import { useCallback, useEffect, useState } from 'react'
import { request } from './http.js'

const fmtTime = (iso) => {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

const hashId = () => {
  const m = location.hash.match(/^#\/utterances\/(H-\d+)/)
  return m ? m[1] : ''
}

export default function Utterances({ notify, onOpenCard }) {
  const [id, setId] = useState(hashId)
  const [list, setList] = useState([])
  const [one, setOne] = useState(null)
  const [err, setErr] = useState('')

  const load = useCallback(async (target) => {
    setErr('')
    try {
      if (target) {
        setOne(await request('GET', `/api/utterances/${target}`))
        setList([])
      } else {
        const r = await request('GET', '/api/utterances?limit=100')
        setList(r.items || [])
        setOne(null)
      }
    } catch (e) {
      setErr(String(e?.message || e))
      setOne(null)
    }
  }, [])

  useEffect(() => {
    load(id)
  }, [id, load])

  useEffect(() => {
    const onHash = () => setId(hashId())
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  const openList = () => { location.hash = '#/utterances' }

  if (one) {
    const u = one.utterance || {}
    const derived = one.derived || []
    return (
      <div className="utt-page">
        <div className="utt-bar">
          <button onClick={openList}>← 全部原话</button>
          <span className="mono muted">{u.id}</span>
          <span className="mono muted">{u.sha256?.slice(0, 12)}</span>
          <span className="mono muted">{u.bytes}B</span>
        </div>
        <div className="utt-meta">
          <b>{u.speaker}</b>
          <span className="muted"> @ #{u.channel}</span>
          <span className="muted"> · {fmtTime(u.captured_at)}</span>
          {u.retracted_at && <span className="utt-retracted">已撤回</span>}
        </div>
        {/* 原话逐字显示：保留末尾换行与错别字。不套 markdown——渲染就解释过了。 */}
        <pre className="utt-body">{u.body}</pre>
        <h3>派生卡（这句话变成了什么）</h3>
        {derived.length === 0 ? (
          <div className="muted">还没有卡从这句话派生。在卡 frontmatter 写 <span className="mono">derived_from: {u.id}</span> 就会出现在这里。</div>
        ) : (
          <ul className="utt-derived">
            {derived.map((c) => (
              <li key={c.card}>
                <a href="#/board" onClick={(e) => { e.preventDefault(); location.hash = ''; onOpenCard?.(c.card) }}>
                  #{c.card}
                </a>
                <span className="utt-status">{c.status}</span>
                {c.title}
              </li>
            ))}
          </ul>
        )}
      </div>
    )
  }

  return (
    <div className="utt-page">
      <div className="utt-bar">
        <b>人类原话</b>
        <span className="muted">入口即捕，逐字不改写；卡用 derived_from 回链</span>
      </div>
      {err && <div className="utt-err">{err}</div>}
      {!err && list.length === 0 && <div className="muted">还没有捕获过原话。在群聊里以人类身份发言，或在终端跑 <span className="mono">chat.py capture</span>。</div>}
      <ul className="utt-list">
        {list.map((u) => (
          <li key={u.id}>
            <a href={`#/utterances/${u.id}`} className="mono">{u.id}</a>
            <span className="utt-who">{u.speaker}@{u.channel}</span>
            <span className="utt-when mono">{fmtTime(u.captured_at)}</span>
            <span className="utt-ncards">{u.derived?.length ? `${u.derived.length} 卡` : '—'}</span>
            <span className="utt-first">{(u.body.split('\n')[0] || '').slice(0, 80)}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}
