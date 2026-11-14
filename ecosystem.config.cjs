// pm2 进程清单 —— board.sh 通过它托管后端(Rust)与前端(Vite)。
// 设计要点见 board.sh 顶部注释。两个进程都 watch:false:
//   - 后端 board-rs 是编译型, 改代码走 `./board.sh build` 重编再 restart;
//   - 前端 vite 自己有 HMR 热更新, 让 pm2 watch 会和 HMR 打架、丢状态。
// pm2 只负责「进程活没活着」(autorestart = watchdog), 不碰热更新。
const path = require('node:path')
const BOARD_DIR = __dirname
const HOST = process.env.BOARD_HOST || '0.0.0.0'
const API_PORT = process.env.BOARD_PORT || '8787'
const WEB_PORT = process.env.FRONTEND_PORT || '5188'
const LOG_DIR = path.join(BOARD_DIR, '.logs')

module.exports = {
  apps: [
    {
      name: 'board-api',
      cwd: path.join(BOARD_DIR, 'backend-rs'),
      // 优先用 board.sh 传下来的本机专属二进制(BOARD_RS_BIN); 缺省回退旧路径,
      // 保证不设该变量时行为与从前完全一致(向后兼容)。
      script: process.env.BOARD_RS_BIN || path.join(BOARD_DIR, 'backend-rs/target/release/board-rs'),
      args: ['--host', HOST, '--port', API_PORT],
      watch: false,
      autorestart: true,
      max_restarts: 10,
      min_uptime: '5s',
      restart_delay: 1000,
      kill_timeout: 3000,
      out_file: path.join(LOG_DIR, 'board-api.out.log'),
      error_file: path.join(LOG_DIR, 'board-api.err.log'),
      merge_logs: true,
      time: true,
    },
    {
      name: 'board-web',
      cwd: path.join(BOARD_DIR, 'frontend'),
      script: 'npx',
      args: ['vite', '--port', WEB_PORT, '--host', HOST],
      watch: false,
      autorestart: true,
      max_restarts: 10,
      min_uptime: '5s',
      restart_delay: 1000,
      // IDE 会话的 safe-delete shim 会把 fs.rm 改成"移到回收站", Vite 预构建
      // 删 node_modules/.vite 旧缓存时会因回收站不可写(EACCES)打死主进程 ->
      // 前端掉线(2026-09-25 加 react-query 时实测)。常驻 dev server 不需要
      // 这种会话级删除保护, 单独关掉。
      env: { CODEBUDDY_SAFE_DELETE_ENABLED: '0' },
      out_file: path.join(LOG_DIR, 'board-web.out.log'),
      error_file: path.join(LOG_DIR, 'board-web.err.log'),
      merge_logs: true,
      time: true,
    },
  ],
}
