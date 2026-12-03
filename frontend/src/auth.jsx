import React, { createContext, useCallback, useContext, useEffect, useState } from 'react'
import { request } from './http.js'

// 访问控制是「可选的门」,不是注册系统:
// - 默认 open: 局域网打开就能用,什么都不用填;
// - 想收紧时在看板里设一次密码,浏览器拿 HttpOnly cookie 记 30 天,之后自动免密;
// - 自动化用 API token(Bearer),平时用不到。
const AuthContext = createContext(null)

const IDLE = {
  loading: true,
  mode: 'open',
  enabled: false,
  authenticated: true,
  has_password: false,
  tokens: 0,
  user: '',
}

export function AuthProvider({ children }) {
  const [state, setState] = useState(IDLE)

  const refresh = useCallback(
    () =>
      request('GET', '/api/auth/status')
        .then((next) => setState({ ...IDLE, ...next, loading: false }))
        // 老后端没有这个端点时,按「默认开门」处理,不要因此挡住人。
        .catch(() => setState((prev) => ({ ...prev, loading: false }))),
    [],
  )

  useEffect(() => {
    refresh()
    // http.js 遇到 401 会广播这个事件;登录过期时把人拉回登录页。
    const onRequired = () => refresh()
    window.addEventListener('lc-auth-required', onRequired)
    return () => window.removeEventListener('lc-auth-required', onRequired)
  }, [refresh])

  const run = (promise) => promise.then((result) => refresh().then(() => result))

  const value = {
    state,
    refresh,
    login: (password, name) => run(request('POST', '/api/auth/login', { password, name })),
    logout: () => run(request('POST', '/api/auth/logout')),
    setPassword: (current, next) => run(request('POST', '/api/auth/password', { current, next })),
    disable: (current) => run(request('POST', '/api/auth/disable', { current })),
    createToken: () => request('POST', '/api/auth/tokens'),
    revokeTokens: () => run(request('DELETE', '/api/auth/tokens')),
  }

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth() {
  return useContext(AuthContext)
}

export function AuthGate({ children }) {
  const auth = useAuth()
  if (!auth || auth.state.loading) return null
  if (auth.state.enabled && !auth.state.authenticated) return <LockScreen auth={auth} />
  return children
}

function LockScreen({ auth }) {
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const submit = (event) => {
    event.preventDefault()
    if (!password) return
    setBusy(true)
    setError('')
    auth
      .login(password)
      .then(() => setPassword(''))
      .catch((err) => setError(err.message || '登录失败'))
      .finally(() => setBusy(false))
  }
  return (
    <div className="auth-lock">
      <form className="auth-card" onSubmit={submit}>
        <div className="auth-stamp">雕龙</div>
        <h1>这个看板上锁了</h1>
        <p className="auth-hint">
          输入访问密码。登录一次后这台浏览器会记住 30 天,下次直接进。
        </p>
        <label className="auth-label" htmlFor="lc-password">访问密码</label>
        <input
          id="lc-password"
          type="password"
          autoFocus
          autoComplete="current-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
        />
        {error && <div className="auth-error">{error}</div>}
        <button className="primary" type="submit" disabled={busy || !password}>
          {busy ? '核对中…' : '进入看板'}
        </button>
        <p className="auth-foot">
          忘了密码:到项目所在设备删掉 <code>output/plugins/auth.json</code>,重启看板即回到免密模式。
        </p>
      </form>
    </div>
  )
}

export function AuthMenu({ notify }) {
  const auth = useAuth()
  const [open, setOpen] = useState(false)
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [token, setToken] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  if (!auth) return null
  const { state } = auth
  const locked = state.enabled

  const close = () => {
    setOpen(false)
    setCurrent('')
    setNext('')
    setError('')
  }
  const guard = (promise, done) => {
    setBusy(true)
    setError('')
    promise
      .then((result) => {
        done?.(result)
        notify?.('访问设置已更新')
      })
      .catch((err) => setError(err.message || '操作失败'))
      .finally(() => setBusy(false))
  }
  const savePassword = (event) => {
    event.preventDefault()
    if (next.length < 6) return setError('新密码至少 6 位')
    guard(auth.setPassword(current, next), () => {
      setCurrent('')
      setNext('')
      close()
    })
  }

  return (
    <>
      <button
        className={`auth-chip ${locked ? 'locked' : ''}`}
        onClick={() => setOpen(true)}
        title={locked ? `已上锁${state.user ? ` · ${state.user}` : ''}` : '默认免密,可在这里设置访问密码'}
      >
        {locked ? '🔒 已上锁' : '访问控制'}
      </button>
      {open && (
        <>
          <div className="sheet-mask" onClick={close} />
          <div className="sheet auth-sheet" role="dialog" aria-modal="true">
            <div className="sheet-header">
              <div>
                <h2>访问控制<span className="en-sub">Access</span></h2>
                <div className="mono">
                  {locked ? `密码模式 · ${state.user || '已登录'}` : '默认免密 · 局域网可直接使用'}
                </div>
              </div>
              <button className="sheet-stamp" onClick={close}>关闭</button>
            </div>
            <div className="auth-sheet-body">
              {!locked && (
                <section>
                  <h3>设置访问密码(可选)</h3>
                  <p className="auth-hint">
                    不设置就是现在这样: 同一局域网的人打开即用,API 也不需要 token。
                    设置了之后,每台浏览器登录一次就记住 30 天。
                  </p>
                  <form onSubmit={savePassword}>
                    <label className="auth-label" htmlFor="lc-next">新密码</label>
                    <input
                      id="lc-next"
                      type="password"
                      autoComplete="new-password"
                      value={next}
                      onChange={(event) => setNext(event.target.value)}
                    />
                    <div className="sheet-actions">
                      <button className="primary" type="submit" disabled={busy || next.length < 6}>
                        启用访问密码
                      </button>
                      <span className="auth-hint">设完这个浏览器会自动登录。</span>
                    </div>
                  </form>
                </section>
              )}
              {locked && (
                <>
                  <section>
                    <h3>改密码</h3>
                    <form onSubmit={savePassword}>
                      <label className="auth-label" htmlFor="lc-current">当前密码</label>
                      <input
                        id="lc-current"
                        type="password"
                        autoComplete="current-password"
                        value={current}
                        onChange={(event) => setCurrent(event.target.value)}
                      />
                      <label className="auth-label" htmlFor="lc-next2">新密码</label>
                      <input
                        id="lc-next2"
                        type="password"
                        autoComplete="new-password"
                        value={next}
                        onChange={(event) => setNext(event.target.value)}
                      />
                      <div className="sheet-actions">
                        <button className="primary" type="submit" disabled={busy || next.length < 6}>
                          保存
                        </button>
                      </div>
                    </form>
                  </section>
                  <section>
                    <h3>API token</h3>
                    <p className="auth-hint">
                      自动化脚本用 <code>Authorization: Bearer &lt;token&gt;</code>。当前 {state.tokens} 个有效。
                    </p>
                    {token && <pre className="auth-token">{token}</pre>}
                    <div className="sheet-actions">
                      <button
                        onClick={() => guard(auth.createToken(), (result) => setToken(result.token))}
                        disabled={busy}
                      >
                        签发新 token
                      </button>
                      <button
                        onClick={() => guard(auth.revokeTokens(), () => setToken(''))}
                        disabled={busy || state.tokens === 0}
                      >
                        全部撤销
                      </button>
                    </div>
                  </section>
                  <section>
                    <h3>收尾</h3>
                    <div className="sheet-actions">
                      <button onClick={() => guard(auth.logout(), close)} disabled={busy}>
                        退出这台浏览器
                      </button>
                      <button
                        className="danger"
                        onClick={() => {
                          if (!current) return setError('关闭鉴权需要填当前密码')
                          guard(auth.disable(current), close)
                        }}
                        disabled={busy}
                      >
                        关闭鉴权(回到免密)
                      </button>
                    </div>
                  </section>
                </>
              )}
              {error && <div className="auth-error">{error}</div>}
            </div>
          </div>
        </>
      )}
    </>
  )
}
