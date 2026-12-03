# 插件商店与版本更新

看板「插件」页是 LongCarve 插件的宿主入口，不保存插件代码。已登记插件来自项目
`plugins/catalog.json` 与受信任的 GitHub 注册目录；社区发现只做检索，不自动安装。

## 界面能力

- **检查更新**：读取每个插件的 GitHub 正式 Release（优先）或精确 tag，与项目
  gitlink 对照；没有正式发布时才回退到 tag，并要求精确 40 位 commit。
- **更新计划**：先解析 target tag、依赖顺序和目标 revision，用户确认后才执行。
- **一键更新**：只接受干净、已 pin 的插件；检出 detached commit，并只暂存该插件的
  gitlink。项目当前 pin 与目录新版本解耦，更新后由作者检查并提交。
- **商店自身**：商店是 Board 的内置插件，版本跟 Board 走。更新时先在临时 worktree
  编译 Rust 后端，成功后才切换 Board 源码、暂存 gitlink 并重启；编译失败不会切换。

## 权限边界

- 浏览、检查更新、查看计划可在局域网只读模式使用。
- 安装和更新必须来自 loopback 浏览器或配置的 HTTPS origin。
- loopback 使用本机 `LONGCARVE_PLUGIN_LOCAL_UI_SECRET`；其他浏览器必须输入
  `make plugin-token` 生成的十分钟安装码。
- 后端只调用项目根下的 Core 插件管理器，不执行插件自带的 build 或 hook。

## 端点

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/api/plugins/updates?force=true` | 对照 Releases/tags 检查更新 |
| POST | `/api/plugins/{id}/update-plan` | 预览精确 tag 的更新计划 |
| POST | `/api/plugins/update` | 确认更新普通插件 |
| POST | `/api/plugins/store/update-plan` | 预览 Board/商店更新 |
| POST | `/api/plugins/store/update` | 受控更新商店并重启 |

更新失败时保留原 pin 与工作区；不要把未提交的模块改动混入更新提交。
