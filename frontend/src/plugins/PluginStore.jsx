import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { request as boardRequest } from '../http.js'
import './plugins.css'

const kinds = {
  workflow: '工作流',
  service: '服务',
  tool: '工具',
  knowledge: '资料',
  template: '模板',
}
const actions = { keep: '保留', enable: '启用固定版本', register: '登记并检出' }
const sources = { github: 'GitHub', npm: 'npm' }
const catalogKey = ['plugins', 'catalog']

const statusFilters = [
  ['all', '全部'],
  ['updates', '可更新'],
  ['enabled', '已启用'],
  ['available', '可安装'],
  ['docs', '资料/模板'],
]

function request(method, path, body, options = {}) {
  // Installation credentials must always stay on the current board origin.
  const inBoard = location.pathname === '/board' || location.pathname.startsWith('/board/')
  const base = location.origin + (inBoard ? '/board' : '')
  return boardRequest(method, path, body, { ...options, base })
}

function normalizeUrl(value) {
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' && ['github.com', 'www.npmjs.com', 'npmjs.com'].includes(url.hostname)) {
      return url.href
    }
  } catch {
    // Community metadata may omit a link.
  }
  return null
}

function SourceLink({ url, children }) {
  const safeUrl = normalizeUrl(url)
  if (!safeUrl) return null
  return <a href={safeUrl} target="_blank" rel="noopener noreferrer">{children}</a>
}

function Icon({ name, size = 16 }) {
  const paths = {
    search: <><circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 4 4" /></>,
    refresh: <><path d="M20 7v5h-5" /><path d="M19.4 12A7.5 7.5 0 1 0 18 17" /></>,
    close: <path d="m6 6 12 12M18 6 6 18" />,
    arrow: <path d="m9 5 7 7-7 7" />,
    check: <path d="m5 12 4 4L19 6" />,
    star: <path d="m12 3 2.8 5.6 6.2 1-4.5 4.3 1 6.1-5.5-2.9L6.5 20l1-6.1L3 9.6l6.2-1z" />,
    issue: <><circle cx="12" cy="12" r="8" /><path d="M12 8v4m0 4h.01" /></>,
    workflow: <><rect x="9" y="3" width="6" height="5" rx="1" /><rect x="3" y="16" width="6" height="5" rx="1" /><rect x="15" y="16" width="6" height="5" rx="1" /><path d="M12 8v4M6 16v-4h12v4" /></>,
    service: <><rect x="4" y="4" width="16" height="7" rx="1.5" /><rect x="4" y="13" width="16" height="7" rx="1.5" /><path d="M8 7.5h.01M8 16.5h.01m4-9h5m-5 9h5" /></>,
    tool: <><path d="m8 8-4 4 4 4m8-8 4 4-4 4m-2-12-4 16" /></>,
    knowledge: <><path d="M12 6c-3-2-6-2-9-1v14c3-1 6-1 9 1 3-2 6-2 9-1V5c-3-1-6-1-9 1zm0 0v14" /></>,
    template: <><path d="M6 3h8l4 4v14H6zm8 0v5h4M9 12h6m-6 4h6" /></>,
    repository: <><path d="m12 3 8 4.5v9L12 21l-8-4.5v-9zM4 7.5l8 4.5 8-4.5M12 12v9" /></>,
  }
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name] || paths.repository}</svg>
}

function Status({ kind, children }) {
  return <span className={'plugin-status plugin-status-' + kind}>{children}</span>
}

function versionOf(plugin) {
  return plugin.version
    || plugin.current_tag
    || (plugin.pinned_revision || plugin.revision || '').slice(0, 8)
    || ''
}

function sourceLabel(plugin) {
  return plugin.community
    ? (plugin.repository || sources[plugin.source] || '社区')
    : (plugin.repository || plugin.id)
}

function statusOf(plugin) {
  if (plugin.compatible === false) return { kind: 'attention', label: '需要新版宿主' }
  if (plugin.update_available) return { kind: 'update', label: '可更新' }
  if (plugin.state === 'enabled') return { kind: 'enabled', label: '已启用' }
  if (plugin.state === 'available') return { kind: 'available', label: '可安装' }
  return null
}

function CommunityMetrics({ plugin }) {
  const number = new Intl.NumberFormat('zh-CN')
  return (
    <div className="plugin-metrics">
      {Number.isFinite(plugin.stars) && <span><Icon name="star" />{number.format(plugin.stars)} stars</span>}
      {Number.isFinite(plugin.open_issues) && <span><Icon name="issue" />{number.format(plugin.open_issues)} 个未关闭事项</span>}
    </div>
  )
}

