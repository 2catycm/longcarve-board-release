// 极简 GFM 子集渲染器(零依赖)。
// 覆盖卡片正文实际用到的元素: 标题 / 列表 / 代码围栏 / 表格 / 引用块 / 行内样式 / 裸链接。
// 所有原文先转义再套标记,输出可安全用于 dangerouslySetInnerHTML。
// 不在覆盖范围内的语法一律按纯文本输出,不会丢内容。

const esc = (s) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const SAFE_URL = /^https?:\/\//i

/* ---------------- 图表交叉引用的 chip ----------------
   卡里写 `Tab.~\ref{tab:glue}` 或裸写 `tab:glue`,都渲染成一枚可点的 chip,
   点上再告诉人"当前最新编译里它是几"。
   卡面上显示的是 label 而不是数字 —— 数字是编译产物派生的视图,一重排就漂,
   label 才是真身(与 tools/board_refs.py 同一套口径)。

   两条规则合成**一个**正则一趟替换: 分成两趟的话,第二趟会把第一趟生成的
   chip 里那段可见文字再包一层,出来就是 chip 套 chip。
   用 <span> 而不是 <a>: 正文走 dangerouslySetInnerHTML,交互靠事件委托;
   用 a[href="#"] 会顺手把人带到页首。 */
const REF_ANY =
  /(?:(?:Fig|Figs|Figure|Figures|Tab|Tabs|Table|Tables|Sec|Secs|Section|Sections|App|Apps|Appendix|Appendices|Eq|Eqs|Equation|Equations|图|表)\.?[~ ]?)?\\(?:ref|autoref|eqref|cref|Cref|nameref)\*?\{([A-Za-z][A-Za-z0-9_.:-]*)\}|(?<![A-Za-z0-9_./\\:"'`])((?:fig|tab|sec|eq|def|thm|formula|alg|lem|prop|rem)(?::[A-Za-z0-9_.:-]+)+)/g

const chip = (label) =>
  `<span class="refchip" data-ref="${label}" role="button" tabindex="-1" title="点一下看它在当前最新编译里是几">${label}</span>`

// 行内: 先转义,再按顺序套样式(交叉引用 → 代码 → 图片/链接 → 加粗 → 斜体 → 删除线 → 裸链接)。
// 顺序有讲究: 代码先转义保护,加粗先于斜体,避免 `**x**` 被斜体规则截胡。
function inline(s) {
  let out = esc(s)
  // 交叉引用放在 code 之前: 反引号里的 `\ref{x}` 也要变成 chip
  out = out.replace(REF_ANY, (_, refLabel, bareLabel) => chip(refLabel || bareLabel))
  out = out.replace(/`([^`]+)`/g, (_, c) => `<code>${c}</code>`)
  out = out.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (m, alt, url) =>
    SAFE_URL.test(url) ? `<img src="${url}" alt="${alt}" />` : esc(m))
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, text, url) =>
    SAFE_URL.test(url)
      ? `<a href="${url}" target="_blank" rel="noreferrer">${text}</a>`
      : esc(m))
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
  out = out.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
  out = out.replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
  out = out.replace(/(^|[\s(])(https?:\/\/[^\s<>()]+)/g, '$1<a href="$2" target="_blank" rel="noreferrer">$2</a>')
  return out
}

// 表格行 → 单元格数组(去掉首尾管道,按 | 切分并 trim)
const cells = (row) => {
  let r = row.trim()
  if (r.startsWith('|')) r = r.slice(1)
  if (r.endsWith('|')) r = r.slice(0, -1)
  return r.split('|').map((c) => c.trim())
}

// 分隔行特征: 只含 | - : 空格,且带至少一段破折线
const isSepRow = (line) => /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(line) && line.includes('-')

export function renderMd(src) {
  const lines = String(src || '').replace(/\r\n?/g, '\n').split('\n')
  const out = []
  let i = 0

  const para = []
  const flushPara = () => {
    if (!para.length) return
    out.push(`<p>${inline(para.join(' '))}</p>`)
    para.length = 0
  }

  while (i < lines.length) {
    const line = lines[i]

    // 代码围栏
    const fence = line.match(/^```(\S*)\s*$/)
    if (fence) {
      flushPara()
      const lang = fence[1]
      const buf = []
      i++
      while (i < lines.length && !/^```\s*$/.test(lines[i])) buf.push(lines[i++])
      i++ // 跳过结束围栏
      if (lang === 'mermaid') {
        // mermaid 围栏: 输出占位节点, 由 App 侧的 renderMermaids() 挂载后渲染成 SVG。
        // base64 存源码避免 HTML 转义破坏图定义; 用 data- 属性传递。
        const b64 = typeof btoa === 'function'
          ? btoa(unescape(encodeURIComponent(buf.join('\n'))))
          : esc(buf.join('\n'))
        out.push(`<div class="mermaid-pending" data-mermaid="${b64}"></div>`)
      } else if (lang === 'latex' || lang === 'pseudocode') {
        // latex/pseudocode 围栏(算法伪代码): 输出占位节点, 由 App 侧的
        // renderPseudocode() 用 pseudocode.js 渲染成 HTML。同样 base64 传源码。
        const b64 = typeof btoa === 'function'
          ? btoa(unescape(encodeURIComponent(buf.join('\n'))))
          : esc(buf.join('\n'))
        out.push(`<div class="pseudocode-pending" data-pseudocode="${b64}"></div>`)
      } else {
        out.push(`<pre><code>${esc(buf.join('\n'))}</code></pre>`)
      }
      continue
    }

    // 标题(1--4 级;5/6 级按段落输出)
    const h = line.match(/^(#{1,4})\s+(.*)$/)
    if (h) {
      flushPara()
      const n = h[1].length
      out.push(`<h${n}>${inline(h[2])}</h${n}>`)
      i++
      continue
    }

    // 分隔线
    if (/^\s*([-*_])\s*\1\s*\1\s*$/.test(line)) {
      flushPara()
      out.push('<hr />')
      i++
      continue
    }

    // 引用块(连续 > 行,递归解析)
    if (/^>\s?/.test(line)) {
      flushPara()
      const buf = []
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        buf.push(lines[i].replace(/^>\s?/, ''))
        i++
      }
      out.push(`<blockquote>${renderMd(buf.join('\n'))}</blockquote>`)
      continue
    }

    // 表格(当前行含 |,且下一行是分隔行)
    if (line.includes('|') && i + 1 < lines.length && isSepRow(lines[i + 1])) {
      flushPara()
      const head = cells(line)
      const body = []
      i += 2
      while (i < lines.length && lines[i].includes('|')) {
        body.push(cells(lines[i]))
        i++
      }
      let html = '<table><thead><tr>'
      html += head.map((c) => `<th>${inline(c)}</th>`).join('')
      html += '</tr></thead><tbody>'
      html += body.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')
      html += '</tbody></table>'
      out.push(html)
      continue
    }

    // 无序列表(连续同类型行合成一个列表;嵌套缩进暂不展开)
    if (/^\s*[-*+]\s+/.test(line)) {
      flushPara()
      const items = []
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(`<li>${inline(lines[i].replace(/^\s*[-*+]\s+/, ''))}</li>`)
        i++
      }
      out.push(`<ul>${items.join('')}</ul>`)
      continue
    }

    // 有序列表
    if (/^\s*\d+[.)]\s+/.test(line)) {
      flushPara()
      const items = []
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        items.push(`<li>${inline(lines[i].replace(/^\s*\d+[.)]\s+/, ''))}</li>`)
        i++
      }
      out.push(`<ol>${items.join('')}</ol>`)
      continue
    }

    // 空行 → 段落收尾
    if (/^\s*$/.test(line)) {
      flushPara()
      i++
      continue
    }

    // 普通行 → 段落累积(跨行合并,空格分隔)
    para.push(line)
    i++
  }
  flushPara()
  return out.join('\n')
}
