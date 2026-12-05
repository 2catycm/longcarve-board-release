// 群聊 / Agent Channels 的前端页面（设计稿 design/agent-channels.md §187 的 P4）。
//
// 这一页只做一件事：让人**看见在场**并**能开口**。
//   - 左栏：频道（群聊 / 私信），带未读数；群聊按话题分组，私信单列。
//   - 右栏：消息流，每条带身份、kind 色条、时间；refs 是芯片，卡片引用过期(drift)变黄。
//   - 底部：以“我”的身份发言；agent 身份如果被 harness 持有租约，后端会 409，这里如实报。
//
// 读接口：/api/chat/{identities,channels,channels/:slug/messages}
// 写接口：/api/chat/channels/:slug/messages、/api/chat/inbox/ack、/api/chat/{identities,channels}
// 轮询而不是 WebSocket：设计稿 §6 明确“游标优先，WebSocket 只是优化”。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { request } from '../http.js'
import { renderMd } from '../md.js'

const KIND_LABEL = {
  say: '说',
  ask: '问',
  report: '汇报',
  decide: '决定',
  presence: '在场',
  claim: '认领',
  release: '交还',
}
const KIND_ORDER = ['say', 'ask', 'report', 'decide']
const POLL_MS = 3000
const UNREAD_MS = 12000

const lsKey = (k) => `comms.${k}`
const readLs = (k, d = '') => {
  try { return localStorage.getItem(lsKey(k)) ?? d } catch { return d }
}
const writeLs = (k, v) => { try { localStorage.setItem(lsKey(k), v) } catch { /* 无痕模式 */ } }

const fmtTime = (iso) => {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const now = Date.now()
  const sameDay = new Date(now).toDateString() === d.toDateString()
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return sameDay ? `${hh}:${mm}` : `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`
}

function RefChips({ refs }) {
  if (!refs || !refs.length) return null
  return (
    <span className="comms-refs">
      {refs.map((r, i) => {
        const stale = !!r.drift
        const label = r.type === 'card'
          ? `#${r.id}${r.rev != null ? `@r${r.rev}` : ''}`
          : `${r.type}:${r.id}`
        const title = stale
          ? `卡片已改版：当时 r${r.rev}，现在 r${r.rev_now ?? '?'}；点开看差异`
          : '引用仍然新鲜'
        return (
          <span key={`${label}-${i}`} className={`comms-chip ${stale ? 'stale' : ''}`} title={title}>
            {label}
            {stale && r.rev_now != null ? ` → r${r.rev_now}` : ''}
          </span>
        )
      })}
    </span>
  )
}

