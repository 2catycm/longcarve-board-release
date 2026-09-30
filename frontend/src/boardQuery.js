import { QueryClient, keepPreviousData } from '@tanstack/react-query'

// 后端数据的缓存中心。三件事:
// 1. 4s 内的重复请求不再打后端(以前每 5s 无脑刷 3 个端点,数据没变也全套重算);
// 2. 旧数据在 refetch 期间继续显示(placeholderData),列表不会闪白;
// 3. 缓存落 localStorage —— 后端挂了、或者人刷新页面,看到的还是上一次的看板,不是空白。
export const ISSUES = ['issues']
export const TIMELINES = ['timelines']
export const BOARD = ['board']
export const statsKey = (params = {}) => ['stats', params]
export const nextKey = (params = {}) => ['next', params]

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 4000, // 4s 内复用缓存
      gcTime: 24 * 3600 * 1000, // 缓存留一天,离线时也翻得到
      placeholderData: keepPreviousData, // refetch 期间别把旧数据清掉
      refetchOnWindowFocus: true,
      refetchIntervalInBackground: false, // 标签页在后台就别轮询了
      // 网络断了/后端 5xx 才重试一次;4xx 是业务逻辑拒绝(缺 commit 之类),重试没意义
      retry: (count, e) => (e?.status === 0 || (e?.status ?? 0) >= 500) && count < 1,
    },
    mutations: { retry: 0 },
  },
})

// ---------------- 缓存持久化(浏览器记忆) ----------------

const LS_CACHE = 'board.cache.v1'
// 只存这几份: 它们是"整块快照",丢了顶多是旧一点,不会自相矛盾。
// 单卡详情、AI 任务状态这类不存(时效性强,存了反而误导)。
const PERSIST_KEYS = [ISSUES, TIMELINES, BOARD, statsKey({}), statsKey({ kind: 'paper' })]
const keyOf = (k) => JSON.stringify(k)

export function restoreCache() {
  try {
    const snap = JSON.parse(localStorage.getItem(LS_CACHE) || '{}')
    for (const k of PERSIST_KEYS) {
      const v = snap[keyOf(k)]
      if (!v) continue
      // updatedAt 给 0: 数据是旧的,一挂载就该去问后端,但人先看到内容
      queryClient.setQueryData(k, v, { updatedAt: 0 })
    }
  } catch { /* 缓存坏了就当没有,下次会重写 */ }
}

let saveTimer = null
export function saveCache() {
  clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    try {
      const snap = {}
      for (const k of PERSIST_KEYS) {
        const v = queryClient.getQueryData(k)
        if (v) snap[keyOf(k)] = v
      }
      localStorage.setItem(LS_CACHE, JSON.stringify(snap))
    } catch { /* 超配额就算了,缓存不是事实源 */ }
  }, 800)
}

export function startPersisting() {
  restoreCache()
  queryClient.getQueryCache().subscribe((e) => {
    if (e.type === 'updated' && e.action?.type === 'success') saveCache()
  })
}

// ---------------- 本地改一笔(乐观更新用) ----------------

// 直接改缓存里的某张卡;offline 时 UI 立刻见效,等后端恢复再真正落盘。
export function patchLocalIssue(id, patch) {
  queryClient.setQueryData(ISSUES, (old) =>
    Array.isArray(old) ? old.map((i) => (i.id === id ? { ...i, ...patch } : i)) : old)
  saveCache()
}
