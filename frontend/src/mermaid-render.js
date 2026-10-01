// mermaid 渲染: 把 md.js 产出的 <div class="mermaid-pending" data-mermaid="base64">
// 节点渲染成 SVG。零依赖主体之外唯一的图形依赖, 懒加载 mermaid 以免拖慢首屏。
let _mermaid = null
let _loading = null

async function getMermaid() {
  if (_mermaid) return _mermaid
  if (!_loading) {
    // 用变量名绕过 vite 的静态依赖解析: mermaid 未安装时 build 不致硬失败,
    // 运行时 import 抛错则走降级 (显示源码)。
    const mod = 'mermaid'
    _loading = import(/* @vite-ignore */ mod).then((m) => {
      const mm = m.default || m
      mm.initialize({
        startOnLoad: false,
        theme: 'base',
        themeVariables: {
          fontFamily: "'IBM Plex Mono', ui-monospace, monospace",
          primaryColor: '#1b1d2a', primaryTextColor: '#e8e6df',
          primaryBorderColor: '#c8a44d', lineColor: '#8a8676',
          secondaryColor: '#242737', tertiaryColor: '#15161f',
        },
      })
      _mermaid = mm
      return mm
    })
  }
  return _loading
}

function b64decode(s) {
  try { return decodeURIComponent(escape(atob(s))) } catch { return s }
}

// 在 container 内查找所有未渲染的 mermaid 占位节点并渲染。幂等: 标记 data-done。
// 优雅降级: mermaid 库未安装/加载失败时, 显示图定义源码 (bordered), 不白屏不报错。
export async function renderMermaids(container) {
  if (!container) return
  const nodes = container.querySelectorAll('.mermaid-pending:not([data-done])')
  if (!nodes.length) return
  let mm = null
  try { mm = await getMermaid() } catch { mm = null }
  for (const node of nodes) {
    node.setAttribute('data-done', '1')
    const code = b64decode(node.getAttribute('data-mermaid') || '')
    if (!mm) {
      // 降级: mermaid 库不可用 -> 展示源码块
      node.innerHTML = ''
      const pre = document.createElement('pre')
      pre.className = 'mermaid-src'
      pre.textContent = code
      const tag = document.createElement('div')
      tag.className = 'mermaid-src-tag'
      tag.textContent = 'mermaid 流程图 (源码; 装好 mermaid 依赖后自动渲染)'
      node.appendChild(tag); node.appendChild(pre)
      continue
    }
    const id = 'mmd-' + Math.random().toString(36).slice(2)
    try {
      const { svg } = await mm.render(id, code.trim())
      node.innerHTML = svg
      node.classList.add('mermaid-done')
    } catch (e) {
      node.innerHTML = ''
      const pre = document.createElement('pre')
      pre.className = 'mermaid-err'
      pre.textContent = 'mermaid 渲染失败: ' + (e && e.message ? e.message : e) + '\n\n' + code
      node.appendChild(pre)
    }
  }
}
