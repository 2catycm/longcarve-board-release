// LaTeX 伪代码渲染: 把 md.js 产出的 <div class="pseudocode-pending" data-pseudocode="base64">
// 节点(内容是 \begin{algorithm}...\end{algorithm} 这类 algpseudocode 环境)渲染成 HTML。
// 用 pseudocode.js(内部依赖 katex 渲染行内数学); 懒加载以免拖慢首屏。
// 结构与 mermaid-render.js 对齐: 零白屏, 加载失败则优雅降级显示源码。
import katexLib from 'katex'

let _pseudo = null
let _loading = null

async function getPseudo() {
  if (_pseudo) return _pseudo
  if (!_loading) {
    // pseudocode / katex 均为声明依赖(package.json), 直接动态 import 交给 vite 解析。
    _loading = import('pseudocode').then((m) => {
      // 垫片 1: pseudocode.js(v2.4.1) 的 Renderer 有几处赋值漏写 var 声明(sloppy-mode
      // 隐式全局): attrVal(_beginTag 样式, 每个算法块的 margin 必走)、ifCond(\If 渲染)、
      // uponCond(\Upon 渲染)。CJS/node 下无害, 但 vite 打成 ESM 后在严格模式运行, 这些
      // 赋值会抛 "X is not defined"。不改 node_modules, 预先在全局挂同名占位属性即可。
      // (该集合由静态扫描 src/Renderer.js 中 var-decl=0 的裸赋值标识符得出。)
      //
      // 垫片 2: pseudocode 的数学后端探测是 `if (typeof katex === 'undefined') katex =
      // require('katex')`(katex 本身也是隐式全局)。vite ESM 下该 require 不可用 →
      // 探测不到后端 → 抛 "No math backend found"。直接把 katex 实例挂到全局, 让探测命中。
      if (typeof globalThis !== 'undefined') {
        for (const name of ['attrVal', 'ifCond', 'uponCond']) {
          if (!(name in globalThis)) globalThis[name] = undefined
        }
        globalThis.katex = katexLib
      }
      _pseudo = m.default || m
      return _pseudo
    })
  }
  return _loading
}

function b64decode(s) {
  try { return decodeURIComponent(escape(atob(s))) } catch { return s }
}

// pseudocode.js 的文法比完整 LaTeX algorithmicx 严格得多: 卡片里用来给论文编译的
// 写法有几处文本模式构造它解析不了。这里只做"显示时"的最小规整(不改卡片源文件):
//   \ (强制空格)   —— 文本模式不认; 数学模式里 katex 把普通空格同样当空格处理, 无害。
//   \quad / \qquad —— 文本模式不支持。
//   \land/\lor/\neg —— 条件文本里是文本模式, 包成 \text{} 后 katex 两种模式都能渲染。
// 卡片里的 latex 块无 \\ 换行(已核验), 故全局替换 \ 安全。规整后仍失败的块走降级显示源码。
function normalize(src) {
  return src
    .replace(/\\ /g, ' ')
    .replace(/\\quad|\\qquad/g, '  ')
    .replace(/\\land/g, '\\text{ and }')
    .replace(/\\lor/g, '\\text{ or }')
    .replace(/\\neg\s*/g, '\\text{not }')
}

// 在 container 内查找所有未渲染的伪代码占位节点并渲染。幂等: 标记 data-done。
// 优雅降级: pseudocode 库未安装/加载失败或某段解析失败时, 显示源码块, 不白屏不报错。
export async function renderPseudocode(container) {
  if (!container) return
  const nodes = container.querySelectorAll('.pseudocode-pending:not([data-done])')
  if (!nodes.length) return
  let pc = null
  try { pc = await getPseudo() } catch { pc = null }
  for (const node of nodes) {
    node.setAttribute('data-done', '1')
    const code = b64decode(node.getAttribute('data-pseudocode') || '')
    if (!pc || typeof pc.renderToString !== 'function') {
      // 降级: pseudocode 库不可用 -> 展示源码块
      node.innerHTML = ''
      const tag = document.createElement('div')
      tag.className = 'pseudocode-src-tag'
      tag.textContent = 'LaTeX 伪代码 (源码; 装好 pseudocode 依赖后自动渲染)'
      const pre = document.createElement('pre')
      pre.className = 'pseudocode-src'
      pre.textContent = code
      node.appendChild(tag); node.appendChild(pre)
      continue
    }
    try {
      const html = pc.renderToString(normalize(code.trim()), { lineNumber: true })
      node.innerHTML = html
      node.classList.add('pseudocode-done')
    } catch (e) {
      node.innerHTML = ''
      const tag = document.createElement('div')
      tag.className = 'pseudocode-src-tag'
      tag.textContent = 'LaTeX 伪代码 (源码; 此块不符合 pseudocode.js 文法, 下附解析报错)'
      const pre = document.createElement('pre')
      pre.className = 'pseudocode-src'
      pre.textContent = code
      const err = document.createElement('pre')
      err.className = 'pseudocode-err'
      err.textContent = '解析报错: ' + (e && e.message ? e.message : e)
      node.appendChild(tag); node.appendChild(pre); node.appendChild(err)
    }
  }
}

