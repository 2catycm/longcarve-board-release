import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// 端口与后端地址跟随 board.sh 的 BOARD_PORT / FRONTEND_PORT,
// 这样同一台机器上可以同时开多个论文项目的看板。
const boardPort = process.env.BOARD_PORT ?? '8787'
const frontendPort = Number(process.env.FRONTEND_PORT ?? 5188)

export default defineConfig({
  plugins: [react()],
  server: {
    port: frontendPort,
    proxy: {
      '/api': `http://127.0.0.1:${boardPort}`,
    },
  },
})
