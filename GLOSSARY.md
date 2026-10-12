# 雕龍簡 Board 术语表

> **问题背景（2026-10-12）**：人类看到的是前端中文 UI，agent 读写的是后端/卡片
> frontmatter 里的英文标准值，两边术语不一致导致沟通效率下降（例如人类说"推迟"，
> agent 得知道这对应 `status: deferred`；人类说"知识文档"，对应的是 `kind: doc`
> 而不是字面的 "knowledge"）。本表就是消歧词典，**后端/卡片 frontmatter 里的英文值
> 是唯一事实源（SSOT）**，前端中文只是显示层，遇到任何歧义以此表 + 代码行号为准。

字段定义出处：
- 后端枚举：[`backend-rs/src/model.rs`](backend-rs/src/model.rs)
- 前端翻译映射：[`frontend/src/App.jsx`](frontend/src/App.jsx)（常量名见各节标注）
- 卡片格式总览：[`PROTOCOL.md`](PROTOCOL.md) 第 2 节

---

## 1. `status`（卡片状态 = 看板列）

后端 `VALID_STATUS`（`model.rs:10`，6 个值）↔ 前端 `STATUS_COLUMNS`（`App.jsx:19-25`，仅 5 个有标签）：

| 后端标准值(frontmatter 要写这个) | 前端中文 | 前端英文 |
|---|---|---|
| `todo` | 待办 | To Do |
| `doing` | 进行中 | In Press |
| `done` | 完成 | Approved |
| `deferred` | **推迟** | Held Over |
| `rejected` | **拒绝** | Rejected |
| `cancelled` | ⚠️ 前端无标签，不出现在看板列/下拉选项里，仅在后端校验集合中保留 | — |

> `rejected` 和 `deferred` 容易混淆：`deferred`=暂不做、以后可能还会捡回来；
> `rejected`=明确不采用这个方案/叙事。本仓 2026-10-12 的卡 100/141/125/127（旧叙事取代）
> 用的是 `deferred`，因为数据本身仍有价值、仅叙事被取代，不是方案被否定。

## 2. `kind`（需求类型，前端字段标签叫"需求类型"不是 "kind"）

后端 `VALID_KIND`（`model.rs:33`，3 个值）↔ 前端 `NEED_LABEL`（`App.jsx:213`）：

| 后端标准值 | 前端中文 | 说明 |
|---|---|---|
| `paper` | 论文需求 | 改正文/附录/图表、跑实验、写 rebuttal。看板主业，默认显示。 |
| `dev` | 开发需求 | 看板自身/工具链/仓库基建，与论文内容无关。默认隐藏。 |
| `doc` | **知识文档**（⚠️ 不是 "knowledge"） | 算法定义/方法论等共享知识，不是任务，不占看板列，在顶部单独视图查看。 |

> 前端常量特意不叫 `KIND_LABEL`，因为番茄钟模块已占用这个名字（日志类型），
> 改叫 `NEED_LABEL`（`App.jsx:213` 注释里有说明）。

### 2.1 "知识文档"视图的真实实现

- 顶部导航 `NAV_VIEWS`（`App.jsx:28-35`）里这个视图的内部 key 是 `'knowledge'`，
  中文标签却是**「共识文档」**（英文 `Consensus`），不是字面的"知识文档"。
- 实际渲染组件是 `KnowledgeView`，数据来源是前端**本地过滤** `kindOf(issue) === 'doc'`
  （不是调用带 `?kind=doc` 参数的 API，尽管后端确实支持这个查询参数）。
- 任务看板（`view==='board'`）默认排除 `kind=doc` 的卡：`kindOf(i) !== 'doc'`。

## 3. `mode`（写作/实验模式）

后端 `VALID_MODES`（`model.rs:9`，4 个值）↔ 前端 `MODE_LABEL`（`App.jsx:176-181`）：

| 后端标准值 | 前端中文 |
|---|---|
| `experiment` | 实验 |
| `text_simple` | 文字·简单 |
| `text_tradeoff` | 文字·取舍 |
| `mixed` | 混合 |

## 4. `priority`（优先级）

后端 `VALID_PRIORITY`（`model.rs:11`）：`P0` / `P1` / `P2`。
**前端无翻译，直接显示原值**（下拉选项、卡片标签都是裸的 `P0`/`P1`/`P2`）。
字段本身的中文标签是「优先级」。

## 5. `gtd`（GTD 分类）

后端 `VALID_GTD`（`model.rs:12`，4 个值）↔ 前端 `GTD_LABEL`（`App.jsx:187`）：

| 后端标准值 | 前端显示 |
|---|---|
| `inbox` | Inbox（无中文翻译） |
| `next` | Next |
| `waiting` | Waiting |
| `someday` | Someday |

