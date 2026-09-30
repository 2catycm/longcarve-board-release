import { request } from './http.js'
import { outbox, applyOptimistic, isTransient } from './outbox.js'
import { readUser } from './user.js'

// 写操作统一走 send(): 先真发一次;后端不可达(连不上/超时/5xx)就把这条操作**追加**进
// 本机账本 + 立刻在本地缓存里生效,等后端恢复再按序重放。这样人点的东西不会蒸发。
//
// 注意只有"后端不可达"才记账。4xx(比如缺 commit 不让标完成)是业务拒绝,重试也一样,
// 那种必须当场告诉人,不能悄悄排队 —— 否则人会以为打勾成功了。
const uid = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`

function opLabel(method, path) {
  const m = String(path).match(/^\/api\/issues\/(\d+)/)
  const id = m ? `#${m[1]}` : ''
  if (path === '/api/issues') return '新建卡'
  if (path.endsWith('/toggle')) return `${id} 打钩/退回`
  if (path.endsWith('/dependencies')) return `${id} 加依赖`
  if (/\/dependencies\/\d+$/.test(path)) return `${id} 移除依赖`
  if (path.endsWith('/commits')) return `${id} 回链 commit`
  if (/\/commits\//.test(path)) return `${id} 取消回链`
  if (path.startsWith('/api/timelines')) return '改时间线'
  if (path.startsWith('/api/focus')) return '番茄钟'
  if (path.includes('/ai-commit')) return `${id} 派后台 agent`
  if (method === 'PATCH' && id) return `改 ${id}`
  return `${method} ${path}`
}

async function send(method, path, body, opts = {}) {
  try {
    return await request(method, path, body, opts)
  } catch (e) {
    if (!isTransient(e)) throw e
    const op = {
      opId: uid(),
      method,
      path,
      body,
      label: opts.label || opLabel(method, path),
      at: Date.now(),
    }
    const optimistic = applyOptimistic(op)
    outbox.push(op)
    // 调用方一律 .catch(e => notify(e.message)),所以这里把话说完整:
    // 让人知道"没丢,记在本机了",而不是一个莫名的 fetch failed。
    const queued = new Error(
      `后端没连上,「${op.label}」已记在本机${optimistic ? '(界面已改)' : ''},后端恢复后自动同步`,
    )
    queued.queued = true
    queued.op = op
    throw queued
  }
}

const post = (url, body, opts) => send('POST', url, body, opts)
const patch = (url, body, opts) => send('PATCH', url, body, opts)
const del = (url, opts) => send('DELETE', url, undefined, opts)

const qs = (params) =>
  new URLSearchParams(
    Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== ''),
  )

