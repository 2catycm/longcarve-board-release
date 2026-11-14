import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// 仓库根(frontend 之上两级)。「文档」页要把 .claude/skills/revision-board-cards/
// 里的 skill 包原文打进页面供下载,那两个文件在 frontend/ 之外; Vite 默认只放行
// 项目根,不放行会在 dev 下报 "outside of Vite serving allow list"。
const repoRoot = fileURLToPath(new URL('../..', import.meta.url))

export default defineConfig({
  plugins: [react()],
  // 生产构建时的 base 路径，让静态资源引用带 /board/ 前缀
  base: process.env.BUILD_BASE || '/',
  server: {
    // 88 生产端口 5188；多实例可用 FRONTEND_PORT 覆盖
    port: Number(process.env.FRONTEND_PORT) || 5188,
    fs: { allow: [repoRoot] },
    // 局域网访问时 Host 头是 IP/其它主机名, Vite 6 默认只放行 localhost,
    // 不放行会直接返回 "Blocked request. This host is not allowed."
    allowedHosts: true,
    proxy: {
      // 代理目标跟随 BOARD_PORT(多实例并存时各连各的后端),缺省回退 8787。
      '/api': `http://127.0.0.1:${process.env.BOARD_PORT || 8787}`,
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
