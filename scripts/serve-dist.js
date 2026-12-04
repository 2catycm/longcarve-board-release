#!/usr/bin/env node
// 用 node 标准库把 frontend/dist 端出去，并把 /api 反代到看板后端。
//
// 为什么需要它：集群机器常常没有外网，`npm install` 装不上 vite，于是
// `board.sh up`（vite dev/preview）在这些机器上直接死掉；但 dist 是现成的。
// 这个脚本只依赖 node 标准库，算力和网络都不需要。
//
// 用法：node scripts/serve-dist.js [--port 5220] [--api http://127.0.0.1:8792]
const http = require("http")
const fs = require("fs")
const path = require("path")
const { URL } = require("url")

const argv = process.argv.slice(2)
const arg = (k, d) => {
  const i = argv.indexOf(k)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d
}
const PORT = Number(arg("--port", process.env.FRONTEND_PORT || 5220))
const API = arg("--api", `http://127.0.0.1:${process.env.BOARD_PORT || 8787}`)
const DIST = path.resolve(__dirname, "..", "frontend", "dist")
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".woff2": "font/woff2",
  ".map": "application/json",
}

const target = new URL(API)

const server = http.createServer((req, res) => {
  if (req.url.startsWith("/api")) {
    const up = http.request(
      { hostname: target.hostname, port: target.port || 80, path: req.url, method: req.method, headers: { ...req.headers, host: target.host } },
      (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res) },
    )
    up.on("error", (e) => { res.writeHead(502, { "content-type": "text/plain" }); res.end(`backend unreachable: ${e.message}`) })
    req.pipe(up)
    return
  }
  const clean = decodeURIComponent(req.url.split("?")[0])
  let file = path.join(DIST, clean === "/" ? "index.html" : clean)
  if (!file.startsWith(DIST)) { res.writeHead(403); res.end("no"); return }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(DIST, "index.html")
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); res.end("not found"); return }
    res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream" })
    res.end(buf)
  })
})

server.listen(PORT, "0.0.0.0", () => {
  console.log(`serving ${DIST} on 0.0.0.0:${PORT}, /api -> ${API}`)
})