function PluginCard({ plugin, onOpen }) {
  const community = !!plugin.community
  const version = versionOf(plugin)
  const updateState = statusOf(plugin)
  const tags = (plugin.capabilities || []).slice(0, 3)
  const extraTags = Math.max(0, (plugin.capabilities || []).length - tags.length)
  const actionable = !community && plugin.compatible !== false && (plugin.update_available || plugin.state === 'available')
  const actionLabel = community
    ? '查看来源与说明'
    : plugin.compatible === false
      ? '查看兼容说明'
      : plugin.update_available
        ? '查看更新'
        : plugin.state === 'available'
          ? '查看安装计划'
          : '查看详情'

  return (
    <li className={'plugin-entry' + (plugin.update_available ? ' has-update' : '')}>
      <button
        className="plugin-entry-button"
        type="button"
        onClick={onOpen}
        aria-label={'查看 ' + plugin.title}
      >
        <span className="plugin-entry-icon"><Icon name={plugin.kind || 'repository'} size={22} /></span>
        <span className="plugin-entry-heading">
          <span className="plugin-entry-title-row">
            <span className="plugin-entry-title">{plugin.title}</span>
            {(community || plugin.official === true) && (
              <Status kind={community ? 'community' : 'official'}>
                {community ? '社区' : '官方'}
              </Status>
            )}
            {updateState && <Status kind={updateState.kind}>{updateState.label}</Status>}
          </span>
          <span className="plugin-entry-source">{sourceLabel(plugin)}</span>
        </span>
      </button>
      <p className="plugin-entry-summary">{plugin.summary || '发布者尚未提供简介。'}</p>
      <div className="plugin-entry-meta">
        <span className="plugin-entry-version">版本 <code>{version || '未标注'}</code></span>
        <span>{kinds[plugin.kind] || '插件'}</span>
        {community && Number.isFinite(plugin.stars) && (
          <span className="plugin-entry-stat"><Icon name="star" size={13} />{new Intl.NumberFormat('zh-CN').format(plugin.stars)}</span>
        )}
        {community && Number.isFinite(plugin.open_issues) && (
          <span className="plugin-entry-stat"><Icon name="issue" size={13} />{new Intl.NumberFormat('zh-CN').format(plugin.open_issues)} 事项</span>
        )}
      </div>
      {(tags.length > 0 || extraTags > 0) && (
        <ul className="plugin-entry-tags" aria-label="能力标签">
          {tags.map((capability) => <li key={capability}>{capability}</li>)}
          {extraTags > 0 && <li>+{extraTags}</li>}
        </ul>
      )}
      <button
        className={'plugin-entry-action' + (actionable ? ' is-primary' : '')}
        type="button"
        onClick={onOpen}
      >
        <span>{actionLabel}</span>
        <Icon name="arrow" />
      </button>
    </li>
  )
}

function UpdatePlanBody({ plan, update, mode, token, setToken, label, done, latest, onConfirm }) {
  return (
    <>
      {plan.isPending && <p role="status">正在解析精确 tag 和依赖…</p>}
      {plan.isError && <p className="plugin-notice plugin-notice-error" role="alert">{plan.error.message}</p>}
      {plan.data && (
        <>
          <ol className="plugin-plan-steps">
            {plan.data.steps.map((step) => (
              <li key={step.id}>
                <Status kind={step.action}>{actions[step.action] || step.action}</Status>
                <code>{step.path}</code>
                <code>{step.revision.slice(0, 8)}</code>
              </li>
            ))}
          </ol>
          {mode === 'read-only' && <p className="plugin-notice">更新需要在项目所在设备的可信看板中确认。</p>}
          {update.isError && <p className="plugin-notice plugin-notice-error" role="alert">{update.error.message}</p>}
          {!done && mode && mode !== 'read-only' && (
            <form className="plugin-plan-confirm" onSubmit={(event) => { event.preventDefault(); onConfirm() }}>
              {mode === 'code' && <label>更新授权码
                <input type="password" placeholder="由项目管理员提供" value={token} onChange={(event) => setToken(event.target.value)} autoComplete="off" required />
              </label>}
              <button className="plugin-button plugin-button-primary" disabled={update.isPending || plan.isFetching} type="submit">
                {update.isPending ? '正在更新…' : label + '到 ' + latest.tag}
              </button>
            </form>
          )}
        </>
      )}
    </>
  )
}

