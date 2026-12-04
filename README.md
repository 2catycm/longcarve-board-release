# 雕龍簡 · LongCarve Board

> *Carve long. Carve the Loong. Hew to the line.*
>
> 一枚竹简写一条记录,绳编成册即是看板。**一张任务卡就是一个 markdown 文件**,
> 没有数据库,状态跟着论文一起进 git。

论文修改任务的统一管理,属于 **雕龍 LongCarve** 论文工程体系。

- 每张卡 = `<cards_dir>/<批次>/<id>_<标题>.md`,YAML frontmatter 记元信息
  (状态/优先级/模式/依赖/commit 回链),正文即任务描述与验收标准;
- 后端(**Rust/axum**, 8787)不持有任何私有状态,每个请求直接读写这些文件;
- 前端(React, 5188；直接运行 Vite 时可用 `FRONTEND_PORT` 覆盖)展示并编辑同一批文件,**双向同步**:
  编辑器里改文件 → 前端 5s 轮询可见;前端里改 → 立刻写回磁盘;
- 完成条件由 API 强制:标 `done` 前必须有 commit 回链,实验卡还必须有 `verdict`。
- 卡片多了要能找回来: `GET /api/search` 是 **BM25 + 向量(bge-m3)混合检索**,
  `/api/issues/{id}/similar` 找相关卡;语义侧没起时自动退回词法,不阻塞使用。
  前端「检索」页(⌘/Ctrl+K),端点见 `PROTOCOL.md` 第 3 节「检索」。

完整协议(卡片字段、端点表、agent 工作流、规则)见 [`PROTOCOL.md`](PROTOCOL.md)。

> **给 agent 的一页速查**(术语中英对照 + 高频操作)见 [`ONEPAGE.md`](ONEPAGE.md)。
> 人类口语里的「知识文档」「开发需求」等中文名 ↔ API 字段值的权威对照就在那里 ——
> 看板功能更新后**先改 ONEPAGE.md**,再改代码/前端标签,避免术语漂移。
> 看板自身的开发任务也用看板自举管理(卡 `kind: dev`,默认隐藏,开「开发需求」开关可见)。

> 2026-08 抽仓时是 Python/FastAPI 实现;2026-09 换成 Rust(axum),Python 版已归档到
> `deprecated/backend_python_20260805/`。新功能一律改 Rust,别再去动归档那份。

## 启动(统一走 board.sh,幂等)

```bash
./board.sh init       # 首次接入一个论文项目: 铺 BOARD.md 与三张示例卡
./board.sh up         # 起后端 API(8787) + 前端看板(5188),默认 0.0.0.0 局域网可访问
./board.sh status     # 进程健康探活与统计
./board.sh restart-api # 只重启 Rust 后端
./board.sh down       # 停止后端与前端
./board.sh build-rs   # 改了 backend-rs/src 之后重编 Rust
```

- 生命周期由 `board.sh` 管理；后端是 Rust，前端默认是 Vite dev server。
- 默认监听 `0.0.0.0`(局域网可直接访问);只想本机访问时 `BOARD_HOST=127.0.0.1 ./board.sh up`。
- 启动前会检查端口；被占用时直接报错并给出可用端口，例如 `BOARD_PORT=8800 ./board.sh up`。
- 共享机器上 Rust 二进制按 `hostname + glibc` 分目录编译（`backend-rs/target/by-host/`），不会误用别的系统编出的二进制。
- 弱网/公网可用 `BOARD_WEB_MODE=preview ./board.sh up`：先构建 `dist`，再由 Vite preview 提供静态资源和同一 `/api` 代理。
- 依赖缺失时脚本会自动构建: Rust 走 `cargo build --release`,前端走 npm。
  **不要自己起 uvicorn/cargo/vite。**
- Rust 后端没有 FastAPI 自带的 `/docs`,端点速查看 `PROTOCOL.md` 的第 3 节,
  前端也有一页「文档」。

