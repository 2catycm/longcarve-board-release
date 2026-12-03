import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { request } from '../http.js'
import './papers.css'

const HEIGHT_KEY = 'board.papers.viewerHeight'

function formatBytes(bytes) {
  if (!bytes) return '0 B'
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function formatTime(seconds) {
  if (!seconds) return '时间未知'
  return new Date(seconds * 1000).toLocaleString('zh-CN', { hour12: false })
}

function fileUrl(paper, revision = 0) {
  return `/api/papers/file?path=${encodeURIComponent(paper.path)}&v=${paper.mtime || 0}-${revision}`
}

function PdfFrame({ paper, revision }) {
  const [loaded, setLoaded] = useState(false)
  return (
    <>
      {!loaded && (
        <div className="paper-loading" role="status">
          <span className="paper-loading-rule" />
          <span>正在展开 PDF 手稿…</span>
        </div>
      )}
      <iframe
        key={`${paper.path}-${paper.mtime}-${revision}`}
        className="paper-frame"
        title={`${paper.label} PDF 预览`}
        src={fileUrl(paper, revision)}
        style={{ opacity: loaded ? 1 : 0 }}
        onLoad={() => setLoaded(true)}
      />
    </>
  )
}

export default function PapersWorkspace() {
  const [data, setData] = useState(null)
  const [activePath, setActivePath] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  const [core, setCore] = useState(null)
  const [coreError, setCoreError] = useState('')
  const [doctor, setDoctor] = useState(null)
  const [job, setJob] = useState(null)
  const [building, setBuilding] = useState('')
  const [viewerHeight, setViewerHeight] = useState(() => {
    const saved = Number(localStorage.getItem(HEIGHT_KEY))
    return saved >= 360 && saved <= 1400 ? saved : 760
  })
  const frameShell = useRef(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const result = await request('GET', '/api/papers')
      const papers = result.papers || []
      setData(result)
      setActivePath((current) => (
        papers.some((paper) => paper.path === current) ? current : (papers[0]?.path || '')
      ))
      return true
    } catch (cause) {
      setError(cause.message)
      return false
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { load() }, [load])

  const loadCore = useCallback(async () => {
    setCoreError('')
    try {
      const result = await request('GET', '/api/core/variants')
      setCore(result)
    } catch (cause) {
      setCoreError(cause.message)
    }
  }, [])

  useEffect(() => { loadCore() }, [loadCore])

  const loadDoctor = useCallback(async () => {
    try {
      setDoctor(await request('GET', '/api/core/doctor'))
    } catch (cause) {
      setDoctor({ ok: false, checks: [], error: cause.message })
    }
  }, [])

  useEffect(() => { loadDoctor() }, [loadDoctor])

  const startBuild = async (variant, target) => {
    setBuilding(`${variant}:${target}`)
    setJob({ status: 'running', log: `正在启动 ${variant} → ${target}…\n`, variant, target })
    try {
      const started = await request('POST', '/api/core/build', { variant, target })
      let current = started
      while (current && current.status === 'running') {
        await new Promise((resolve) => setTimeout(resolve, 1500))
        current = await request('GET', `/api/core/build/${started.id}`)
        setJob(current)
      }
      await load()
      setRevision((value) => value + 1)
    } catch (cause) {
      setJob({ status: 'failed', log: String(cause.message), variant, target })
    } finally {
      setBuilding('')
    }
  }

  const papers = useMemo(() => data?.papers || [], [data])
  const current = papers.find((paper) => paper.path === activePath) || papers[0]
  const refresh = async () => {
    if (await load()) setRevision((value) => value + 1)
  }
  useEffect(() => {
    const element = frameShell.current
    if (!element || typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(() => {
      const height = Math.round(element.getBoundingClientRect().height)
      setViewerHeight((saved) => {
        if (height < 360 || height > 1400 || Math.abs(height - saved) <= 4) return saved
        localStorage.setItem(HEIGHT_KEY, String(height))
        return height
      })
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [current?.path])
  const resetHeight = () => {
    setViewerHeight(760)
    localStorage.removeItem(HEIGHT_KEY)
  }

  return (
    <section className="papers-workspace" aria-label="论文 PDF 预览">
      <header className="papers-heading">
        <div>
          <span className="papers-kicker">MANUSCRIPT READER · READ ONLY</span>
          <h2>论文预览</h2>
          <p>直接阅读仓库里的编译产物；审稿与时间线仍使用各自的工作台。</p>
        </div>
        <div className="papers-actions">
          {current?.exists && (
            <a href={fileUrl(current)} target="_blank" rel="noreferrer" className="paper-action">
              新窗口打开
            </a>
          )}
          <button type="button" onClick={refresh} disabled={loading}>
            {loading ? '刷新中…' : '刷新产物'}
          </button>
        </div>
      </header>

      <section className="papers-variants" aria-label="Core 变体与编译">
        <div className="papers-variants-head">
          <div>
            <span className="papers-kicker">CORE · BUILD</span>
            <strong>变体与编译环境</strong>
          </div>
          <div className="papers-variants-actions">
            <button type="button" onClick={() => { loadCore(); loadDoctor() }}>重新识别</button>
          </div>
        </div>
        {doctor && (
          <div className="papers-toolchain" role="status">
            <span className={doctor.ok ? 'is-ok' : 'is-bad'}>
              {doctor.ok ? '编译环境就绪' : '编译环境不完整'}
            </span>
            {doctor.checks.map((check) => (
              <span key={check.name} className={check.ok ? 'is-ok' : 'is-bad'} title={check.ok ? check.version : check.hint}>
                {check.name}{check.ok ? '' : ' ✕'}
              </span>
            ))}
            {!doctor.ok && (
              <span className="papers-toolchain-hint">
                {doctor.checks.find((check) => !check.ok)?.hint || doctor.error || ''}
              </span>
            )}
          </div>
        )}
        {coreError && <p className="papers-variant-note">Core 未就绪：{coreError}</p>}
        {!coreError && core && core.variants.length === 0 && (
          <p className="papers-variant-note">
            还没有 <code>variants/primary/main.tex</code>。Core 的变体目录约定是
            <code>variants/{'{primary,others,history}'}/&lt;name&gt;/main*.tex</code>。
          </p>
        )}
        {!!core?.variants?.length && (
          <div className="papers-variant-list">
            {core.variants.map((variant) => (
              <article className="papers-variant" key={`${variant.zone}-${variant.id}`}>
                <div className="papers-variant-id">
                  <strong>{variant.id}</strong>
                  <span>{variant.zone === 'primary' ? '主变体' : variant.zone}</span>
                </div>
                <code>{variant.entries.join(' · ')}</code>
                <div className="papers-variant-actions">
                  <button type="button" onClick={() => startBuild(variant.id, 'pdfs')} disabled={!!building}>
                    {building === `${variant.id}:pdfs` ? '编译中…' : '编译 PDF'}
                  </button>
                  <button type="button" onClick={() => startBuild(variant.id, 'pngs')} disabled={!!building}>
                    {building === `${variant.id}:pngs` ? '渲染中…' : '导出 PNG'}
                  </button>
                </div>
              </article>
            ))}
          </div>
        )}
        {job && (
          <div className={`papers-buildjob is-${job.status}`}>
            <div className="papers-buildjob-head">
              <span>{job.status === 'running' ? '正在编译' : job.status === 'ok' ? '编译完成' : '编译失败'}</span>
              <button type="button" onClick={() => setJob(null)}>收起</button>
            </div>
            <pre>{job.log || '等待编译器输出…'}</pre>
          </div>
        )}
      </section>

      {error && (
        <div className="papers-error" role="alert">
          <span>论文列表加载失败：{error}</span>
          <button type="button" onClick={load}>重试</button>
        </div>
      )}

      {!data && loading ? (
        <div className="papers-initial" role="status">
          <span className="paper-loading-rule" />
          正在读取论文产物清单…
        </div>
      ) : !data ? (
        <div className="papers-empty">
          <span className="papers-kicker">MANUSCRIPT INDEX UNAVAILABLE</span>
          <h3>暂时无法读取论文清单</h3>
          <p>这不是“未配置论文”。请检查后端连接后重试，现有 Board 配置没有被修改。</p>
          <button type="button" onClick={load}>重新连接</button>
        </div>
      ) : papers.length === 0 ? (
        <div className="papers-empty">
          <span className="papers-kicker">NO MANUSCRIPT CONFIGURED</span>
          <h3>还没有声明论文 PDF</h3>
          <p>在 <code>{data?.board_md || 'revision_plan/BOARD.md'}</code> 的 frontmatter 中加入：</p>
          <pre>{`papers:\n  - label: 主稿\n    path: output/main.pdf`}</pre>
          <p>路径相对于论文仓库根目录；只有声明过的文件才能通过预览 API 读取。</p>
        </div>
      ) : (
        <div className="papers-layout">
          <aside className="papers-index" aria-label="论文产物列表">
            <div className="papers-index-head">
              <span>产物索引</span>
              <span>{String(papers.length).padStart(2, '0')}</span>
            </div>
            <div className="papers-doclist" role="tablist" aria-label="切换论文 PDF">
              {papers.map((paper, index) => (
                <button
                  type="button"
                  role="tab"
                  aria-selected={paper.path === current.path}
                  key={paper.path}
                  className={`paper-doc ${paper.path === current.path ? 'active' : ''}`}
                  onClick={() => setActivePath(paper.path)}
                  title={paper.abs}
                >
                  <span className="paper-doc-number">{String(index + 1).padStart(2, '0')}</span>
                  <span className="paper-doc-copy">
                    <strong>{paper.label}</strong>
                    <code>{paper.path}</code>
                    <small className={paper.exists ? 'is-ready' : 'is-missing'}>
                      {paper.exists ? `${formatBytes(paper.size)} · ${formatTime(paper.mtime)}` : '文件不存在，请先编译'}
                    </small>
                  </span>
                </button>
              ))}
            </div>
            <div className="papers-source">
              <span>配置来源</span>
              <code title={data.board_md}>{data.board_md}</code>
              <small>只读白名单 · 不会改写论文或 Board 配置</small>
            </div>
          </aside>

          <div className="paper-stage">
            <div className="paper-stage-head">
              <div>
                <span className="papers-kicker">CURRENT PROOF</span>
                <h3>{current.label}</h3>
              </div>
              <div className="paper-stage-meta">
                {current.exists && <span>最近编译 {formatTime(current.mtime)}</span>}
                <button type="button" onClick={resetHeight} title="恢复阅读区默认高度">复位高度</button>
              </div>
            </div>
            <div className="paper-pathline">
              <code>{current.abs}</code>
              {loading && <span>正在核对最新产物…</span>}
            </div>
            {current.exists ? (
              <div
                ref={frameShell}
                className="paper-frame-shell"
                style={{ height: viewerHeight }}
                title="拖动底边可调整阅读高度"
              >
                <PdfFrame key={`${current.path}-${current.mtime}-${revision}`} paper={current} revision={revision} />
              </div>
            ) : (
              <div className="paper-missing">
                <span className="papers-kicker">PROOF NOT FOUND</span>
                <h3>这份 PDF 还没有生成</h3>
                <p>预期位置：<code>{current.abs}</code></p>
                <p>完成编译后点击「刷新产物」，无需重启 Board。</p>
                <button type="button" onClick={refresh} disabled={loading}>重新检查</button>
              </div>
            )}
            <div className="paper-stage-foot">
              <span>拖动阅读区底边调整高度</span>
              <span>{current.exists ? `${formatBytes(current.size)} · PDF` : '等待编译产物'}</span>
            </div>
          </div>
        </div>
      )}
    </section>
  )
}