function PluginUpdate({ plugin, mode, onUpdated, store = false, always = false }) {
  const [open, setOpen] = useState(false)
  const [token, setToken] = useState('')
  const [done, setDone] = useState(false)
  const latest = plugin.latest
  const endpoint = store ? '/api/plugins/store' : '/api/plugins/' + encodeURIComponent(plugin.id)
  const plan = useQuery({
    queryKey: ['plugins', store ? 'store-update-plan' : 'update-plan', plugin.id, latest?.tag],
    queryFn: () => request('POST', endpoint + '/update-plan', { tag: latest.tag }),
    enabled: open && !!latest?.tag && !done,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  })
  const update = useMutation({
    mutationFn: () => request('POST', endpoint + '/update', {
      id: plugin.id,
      tag: latest.tag,
      plan: plan.data.plan,
      ...(mode === 'code' ? { token: token.trim() } : {}),
    }, { timeout: 120_000 }),
    onSuccess: () => {
      setToken('')
      setDone(true)
      onUpdated(plugin)
    },
  })

  if (store) {
    const current = plugin.current_tag || (plugin.pinned_revision || plugin.revision || '').slice(0, 8)
    return (
      <section className={'plugin-self-update' + (plugin.update_available ? ' has-update' : '')} aria-label="插件商店更新">
        <div className="plugin-self-update-row">
          <span className="plugin-self-update-icon"><Icon name={plugin.update_available ? 'refresh' : 'repository'} size={18} /></span>
          <div className="plugin-self-update-copy">
            <strong>{plugin.update_available ? '插件商店可更新' : '插件商店'}</strong>
            <span>
              当前 <code>{current || '未固定'}</code>
              {plugin.update_available && latest
                ? <> · 最新 <code>{latest.tag}</code></>
                : latest ? ' · 已是最新' : ' · 内置版本'}
            </span>
          </div>
          {plugin.update_available
            ? <Status kind="update">可更新</Status>
            : <Status kind="official">内置</Status>}
          {plugin.update_available && !open && (
            <button className="plugin-button" type="button" onClick={() => setOpen(true)}>查看更新计划</button>
          )}
          {!latest && <span className="plugin-self-update-hint">点击“检查更新”读取最新发布。</span>}
        </div>
        {open && plugin.update_available && latest && (
          <div className="plugin-self-update-body">
            <p>商店随 Board 发布。更新会先在临时 worktree 编译，成功后才切换源码并重启当前看板。</p>
            <UpdatePlanBody
              plan={plan}
              update={update}
              mode={mode}
              token={token}
              setToken={setToken}
              label="确认更新"
              done={done}
              latest={latest}
              onConfirm={() => update.mutate()}
            />
          </div>
        )}
        {done && <p className="plugin-notice plugin-notice-success" role="status"><Icon name="check" /> 商店已更新，看板正在重启；刷新页面后生效。</p>}
      </section>
    )
  }

  if (!latest || (!plugin.update_available && !always)) return null
  return (
    <section className="plugin-update" aria-label="插件更新">
      <div className="plugin-plan-heading">
        <h4>可更新到 <code>{latest.tag}</code></h4>
        <Status kind="update">{latest.delivery === 'release' ? '正式发布' : 'Git tag'}</Status>
      </div>
      <p>当前固定版本保持不变，确认后才检出新提交，并只暂存该插件的 gitlink。</p>
      <p>当前 <code>{(plugin.current_tag || (plugin.pinned_revision || '').slice(0, 8)) || '未固定'}</code> → 最新 <code>{latest.revision.slice(0, 8)}</code></p>
      {plugin.update_available && !open && (
        <button className="plugin-button" type="button" onClick={() => setOpen(true)}>查看更新计划</button>
      )}
      {open && plugin.update_available && (
        <UpdatePlanBody
          plan={plan}
          update={update}
          mode={mode}
          token={token}
          setToken={setToken}
          label="确认更新"
          done={done}
          latest={latest}
          onConfirm={() => update.mutate()}
        />
      )}
      {done && <p className="plugin-notice plugin-notice-success" role="status"><Icon name="check" /> 已更新并暂存 gitlink；提交前请检查模块启动与构建。</p>}
    </section>
  )
}