export const api = {
  // ---- 读(由 TanStack Query 缓存,这里的超时只兜底) ----
  listIssues: (params = {}) => request('GET', `/api/issues?${qs(params)}`),
  getIssue: (id) => request('GET', `/api/issues/${id}`),
  rawIssue: (id) => request('GET', `/api/issues/${id}/raw`),
  groups: () => request('GET', '/api/groups'),
  listTimelines: (params = {}) => request('GET', `/api/timelines?${qs(params)}`),
  getTimeline: (id) => request('GET', `/api/timelines/${id}`),
  next: (params = {}) => request('GET', `/api/next?${new URLSearchParams(params)}`),
  // kind: 'paper' | 'dev' —— 传了就只统计这一类需求(看板默认隐藏开发需求,传 paper)
  stats: (params = {}) => request('GET', `/api/stats?${qs(params)}`),
  focus: () => request('GET', '/api/focus'),
  aiCommitStatus: (id) => request('GET', `/api/issues/${id}/ai-commit`),
  aiCommitJobs: (onlyRunning = false) => request('GET', `/api/ai-commit${onlyRunning ? '?only_running=1' : ''}`),
  // 图表 label -> 编号(读 output/label_numbers.json;没编译过就是 404,前端据此说"未生成")
  labels: () => request('GET', '/api/labels'),
  // 看板自身的抬头/副标/来源排序/外部论文关键词(BOARD.md)。项目名不写死在前端,
  // 404/500 时由调用方退回默认值 —— 看板起得来比标题对不对重要。
  board: () => request('GET', '/api/board'),

  // ---- 写(断线也不丢) ----
  // 建卡统一带上"当前是谁": 登录过就把名字写进卡片的 creator(frontmatter),
  // 游客(空串)就不传 —— 后端对空值不落盘,游客建卡的文件跟以前一模一样。
  // 放在这一层而不是各个调用点,是为了让抽屉里的子任务、将来的新入口都自动带上。
  createIssue: (body) => post('/api/issues', { ...body, creator: readUser() || undefined }, { label: '新建卡' }),
  patchIssue: (id, body) => patch(`/api/issues/${id}`, body, { label: `改 #${id}` }),
  // allowNoCommit: 纯记录卡豁免 commit 回链(后端会写 requires_commit: false 留痕)
  // deferCommit: 「稍后补 commit」——这次改动先不提交就放行,欠款记为 commit_pending
  toggleIssue: (id, { allowNoCommit = false, deferCommit = false } = {}) => {
    const q = [allowNoCommit && 'allow_no_commit=1', deferCommit && 'defer_commit=1'].filter(Boolean)
    return post(`/api/issues/${id}/toggle${q.length ? `?${q.join('&')}` : ''}`, undefined, {
      label: `#${id} 打钩/退回`,
    })
  },
  deleteIssue: (id) => del(`/api/issues/${id}`, { label: `删 #${id}` }),
  addDependency: (id, dependsOnId) =>
    post(`/api/issues/${id}/dependencies`, { depends_on_id: dependsOnId }, { label: `#${id} 加依赖` }),
  removeDependency: (id, dependsOnId) =>
    del(`/api/issues/${id}/dependencies/${dependsOnId}`, { label: `#${id} 移除依赖` }),
  linkCommit: (id, sha, message = '') =>
    post(`/api/issues/${id}/commits`, { sha, message }, { label: `#${id} 回链 commit` }),
  unlinkCommit: (id, sha) =>
    del(`/api/issues/${id}/commits/${encodeURIComponent(sha)}`, { label: `#${id} 取消回链` }),

  createTimeline: (body) => post('/api/timelines', body, { label: '新建时间线' }),
  patchTimeline: (id, body) => patch(`/api/timelines/${id}`, body, { label: `改时间线 #${id}` }),
  deleteTimeline: (id) => del(`/api/timelines/${id}`, { label: `删时间线 #${id}` }),

  focusStart: (body) => post('/api/focus/start', body, { label: '开始番茄钟' }),
  focusBreak: (minutes = 5) => post('/api/focus/break', { minutes }, { label: '开始休息' }),
  focusStop: () => post('/api/focus/stop', {}, { label: '停表' }),
  focusNote: (text, kind = 'progress') =>
    post('/api/focus/note', { text, kind }, { label: `记一笔(${kind})` }),

  // AI 后台 commit: 立刻返回(202),不等 agent;人继续干活。排队重放是安全的(后端去重)。
  aiCommit: (id, { hint = '', alsoFinish = false } = {}) =>
    post(`/api/issues/${id}/ai-commit`, { hint, also_finish: alsoFinish }, { label: `#${id} 派后台 agent` }),
  batchAiCommit: ({ hint = '', alsoFinish = false, limit = 10 } = {}) =>
    post('/api/ai-commit/batch', { hint, also_finish: alsoFinish, limit }, { label: '批量派 agent' }),

  // AI 补全/改写: 只拿建议,不落盘(scope: rewrite | meta | all)。
  // 这类**不进队列** —— 断线时排队没有意义(结果依赖当时那次模型调用),直接报错给人。
  aiEnrich: (id, scope = 'all', hint = '') =>
    request('POST', `/api/issues/${id}/ai/enrich`, { scope, hint }, { timeout: 180000 }),

  // 同上但流式(SSE): 边生成边回调,人能看到"还在跑"。
  // handlers: onStage({stage,model,provider}) / onDelta(piece, 全文) /
  //           onDone(result) / onError(message) / onAbort()。返回 { abort }。
  aiEnrichStream: (id, scope = 'all', hint = '', handlers = {}) => {
    const ctrl = new AbortController()
    const run = async () => {
      let finished = false
      try {
        const res = await fetch(`/api/issues/${id}/ai/enrich/stream`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ scope, hint }),
          signal: ctrl.signal,
        })
        if (!res.ok || !res.body) {
          const t = await res.text().catch(() => '')
          let msg = `HTTP ${res.status}`
          try {
            const d = JSON.parse(t)
            if (d && typeof d.detail === 'string') msg = d.detail
          } catch { /* 非 JSON 就退回状态码 */ }
          handlers.onError?.(msg)
          return
        }
        const reader = res.body.getReader()
        const dec = new TextDecoder()
        let buf = ''
        let full = ''
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buf += dec.decode(value, { stream: true })
          let i
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, i)
            buf = buf.slice(i + 2)
            let ev = 'message'
            let data = ''
            for (const line of block.split('\n')) {
              if (line.startsWith('event:')) ev = line.slice(6).trim()
              else if (line.startsWith('data:')) data += line.slice(5).trim()
            }
            if (!data) continue
            let payload
            try {
              payload = JSON.parse(data)
            } catch {
              continue
            }
            if (ev === 'delta') {
              full += payload.text || ''
              handlers.onDelta?.(payload.text || '', full)
            } else if (ev === 'stage') {
              handlers.onStage?.(payload)
            } else if (ev === 'done') {
              finished = true
              handlers.onDone?.(payload)
            } else if (ev === 'error') {
              finished = true
              handlers.onError?.(payload.message || 'AI 补全失败')
            }
          }
        }
        // 流断了但既没 done 也没 error: 多半是后端/代理中途掐了连接
        if (!finished) handlers.onError?.('模型输出中断了(连接被掐断),可以再试一次')
      } catch (e) {
        if (e.name === 'AbortError') {
          handlers.onAbort?.()
          return
        }
        handlers.onError?.(`连不上看板后端: ${e.message}`)
      }
    }
    run()
    return { abort: () => ctrl.abort() }
  },
}
