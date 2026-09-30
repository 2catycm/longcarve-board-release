// 图表交叉引用(label ↔ 编号)的纯函数层 —— 不碰 DOM,方便单独改和测。
//
// 基本立场: 编号是**派生视图**,会随重排漂;`\ref{label}` 才是真身。所以卡里
// 应该写 label,显示时再回填"当前编译里是几"。编号**只**来自最近一次编译的产物
// (`output/label_numbers.json`,由 tools/board_refs.py 从 .aux 的 \newlabel 派生),
// 绝不按 tex 源码顺序猜 —— wrapfigure 会吞 label,猜出来的号会错得毫无征兆。
//
// 与 Python 侧 tools/board_refs.py 保持同一套口径:
//   写入形态 `Tab.~\ref{tab:special_kernels}`,词用缩写(Fig/Tab/Eq/Sec/App)。

// ---------- 词 → 类型 ----------
const WORD2KIND = {
  Fig: 'fig', Figs: 'fig', Figure: 'fig', Figures: 'fig',
  Tab: 'tab', Tabs: 'tab', Table: 'tab', Tables: 'tab',
  Eq: 'eq', Eqs: 'eq', Equation: 'eq', Equations: 'eq',
  Sec: 'sec', Secs: 'sec', Section: 'sec', Sections: 'sec',
  App: 'sec', Apps: 'sec', Appendix: 'sec', Appendices: 'sec',
}
const WORD_ALT = Object.keys(WORD2KIND).sort((a, b) => b.length - a.length).join('|')