function PluginDetails({ plugin, mode, installUrl, close, onInstalled, onUpdated }) {
  const dialog = useRef(null)
  const [token, setToken] = useState('')
  const [installed, setInstalled] = useState(false)
  const canPlan = !plugin.community && plugin.state === 'available' && plugin.compatible !== false
  const plan = useQuery({
    queryKey: ['plugins', 'plan', plugin.id],
    queryFn: () => request('GET', '/api/plugins/' + encodeURIComponent(plugin.id) + '/plan'),
    enabled: canPlan && !installed,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  })
  const install = useMutation({
    mutationFn: () => request('POST', '/api/plugins/install', {
      id: plugin.id,
      plan: plan.data.revision,
      ...(mode === 'code' ? { token: token.trim() } : {}),
    }, { timeout: 90_000 }),
    onSuccess: () => {
      setToken('')
      setInstalled(true)
      onInstalled(plugin)
    },
  })

  useEffect(() => {
    if (!dialog.current.open) dialog.current.showModal()
  }, [])

  const repository = plugin.community ? plugin.url : 'https://github.com/' + plugin.repository
  const version = plugin.version || plugin.pinned_revision || plugin.revision
  const updateState = statusOf(plugin)
  const trustedUrl = (() => {
    try {
      const url = new URL(installUrl)
      return url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
        ? url.href : null
    } catch {
      return null
    }
  })()

  return (
    <dialog
      ref={dialog}
      className="plugin-detail-dialog"
      aria-labelledby="plugin-detail-title"
      onClose={close}
      onCancel={(event) => { if (install.isPending) event.preventDefault() }}
    >
      <div className="plugin-detail-top">
        <span className="plugin-entry-icon"><Icon name={plugin.kind || 'repository'} size={24} /></span>
        <div className="plugin-detail-heading">
          <div className="plugin-detail-title-row">
            <h3 id="plugin-detail-title">{plugin.title}</h3>
            {(plugin.community || plugin.official === true) && (
              <Status kind={plugin.community ? 'community' : 'official'}>
                {plugin.community ? '社区' : '官方'}
              </Status>
            )}
            {updateState && <Status kind={updateState.kind}>{updateState.label}</Status>}
          </div>
          <span className="plugin-detail-kind">{kinds[plugin.kind] || '插件'}{plugin.source ? ' · ' + (sources[plugin.source] || plugin.source) : ''}</span>
        </div>
        <button className="plugin-icon-button" onClick={() => dialog.current.close()} disabled={install.isPending} type="button" aria-label="关闭详情" autoFocus>
          <Icon name="close" />
        </button>
      </div>
      <div className="plugin-detail-body">
        <p className="plugin-detail-summary">{plugin.summary || '发布者尚未提供简介。'}</p>
        <dl className="plugin-detail-meta">
          <dt>版本</dt>
          <dd>{version ? <code>{version.slice(0, 8)}</code> : '未固定'}</dd>
          <dt>来源</dt>
          <dd><SourceLink url={repository}>
            {plugin.repository || (plugin.source === 'npm' ? '查看 npm 包' : '查看发布仓库')}
          </SourceLink></dd>
          <dt>类型</dt>
          <dd>{kinds[plugin.kind] || '插件'}{plugin.source ? ' · ' + (sources[plugin.source] || plugin.source) : ''}</dd>
        </dl>
        {plugin.community ? (
          <>
            <CommunityMetrics plugin={plugin} />
            <div className="plugin-notice">
              {plugin.manifest_verified ? '已识别 LongCarve 清单。此插件可通过发布来源查看。' : '在发布来源查看清单、维护记录和使用说明。'}
            </div>
          </>
        ) : (
          <>
            {!!plugin.capabilities?.length && (
              <ul className="plugin-capabilities">{plugin.capabilities.map((capability) => <li key={capability}>{capability}</li>)}</ul>
            )}
            {plugin.compatible === false && <p className="plugin-notice">需要新版 LongCarve 宿主。</p>}
            {plugin.state === 'modified' && <p className="plugin-notice">本地版本有变更。先核对工作区，再继续安装。</p>}
            {plugin.state === 'enabled' && <p className="plugin-notice"><Icon name="check" /> 本项目已启用。</p>}
            {plugin.update_available && <p className="plugin-notice">目录已有版本 <code>{plugin.revision.slice(0, 8)}</code>，项目继续使用当前固定版本。</p>}
            {canPlan && !installed && (
              <section className="plugin-plan" aria-label="安装计划" aria-busy={plan.isFetching}>
                <div className="plugin-plan-heading">
                  <h4>安装计划</h4>
                  <button className="plugin-icon-button" type="button" onClick={() => { install.reset(); plan.refetch() }} disabled={install.isPending || plan.isFetching} aria-label="刷新安装计划">
                    <Icon name="refresh" />
                  </button>
                </div>
                {plan.isPending && <p role="status">正在读取依赖和版本…</p>}
                {plan.isError && <p className="plugin-notice plugin-notice-error" role="alert">{plan.error.message}</p>}
                {plan.data && <ol className="plugin-plan-steps">
                  {plan.data.steps.map((step) => (
                    <li key={step.id}>
                      <Status kind={step.action}>{actions[step.action] || step.action}</Status>
                      <code>{step.path}</code>
                      <SourceLink url={'https://github.com/' + step.repository + '/commit/' + step.revision}>{step.revision.slice(0, 8)}</SourceLink>
                    </li>
                  ))}
                </ol>}
                {!mode && plan.data && <p role="status">正在核对安装权限…</p>}
                {mode === 'read-only' && plan.data && (
                  <p className="plugin-notice">
                    这个看板启用了密码模式，登录后即可安装。{trustedUrl ? <>也可以打开<a href={trustedUrl}>本机可信看板</a>。</> : '也可以在本机/可信 HTTPS 来源直接操作。'}
                  </p>
                )}
                {install.isError && <p className="plugin-notice plugin-notice-error" role="alert">{install.error.message}</p>}
                {plan.data && mode && mode !== 'read-only' && (
                  <form className="plugin-plan-confirm" onSubmit={(event) => { event.preventDefault(); install.mutate() }}>
                    {mode === 'code' && <label>安装授权码
                      <input type="password" placeholder="由项目管理员提供" value={token} onChange={(event) => setToken(event.target.value)} autoComplete="off" required />
                    </label>}
                    <button className="plugin-button plugin-button-primary" disabled={install.isPending || plan.isFetching} type="submit">
                      {install.isPending ? '正在安装…' : '确认安装'}
                    </button>
                  </form>
                )}
              </section>
            )}
            <PluginUpdate plugin={plugin} mode={mode} onUpdated={onUpdated} />
            {installed && <p className="plugin-notice plugin-notice-success" role="status"><Icon name="check" /> 已安装并启用。</p>}
          </>
        )}
      </div>
    </dialog>
  )
}

