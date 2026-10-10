import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// 仓库根(frontend 之上两级)。「文档」页要把 .claude/skills/revision-board-cards/
// 里的 skill 包原文打进页面供下载,那两个文件在 frontend/ 之外; Vite 默认只放行
// 项目根,不放行会在 dev 下报 "outside of Vite serving allow list"。
const repoRoot = fileURLToPath(new URL('../..', import.meta.url))

export default defineConfig({
  plugins: [react()],
  server: {
    port: 8788,
    fs: { allow: [repoRoot] },
    // 局域网访问时 Host 头是 IP/其它主机名, Vite 6 默认只放行 localhost,
    // 不放行会直接返回 "Blocked request. This host is not allowed."
    allowedHosts: true,
    proxy: {
      '/api': 'http://127.0.0.1:8787',
    },
  },
})