// 附录用字母编号,其余用数字。word 后允许 `.` 与 `~`(LaTeX 的 tie)或空格。
const NUM = '[0-9]{1,2}(?:\\.[0-9]{1,2})?'
const APP_NUM = '[A-Z](?:\\.[0-9]{1,2})?'
// (?<![\w`\\/-]) 避免吃掉 `fig1_concept.md` 文件名、`figs/xxx` 路径、`\ref{}` 里的东西
const RE_NUM = new RegExp(`(?<![\\w\`\\\\/-])(${WORD_ALT})\\.?[ ~]?(${NUM})(?![0-9])((?:\\([a-z]{1,2}\\))?)`, 'g')
const RE_APP = new RegExp(`(?<![\\w\`\\\\/-])(App|Apps|Appendix|Appendices)\\.?[ ~]?(${APP_NUM})\\b`, 'g')
const RE_CN = /(?<![\w`\\/-])(图|表)\s?([0-9]{1,2})(?![0-9])/g

// 别人论文里的 Table 8 不是我们的表: 这些标志出现在前面不远时,跳过。
// 两类:
//   1. 通用标记 —— 到哪儿都成立,写死在这里;
//   2. 项目术语(KLoRA/AdaLoRA/…)—— 那是**项目语料**不是代码,由 BOARD.md 的
//      `external_terms` 经 /api/board 给下来;换个论文项目它就不成立。
// (与 tools/board_refs.py 的 EXTERNAL_MARKERS 同源,那边读的是同一份 BOARD.md。)
const EXTERNAL_BASE = ['\\\\cite', '\\bcitep\\b', '\\bcitet\\b', '原文', '原论文', '他的', '他们的', '对方']
const EXTERNAL_WINDOW = 80

// 每条建议都要把全文扫一遍,同一份 terms 别每次都 new RegExp
const EXTERNAL_RE_CACHE = new Map()
function externalRe(terms) {
  const key = (terms || []).join(' ')
  let hit = EXTERNAL_RE_CACHE.get(key)
  if (!hit) {
    const escaped = (terms || [])
      .filter(Boolean)
      .map((t) => String(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    hit = new RegExp([...EXTERNAL_BASE, ...escaped].join('|'))
    EXTERNAL_RE_CACHE.set(key, hit)
  }
  return hit
}

const KIND_WORD = { fig: 'Fig', tab: 'Tab', eq: 'Eq', sec: 'Sec' }

/** sec 类要分正文小节与附录: 编号以字母开头(B、C.1)才叫 App. */
export function wordFor(kind, number = '') {
  if (kind === 'sec') return /^[A-Z]/.test(String(number)) ? 'App' : 'Sec'
  return KIND_WORD[kind] || 'Sec'
}

/** 是否落在代码围栏 / 行内 code 里 —— 那里面的 Fig. 3 是代码,不是引用 */
function inCode(text, pos) {
  const before = text.slice(0, pos)
  const fences = (before.match(/^```/gm) || []).length
  if (fences % 2 === 1) return true
  // 行内: 同一行里,匹配位置之前有奇数个反引号
  const lineStart = before.lastIndexOf('\n') + 1
  const line = before.slice(lineStart)
  return (line.match(/`/g) || []).length % 2 === 1
}

/**
 * 扫一段文本里所有手写的编号称谓。
 * @param externalTerms 本项目的外部论文关键词(来自 BOARD.md);不传就只有通用标记。
 * @returns [{ start, end, raw, word, kind, number, sub, external }]
 */
export function findMentions(text, externalTerms) {
  const s = String(text || '')
  const RE_EXTERNAL = externalRe(externalTerms)
  const out = []
  const push = (m, kind, numIdx, subIdx) => {
    const start = m.index
    const end = start + m[0].length
    if (inCode(s, start)) return
    const external = RE_EXTERNAL.test(s.slice(Math.max(0, start - EXTERNAL_WINDOW), start))
    out.push({
      start,
      end,
      raw: m[0],
      word: m[1],
      kind,
      number: m[numIdx],
      sub: subIdx ? m[subIdx] || '' : '',
      external,
    })
  }
  for (const m of s.matchAll(RE_NUM)) push(m, WORD2KIND[m[1]], 2, 3)
  for (const m of s.matchAll(RE_APP)) push(m, 'sec', 2, 0)
  for (const m of s.matchAll(RE_CN)) push(m, m[1] === '图' ? 'fig' : 'tab', 2, 0)
  return out.sort((a, b) => a.start - b.start)
}

/**
 * 把 GET /api/labels 的响应翻成两张查表:
 *   byKindNum: "tab:6" -> [label...]   (反查: 手写的 Tab. 6 是哪个 label)
 *   byLabel:   label   -> { kind, number }
 */
export function buildLabelIndex(data) {
  const byKindNum = new Map()
  const byLabel = new Map()
  const labels = (data && data.labels) || {}
  for (const [label, v] of Object.entries(labels)) {
    const kind = v.kind || String(label).split(':')[0]
    const number = String(v.number ?? '')
    byLabel.set(label, { kind, number })
    const key = `${kind}:${number}`
    if (!byKindNum.has(key)) byKindNum.set(key, [])
    byKindNum.get(key).push(label)
  }
  // 别名(同一个浮动体挂过两个 label)也算,但排在正主后面
  const aliases = (data && data.aliases) || {}
  for (const [canonical, list] of Object.entries(aliases)) {
    for (const al of list || []) {
      if (!byLabel.has(al)) byLabel.set(al, { ...byLabel.get(canonical), aliasOf: canonical })
    }
  }
  return { byKindNum, byLabel, primary: (data && data.primary) || '', generatedAt: (data && data.generatedAt) || '' }
}

/**
 * 一个手写编号能不能落到 label 上。
 * @returns { state: 'ok'|'ambiguous'|'unknown', label?, candidates: [] }
 *   历史卡是记录,改错等于伪造历史 —— 所以 ambiguous/unknown 只报不猜。
 */
export function resolveMention(m, index) {
  if (!index) return { state: 'unknown', candidates: [] }
  const key = `${m.kind}:${m.number}`
  const cands = [...new Set(index.byKindNum.get(key) || [])]
  if (cands.length === 1) return { state: 'ok', label: cands[0], candidates: cands }
  if (cands.length > 1) return { state: 'ambiguous', candidates: cands }
  return { state: 'unknown', candidates: [] }
}

/** 采纳建议后的写法: `Tab.~\ref{tab:special_kernels}`(子图标注 `(b)` 跟在后面) */
export function applyReplacement(text, m, label) {
  const s = String(text || '')
  // 与 tools/board_refs.py 的写入形态一致: 英文压成 `Tab.~\ref{...}`(带缩写点),
  // 中文原文写"图 3"就保留"图",不加那个点。子图标注 `(b)` 留在 \ref 后面。
  const cn = /^[一-龥]/.test(m.word)
  const word = cn ? m.word : `${wordFor(m.kind, m.number)}.`
  return s.slice(0, m.start) + `${word}~\\ref{${label}}` + m.sub + s.slice(m.end)
}

/** 显示方向: label -> "Tab. 6";拿不到就返回 null,让调用方显示"不在当前编译里" */
export function numberFor(label, index) {
  const hit = index && index.byLabel.get(label)
  if (!hit) return null
  return { kind: hit.kind, number: hit.number, word: wordFor(hit.kind, hit.number), aliasOf: hit.aliasOf }
}