function matchesStatus(plugin, filter) {
  if (filter === 'updates') return !!plugin.update_available
  if (filter === 'enabled') return plugin.state === 'enabled' || plugin.state === 'modified'
  if (filter === 'available') return plugin.state === 'available' && plugin.compatible !== false
  if (filter === 'docs') return plugin.kind === 'knowledge' || plugin.kind === 'template'
  return true
}

// 已安装插件声明的接入面：Board 自动合并导航、托管静态 UI，并暴露 OpenAPI。
// 新插件只要在 longcarve-plugin.json 里写 provides，就会出现在这里和顶部导航。
function PluginSurfaces() {
  const surfaces = useQuery({
    queryKey: ['plugins', 'surfaces'],
    queryFn: () => request('GET', '/api/plugins/surfaces'),
    retry: false,
    staleTime: 30_000,
  })
  const items = surfaces.data?.surfaces || []
  if (!items.length) return null
  return (
    <section className="plugin-surfaces" aria-labelledby="plugin-surfaces-title">
      <div className="plugin-surfaces-heading">
        <div>
          <h3 id="plugin-surfaces-title">程序化接入面</h3>
          <p>这些入口由插件自己的 <code>longcarve-plugin.json</code> 声明；导航和 UI 由 Board 自动挂载。</p>
        </div>
      </div>
      <ul className="plugin-surface-list">
        {items.map((surface) => (
          <li className="plugin-surface-card" key={surface.id}>
            <div className="plugin-surface-title">
              <strong>{surface.title || surface.id}</strong>
              <Status kind="official">已接入</Status>
            </div>
            <p>{surface.summary || '插件未提供简介。'}</p>
            <div className="plugin-surface-links">
              <a href={`#/plugin/${surface.id}`}>打开 UI</a>
              {surface.openapi_url && <a href={surface.openapi_url} target="_blank" rel="noopener noreferrer">OpenAPI</a>}
              {surface.http?.default_port && <code>HTTP :{surface.http.default_port}</code>}
              {surface.cli?.length > 0 && <code>CLI {surface.cli.join(', ')}</code>}
              {surface.mcp?.transport && <code>MCP {surface.mcp.transport}</code>}
              {surface.python && <code>Python {surface.python}</code>}
            </div>
          </li>
        ))}
      </ul>
    </section>
  )
}

