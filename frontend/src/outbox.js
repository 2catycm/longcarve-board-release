import { request, HttpError } from './http.js'
import { queryClient, ISSUES, saveCache } from './boardQuery.js'

// ---------------- append-only 的操作账本 ----------------
//
// 为什么要有它: 后端是要重启/要切换的(Python <-> Rust), agent 也会直接改磁盘上的 markdown。
// 后端那几秒钟不可用时,人点的操作不该蒸发 —— 那是最糟的体验: 你以为打完勾了,其实没了。
//
// 做法: 写操作先在本地缓存里生效(乐观更新),同时**只追加**一条记录到 localStorage;
// 后端恢复后按记录顺序重放。只追加、不改历史,所以中途断电/关页面也不会把已记的操作弄丢。
//
// 边界(写在前面,别装作没有):
// - 只有"后端不可达"(连不上/超时/5xx)才入账;4xx 是业务拒绝(比如缺 commit 不让标完成),
//   重试一万次也一样,那种要立刻告诉人,不进队列。
// - 重放是非幂等安全的:PATCH 是覆盖语义、DELETE/依赖增删/commit 回链后端都做了去重,
//   重复发一次不会多出东西。**唯一例外是"新建卡"**: 极端情况下(请求已到后端、回包丢了)
//   重放会多建一张同标题的卡;宁可多一张让人删,也不愿吞掉"我明明建了卡"。

const LS_OUTBOX = 'board.outbox.v1'

let queue = []
try {
  queue = JSON.parse(localStorage.getItem(LS_OUTBOX) || '[]')
} catch {
  queue = []
}

const listeners = new Set()
const emit = () => listeners.forEach((f) => f(queue.length))
const persist = () => {
  try {
    localStorage.setItem(LS_OUTBOX, JSON.stringify(queue))
  } catch { /* 超配额: 内存里的队列还在,至少本次会话不丢 */ }
}

let onFail = null
export const setOnFail = (fn) => { onFail = fn }

export const outbox = {
  size: () => queue.length,
  peek: () => queue.slice(),
  subscribe(fn) {
    listeners.add(fn)
    return () => listeners.delete(fn)
  },
  push(op) {
    queue.push(op)
    persist()
    emit()
  },
}

// 后端不可达才算"待同步";业务拒绝(4xx)不算
export function isTransient(e) {
  if (!(e instanceof HttpError)) return true
  return e.status === 0 || e.status >= 500 || e.status === 429
}

let flushing = false

// 按记录顺序重放;返回同步成功的条数。
// 卡在"还是连不上"就原样留着等下次;卡在 4xx 就丢掉并告知(否则一条坏记录会堵死整个队列)。
export async function flushOutbox() {
  if (flushing || !queue.length) return 0
  flushing = true
  let done = 0
  while (queue.length) {
    const op = queue[0]
    try {
      await request(op.method, op.path, op.body)
      queue.shift()
      persist()
      emit()
      done++
    } catch (e) {
      if (isTransient(e)) break
      const dead = queue.shift()
      persist()
      emit()
      onFail?.(dead, e)
    }
  }
  flushing = false
  if (done) {
    // 服务端才是事实源: 重放完拉一次,顺手把"待同步"的角标清掉
    queryClient.invalidateQueries({ queryKey: ISSUES })
    saveCache()
  }
  return done
}

// ---------------- 乐观更新: 让操作当场可见 ----------------

const issueIdOf = (path) => {
  const m = String(path).match(/^\/api\/issues\/(\d+)/)
  return m ? Number(m[1]) : null
}

const mapIssues = (fn) =>
  queryClient.setQueryData(ISSUES, (old) => (Array.isArray(old) ? old.map(fn) : old))

const markPending = (i) => ({ ...i, __pending: true })

// 把一条操作**纯函数式**地作用到卡片列表上(返回新数组;不认识的操作原样返回)。
// 抽成纯函数是为了两个地方复用: 入账时的乐观更新,以及轮询拉回旧数据后重新叠加。
export function applyTo(list, op) {
  const { method, path, body } = op
  const id = issueIdOf(path)
  if (id == null || !Array.isArray(list)) return list // 时间线/番茄钟不做乐观更新,只入账

  if (method === 'PATCH') {
    const patch = { ...(body || {}) }
    // clear_x: true -> 对应字段清空(后端语义一致)
    for (const k of Object.keys(patch)) {
      if (k.startsWith('clear_') && patch[k]) {
        patch[k.slice(6)] = null
        delete patch[k]
      }
    }
    return list.map((i) => (i.id === id ? markPending({ ...i, ...patch }) : i))
  }

  if (method === 'DELETE' && path === `/api/issues/${id}`) {
    return list.filter((i) => i.id !== id)
  }

  if (method === 'POST' && path.startsWith(`/api/issues/${id}/toggle`)) {
    const extra = {}
    if (path.includes('allow_no_commit=1')) extra.requires_commit = false
    if (path.includes('defer_commit=1')) extra.commit_pending = true
    return list.map((i) =>
      i.id === id
        ? markPending({ ...i, status: i.status === 'done' ? 'todo' : 'done', ...extra })
        : i)
  }

  if (method === 'POST' && path === `/api/issues/${id}/dependencies`) {
    const dep = body?.depends_on_id
    if (dep == null) return list
    return list.map((i) => (i.id === id ? markPending({ ...i, depends_on: [...(i.depends_on || []), dep] }) : i))
  }

  if (method === 'DELETE' && path.startsWith(`/api/issues/${id}/dependencies/`)) {
    const dep = Number(path.split('/').pop())
    return list.map((i) =>
      i.id === id ? markPending({ ...i, depends_on: (i.depends_on || []).filter((d) => d !== dep) }) : i)
  }

  if (method === 'POST' && path === `/api/issues/${id}/commits`) {
    const entry = { sha: body?.sha, message: body?.message || '', repo: body?.repo || '.' }
    return list.map((i) =>
      i.id === id ? markPending({ ...i, commits: [...(i.commits || []), entry], commit_pending: false }) : i)
  }

  if (method === 'DELETE' && path.startsWith(`/api/issues/${id}/commits/`)) {
    const sha = decodeURIComponent(path.split('/').pop())
    return list.map((i) =>
      i.id === id ? markPending({ ...i, commits: (i.commits || []).filter((c) => c.sha !== sha) }) : i)
  }

  return list
}

export function applyOptimistic(op) {
  const cur = queryClient.getQueryData(ISSUES)
  if (!Array.isArray(cur)) return false
  const next = applyTo(cur, op)
  if (next === cur) return false
  queryClient.setQueryData(ISSUES, next)
  saveCache()
  return true
}

// 轮询把服务端数据拉回来时,本地"还没同步出去"的改动不能被冲掉 —— 否则人看到的是
// "我改了,它又变回去了",比直接失败还让人困惑。这里把账本里的操作重新叠加一遍。
export function withPendingOverlay(list) {
  let out = list
  for (const op of queue) out = applyTo(out, op)
  return out
}

// 队列里那条记录走没走成 UI 都要看得见: 给卡加个 __pending 标记
export function pendingIds() {
  const ids = new Set()
  for (const op of queue) {
    const id = issueIdOf(op.path)
    if (id != null) ids.add(id)
  }
  return ids
}