## 配置写在 markdown 里,不写在环境变量里

看板叫什么、当前阶段是什么、哪种来源的卡先做,全在 **`BOARD.md`**(位于卡片目录的上一层)。
人、agent、第一次接手的人都知道怎么打开和改它,不需要认识任何环境变量。

```markdown
---
title: 雕龍簡 · 某论文修改看板
subtitle: NeurIPS 2027 · rebuttal 截止 8/14
repo_label: 某论文
origins: [human_direct, human_agent_dialog, ai_review_bench, agent_self_check]
origin_priority: [human_agent_dialog, human_direct, ...]
external_terms: [某个模型名]
---

（正文写给人和 agent 看:当前阶段、硬截止、哪些产物已冻结、本项目特有的规矩。）
```

后端 `GET /api/board` 把它读出来,前端标题、执行书抬头、编号判定都用这份数据。
文件不存在或写坏了都回退默认值,不会让看板起不来。

**代码里不写任何项目名、模型名、会议名。** 那是项目语料,换个论文就不成立;
它们是 BOARD.md 的 `title` / `subtitle` / `repo_label` / `external_terms`。

只有**运行期**的东西才用环境变量:

| 变量 | 作用 | 缺省 |
| --- | --- | --- |
| `REVISION_CARDS_DIR` | 卡片根目录 | 所在仓根的 `revision_plan/cards/` |
| `BOARD_PORT` | 后端端口 | `8787` |
| `FRONTEND_PORT` | 前端端口 | `5188` |
| `BOARD_HOST` | 监听地址 | `0.0.0.0` |
| `BOARD_REPO_ROOT` | 仓库根(找 `output/`、`AGENTS.md` 用的上游路径) | 后端所在的父仓根 |
| `REVIEW_META_FILE` | 审稿原文快照 JSON(挂载 review 模块) | `<repo_root>/project_history/reviews/iclr2027_review_meta.json` |
| `REVIEW_TRANSLATIONS_FILE` | AI 翻译 SHA-256 缓存 | 同目录 `iclr2027_review_translations.json`(gitignore) |
| `BOARD_AI_BASE_URL` / `BOARD_AI_KEY` / `BOARD_AI_MODEL` | 卡片 AI 补全与审稿翻译共用网关 | 缺省复用 `ANTHROPIC_BASE_URL` / `ANTHROPIC_API_KEY` |

## 接进一个论文项目

作为 submodule 挂进论文仓。**卡片留在论文仓里**,它们是论文的一部分,不属于本仓:

```bash
git submodule add https://github.com/2catycm/longcarve-board.git longcarve/board
export REVISION_CARDS_DIR="$PWD/revision_plan/cards"
./longcarve/board/board.sh init      # 铺 BOARD.md 与三张示例卡(已存在的不覆盖)
./longcarve/board/board.sh up
```

`init` 铺进去的三张示例卡分别演示"怎么用这块看板"、"需要人拍板的取舍卡怎么处理"、
"实验卡为什么必须填 verdict",读完可以直接删。

改动落在 submodule 里时,commit 回链加 `repo` 字段记挂载点,API 按 `(repo, sha)` 去重。

## 从 markdown 文件建卡(编辑好一个 .md 直接成卡)

想先在编辑器里把卡写顺、再一键建卡?`POST /api/issues` 除了逐字段 JSON,还认两种入参:

- `path`:服务端可读的 `.md` 路径
- `markdown`:内联 markdown 文本

规则:frontmatter 字段作**默认值**,请求体里显式给的同名字段**优先**(文件里写一半、
建卡时补另一半);正文落到卡片 body;缺标题就从正文第一个 `# 一级标题`(或首行文本)推断;
`id` 永远由后端分配,不接受文件里指定。缺必要元信息不拦着建卡,响应里带一个
`meta_warnings` 数组提示你补(origin/priority/mode/group/source)。

