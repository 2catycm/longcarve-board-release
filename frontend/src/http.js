// 所有对后端的请求都从这里出去: 统一超时、统一把 422 的 {"detail": "..."} 剥成人话。
// 抽成独立模块是因为 outbox(离线队列) 也要发请求,不能反过来依赖 api.js(那会成环)。
export class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status // 0 = 连不上/超时,4xx = 业务拒绝,5xx = 后端挂了
  }
}

export async function request(method, path, body, { timeout = 15000 } = {}) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeout)
  try {
    const res = await fetch(path, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctrl.signal,
    })
    if (!res.ok) {
      const raw = await res.text().catch(() => '')
      let msg = `${res.status}: ${raw}`
      try {
        const d = JSON.parse(raw)
        if (d && typeof d.detail === 'string') msg = d.detail
      } catch { /* 非 JSON 就退回原文 */ }
      throw new HttpError(res.status, msg)
    }
    return res.status === 204 ? null : await res.json()
  } catch (e) {
    if (e instanceof HttpError) throw e
    if (e.name === 'AbortError') throw new HttpError(0, '请求超时(后端没在 15s 内回答)')
    throw new HttpError(0, `连不上看板后端: ${e.message}`)
  } finally {
    clearTimeout(timer)
  }
}