export default function PluginStore() {
  const client = useQueryClient()
  const [tab, setTab] = useState('official')
  const [statusFilter, setStatusFilter] = useState('all')
  const [query, setQuery] = useState('')
  const [publicQuery, setPublicQuery] = useState('')
  const [kind, setKind] = useState('')
  const [source, setSource] = useState('all')
  const [selected, setSelected] = useState(null)
  const [notice, setNotice] = useState('')
  const [loginPassword, setLoginPassword] = useState('')
  const [loginError, setLoginError] = useState('')
  const catalog = useQuery({
    queryKey: catalogKey,
    queryFn: () => request('GET', '/api/plugins'),
    retry: false,
  })
  const session = useQuery({
    queryKey: ['plugins', 'session'],
    queryFn: () => request('GET', '/api/plugins/session'),
    retry: false,
  })
  const discovery = useQuery({
    queryKey: ['plugins', 'discover', publicQuery, source],
    queryFn: () => request('GET', '/api/plugins/discover?' + new URLSearchParams({ query: publicQuery, source }), undefined, { timeout: 30_000 }),
    enabled: tab === 'community',
    retry: false,
    staleTime: 60_000,
  })
  const checkUpdates = useMutation({
    mutationFn: () => request('GET', '/api/plugins/updates?force=true', undefined, { timeout: 60_000 }),
    onSuccess: (result) => {
      const byId = new Map(result.plugins.map((item) => [item.id, item]))
      client.setQueryData(catalogKey, (old) => old ? {
        ...old,
        plugins: old.plugins.map((item) => ({ ...item, ...(byId.get(item.id) || {}) })),
      } : old)
      const count = result.plugins.filter((item) => item.update_available).length
      setNotice(count ? '发现 ' + count + ' 个可更新插件。' : '所有已安装插件都是最新版本。')
    },
    onError: (error) => setNotice('检查更新失败：' + error.message),
  })
  const refresh = useMutation({
    mutationFn: async () => {
      await request('POST', '/api/plugins/refresh')
      return request('GET', '/api/plugins')
    },
    onSuccess: (result) => {
      client.setQueryData(catalogKey, result)
      setNotice('插件目录已刷新。')
    },
  })
  const login = useMutation({
    mutationFn: () => request('POST', '/api/auth/login', { password: loginPassword }),
    onSuccess: async () => {
      setLoginError('')
      setLoginPassword('')
      await session.refetch()
      setNotice('已登录，本浏览器会记住这次会话。')
    },
    onError: (error) => setLoginError(error.message),
  })
  const logout = useMutation({
    mutationFn: () => request('POST', '/api/auth/logout'),
    onSuccess: async () => {
      await session.refetch()
      setNotice('已退出登录。')
    },
  })
  const ide = useQuery({
    queryKey: ['ide', 'status'],
    queryFn: () => request('GET', '/api/ide/status'),
    retry: false,
    staleTime: 30_000,
  })
  const ideInstall = useMutation({
    mutationFn: () => request('POST', '/api/ide/install', undefined, { timeout: 120_000 }),
    onSuccess: (result) => {
      setNotice(result.failed?.length
        ? `已安装 ${result.installed.length} 个 IDE，${result.failed.length} 个失败。`
        : `已在 ${result.installed.length} 个 IDE 中安装 v${result.version}，重载窗口后生效。`)
      ide.refetch()
    },
    onError: (error) => setNotice('IDE 安装失败：' + error.message),
  })
  useEffect(() => {
    let active = true
    request('POST', '/api/plugins/refresh')
      .then(() => { if (active) client.invalidateQueries({ queryKey: catalogKey }) })
      .catch(() => { /* The bundled or last refreshed catalog is still available. */ })
    return () => { active = false }
  }, [client])

  const official = catalog.data?.plugins || []
  const storePlugin = official.find(({ id }) => id === 'board')
  const catalogPlugins = official.filter(({ id }) => id !== 'board')
  const updates = catalogPlugins.filter(({ update_available }) => update_available)
  const enabled = catalogPlugins.filter(({ state }) => state === 'enabled' || state === 'modified')
  const installable = catalogPlugins.filter(({ state, compatible }) => state === 'available' && compatible !== false)
  const docs = catalogPlugins.filter(({ kind: entryKind }) => entryKind === 'knowledge' || entryKind === 'template')
  const counts = {
    all: catalogPlugins.length,
    updates: updates.length,
    enabled: enabled.length,
    available: installable.length,
    docs: docs.length,
  }
  const community = tab === 'community'
  const normalizedQuery = query.trim().toLowerCase()
  const visible = community
    ? (discovery.data?.items || []).map((entry) => ({ ...entry, community: true }))
    : catalogPlugins
      .filter((plugin) => matchesStatus(plugin, statusFilter))
      .filter((plugin) => !kind || plugin.kind === kind)
      .filter((plugin) => [plugin.id, plugin.title, plugin.summary, plugin.repository, ...(plugin.capabilities || [])]
        .some((value) => String(value || '').toLowerCase().includes(normalizedQuery)))
  // The pinned update group is only shown on the unfiltered overview; otherwise updates appear in the grid.
  const pinnedUpdates = !community
    && statusFilter === 'all'
    && !kind
    && !normalizedQuery
    && updates.length > 0
  const gridVisible = pinnedUpdates
    ? visible.filter(({ update_available }) => !update_available)
    : visible
  const resultCount = gridVisible.length + (pinnedUpdates ? updates.length : 0)
  const active = community ? discovery : catalog
  const error = active.error?.message || (!community && refresh.error?.message)
  const loading = active.isPending || (community && discovery.isFetching)
  const mode = session.data?.mode || (session.isError ? 'read-only' : null)

  function selectTab(next) {
    setTab(next)
    setQuery('')
    setPublicQuery('')
    setNotice('')
    if (next !== 'official') setStatusFilter('all')
  }

  function submitSearch(event) {
    event.preventDefault()
    if (query.trim() === publicQuery) discovery.refetch()
    else setPublicQuery(query.trim())
  }

  return (
    <section className="plugin-store" aria-labelledby="plugin-store-title">
      <header className="plugin-store-header">
        <div>
          <h2 id="plugin-store-title">插件商店</h2>
          <p>为当前论文添加工具、工作流和模板。</p>
        </div>
        {!community && (
          <div className="plugin-store-actions">
            <button className="plugin-button" onClick={() => { setNotice(''); checkUpdates.mutate() }} disabled={checkUpdates.isPending} type="button">
              <Icon name="refresh" /> {checkUpdates.isPending ? '正在检查…' : '检查更新'}
            </button>
            <button className="plugin-button" onClick={() => { setNotice(''); refresh.mutate() }} disabled={refresh.isPending} type="button">
              <Icon name="refresh" /> {refresh.isPending ? '正在刷新…' : '刷新插件目录'}
            </button>
          </div>
        )}
      </header>
      {session.data?.auth_mode === 'password' && (
        <div className="plugin-authbar" role="region" aria-label="看板登录">
          {session.data.authenticated ? (
            <>
              <span>已登录；这个浏览器会记住 30 天。</span>
              <button className="plugin-button" type="button" onClick={() => logout.mutate()} disabled={logout.isPending}>退出登录</button>
            </>
          ) : (
            <form onSubmit={(event) => { event.preventDefault(); login.mutate() }}>
              <span>这个看板启用了密码保护。</span>
              <input
                type="password"
                value={loginPassword}
                onChange={(event) => setLoginPassword(event.target.value)}
                placeholder="看板密码"
                autoComplete="current-password"
                required
              />
              <button className="plugin-button plugin-button-primary" type="submit" disabled={login.isPending}>
                {login.isPending ? '正在登录…' : '登录'}
              </button>
              {loginError && <span className="plugin-authbar-error" role="alert">{loginError}</span>}
            </form>
          )}
        </div>
      )}
      {!!ide.data?.targets?.length && (
        <section className="plugin-ide" aria-label="IDE 集成">
          <div className="plugin-ide-copy">
            <strong>IDE 集成</strong>
            <span>检测到 {ide.data.targets.length} 个远程/本机 IDE；安装后面板会自动出现 LongCarve 侧边栏。</span>
          </div>
          <div className="plugin-ide-targets">
            {ide.data.targets.map((target) => (
              <span className={'plugin-ide-chip' + (target.installed ? ' is-installed' : '')} key={target.id}>
                {target.label}{target.installed ? ` · v${target.version}` : ''}
              </span>
            ))}
          </div>
          <button className="plugin-button" type="button" onClick={() => ideInstall.mutate()} disabled={ideInstall.isPending}>
            {ideInstall.isPending ? '正在安装…' : '安装 / 更新 VSIX'}
          </button>
        </section>
      )}
      {!community && storePlugin && (
        <PluginUpdate
          plugin={storePlugin}
          mode={mode}
          store
          always
          onUpdated={(plugin) => {
            client.invalidateQueries({ queryKey: catalogKey })
            setNotice('插件商店已更新，正在重启看板。')
          }}
        />
      )}
      <div className="plugin-store-controls">
        <div className="plugin-source-tabs" role="group" aria-label="插件来源">
          <button className="plugin-source-tab" type="button" aria-pressed={!community} onClick={() => selectTab('official')}>
            已登记 <span>{catalog.data ? catalogPlugins.length : '·'}</span>
          </button>
          <button className="plugin-source-tab" type="button" aria-pressed={community} onClick={() => selectTab('community')}>
            社区发现
          </button>
        </div>
        {!community && (
          <div className="plugin-filter-chips" role="group" aria-label="按状态筛选">
            {statusFilters.map(([value, label]) => (
              <button
                className={'plugin-chip' + (value === 'updates' && counts.updates ? ' is-attention' : '')}
                key={value}
                type="button"
                aria-pressed={statusFilter === value}
                onClick={() => setStatusFilter(value)}
              >
                {label}
                <span className="plugin-chip-count">{counts[value]}</span>
              </button>
            ))}
          </div>
        )}
      </div>
      {!community && <PluginSurfaces />}
      <form className="plugin-search" onSubmit={community ? submitSearch : (event) => event.preventDefault()}>
        <label className="plugin-search-input">
          <Icon name="search" size={18} />
          <span className="plugin-sr-only">搜索插件</span>
          <input type="search" value={query} onChange={(event) => setQuery(event.target.value)}
            placeholder={community ? '在 GitHub 和 npm 搜索插件' : '搜索名称、能力或仓库'} />
        </label>
        {community ? (
          <>
            <select aria-label="发布来源" value={source} onChange={(event) => setSource(event.target.value)}>
              <option value="all">全部来源</option>
              <option value="github">GitHub</option>
              <option value="npm">npm</option>
            </select>
            <button className="plugin-button plugin-button-primary" type="submit" disabled={discovery.isFetching}>搜索</button>
          </>
        ) : (
          <select aria-label="插件类型" value={kind} onChange={(event) => setKind(event.target.value)}>
            <option value="">全部类型</option>
            {Object.entries(kinds).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
        )}
      </form>
      {notice && <p className="plugin-notice plugin-notice-success" role="status"><Icon name="check" />{notice}</p>}
      {error && <p className="plugin-notice plugin-notice-error" role="alert">{error}</p>}
      {community && !!discovery.data?.errors?.length && (
        <ul className="plugin-notice plugin-notice-error" role="status">
          {discovery.data.errors.map((problem) => <li key={problem}>{problem}</li>)}
        </ul>
      )}
      {loading && <p className="plugin-feedback" role="status">{community ? '正在搜索公开插件…' : '正在读取插件目录…'}</p>}
      {!loading && !resultCount && !error && (
        <p className="plugin-feedback">{
          community
            ? '没有匹配的插件。试试其他关键词或发布来源。'
            : statusFilter === 'enabled' && !normalizedQuery && !kind
              ? '当前项目尚无已启用插件。可以切换到“全部”选择。'
              : '没有匹配的插件。试试其他关键词或筛选条件。'
        }</p>
      )}
      {pinnedUpdates && (
        <section className="plugin-update-group" aria-labelledby="plugin-update-group-title">
          <div className="plugin-update-group-heading">
            <h3 id="plugin-update-group-title"><Icon name="issue" />需要处理</h3>
            <p>{updates.length} 个插件有可用更新</p>
          </div>
          <ul className="plugin-list plugin-list-updates">
            {updates.map((plugin) => (
              <PluginCard key={'update:' + plugin.id} plugin={plugin} onOpen={() => setSelected(plugin)} />
            ))}
          </ul>
        </section>
      )}
      {!!gridVisible.length && (
        <ul className="plugin-list" aria-busy={loading}>
          {gridVisible.map((plugin) => (
            <PluginCard key={(plugin.source || 'official') + ':' + plugin.id} plugin={plugin} onOpen={() => setSelected(plugin)} />
          ))}
        </ul>
      )}
      {selected && (
        <PluginDetails
          key={(selected.source || 'official') + ':' + selected.id}
          plugin={selected}
          close={() => setSelected(null)}
          mode={mode}
          installUrl={session.data?.install_url}
          onInstalled={(plugin) => {
            client.invalidateQueries({ queryKey: catalogKey })
            setNotice('已安装 ' + plugin.title + '。')
          }}
          onUpdated={(plugin) => {
            client.invalidateQueries({ queryKey: catalogKey })
            setNotice('已更新 ' + plugin.title + '；检查构建后提交 gitlink。')
          }}
        />
      )}
    </section>
  )
}