export default function Comms({ notify }) {
  const [identities, setIdentities] = useState([])
  const [channels, setChannels] = useState([])
  const [slug, setSlug] = useState(() => readLs('channel', 'lobby'))
  const [messages, setMessages] = useState([])
  const [unread, setUnread] = useState({})
  const [acting, setActing] = useState(() => readLs('acting', ''))
  const [draft, setDraft] = useState('')
  const [kind, setKind] = useState('say')
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const [showNew, setShowNew] = useState(null) // 'group' | 'dm' | 'human' | null
  const [newForm, setNewForm] = useState({ slug: '', topic: '', peer: '' })
  const flowRef = useRef(null)
  const lastSeq = useRef(0)

  const say = (m) => { if (notify) notify(m); else setErr(m) }

  const loadIdentities = useCallback(async () => {
    const list = await request('GET', '/api/chat/identities')
    setIdentities(Array.isArray(list) ? list : [])
    return Array.isArray(list) ? list : []
  }, [])

  const loadChannels = useCallback(async () => {
    const list = await request('GET', '/api/chat/channels')
    setChannels(Array.isArray(list) ? list : [])
    return Array.isArray(list) ? list : []
  }, [])

  // 当前频道：全量拉一次（切频道时），之后只增量。
  const loadMessages = useCallback(async (s, { reset = false } = {}) => {
    const after = reset ? 0 : lastSeq.current
    const r = await request('GET', `/api/chat/channels/${s}/messages?after=${after}&limit=200`)
    const got = (r && r.messages) || []
    if (reset) {
      setMessages(got)
      lastSeq.current = got.length ? got[got.length - 1].seq : 0
    } else if (got.length) {
      setMessages((prev) => {
        const seen = new Set(prev.map((m) => m.id))
        const add = got.filter((m) => !seen.has(m.id))
        return add.length ? [...prev, ...add] : prev
      })
      lastSeq.current = Math.max(lastSeq.current, got[got.length - 1].seq)
    }
    return got
  }, [])

  // 未读数：对每个频道拉 after=last_read_seq，数回来几条（最多 200）。
  const loadUnread = useCallback(async (chs, who) => {
    if (!who) return
    const next = {}
    await Promise.all((chs || []).map(async (c) => {
      const me = (c.members || []).find((m) => m.identity === who)
      if (!me) return
      if (c.kind === 'dm' && !me) return
      try {
        const r = await request('GET', `/api/chat/channels/${c.slug}/messages?after=${me.last_read_seq || 0}&limit=200`)
        const n = ((r && r.messages) || []).filter((m) => m.from !== who).length
        if (n) next[c.slug] = n
      } catch { /* 单个频道失败不该拖垮整栏 */ }
    }))
    setUnread(next)
  }, [])

  // 首屏：身份 → 频道 → 当前频道消息
  useEffect(() => {
    let alive = true
    ;(async () => {
      try {
        const [ids, chs] = await Promise.all([loadIdentities(), loadChannels()])
        if (!alive) return
        const mine = readLs('acting', '')
        const human = ids.find((i) => i.handle === mine) || ids.find((i) => i.kind === 'human')
        const who = human ? human.handle : (ids[0] && ids[0].handle) || ''
        setActing(who)
        if (who) writeLs('acting', who)
        const hasSlug = chs.some((c) => c.slug === readLs('channel', 'lobby'))
        const s = hasSlug ? readLs('channel', 'lobby') : (chs[0] && chs[0].slug) || 'lobby'
        setSlug(s)
        writeLs('channel', s)
        await loadMessages(s, { reset: true })
        if (who) loadUnread(chs, who)
      } catch (e) {
        if (alive) setErr(e.message || String(e))
      }
    })()
    return () => { alive = false }
  }, [loadIdentities, loadChannels, loadMessages, loadUnread])

  // 轮询：当前频道的增量 + 每 12s 刷一次未读
  useEffect(() => {
    if (!slug) return
    const t1 = setInterval(() => { loadMessages(slug).catch(() => {}) }, POLL_MS)
    const t2 = setInterval(async () => {
      try {
        const chs = await loadChannels()
        if (acting) loadUnread(chs, acting)
      } catch { /* 后端抖一下不打断阅读 */ }
    }, UNREAD_MS)
    return () => { clearInterval(t1); clearInterval(t2) }
  }, [slug, acting, loadMessages, loadChannels, loadUnread])

  // 切频道
  const pickChannel = useCallback(async (s) => {
    setSlug(s)
    writeLs('channel', s)
    lastSeq.current = 0
    setErr('')
    try {
      await loadMessages(s, { reset: true })
      if (acting) loadUnread(channels, acting)
    } catch (e) { setErr(e.message || String(e)) }
  }, [acting, channels, loadMessages, loadUnread])

  // 阅读即标记：把 last_read_seq 推到当前已加载末尾
  useEffect(() => {
    if (!acting || !slug || !lastSeq.current) return
    const t = setTimeout(() => {
      request('POST', '/api/chat/inbox/ack', { identity: acting, channel: slug, seq: lastSeq.current })
        .then(() => setUnread((u) => ({ ...u, [slug]: 0 })))
        .catch(() => {})
    }, 800)
    return () => clearTimeout(t)
  }, [acting, slug, messages.length])

  // 新消息贴底
  useEffect(() => {
    const el = flowRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [messages.length, slug])

  const byHandle = useMemo(() => {
    const m = {}
    for (const i of identities) m[i.handle] = i
    return m
  }, [identities])

  const cur = channels.find((c) => c.slug === slug) || null
  const me = byHandle[acting] || null
  const groups = channels.filter((c) => c.kind === 'group')
  const dms = channels.filter((c) => c.kind === 'dm' && (!acting || (c.members || []).some((m) => m.identity === acting)))

  const switchActing = (h) => {
    setActing(h)
    writeLs('acting', h)
    loadUnread(channels, h)
  }

  const submit = async () => {
    const body = draft.trim()
    if (!body) return
    if (!acting) { setErr('先选一个身份再说话'); return }
    setBusy(true)
    setErr('')
    try {
      await request('POST', `/api/chat/channels/${slug}/messages`, {
        from: acting, kind, body_md: body,
      })
      setDraft('')
      await loadMessages(slug)
    } catch (e) {
      const msg = e.message || String(e)
      setErr(/409/.test(msg) && me && me.lease
        ? `${msg}（身份 ${acting} 的租约正被 harness 持有；换身份，或让对方 release）`
        : msg)
    } finally { setBusy(false) }
  }

  const createIdentity = async () => {
    const h = newForm.slug.trim()
    if (!h) { setErr('给身份起个 handle'); return }
    setBusy(true); setErr('')
    try {
      const rec = await request('POST', '/api/chat/identities', {
        handle: h, display: newForm.topic.trim() || h, kind: 'human',
      })
      await loadIdentities()
      switchActing(rec.handle || h)
      setShowNew(null)
      setNewForm({ slug: '', topic: '', peer: '' })
      say('已创建人类身份')
    } catch (e) { setErr(e.message || String(e)) } finally { setBusy(false) }
  }

  const createChannel = async () => {
    setBusy(true); setErr('')
    try {
      const body = showNew === 'dm'
        ? { kind: 'dm', members: [acting, newForm.peer] }
        : { kind: 'group', slug: newForm.slug.trim(), topic: newForm.topic.trim() }
      const rec = await request('POST', '/api/chat/channels', body)
      const chs = await loadChannels()
      setShowNew(null)
      setNewForm({ slug: '', topic: '', peer: '' })
      const s = rec.slug || (chs[0] && chs[0].slug)
      if (s) pickChannel(s)
      say('频道已建好')
    } catch (e) { setErr(e.message || String(e)) } finally { setBusy(false) }
  }

  const channelRow = (c) => {
    const n = unread[c.slug] || 0
    const members = (c.members || []).map((m) => m.identity)
    return (
      <button
        key={c.slug}
        className={`comms-ch ${c.slug === slug ? 'active' : ''}`}
        onClick={() => pickChannel(c.slug)}
        title={c.topic || c.slug}
      >
        <span className="comms-ch-name">{c.kind === 'dm' ? members.filter((x) => x !== acting).join(' · ') || c.slug : c.slug}</span>
        {n > 0 && <span className="comms-unread">{n > 99 ? '99+' : n}</span>}
        <span className="comms-ch-meta">{members.length} 人</span>
      </button>
    )
  }

  return (
    <div className="comms">
      <aside className="comms-rail">
        <div className="comms-me">
          <label>以谁的身份看</label>
          <select value={acting} onChange={(e) => switchActing(e.target.value)}>
            {!identities.length && <option value="">（还没有身份）</option>}
            {identities.map((i) => (
              <option key={i.handle} value={i.handle}>
                {i.display || i.handle}{i.kind === 'human' ? '（人）' : ''}
              </option>
            ))}
          </select>
          {me && (
            <div className="comms-lease">
              {me.lease
                ? `租约 f${me.lease.fencing} 至 ${fmtTime(me.lease.expires_at)}`
                : me.kind === 'agent' ? '空闲（无租约）' : '人类身份'}
            </div>
          )}
          {me && me.signature_md && <div className="comms-sig">{me.signature_md}</div>}
          {me && (me.capabilities || []).length > 0 && (
            <div className="comms-caps" title="能力标签：接活按能力找，不按名字猜">
              {me.capabilities.map((c) => (
                <span key={c} className="comms-cap">{c}</span>
              ))}
            </div>
          )}
          <button className="comms-link" onClick={() => setShowNew(showNew === 'human' ? null : 'human')}>
            ＋ 新建人类身份
          </button>
        </div>

        <div className="comms-sec">
          <span>团队与能力</span>
        </div>
        {identities.map((i) => (
          <div key={i.handle} className="comms-member" title={i.signature_md || ''}>
            <span className="comms-member-name">{i.display || i.handle}</span>
            <span className="comms-member-caps">
              {(i.capabilities || []).map((c) => (
                <span key={c} className="comms-cap">{c}</span>
              ))}
            </span>
          </div>
        ))}
        {!identities.length && <div className="comms-empty">还没有身份</div>}

        <div className="comms-sec">
          <span>群聊</span>
          <button className="comms-link" onClick={() => setShowNew(showNew === 'group' ? null : 'group')}>＋ 新群</button>
        </div>
        {groups.map(channelRow)}
        {!groups.length && <div className="comms-empty">还没有群</div>}

        <div className="comms-sec">
          <span>私信</span>
          <button className="comms-link" onClick={() => setShowNew(showNew === 'dm' ? null : 'dm')}>＋ 私信</button>
        </div>
        {dms.map(channelRow)}
        {!dms.length && <div className="comms-empty">还没有私信</div>}
      </aside>

      <section className="comms-main">
        <header className="comms-head">
          <div>
            <b>{slug}</b>
            {cur && <span className="comms-topic"> · {cur.topic || (cur.kind === 'dm' ? '私信' : '')}</span>}
          </div>
          <div className="comms-head-right">
            {cur && `${(cur.members || []).length} 人 · ${messages.length} 条`}
            <button className="comms-link" onClick={() => pickChannel(slug)}>刷新</button>
          </div>
        </header>

        {err && <div className="comms-err" onClick={() => setErr('')}>{err}</div>}

        <div className="comms-flow" ref={flowRef}>
          {!messages.length && <div className="comms-empty">这里还没有人说话。第一句就从下面开始。</div>}
          {messages.map((m) => {
            const who = byHandle[m.from]
            const mine = m.from === acting
            return (
              <div key={m.id} className={`comms-msg k-${m.kind} ${mine ? 'mine' : ''}`}>
                <div className="comms-msg-head">
                  <b>{who ? who.display || who.handle : m.from}</b>
                  <span className="comms-kind">{KIND_LABEL[m.kind] || m.kind}</span>
                  <span className="comms-time">{fmtTime(m.created_at)}</span>
                  <span className="comms-seq">#{m.seq}</span>
                  {/* 这句话的逐字原话记录（P0.5）。人类消息入口即捕，agent 的没有。 */}
                  {m.utterance && (
                    <a className="comms-utt mono" href={`#/utterances/${m.utterance}`}
                       title="这句话的逐字原话（不可改写）">{m.utterance}</a>
                  )}
                </div>
                <div className="comms-body" dangerouslySetInnerHTML={{ __html: renderMd(m.body_md || '') }} />
                <RefChips refs={m.refs} />
                {m.reply_to && <div className="comms-reply">↩ 回复 {m.reply_to}</div>}
              </div>
            )
          })}
        </div>

        <div className="comms-compose">
          <select value={kind} onChange={(e) => setKind(e.target.value)} title="这条是“说/问/汇报/决定”，决定要落卡">
            {KIND_ORDER.map((k) => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
          </select>
          <textarea
            value={draft}
            placeholder={acting ? `以 ${(me && (me.display || me.handle)) || acting} 的身份发言…（Cmd/Ctrl+Enter 发送）` : '先选身份'}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); submit() }
            }}
            rows={2}
          />
          <button disabled={busy || !draft.trim() || !acting} onClick={submit}>发送</button>
        </div>
      </section>

      {showNew && (
        <div className="comms-modal" onClick={(e) => { if (e.target === e.currentTarget) setShowNew(null) }}>
          <div className="comms-card">
            {showNew === 'human' && (
              <>
                <h4>新建人类身份</h4>
                <input placeholder="handle（英文小写，如 ye）" value={newForm.slug}
                  onChange={(e) => setNewForm({ ...newForm, slug: e.target.value })} />
                <input placeholder="显示名（如 叶璨铭）" value={newForm.topic}
                  onChange={(e) => setNewForm({ ...newForm, topic: e.target.value })} />
                <div className="comms-actions">
                  <button onClick={() => setShowNew(null)}>取消</button>
                  <button disabled={busy} onClick={createIdentity}>创建</button>
                </div>
              </>
            )}
            {showNew === 'group' && (
              <>
                <h4>新建群聊</h4>
                <input placeholder="slug（字母数字-，如 rq1-writing）" value={newForm.slug}
                  onChange={(e) => setNewForm({ ...newForm, slug: e.target.value })} />
                <input placeholder="话题：这个群为什么存在（必填）" value={newForm.topic}
                  onChange={(e) => setNewForm({ ...newForm, topic: e.target.value })} />
                <div className="comms-actions">
                  <button onClick={() => setShowNew(null)}>取消</button>
                  <button disabled={busy || !newForm.slug.trim() || !newForm.topic.trim()} onClick={createChannel}>建群</button>
                </div>
              </>
            )}
            {showNew === 'dm' && (
              <>
                <h4>发起私信</h4>
                <select value={newForm.peer} onChange={(e) => setNewForm({ ...newForm, peer: e.target.value })}>
                  <option value="">选一个对象</option>
                  {identities.filter((i) => i.handle !== acting).map((i) => (
                    <option key={i.handle} value={i.handle}>{i.display || i.handle}</option>
                  ))}
                </select>
                <div className="comms-actions">
                  <button onClick={() => setShowNew(null)}>取消</button>
                  <button disabled={busy || !newForm.peer} onClick={createChannel}>开私信</button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
