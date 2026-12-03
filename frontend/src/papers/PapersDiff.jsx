import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { request } from '../http.js'
import './diff.css'

// OpenReview 的 PDF diff 是"给两版稿子叠红绿标注"。这里在本地算同一件事:
// 后端 pdftotext 抽词框 -> 页对齐 -> 行/词 LCS, 前端把归一化框叠在按页渲染的 PNG 上。
// 语义与 OpenReview 一致: 相对 a(基线)看 b(新稿)删了什么、加了什么。

const DPI = 96

function pageImageUrl(path, page, stamp) {
  return `/api/papers/page?path=${encodeURIComponent(path)}&page=${page}&dpi=${DPI}&v=${stamp || 0}`
}

function pad(n) {
  return String(n ?? '-').padStart(2, '0')
}

function summaryLine(d) {
  if (!d) return ''
  const s = d.summary
  if (d.identical) return '两版逐字相同'
  const bits = []
  if (s.changed_pages) bits.push(`${s.changed_pages} 页有改动`)
  if (s.added_pages) bits.push(`${s.added_pages} 页新增`)
  if (s.removed_pages) bits.push(`${s.removed_pages} 页删除`)
  bits.push(`删 ${s.del_words} 词 / 增 ${s.ins_words} 词`)
  return bits.join(' · ')
}

/** 一页: 底图 + 红绿覆盖层。框是归一化坐标(0..1), 所以跟着容器缩放。 */
function DiffPage({ item, basePath, side, stamp }) {
  const [loaded, setLoaded] = useState(false)
  const [hover, setHover] = useState(null)
  const pageNo = side === 'a' ? item.a_page : item.b_page
  const rects = side === 'a' ? item.del : item.ins
  const tone = side === 'a' ? 'del' : 'ins'

  if (!pageNo) {
    return (
      <div className="diff-page is-void">
        <div className="diff-void">
          <span className="diff-kicker">{side === 'a' ? 'DELETED PAGE' : 'ADDED PAGE'}</span>
          <p>{side === 'a' ? '这一页在新稿里不存在' : '这一页是新增的'}</p>
        </div>
      </div>
    )
  }

  return (
    <div className="diff-page">
      <div className="diff-page-tag">
        <span className={`diff-tone-${tone}`}>{side === 'a' ? 'A' : 'B'} · p{pageNo}</span>
        {item.kind !== 'same' && (
          <span className="diff-page-count">
            {side === 'a' ? `删 ${item.del_words}` : `增 ${item.ins_words}`} 词
          </span>
        )}
      </div>
      <div className="diff-sheet">
        {!loaded && <div className="diff-sheet-loading" role="status">渲染第 {pageNo} 页…</div>}
        <img
          className="diff-sheet-img"
          alt={`第 ${pageNo} 页`}
          src={pageImageUrl(basePath, pageNo, stamp)}
          style={{ opacity: loaded ? 1 : 0 }}
          onLoad={() => setLoaded(true)}
        />
        {rects.map((r, i) => (
          <span
            key={i}
            className={`diff-mark diff-mark-${tone}${hover === i ? ' is-hot' : ''}`}
            style={{
              left: `${r[0] * 100}%`,
              top: `${r[1] * 100}%`,
              width: `${r[2] * 100}%`,
              height: `${r[3] * 100}%`,
            }}
            onMouseEnter={() => setHover(i)}
            onMouseLeave={() => setHover(null)}
            title={`${side === 'a' ? '删除' : '新增'} ${Math.round(r[2] * 1000) / 10}% × ${Math.round(r[3] * 1000) / 10}%`}
          />
        ))}
      </div>
    </div>
  )
}