```bash
# CLI(skill 里的 board_card.py,无需记端点)
S=.claude/skills/revision-board-cards/board_card.py
python3 $S from-md draft.md                              # 一个 md 成卡
python3 $S from-md draft.md --priority P0 --origin human_direct --group 30_x
```

前端「快速新建」栏也多了一个「markdown 文件路径」输入框:填路径、回车即建卡
(标题可留空),有缺省项会 toast 提示补充。

## 除了看板,它还管这些

| 模块 | 说明 |
| --- | --- |
| 时间线(`/api/timelines`) | 一场投稿的关键日期ddl 持久化到磁盘,看板自动置顶最近截止 |
| 审稿(`/api/review`) | OpenReview 原始镜像(中心双语)、W/Q 索引、主题级回复卡、AI 翻译缓存；讨论与回复仍存卡片 `review_messages` |
| 聚焦台(`/api/focus`) | 番茄钟 + agent 派工: agent 写"这 25 分钟做什么",人点表、结束时留一句 |
| AI 辅助(`/api/issues/{id}/ai/...`) | 一句话草稿 → 结构化卡片建议;后台 agent 自动做完并回链 commit |
| 编号派生(`/api/labels`) | 手稿 `label -> 编号`,提醒把手写的 "Tab. 6" 换成 `\ref{...}` |
| 离线队列(前端 `outbox.js`) | 后端不可达时写操作进本机账本,恢复后按序重放;4xx 业务拒绝不排队 |
| 坏卡上报(`/api/stats` 的 `broken_cards`) | frontmatter 写坏或 id 撞车的卡不再被静默丢弃 |
| 群聊 / Agent Channels(`/api/chat`) | 多个 agent 与一个人在同一条时间线上说话：身份、频道、私信、游标 inbox、租约与 fencing。前端是顶部导航的「群聊」页(`#/comms`)。**聊天不 binding，决定要落卡。** |

## 群聊（Agent Channels）

一个项目里同时跑着几个 agent 时，「谁在、谁刚做了什么、谁卡住了」不该只活在各人的
上下文里。群聊页把它摆到一屏里：左边频道（群聊 / 私信 / 未读），中间消息流，
底下以当前身份发言。

人能直接说话，不需要任何 token：

1. 打开 `#/comms`，左栏 `＋ 新建人类身份`（handle + 显示名）；
2. 在 `lobby` 或某个群里写一句（`Cmd/Ctrl+Enter`）；
3. 要私聊就 `＋ 私信` 选对象；要开新群必须给话题。

agent 走 `scripts/chat.py`（`login` / `claim` / `send` / `dm` / `inbox` / `brief`），
长任务前领租约，同一个身份被别人持有时写入会 409 —— 这是防止两个 runtime 抢同一个身份。

完整的「三步上手 + kind 含义 + refs 芯片为什么变黄 + 409 对照表 + 数据存在哪」见
[docs/agent-channels.md](docs/agent-channels.md)；端点与字段见
[`PROTOCOL.md`](PROTOCOL.md) 第 3 节「Agent Channels」。

## origin:卡片从哪来

`origin` 是描述性事实,可信度排序是项目策略,写在 BOARD.md 的 `origin_priority` 里,
不写死在代码里(完整取值表见 `PROTOCOL.md` 第 1 节)。出厂默认顺序**没有**把
`human_direct` 排最前:经验是人亲手写的卡往往较散,而与 agent 讨论过几轮再落下来的
反而更可执行。这个判断按项目自己改。

## 由来

从一个会议论文投稿的修改工作区里抽出的通用部分(2026-08),原名 revision board。
抽出时移除了该论文的全部内容与私有信息,只保留机制与协议;
2026-09 把那两个月里长出来的 Rust 后端、番茄钟、AI 辅助、编号派生、离线队列
反哺回本仓 — 从此这一份是上游。

## 插件商店

看板的插件安装、更新检查、按 tag 更新和商店自更新见 [docs/plugin-store.md](docs/plugin-store.md)。
