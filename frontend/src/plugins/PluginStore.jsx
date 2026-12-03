import { useEffect, useState } from 'react'
import './plugins.css'

async function request(path, options) {
  const response = await fetch(path, options)
  const data = await response.json()
  if (!response.ok) throw new Error(data.detail || data.error || data.message || '插件请求失败')
  return data
}

const statusLabels = {
  available: '可安装',
  enabled: '已启用',
  modified: '本地版本不同',
}

export default function PluginStore() {
  const [catalog, setCatalog] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const [selected, setSelected] = useState(null)
  const [token, setToken] = useState('')
  const [query, setQuery] = useState('')
  const secure = window.isSecureContext
  const plugins = catalog?.plugins.filter((plugin) => [
    plugin.id, plugin.title, plugin.repository, plugin.summary, ...plugin.capabilities,
  ].some((value) => value.toLowerCase().includes(query.trim().toLowerCase())))

  async function load(refresh = false) {
    setBusy(refresh ? 'refresh' : 'load')
    setError('')
    try {
      const current = await request('/api/plugins')
      setCatalog(current)
      if (refresh) {
        await request('/api/plugins/refresh', { method: 'POST' })
        setCatalog(await request('/api/plugins'))
      }
    } catch (problem) {
      setError(problem.message)
    } finally {
      setBusy('')
    }
  }

  useEffect(() => { void load(true) }, [])

  async function install(event) {
    event.preventDefault()
    const id = selected.id
    setBusy(id)
    setError('')
    try {
      await request('/api/plugins/install', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, token }),
      })
      setCatalog(await request('/api/plugins'))
      setSelected(null)
    } catch (problem) {
      setError(problem.message)
    } finally {
      setToken('')
      setBusy('')
    }
  }

  return (
    <section className="plugin-store">
      <header className="plugin-store-header">
        <div>
          <h2>插件商店</h2>
          {catalog && <small>{catalog.source === 'github' ? 'GitHub 注册目录' : '随仓版本目录'}</small>}
        </div>
        <button className="nav-tab" onClick={() => load(true)} disabled={!!busy}>
          {busy === 'refresh' ? '正在检查 GitHub…' : '检查 GitHub'}
        </button>
      </header>
      {error && <p className="plugin-error" role="alert">{error}</p>}
      {catalog && !secure && <p>此连接可浏览目录。安装请使用卡片上的终端命令，或通过 SSH 转发后在本机浏览器安装。</p>}
      {selected && (
        <form className="plugin-install" onSubmit={install}>
          <strong>安装 {selected.title}</strong>
          <label>在项目主机运行 <code>make plugin-token</code>，输入生成的安装码。
            <input type="password" required autoComplete="off" value={token} onChange={(event) => setToken(event.target.value)} />
          </label>
          <button className="nav-tab" disabled={!!busy}>确认安装</button>
          <button className="nav-tab" type="button" disabled={!!busy} onClick={() => { setSelected(null); setToken('') }}>取消</button>
        </form>
      )}
      {catalog && (
        <label className="plugin-search">搜索插件
          <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="名称、功能或 GitHub 仓库" />
        </label>
      )}
      {catalog && plugins.length === 0 && <p>没有匹配的插件。</p>}
      <ul className="plugin-list">
        {plugins?.map((plugin) => (
          <li key={plugin.id}>
            <div className="plugin-meta">
              <h3>{plugin.title}</h3>
              <span>{statusLabels[plugin.state] || plugin.state}</span>
            </div>
            <p>{plugin.summary}</p>
            <p><a href={`https://github.com/${plugin.repository}`} target="_blank" rel="noreferrer">{plugin.repository}</a>
              {' · '}<code>{(plugin.pinned_revision || plugin.revision).slice(0, 8)}</code></p>
            {!!plugin.capabilities.length && <small>{plugin.capabilities.join(' · ')}</small>}
            {plugin.update_available && <small>目录版本 {plugin.revision.slice(0, 8)} 可供评估，项目继续使用当前固定版本。</small>}
            {plugin.state === 'available' && (
              secure
                ? <button className="nav-tab" disabled={!!busy || !!selected} onClick={() => setSelected(plugin)}>安装</button>
                : <code className="plugin-command">make plugin-install PLUGIN={plugin.id}</code>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}