/** 文本视图: 只列有改动的页, 删/增左右并排。 */
function DiffText({ pages }) {
  const changed = pages.filter((p) => p.kind !== 'same')
  if (changed.length === 0) {
    return <div className="diff-text-empty">没有任何文本改动。</div>
  }
  return (
    <div className="diff-text">
      {changed.map((p, i) => (
        <article className="diff-text-block" key={`${p.a_page}-${p.b_page}-${i}`}>
          <header>
            <span className={`diff-kind diff-kind-${p.kind}`}>
              {p.kind === 'added' ? '新增页' : p.kind === 'removed' ? '删除页' : '有改动'}
            </span>
            <code>
              A {pad(p.a_page)} → B {pad(p.b_page)}
            </code>
            <span className="diff-text-count">删 {p.del_words} / 增 {p.ins_words} 词</span>
          </header>
          <div className="diff-text-cols">
            <div className="diff-text-col diff-text-del">
              <span className="diff-kicker">DELETED</span>
              <p>{p.del_text || '（无）'}</p>
            </div>
            <div className="diff-text-col diff-text-ins">
              <span className="diff-kicker">INSERTED</span>
              <p>{p.ins_text || '（无）'}</p>
            </div>
          </div>
        </article>
      ))}
    </div>
  )
}

export default function PapersDiff({ papers }) {
  const options = useMemo(() => papers.filter((p) => p.exists), [papers])
  const [aPath, setAPath] = useState('')
  const [bPath, setBPath] = useState('')
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [mode, setMode] = useState('visual')
  const [onlyChanged, setOnlyChanged] = useState(true)
  const [active, setActive] = useState(0)
  const stageRef = useRef(null)

  // 默认基线 = 列表第一个(正本), 新稿 = 第二个(工作树整本)。
  useEffect(() => {
    if (options.length < 2) return
    setAPath((cur) => (cur && options.some((o) => o.path === cur) ? cur : options[0].path))
    setBPath((cur) => (
      cur && options.some((o) => o.path === cur) ? cur : (options[1]?.path || '')
    ))
  }, [options])

  const run = useCallback(async () => {
    if (!aPath || !bPath || aPath === bPath) return
    setLoading(true)
    setError('')
    try {
      const result = await request(
        'GET',
        `/api/papers/diff?a=${encodeURIComponent(aPath)}&b=${encodeURIComponent(bPath)}`,
        undefined,
        { timeout: 60000 },
      )
      setData(result)
      setActive(0)
    } catch (cause) {
      setError(cause.message)
      setData(null)
    } finally {
      setLoading(false)
    }
  }, [aPath, bPath])

  useEffect(() => { run() }, [run])

  const paperA = options.find((o) => o.path === aPath)
  const paperB = options.find((o) => o.path === bPath)
  const pages = data?.pages || []
  const shown = onlyChanged ? pages.filter((p) => p.kind !== 'same') : pages
  const sameCount = pages.filter((p) => p.kind === 'same').length

  const jump = (index) => {
    setActive(index)
    const node = document.getElementById(`diff-page-${index}`)
    if (node && stageRef.current) {
      stageRef.current.scrollTo({ top: node.offsetTop - 8, behavior: 'smooth' })
    }
  }

  if (options.length < 2) {
    return (
      <div className="diff-panel">
        <div className="diff-empty">
          <span className="diff-kicker">NOTHING TO COMPARE</span>
          <h3>至少需要两份已生成的 PDF</h3>
          <p>在 <code>revision_plan/BOARD.md</code> 的 <code>papers:</code> 里声明两份以上产物后即可对比。</p>
        </div>
      </div>
    )
  }

  return (
    <div className="diff-panel">
      <header className="diff-bar">
        <div className="diff-pickers">
          <label className="diff-picker">
            <span className="diff-kicker">基线 A(审稿人看到的)</span>
            <select value={aPath} onChange={(e) => setAPath(e.target.value)}>
              {options.map((o) => <option key={o.path} value={o.path}>{o.label}</option>)}
            </select>
          </label>
          <span className="diff-arrow" aria-hidden="true">→</span>
          <label className="diff-picker">
            <span className="diff-kicker">新稿 B(当前工作树)</span>
            <select value={bPath} onChange={(e) => setBPath(e.target.value)}>
              {options.map((o) => <option key={o.path} value={o.path}>{o.label}</option>)}
            </select>
          </label>
        </div>
        <div className="diff-controls">
          <div className="diff-modes" role="group" aria-label="显示方式">
            <button
              type="button"
              className={mode === 'visual' ? 'is-on' : ''}
              onClick={() => setMode('visual')}
            >并排标注</button>
            <button
              type="button"
              className={mode === 'text' ? 'is-on' : ''}
              onClick={() => setMode('text')}
            >文本对照</button>
          </div>
          <button type="button" onClick={run} disabled={loading || aPath === bPath}>
            {loading ? '对比中…' : '重新对比'}
          </button>
        </div>
      </header>

      {aPath === bPath && (
        <div className="diff-note" role="status">A 与 B 选的是同一份文件, 换一份再看。</div>
      )}

      {error && (
        <div className="diff-error" role="alert">
          <span>对比失败：{error}</span>
          <button type="button" onClick={run}>重试</button>
        </div>
      )}

      {data && (
        <>
          <div className={`diff-summary${data.identical ? ' is-clean' : ''}`}>
            <span className="diff-summary-main">{summaryLine(data)}</span>
            <span className="diff-summary-meta">
              A {data.a.pages} 页 · B {data.b.pages} 页 · 比了 {data.summary.compared_pages} 对页
            </span>
            {sameCount > 0 && mode === 'visual' && (
              <label className="diff-toggle">
                <input
                  type="checkbox"
                  checked={onlyChanged}
                  onChange={(e) => setOnlyChanged(e.target.checked)}
                />
                只看有改动的页（隐藏 {sameCount} 页未变）
              </label>
            )}
          </div>

          {mode === 'text' ? (
            <DiffText pages={pages} />
          ) : (
            <div className="diff-visual">
              <nav className="diff-jump" aria-label="跳转到改动页">
                {shown.map((p, i) => (
                  <button
                    type="button"
                    key={`${p.a_page}-${p.b_page}-${i}`}
                    className={`diff-jump-item${active === i ? ' is-on' : ''}`}
                    onClick={() => jump(i)}
                    title={`A ${p.a_page ?? '-'} / B ${p.b_page ?? '-'}`}
                  >
                    <span>{p.a_page ?? '—'}</span>
                    <small>{p.del_words + p.ins_words}</small>
                  </button>
                ))}
              </nav>
              <div className="diff-stage" ref={stageRef}>
                {shown.map((p, i) => (
                  <section
                    className={`diff-pair${active === i ? ' is-on' : ''}`}
                    key={`${p.a_page}-${p.b_page}-${i}`}
                    id={`diff-page-${i}`}
                  >
                    <div className="diff-pair-head">
                      <span className={`diff-kind diff-kind-${p.kind}`}>
                        {p.kind === 'added' ? '新增页' : p.kind === 'removed' ? '删除页' : p.kind === 'same' ? '未改动' : '有改动'}
                      </span>
                      <code>A {pad(p.a_page)} → B {pad(p.b_page)}</code>
                      <span className="diff-text-count">删 {p.del_words} / 增 {p.ins_words} 词</span>
                    </div>
                    <div className="diff-pair-body">
                      <DiffPage item={p} basePath={aPath} side="a" stamp={paperA?.mtime} />
                      <DiffPage item={p} basePath={bPath} side="b" stamp={paperB?.mtime} />
                    </div>
                  </section>
                ))}
                {shown.length === 0 && (
                  <div className="diff-empty">
                    <span className="diff-kicker">NO VISIBLE CHANGE</span>
                    <h3>两版没有可标注的改动</h3>
                    <p>文本层完全一致。若确认改动过, 可能是只改了图片或版式。</p>
                  </div>
                )}
              </div>
            </div>
          )}
        </>
      )}

      {!data && !error && (
        <div className="diff-empty" role="status">
          <span className="diff-kicker">COMPUTING DIFF</span>
          <h3>{loading ? '正在逐页对齐两份手稿…' : '选择两份 PDF 开始对比'}</h3>
          <p>50 页约需 1 秒。结果来自本地 poppler, 与 OpenReview 的 diff 口径一致：红为删除, 绿为新增。</p>
        </div>
      )}
    </div>
  )
}
