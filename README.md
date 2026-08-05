# 雕龍簡 · LongCarve Board

> *Carve long. Carve the Loong. Hew to the line.*
>
> 一枚竹简写一条记录,绳编成册即是看板。**一张任务卡就是一个 markdown 文件**,
> 没有数据库,状态跟着论文一起进 git。

论文修改任务的统一管理,属于 **雕龍 LongCarve** 论文工程体系。

- 每张卡 = `<cards_dir>/<批次>/<id>_<标题>.md`,YAML frontmatter 记元信息
  (状态/优先级/模式/依赖/commit 回链),正文即任务描述与验收标准;
- 后端(FastAPI, 8787)不持有任何私有状态,每个请求直接读写这些文件;
- 前端(React, 5188)展示并编辑同一批文件,**双向同步**:
  编辑器里改文件 → 前端 5s 轮询可见;前端里改 → 立刻写回磁盘;
- 完成条件由 API 强制:标 `done` 前必须有 commit 回链,实验卡还必须有 `verdict`。

完整协议(卡片字段、端点表、agent 工作流、规则)见 [`PROTOCOL.md`](PROTOCOL.md)。

## 启动(统一走 board.sh,幂等,可重复执行)

```bash
./board.sh up-api   # 只起后端 API(agent 用这个)
./board.sh up       # 后端 + 前端看板(人看, http://127.0.0.1:5188)
./board.sh status   # 健康检查
./board.sh down     # 停止
```

`board.sh` 会自愈:venv 跑不起来(例如目录改名让 shebang 里的绝对路径失效)就
删掉重建;`down` 除了按 pid 文件停,还会按端口兜底停掉不受管的残留进程。
**不要自己起 uvicorn / vite。**

## 配置写在 markdown 里,不写在环境变量里

看板叫什么、当前阶段是什么、哪种来源的卡先做,全在 **`BOARD.md`**(位于卡片目录的上一层)。
人、agent、第一次接手的人都知道怎么打开和改它,不需要认识任何环境变量。

```markdown
---
title: 雕龍簡 · 某论文修改看板
subtitle: NeurIPS 2027 · rebuttal 截止 8/14
origin_priority: [human_agent_dialog, human_direct, ...]
---

（正文写给人和 agent 看:当前阶段、硬截止、哪些产物已冻结、本项目特有的规矩。）
```

后端 `GET /api/board` 把它读出来,前端标题直接用。文件不存在或写坏了都回退默认值,
不会让看板起不来。

只有**运行期**的东西才用环境变量:

| 变量 | 作用 | 缺省 |
| --- | --- | --- |
| `REVISION_CARDS_DIR` | 卡片根目录 | 仓库根的 `revision_plan/cards/` |
| `BOARD_PORT` | 后端端口 | `8787` |
| `FRONTEND_PORT` | 前端端口 | `5188` |

## 接进一个论文项目

作为 submodule 挂进论文仓。**卡片留在论文仓里**,它们是论文的一部分,不属于本仓:

```bash
git submodule add https://github.com/2catycm/longcarve-board.git longcarve/board
export REVISION_CARDS_DIR="$PWD/revision_plan/cards"
./longcarve/board/board.sh init      # 铺 BOARD.md 与三张示例卡(已存在的不覆盖)
./longcarve/board/board.sh up-api
```

`init` 铺进去的三张示例卡分别演示"怎么用这块看板"、"需要人拍板的取舍卡怎么处理"、
"实验卡为什么必须填 verdict",读完可以直接删。

## 卡片字段速览

| 字段 | 取值 | 说明 |
| --- | --- | --- |
| `id` | int | 全局唯一,创建后不改 |
| `title` + 正文 | 文本 | 标题与任务描述(markdown) |
| `mode` | `experiment` \| `text_simple` \| `text_tradeoff` \| `mixed` | 要实验 / 写作·简单 / 写作·取舍 / 混合 |
| `priority` | `P0` \| `P1` \| `P2` | 优先级 |
| `status` | `todo` \| `doing` \| `done` \| `deferred` \| `cancelled` | 看板列 |
| `verdict` | `positive` \| `negative_writable` \| `negative_unwritable` | 实验卡完成时必填 |
| `milestone` / `due` / `due_at` | 文本 / `YYYY-MM-DD` / ISO datetime | 可选里程碑、日期与带时区精确截止 |
| `parent` / `depends_on` | id / id 列表 | 子任务分解 / 顺序依赖(API 层查环) |
| `gtd` | `inbox` \| `next` \| `waiting` \| `someday` | GTD 分类 |
| `section` | `abstract` \| `intro` \| `related_work` \| `method` \| `experiments` \| `conclusion` \| `appendix` \| `figures` \| `global` | 论文部位(可选) |
| `origin` | 见下 | 卡片**来源类型**(事实),决定不了优先级 |
| `source` | 文本 | 具体溯源(来自哪份反馈/文档/哪次对话) |
| `commits` | 列表 | 关联的 git commit(可带 `repo` 指明落在哪个仓) |

## origin:卡片从哪来

`origin` 是描述性事实,可信度排序是项目策略,写在 `BOARD.md` 的 `origin_priority` 里,
不写死在代码里:

- `human_direct` 人类直接写入
- `human_agent_dialog` 人类与 agent 讨论几轮后,agent 受权写入(最常见)
- `human_meeting_ai_summary` 人类会议或口述,由 AI 总结录入
- `human_review_summary` 真实审稿人意见,经总结录入
- `ai_review_bench` 自动审稿子系统的产出
- `agent_self_check` agent 自查发现

出厂默认顺序**没有**把 `human_direct` 排最前:经验是人亲手写的卡往往较散,
而与 agent 讨论过几轮再落下来的反而更可执行。这个判断按项目自己改。
`/api/next` 在同优先级同截止的情况下用它做并列打破;没标 `origin` 的卡排最后,促使补标。

## 常用 API

Base URL `http://127.0.0.1:8787`(交互文档 `/docs`)

```bash
curl '.../api/next'                                              # 无未完成依赖的下一步 + WIP 提示
curl '.../api/issues?status=todo&priority=P0&group=00_advisor'    # 按条件领任务
curl -X POST .../api/issues -d '{"title":"...","group":"90_inbox","body":"..."}'
curl -X PATCH .../api/issues/158 -d '{"status":"doing"}'
curl -X POST .../api/issues/158/commits -d '{"sha":"...","message":"..."}'
curl -X PATCH .../api/issues/158 -d '{"status":"done","verdict":"positive"}'
curl .../api/stats                                               # 进度、里程碑与逾期统计
```

## 由来

从一篇 AAAI 投稿的修改工作区里抽出的通用部分(2026-08),原名 revision board。
抽出时移除了该论文的全部内容与私有信息,只保留机制与协议。