四个值均沿用英文（GTD = Getting Things Done，是通用方法论术语，不翻）。

## 6. `origin`（卡片来源）

⚠️ **本仓有两套并存口径**，后端 `VALID_ORIGIN`（`model.rs:19-29`）定义了 9 个值，
但前端 `ORIGIN_LABEL`（`App.jsx:192-197`）**只翻译了本仓历史在用的前 3 档**：

| 后端标准值 | 前端中文(`ORIGIN_LABEL`) | 简称(`ORIGIN_SHORT`) | 口径 |
|---|---|---|---|
| `human_l1` | 人类问题·一级(亲手打字) | ★ 人类问题·一级 | 本仓历史口径 |
| `human_l2` | 人类问题·二级(口述/会议) | 人类问题·二级 | 本仓历史口径 |
| `agent` | AI 问题(未确认) | AI 问题 | 本仓历史口径 |
| `human_direct` | ⚠️ **前端无标签** | — | 通用版 PROTOCOL.md 口径 |
| `human_agent_dialog` | ⚠️ **前端无标签** | — | 通用版 PROTOCOL.md 口径 |
| `human_meeting_ai_summary` | ⚠️ **前端无标签** | — | 通用版 PROTOCOL.md 口径 |
| `human_review_summary` | ⚠️ **前端无标签** | — | 通用版 PROTOCOL.md 口径 |
| `ai_review_bench` | ⚠️ **前端无标签** | — | 通用版 PROTOCOL.md 口径 |
| `agent_self_check` | ⚠️ **前端无标签** | — | 通用版 PROTOCOL.md 口径 |

> 后 6 档是前端目前的翻译缺口：卡片写了这些值，前端下拉选项里选不到、
> 徽章上会直接漏显示原始英文代码。写卡时建议优先用前 3 档（本仓历史口径）
> 以保证前端正常显示；如果确实要用后 6 档的语义，口头/文字沟通时要明确说英文值。
> 字段本身的中文标签是「origin 提出者」。

## 7. `section`（论文部位）

后端 `VALID_SECTIONS`（`model.rs:35-38`，10 个值，含 `none`）↔ 前端 `SECTION_LABEL`（`App.jsx:224-234`，9 个有标签）：

| 后端标准值 | 前端中文 |
|---|---|
| `abstract` | 摘要 |
| `intro` | 引言 |
| `related_work` | 相关工作 |
| `method` | 方法 |
| `experiments` | 实验 |
| `conclusion` | 结论 |
| `appendix` | 附录 |
| `figures` | 图表 |
| `global` | 全文 |
| `none` | ⚠️ **前端无标签**，后端合法但前端 `SECTION_LABEL` 没覆盖 |

> ⚠️ `methodology` **不是**合法值，后端/前端都没有这个枚举，只有 `method`。
> 如果人类口述里出现"methodology"，应理解为 `method`，不要照字面写进 frontmatter，
> 否则后端会校验失败/卡片被判定为 broken_cards。

## 8. `verdict`（实验结论，实验卡 `done` 前必填）

后端校验列表（`backend-rs/src/handlers.rs:370,561`，无独立常量导出）↔
前端 `VERDICT_LABEL`（`App.jsx:182-186`）：

| 后端标准值 | 前端显示 |
|---|---|
| `positive` | Positive（无中文翻译） |
| `negative_writable` | Negative·可写 |
| `negative_unwritable` | Negative·不可写 |

字段标签：「verdict 实验结论(实验卡完成前必填)」。

## 9. 其他字段名 ↔ 前端标签对照

| 后端 frontmatter 字段 | 前端显示标签 |
|---|---|
| `title` | 标题 |
| `body`（正文） | 描述 |
| `mode` | 模式 |
| `priority` | 优先级 |
| `section` | 论文部位 |
| `gtd` | GTD（无翻译） |
| `order` | 排序 |
| `milestone` | 里程碑 |
| `due` / `due_at` | 截止 / 截止日期 |
| `depends_on` | 依赖(先做完这些才能做本任务) |
| `blocks`（被依赖） | 阻塞 / 本任务阻塞着 |
| `parent` | 父任务 |
| `commits` | 关联 Commit |
| `source` | 来源 |
| `origin` | origin 提出者 |
| `kind` | 需求类型（见第 2 节） |
| `origin_priority` | 无特殊映射，仅是 `BOARD.md` 配置项，不在卡片 frontmatter / 前端表单里出现 |

---

## 待确认事项（向维护者澄清，不要擅自下结论）

1. `status: cancelled` 后端合法但前端完全没有渲染位置，是遗留字段还是待办的 UI 缺口？
2. `origin` 的 6 个通用版新值前端尚无翻译，是否要补齐，还是本仓只打算长期用前 3 档？
3. `section: none` 前端无标签，是否需要补一个"未分类"之类的占位标签？
