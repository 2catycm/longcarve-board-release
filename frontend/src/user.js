// 极简身份: 不鉴权、不校验密码,只是"这台浏览器上现在是谁"。
// 存 cookie(不是 localStorage)是刻意的 —— 以后若要在请求里带上身份,
// cookie 会随请求自动发给同源后端,不用改前端代码;localStorage 做不到。
//
// 现阶段它没有任何后端作用: 只用来在界面上显示"当前是谁"。
const KEY = 'board.user'
const ONE_YEAR = 60 * 60 * 24 * 365

export const GUEST = '游客'
export const USER_MAX = 24

export function readUser() {
  const hit = document.cookie.split('; ').find((c) => c.startsWith(`${KEY}=`))
  if (!hit) return ''
  try {
    return decodeURIComponent(hit.slice(KEY.length + 1))
  } catch {
    return ''
  }
}

export function writeUser(name) {
  // 只存到本域名的根路径下;samesite=lax 免得被别的站带出去
  document.cookie = `${KEY}=${encodeURIComponent(name)}; path=/; max-age=${ONE_YEAR}; samesite=lax`
}

export function clearUser() {
  document.cookie = `${KEY}=; path=/; max-age=0; samesite=lax`
}

// 去掉首尾空白并压掉内部连续空白;空串 = 没登录
export const normalizeUser = (v) => String(v ?? '').trim().replace(/\s+/g, ' ').slice(0, USER_MAX)
