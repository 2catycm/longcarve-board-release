// 审稿模块专用 fetch 封装。与 http.js 同一套思路(超时/剥错误信息),但有两个模块专属差异:
// 1. 后端报错可能落在 detail / error / message 任意一个字段,三个都认;
// 2. 409 显式标成冲突(conflict = true)——编辑器要保留输入并刷新最新数据再让用户重试。
export class ReviewHttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status // 0 = 连不上/超时, 4xx = 业务拒绝, 5xx = 后端挂了
    this.conflict = status === 409
  }
}

async function call(method, path, body, { timeout = 15000 } = {}) {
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
      let detail = ''
      try {
        const d = JSON.parse(raw)
        detail = d.detail || d.error || d.message || ''
      } catch { /* 非 JSON 就退回状态码 */ }
      const msg = res.status === 409
        ? '这张卡片已被其他协作者修改。最新数据已刷新，请核对后重试；输入内容仍保留。'
        : `保存/读取失败（HTTP ${res.status}）${detail ? `：${detail}` : ''}`
      throw new ReviewHttpError(res.status, msg)
    }
    return res.status === 204 ? null : await res.json()
  } catch (e) {
    if (e instanceof ReviewHttpError) throw e
    if (e.name === 'AbortError') throw new ReviewHttpError(0, '请求超时。内容尚未确认保存，请保留输入并重试。')
    throw new ReviewHttpError(0, `连不上看板后端: ${e.message}`)
  } finally {
    clearTimeout(timer)
  }
}

// GET /api/review/meta —— 审稿原文(meta/reviewers/topics/items),404 = 模块未挂载
export const fetchReviewMeta = () => call('GET', '/api/review/meta')
// GET /api/review/workspace —— { cards: [{ card_id, path, revision, review, messages: [...] }] }
export const fetchReviewWorkspace = () => call('GET', '/api/review/workspace')
// POST /api/review/comments —— 在已有卡上追加消息,或带 review 结构新建讨论卡
export const addReviewComment = (body) => call('POST', '/api/review/comments', body)
// PATCH /api/review/comments/{id} —— 改某条消息的 text/state/submitted/title/readers/signatures(带 revision 防冲突)
export const patchReviewComment = (id, body) =>
  call('PATCH', `/api/review/comments/${encodeURIComponent(id)}`, body)
// PATCH /api/review/cards/{id} —— 改卡片 review 组织字段 title/covers/order/scope/plan_id/kind(带 revision)
export const patchReviewCard = (id, body) =>
  call('PATCH', `/api/review/cards/${encodeURIComponent(id)}`, body)
// POST /api/review/translate —— Board AI 翻译；默认读 SHA-256 缓存，force:true 才重译
export const translateReviewText = (text, force = false) =>
  call('POST', '/api/review/translate', { text, force }, { timeout: 120000 })
