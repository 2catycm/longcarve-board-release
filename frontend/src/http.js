// 所有对后端的请求都从这里出去: 统一超时、统一把 422 的 {"detail": "..."} 剥成人话。
// 抽成独立模块是因为 outbox(离线队列) 也要发请求,不能反过来依赖 api.js(那会成环)。

// 自动检测 API 前缀：如果前端跑在 /board/ 路径下（被 nginx 反代），
// 需要把 /api 请求发到 /board/api 才能被 nginx 正确路由到后端。
// 也支持 URL 参数 ?api_base=/xxx 或 localStorage 覆盖。
function detectApiPrefix() {
  // 1. URL 参数优先
  const params = new URLSearchParams(window.location.search)
  const fromUrl = params.get('api_base')
  if (fromUrl) {
    localStorage.setItem('board_api_base', fromUrl)
    return fromUrl
  }
  // 2. localStorage 缓存
  const cached = localStorage.getItem('board_api_base')
  if (cached) return cached
  // 3. 自动检测：如果路径以 /board 开头，API 也要加 /board 前缀
  const path = window.location.pathname
  if (path.startsWith('/board')) {
    return '/board'
  }
  // 4. 默认：相对路径（Vite dev 直接跑或本地访问）
  return ''
}

const API_PREFIX = typeof window !== 'undefined' ? detectApiPrefix() : ''

export class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status // 0 = 连不上/超时,4xx = 业务拒绝,5xx = 后端挂了
  }
}

export async function request(method, path, body, { timeout = 15000, base = '' } = {}) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeout)
  try {
    // base='' 时走相对路径(本地工作区,经 Vite 代理到 /api);跨工作区时 base 是对方
    // 后端的绝对地址(http://host:port),直连对方(CORS 已 permissive)。
    // 如果 base 为空且检测到需要加前缀（如 /board），自动补上。
    const prefix = base || API_PREFIX
    const res = await fetch(`${prefix}${path}`, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctrl.signal,
    })
    if (!res.ok) {
      const raw = await res.text().catch(() => '')
      let msg = `${res.status}: ${raw}`
      let body = null
      try {
        body = JSON.parse(raw)
        if (body && typeof body.detail === 'string') msg = body.detail
        else if (body && typeof body.error === 'string') msg = body.error
      } catch { /* 非 JSON 就退回原文 */ }
      // 看板上锁后会回 401 + auth_required;广播出去,AuthGate 立刻换成登录页。
      if (res.status === 401 && body && body.auth_required) {
        window.dispatchEvent(new CustomEvent('lc-auth-required'))
      }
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
