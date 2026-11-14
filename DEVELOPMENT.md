# 雕龙看板开发原则(高可用)

> **这块看板本身是生产服务**:协作者随时在用它审论文、建卡。改它的代码时,
> **绝不能让对外地址白屏**。因此开发遵循「预览版先行、稳定版对外」的双轨原则。

## 双轨:预览版 (preview) vs 稳定版 (stable)

| | 稳定版 (stable) | 预览版 (preview) |
|---|---|---|
| 谁在用 | 对外 Tailscale 地址 + 协作者 | 只有开发者(你)和审批人 |
| 怎么 serve | **静态构建产物** `frontend/dist/`,由 nginx 直接 serve | dev vite(HMR 热更新),单独端口 |
| 改代码时 | 不受影响(静态文件,改源码不会白屏) | 实时热更新,允许中间态白屏 |
| 后端 | 稳定二进制 `target/release/board-rs` | 可指向同一后端或预览后端 |

**对外地址永远指向稳定版(静态产物)。** dev vite 只在白屏时影响预览版,协作者无感。

## 开发流程(铁律)

1. **在预览版上改**:改 `frontend/src/*` 或 `backend-rs/src/*`,预览版 vite 热更新。
2. **自测**:
   - 前端:用 playwright 打开预览版地址,点进每个面板(论文审阅/任务看板/共识文档/番茄钟/今日/api使用看板),确认**不白屏、不报错**。
   - 后端:改了 Rust 先 `cargo build --release` 过,再在预览端口起来验证端点。
3. **审批**:把预览版地址发给人审批通过;**或** playwright 自测全部通过(每个 tab 可点开、无 console error、关键接口 200)。
4. **推稳定版**:自测/审批通过后,`npm run build` 出静态产物到 `dist/`,nginx 指向新 `dist/`。对外地址这才更新。
5. **commit + push**:稳定版生效后再 commit 到 git。

## 为什么不能直接改对外 vite

dev vite 的 HMR 在保存文件的瞬间会短暂进入「模块重新编译」状态;如果此刻语法不完整
(编辑器保存了半截代码)或某个 import 暂时解析不到,整页 React 会卸载 → **白屏**。
协作者正在用时就是一次可见的服务中断。静态构建产物没有这个问题:文件在磁盘上是完整的,
改源码不触发任何重载。

## 落地机制

见 `board.sh` 的 `preview` / `promote` 子命令(或 `ecosystem.config.cjs` 的
`board-web`(稳定,nginx→dist)与 `board-web-preview`(dev vite)两个进程):

- `./board.sh preview` — 起预览版 dev vite(单独端口,默认 8798)
- 自测通过后 `./board.sh promote` — `npm run build` + reload nginx 指向新 dist
- 对外 nginx 配置里 `/board/` → `dist/`(静态),`/board-preview/` → dev vite(可选,仅内网)

> 没有 build 产物时(首次),`promote` 会先构建。构建失败则**不切换**,稳定版保持旧产物。
