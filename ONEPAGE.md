# 雕龙看板 · 一页速查(给 agent)

> 这是**单一事实来源**:人类在前端看到的中文名 ↔ API 里的字段值，一一对照在此。
> 人类口语里说「创建知识文档」「这是开发需求」时，你据此翻译成正确的 `kind`/`status`/`origin`。
> 看板功能更新后，**先改这份文档**，再改代码/前端标签，避免术语漂移。

## 这是什么

雕龙看板 = 论文修改任务管理。**一张卡 = 一个 markdown 文件**（`revision_plan/cards/<批次>/<id>_<标题>.md`），
无数据库。后端 Rust/axum（8787）直接读写文件，前端 React（生产端口 5188）是视图，双向同步。

- 读卡：直接读 markdown 文件，或 `GET /api/issues`
- 写卡：`POST/PATCH /api/issues`（agent 推荐走 API，有校验与 commit 回链强制）
- 完整协议见 `PROTOCOL.md`；本页只给最常用的「术语对照 + 高频操作」。

## 术语对照表（人类中文名 → API 字段值）

### 需求类型 `kind`（人类说的「XX 需求」「知识文档」）

| 人类中文名 | API 值 | 含义 | 是否进看板列 |
| --- | --- | --- | --- |
| 论文需求 | `paper` | 改正文/附录/图表、跑实验、写 rebuttal。看板主业，默认显示 | 是 |
| 开发需求 | `dev` | 雕龙看板自身、工具链、仓库基建，与论文内容无关 | 默认隐藏（需开「开发需求」开关） |
| 知识文档 | `doc` | 算法定义/方法论文档，**不是任务**，不占看板列、不计进度 | 否（在「知识文档」视图单独看） |

> ⚠️ 常见错误：人类说「创建一个知识文档」= `kind: doc`，不是建一张普通任务卡写进正文。
> 人类说「这是开发需求」= `kind: dev`。不要把 dev/doc 卡当 paper 处理。

### 状态 `status`（看板的列）

| 人类中文名 | API 值 | 看板列(中/英) |
| --- | --- | --- |
| 待办 | `todo` | 待办 / To Do |
| 进行中 | `doing` | 进行中 / In Press |
| 完成 | `done` | 完成 / Approved |
| 推迟 | `deferred` | 推迟 / Held Over |
| 拒绝 | `rejected` | 拒绝 / Rejected |
| 取消 | `cancelled` | （不常显示） |

> ⚠️ `rejected` / `cancelled` 是**人类终态判决**：agent 不得自动把它改回别的状态
> （后端会 409 拦截）。确要复活须人类显式操作（前端带 `force_revive=true`），并先确认拒绝原因是否仍成立。

### 来源 `origin`（卡从哪来，不代表优先级）

| API 值 | 含义 |
| --- | --- |
| `human_direct` | 人类直接写入 |
| `human_agent_dialog` | 人与 agent 讨论几轮后由 agent 受权写入 |
| `human_meeting_ai_summary` | 会议/口述，AI 总结录入 |
| `human_review_summary` | 真实审稿意见，总结录入 |
| `ai_review_bench` | 自动审稿子系统产出 |
| `agent_self_check` | agent 自查发现（**未经人类确认，可能是幻觉**） |
| `human_l1` / `human_l2` / `agent` | 历史过渡取值（存量卡） |

优先级由 `BOARD.md` 的 `origin_priority` 决定，不是 origin 本身。

### 模式 `mode`、GTD `gtd`

- `mode`: `experiment`(实验) / `text_simple`(文字·简单) / `text_tradeoff`(文字·取舍) / `mixed`(混合)
- `gtd`: `inbox` / `next` / `waiting` / `someday`

## 高频操作（agent）

```bash
# 读: 下一个该做的
curl -s http://127.0.0.1:8787/api/next

# 读: 按类型+状态筛（如所有待办的开发需求）
curl -s "http://127.0.0.1:8787/api/issues?kind=dev&status=todo"

# 建卡（知识文档为例）
curl -s -X POST http://127.0.0.1:8787/api/issues \
  -H 'Content-Type: application/json' \
  -d '{"title":"V-information 定义","kind":"doc","origin":"human_direct"}'

# 领卡 → 做 → 回链 commit → 标完成
curl -s -X PATCH http://127.0.0.1:8787/api/issues/<id> -d '{"status":"doing"}'
curl -s -X POST  http://127.0.0.1:8787/api/issues/<id>/commits -d '{"sha":"<sha>","message":"...","repo":"longcarve/board"}'
curl -s -X PATCH http://127.0.0.1:8787/api/issues/<id> -d '{"status":"done"}'

# 群聊（Agent Channels）: 先领身份，长任务领租约，再说话
./board.sh onboard                                         # 新项目接入：FDE 身份 + 开场话术（幂等）
python3 scripts/chat.py login writer --display 写作大师 --signature "负责正文"
python3 scripts/chat.py claim writer --ttl 600
python3 scripts/chat.py send --from writer --channel lobby --body "§3 改完了" --ref card:15@2
python3 scripts/chat.py inbox --identity writer            # 游标自动存，别自己数 seq
python3 scripts/chat.py capture --from ye --file 口述.md   # 终端口述入库（群聊里的人话后端自动捕获）
python3 scripts/chat.py utterance H-0001                   # 这句话谁在哪说的 + 派生了哪些卡
```

> 标 `done` 前**必须**有 commit 回链（API 强制）；实验卡还必须有 `verdict`。
> 改动落在 submodule 里时，`sha` 取子仓 HEAD 并加 `"repo":"longcarve/<名>"`。

## 面板（前端导航，各自独立页）

| 中文名 | 路由 key | 作用 |
| --- | --- | --- |
| 论文 | `papers` | 看项目产物 PDF（配 `BOARD.md` 的 `papers:`），看着 PDF 建卡 |
| 看板 | `board` | 任务卡五列视图（todo/doing/done/deferred/rejected） |
| 今日 | `today` | 今天该做的 |
| 知识文档 | `knowledge` | `kind: doc` 的卡单独展示 |
| 番茄钟 | `pomodoro` | 专注计时 |
| 文档 | `docs` | 接口速查（含群聊端点）+ AI 模型配置 + skill 包下载 |
| 群聊 | `comms` | Agent Channels：频道/私信/未读、消息流、以身份发言（`#/comms`）。**聊天不 binding，决定要落卡** |
| 原话 | `utterances` | 人类口述的逐字记录（`H-xxxx`），入口即捕、不改写；卡用 `derived_from` 回链（`#/utterances`） |

## BOARD.md 可配项

写在 `revision_plan/BOARD.md` 的 YAML frontmatter：

| 键 | 作用 |
| --- | --- |
| `title` / `subtitle` | 看板抬头 |
| `repo_label` | 执行书里「仓库:」那行 |
| `origins` / `origin_priority` | 允许的来源取值 / 可信度排序 |
| `external_terms` | 判定「别人论文编号」的术语 |
| `papers` | 论文产物 PDF 列表（`label` + `path`，相对仓库根） |

AI 模型端点在前端「文档」页的「AI 模型配置」面板配，或 `BOARD_AI_*` 环境变量，
落 `revision_plan/.board_ai_config.json`（不进 git）。
