import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { request } from '../http.js'
import PapersDiff from './PapersDiff.jsx'
import './papers.css'

const DPI = 140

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

function pageUrl(paper, page) {
  return `/api/papers/page?path=${encodeURIComponent(paper.path)}&page=${page}&dpi=${DPI}&v=${paper.mtime || 0}`
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const node = document.createElement('textarea')
    node.value = text
    node.style.position = 'fixed'
    node.style.opacity = '0'
    document.body.appendChild(node)
    node.select()
    const ok = document.execCommand('copy')
    node.remove()
    return ok
  }
}

function download(blob, filename) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 4000)
}

function PageStrip({ pages, page, picked, onPick }) {
  if (!pages) return null
  return (
    <div className="paper-page-strip" role="listbox" aria-label="页码">
      {Array.from({ length: pages }, (_, index) => index + 1).map((number) => (
        <button
          key={number}
          type="button"
          role="option"
          aria-selected={picked.has(number)}
          className={
            'paper-page-no'
            + (number === page ? ' is-current' : '')
            + (picked.has(number) ? ' is-picked' : '')
          }
          onClick={(event) => onPick(number, event)}
        >
          {number}
        </button>
      ))}
    </div>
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
  const [mode, setMode] = useState('pdf')
  const [page, setPage] = useState(1)
  const [zoom, setZoom] = useState(100)
  const [focusMode, setFocusMode] = useState(false)
  const [picked, setPicked] = useState(() => new Set())
  const [toast, setToast] = useState('')
  const [draft, setDraft] = useState(null)
  const [saving, setSaving] = useState(false)
  const stageRef = useRef(null)
  const viewportRef = useRef(null)

  const say = useCallback((message) => {
    setToast(message)
    window.setTimeout(() => setToast((current) => (current === message ? '' : current)), 2600)
  }, [])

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
      setCore(await request('GET', '/api/core/variants'))
    } catch (cause) {
      setCoreError(cause.message)
    }
  }, [])

  const loadDoctor = useCallback(async () => {
    try {
      setDoctor(await request('GET', '/api/core/doctor'))
    } catch (cause) {
      setDoctor({ ok: false, checks: [], error: cause.message })
    }
  }, [])

  useEffect(() => { loadCore(); loadDoctor() }, [loadCore, loadDoctor])

  const papers = useMemo(() => data?.papers || [], [data])
  const current = papers.find((paper) => paper.path === activePath) || papers[0]
  const pages = current?.pages || 0

  useEffect(() => {
    setPage(1)
    setPicked(new Set())
  }, [current?.path])

  useEffect(() => {
    if (pages && page > pages) setPage(pages)
  }, [pages, page])

  const goTo = useCallback((target) => {
    if (!pages) return
    setPage(Math.min(Math.max(1, target), pages))
  }, [pages])

  useEffect(() => {
    if (mode !== 'image') return undefined
    const onKey = (event) => {
      if (event.target && /INPUT|TEXTAREA|SELECT/.test(event.target.tagName)) return
      if (event.key === 'ArrowLeft') goTo(page - 1)
      if (event.key === 'ArrowRight') goTo(page + 1)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [mode, page, goTo])

  useEffect(() => {
    document.body.classList.toggle('papers-focus', focusMode)
    return () => document.body.classList.remove('papers-focus')
  }, [focusMode])

  useEffect(() => {
    if (!focusMode) return undefined
    const onKey = (event) => {
      if (event.key === 'Escape') setFocusMode(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [focusMode])

  // 滚轮缩放: React 的 onWheel 在部分浏览器是 passive, 必须用原生监听才能 preventDefault。
  useEffect(() => {
    const node = viewportRef.current
    if (!node || mode !== 'image') return undefined
    const onWheel = (event) => {
      if (!(event.ctrlKey || event.metaKey)) return
      event.preventDefault()
      setZoom((value) => Math.min(220, Math.max(50, value - Math.sign(event.deltaY) * 10)))
    }
    node.addEventListener('wheel', onWheel, { passive: false })
    return () => node.removeEventListener('wheel', onWheel)
  }, [mode, current?.path])

  const refresh = async () => {
    if (await load()) setRevision((value) => value + 1)
  }

  const startBuild = async (variant, target) => {
    setBuilding(`${variant}:${target}`)
    setJob({ status: 'running', log: `正在启动 ${variant} → ${target}…\n`, variant, target })
    try {
      const started = await request('POST', '/api/core/build', { variant, target })
      let snapshot = started
      while (snapshot && snapshot.status === 'running') {
        await new Promise((resolve) => setTimeout(resolve, 1500))
        snapshot = await request('GET', `/api/core/build/${started.id}`)
        setJob(snapshot)
      }
      await load()
      setRevision((value) => value + 1)
    } catch (cause) {
      setJob({ status: 'failed', log: String(cause.message), variant, target })
    } finally {
      setBuilding('')
    }
  }

  const pickPage = (number, event) => {
    const additive = event?.metaKey || event?.ctrlKey || event?.shiftKey
    setPage(number)
    setPicked((current) => {
      const next = additive ? new Set(current) : new Set()
      if (next.has(number)) next.delete(number)
      else next.add(number)
      return next
    })
  }

  const selection = useMemo(() => {
    const set = new Set(picked)
    if (!set.size) set.add(page)
    return [...set].sort((a, b) => a - b)
  }, [picked, page])

  const locationText = () => {
    if (!current) return ''
    const suffix = selection.length === 1
      ? `p${selection[0]}`
      : selection.map((number) => `p${number}`).join(',')
    return `${current.path} ${suffix}`
  }

  const copyLocation = async () => {
    const text = locationText()
    if (!text) return
    say(await copyText(text) ? `已复制：${text}` : `复制失败：${text}`)
  }

  const copyImage = async () => {
    if (!current) return
    const numbers = selection
    try {
      const blobs = await Promise.all(numbers.map(async (number) => {
        const response = await fetch(pageUrl(current, number))
        if (!response.ok) throw new Error(`第 ${number} 页渲染失败 (HTTP ${response.status})`)
        return response.blob()
      }))
      if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) {
        throw new Error('no-clipboard')
      }
      await navigator.clipboard.write(
        blobs.map((blob) => new ClipboardItem({ 'image/png': blob })),
      )
      say(numbers.length === 1 ? `已复制第 ${numbers[0]} 页图片` : `已复制 ${numbers.length} 页图片`)
    } catch (cause) {
      // 局域网 http 不是安全上下文，浏览器会拒绝写剪贴板：退化成下载，
      // 至少让人能立刻把图片拖进对话里。
      try {
        const response = await fetch(pageUrl(current, page))
        const blob = await response.blob()
        const base = current.path.split('/').pop().replace(/\.pdf$/i, '')
        download(blob, `${base}-p${page}.png`)
        say(`剪贴板不可用（http 局域网），已下载 p${page}.png`)
      } catch {
        say(String(cause.message || '复制失败'))
      }
    }
  }

  const downloadPage = async () => {
    if (!current) return
    const response = await fetch(pageUrl(current, page))
    if (!response.ok) {
      say(`第 ${page} 页渲染失败`)
      return
    }
    const base = current.path.split('/').pop().replace(/\.pdf$/i, '')
    download(await response.blob(), `${base}-p${page}.png`)
  }

  const openDraft = () => {
    if (!current) return
    setDraft({ title: `第 ${page} 页：`, body: '' })
  }

  const saveDraft = async () => {
    if (!current || !draft?.title.trim()) return
    setSaving(true)
    try {
      const note = draft.body.trim()
      const created = await request('POST', '/api/issues', {
        title: draft.title.trim(),
        body: `${note}\n\n论文：\`${current.path}\` p${page}\n`.trim(),
        kind: 'paper',
        origin: 'human_direct',
        section: 'global',
        priority: 'P1',
      })
      setDraft(null)
      say(`已建卡 #${created.id}`)
    } catch (cause) {
      say(String(cause.message))
    } finally {
      setSaving(false)
    }
  }

  return (
    <section className={'papers-workspace' + (focusMode ? ' is-focus' : '')} aria-label="论文阅读与编译">
      <header className="papers-topbar">
        <div className="papers-topbar-title">
          <span className="papers-kicker">MANUSCRIPT</span>
          <strong>论文</strong>
          {current && <span className="papers-topbar-doc">{current.label}</span>}
        </div>
        <div className="papers-topbar-actions">
          {current?.exists && (
            <a href={fileUrl(current)} target="_blank" rel="noreferrer">新窗口</a>
          )}
          <button type="button" onClick={refresh} disabled={loading}>
            {loading ? '刷新中…' : '刷新'}
          </button>
        </div>
      </header>

      {error && (
        <div className="papers-error" role="alert">
          <span>论文列表加载失败：{error}</span>
          <button type="button" onClick={load}>重试</button>
        </div>
      )}

      {!data && loading ? (
        <div className="papers-initial" role="status">正在读取论文产物清单…</div>
      ) : !data ? (
        <div className="papers-empty">
          <h3>暂时无法读取论文清单</h3>
          <p>检查后端连接后重试；Board 配置没有被修改。</p>
          <button type="button" onClick={load}>重新连接</button>
        </div>
      ) : papers.length === 0 ? (
        <div className="papers-empty">
          <h3>还没有声明论文 PDF</h3>
          <p>在 <code>{data.board_md}</code> 的 frontmatter 加入：</p>
          <pre>{`papers:\n  - label: 主稿\n    path: output/main.pdf`}</pre>
        </div>
      ) : (
        <div className="papers-shell">
          <aside className="papers-rail" aria-label="产物与编译">
            <section className="rail-block">
              <div className="rail-head"><span>产物</span><b>{papers.length}</b></div>
              <div className="rail-docs" role="tablist">
                {papers.map((paper) => (
                  <button
                    key={paper.path}
                    type="button"
                    role="tab"
                    aria-selected={paper.path === current.path}
                    className={'rail-doc' + (paper.path === current.path ? ' is-on' : '')}
                    onClick={() => setActivePath(paper.path)}
                    title={paper.abs}
                  >
                    <strong>{paper.label}</strong>
                    <code>{paper.path}</code>
                    <small className={paper.exists ? 'is-ready' : 'is-missing'}>
                      {paper.exists ? `${paper.pages || '?'} 页 · ${formatBytes(paper.size)}` : '未生成'}
                    </small>
                  </button>
                ))}
              </div>
            </section>

            <details className="rail-block rail-fold" open={false}>
              <summary>
                编译环境
                {doctor && (
                  <span className={doctor.ok ? 'rail-dot is-ok' : 'rail-dot is-bad'}>
                    {doctor.ok ? '就绪' : '缺件'}
                  </span>
                )}
              </summary>
              <div className="rail-toolchain">
                {(doctor?.checks || []).map((check) => (
                  <span key={check.name} className={check.ok ? 'is-ok' : 'is-bad'}
                    title={check.ok ? check.version : check.hint}>
                    {check.name}{check.ok ? '' : ' ✕'}
                  </span>
                ))}
                {doctor && !doctor.ok && (
                  <p>{doctor.checks.find((check) => !check.ok)?.hint || doctor.error}</p>
                )}
              </div>
            </details>

            <details className="rail-block rail-fold" open>
              <summary>
                变体与编译
                <span className="rail-note">{core?.variants?.length || 0} 个</span>
              </summary>
              {coreError && <p className="rail-note">Core 未就绪：{coreError}</p>}
              {!!core?.variants?.length && core.variants.map((variant) => (
                <div className="rail-variant" key={`${variant.zone}-${variant.id}`}>
                  <div>
                    <strong>{variant.id}</strong>
                    <span className="rail-note">{variant.zone === 'primary' ? '主' : variant.zone}</span>
                  </div>
                  <div className="rail-variant-actions">
                    <button type="button" onClick={() => startBuild(variant.id, 'pdfs')} disabled={!!building}>
                      {building === `${variant.id}:pdfs` ? '…' : 'PDF'}
                    </button>
                    <button type="button" onClick={() => startBuild(variant.id, 'pngs')} disabled={!!building}>
                      {building === `${variant.id}:pngs` ? '…' : 'PNG'}
                    </button>
                  </div>
                </div>
              ))}
              {!core?.variants?.length && !coreError && (
                <p className="rail-note">还没有 variants/primary/&lt;name&gt;/main*.tex。</p>
              )}
              {job && (
                <div className={'rail-job is-' + job.status}>
                  <div>
                    <span>{job.status === 'running' ? '编译中' : job.status === 'ok' ? '完成' : '失败'}</span>
                    <button type="button" onClick={() => setJob(null)}>收起</button>
                  </div>
                  <pre>{job.log || '等待编译器输出…'}</pre>
                </div>
              )}
            </details>

            <p className="rail-note rail-foot">
              最近编译 {formatTime(current.mtime)} · 只读白名单
            </p>
          </aside>

          <main className="paper-stage" ref={stageRef}>
            <div className="paper-stage-head">
              <div className="paper-stage-id">
                <h3>{current.label}</h3>
                <code>{current.abs}</code>
              </div>
              <div className="paper-view-tools">
                <div className="paper-mode" role="tablist" aria-label="查看方式">
                  <button type="button" role="tab" aria-selected={mode === 'image'}
                    className={mode === 'image' ? 'is-on' : ''} onClick={() => setMode('image')}>图片</button>
                  <button type="button" role="tab" aria-selected={mode === 'pdf'}
                    className={mode === 'pdf' ? 'is-on' : ''} onClick={() => setMode('pdf')}>PDF</button>
                  <button type="button" role="tab" aria-selected={mode === 'diff'}
                    className={mode === 'diff' ? 'is-on' : ''} onClick={() => setMode('diff')}>差异</button>
                </div>
                {mode === 'image' && (
                  <div className="paper-zoom">
                    <button type="button" onClick={() => setZoom((value) => Math.max(50, value - 10))}>−</button>
                    <span>{zoom}%</span>
                    <button type="button" onClick={() => setZoom((value) => Math.min(220, value + 10))}>＋</button>
                  </div>
                )}
                <button type="button" className="paper-focus-btn" onClick={() => setFocusMode((value) => !value)}>
                  {focusMode ? '退出聚焦' : '聚焦阅读'}
                </button>
              </div>
            </div>

            {current.exists ? (
              <div className="paper-viewport" ref={viewportRef}>
                {mode === 'diff' ? (
                  <div className="paper-diff-wrap">
                    <PapersDiff papers={papers} />
                  </div>
                ) : mode === 'image' ? (
                  <div className="paper-image-wrap">
                    <img
                      key={`${current.path}-${current.mtime}-${page}-${revision}`}
                      className="paper-page-image"
                      style={{ width: `${zoom}%` }}
                      src={pageUrl(current, page)}
                      alt={`${current.label} 第 ${page} 页`}
                    />
                  </div>
                ) : (
                  <iframe
                    key={`${current.path}-${current.mtime}-${revision}`}
                    className="paper-frame"
                    title={`${current.label} PDF`}
                    src={`${fileUrl(current, revision)}#page=${page}${zoom !== 100 ? `&zoom=${zoom}` : ''}`}
                  />
                )}
              </div>
            ) : (
              <div className="paper-missing">
                <h3>这份 PDF 还没有生成</h3>
                <p>预期位置：<code>{current.abs}</code></p>
                <p>在左侧「变体与编译」里编译，然后点「刷新」。</p>
              </div>
            )}

            {current.exists && mode !== 'diff' && (
              <footer className="paper-stage-foot">
                {mode === 'image' && (
                  <PageStrip pages={pages} page={page} picked={picked} onPick={pickPage} />
                )}
                <div className="paper-page-actions">
                  <div className="paper-pager">
                    <button type="button" onClick={() => goTo(page - 1)} disabled={page <= 1}>◀</button>
                    <input
                      type="number"
                      min="1"
                      max={pages || 1}
                      value={page}
                      aria-label="跳到页码"
                      onChange={(event) => goTo(Number(event.target.value))}
                    />
                    <span>/ {pages || '?'}</span>
                    <button type="button" onClick={() => goTo(page + 1)} disabled={!!pages && page >= pages}>▶</button>
                  </div>
                  <button type="button" className="paper-copy" onClick={copyImage}>
                    复制{selection.length > 1 ? ` ${selection.length} 页` : '本页'}图片
                  </button>
                  <button type="button" onClick={copyLocation}>复制位置</button>
                  <button type="button" onClick={downloadPage}>下载 PNG</button>
                  <button type="button" className="paper-copy" onClick={openDraft}>就此页建卡</button>
                </div>
              </footer>
            )}
          </main>
        </div>
      )}

      {toast && <div className="papers-toast" role="status">{toast}</div>}

      {draft && (
        <div className="paper-modal" role="dialog" aria-modal="true" aria-label="就此页建卡"
          onClick={(event) => { if (event.target === event.currentTarget) setDraft(null) }}>
          <div className="paper-modal-box">
            <h3>就此页建卡</h3>
            <p className="rail-note">会带上 <code>{current?.path} p{page}</code></p>
            <input
              value={draft.title}
              aria-label="卡片标题"
              onChange={(event) => setDraft({ ...draft, title: event.target.value })}
            />
            <textarea
              value={draft.body}
              aria-label="卡片正文"
              placeholder="看到什么、想怎么改；细节可以之后补。"
              onChange={(event) => setDraft({ ...draft, body: event.target.value })}
            />
            <div className="paper-modal-actions">
              <button type="button" onClick={() => setDraft(null)}>取消</button>
              <button type="button" className="paper-copy" disabled={saving || !draft.title.trim()}
                onClick={saveDraft}>{saving ? '保存中…' : '建卡'}</button>
            </div>
          </div>
        </div>
      )}
    </section>
  )
}
