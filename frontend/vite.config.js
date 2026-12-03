import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const boardRoot = fileURLToPath(new URL('..', import.meta.url))
const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const localHost = /^(localhost|127\.0\.0\.1|\[::1\])(?::[0-9]+)?$/
const proxySecret = process.env.LONGCARVE_PLUGIN_LOCAL_UI_SECRET
const apiTarget = `http://127.0.0.1:${process.env.BOARD_PORT || 8787}`
// 多项目并存在同一台机器上是常态。没传 BOARD_PORT 就会静默代理到 8787,
// 把别的项目的卡片显示到本项目界面上 —— 至少让人在启动日志里看见。
if (!process.env.BOARD_PORT) {
  console.warn(`[board] BOARD_PORT 未设置,/api 将代理到 ${apiTarget}(可能不是本项目后端)`)
}
const apiProxy = {
  target: apiTarget,
  configure(proxy) {
    proxy.on('proxyReq', (upstream, request) => {
      upstream.removeHeader('x-longcarve-local-ui')
      if (proxySecret && loopback.has(request.socket.remoteAddress) && localHost.test(request.headers.host || '')) {
        upstream.setHeader('x-longcarve-local-ui', proxySecret)
      }
    })
  },
}

export default defineConfig({
  plugins: [react()],
  // 生产构建时的 base 路径，让静态资源引用带 /board/ 前缀
  base: process.env.BUILD_BASE || '/',
  server: {
    // 88 生产端口 5188；多实例可用 FRONTEND_PORT 覆盖
    port: Number(process.env.FRONTEND_PORT) || 5188,
    fs: { allow: [boardRoot] },
    // 局域网访问时 Host 头是 IP/其它主机名, Vite 6 默认只放行 localhost,
    // 不放行会直接返回 "Blocked request. This host is not allowed."
    allowedHosts: true,
    proxy: {
      // 代理目标跟随 BOARD_PORT(多实例并存时各连各的后端),缺省回退 8787。
      '/api': apiProxy,
    },
  },
  // 生产预览: 服务构建好的 dist, 弱网/公网比 dev 逐模块加载稳定。
  // CLI 的 --host/--port 会覆盖这里的默认值。
  preview: {
    port: Number(process.env.FRONTEND_PORT) || 5188,
    fs: { allow: [boardRoot] },
    allowedHosts: true,
    proxy: {
      '/api': apiProxy,
    },
  },
  // mermaid(甘特图)间接依赖 dayjs;某些 node/vite 组合下预构建扫描解析不到它,
  // 显式列进来让 vite 走正常依赖预构建,别在 scan 阶段就报错。
  optimizeDeps: {
    include: ['dayjs'],
  },
  build: {
    outDir: 'dist',
  },
})
