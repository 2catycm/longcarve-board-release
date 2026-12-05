# 雕龍簡 · LongCarve Board 协议 v2(markdown 卡片版)

> **每张任务卡就是一个 markdown 文件。** YAML frontmatter 记元信息(状态/优先级/
> 依赖/commit 回链),正文就是任务描述。后端与前端只是这些文件的视图,双向同步磁盘。
> 没有数据库。

## 0. 设计原则

- **可见与可编辑 > 性能**:任务量在百量级,全部明文放在 git 里;
  人和 agent 都可以直接打开 markdown 文件阅读。
- **双向同步**:后端不缓存,每个请求都直接读写磁盘;
  在编辑器里改文件 → 前端 5 秒轮询内可见;在前端改 → 立刻写回文件。
- **层次分明**:卡片目录的子目录 = 批次/来源(group),目录名前缀数字决定排序。
  前端列内也按 group 分段,让人一眼看到下一步最该做什么。

## 1. 目录结构

卡片根目录由环境变量 `REVISION_CARDS_DIR` 指定,缺省是仓库根下的
`revision_plan/cards/`。批次目录名自定,约定序号越小优先级越靠前:

```
<cards_dir>/
├── 00_advisor/     # 例: 导师/合作者直接给的意见(优先级最高)
├── 10_master_plan/ # 例: 总计划
├── 16_experiments/ # 例: 实验计划
└── 90_inbox/       # 未归类新卡默认落这里
```

番茄钟状态存在卡片根目录的同级 `.board_focus.json`(单人会话状态,可不进 git)。

看板自身的配置写在 `<cards_dir>/../BOARD.md`,由 `GET /api/board` 读出。
首次接入用 `./board.sh init` 铺这个文件与三张示例卡。它能配的东西:

| 键 | 作用 |
| --- | --- |
| `title` / `subtitle` | 看板抬头与当前阶段(前端标题栏直接用) |
| `repo_label` | 生成执行书时"仓库:"那一行写什么 |
| `origins` | 本项目允许哪些 `origin` 取值(不配就用内置的九档) |
| `origin_priority` | 来源可信度排序,`/api/next` 的并列打破依据 |
| `external_terms` | 判定"这是别人论文里的编号"的项目术语 |

正文是给人和 agent 看的说明(当前阶段、硬截止、哪些产物已冻结、本项目特有的规矩)。
**项目专属的一切都写在这份文件里,不要写进代码** —— 换个论文项目它就不成立。

### origin:卡片来源(事实) vs origin_priority:可信度(策略)

内置取值:`human_direct`(人类直接写入)/ `human_agent_dialog`(人与 agent 讨论几轮后
由 agent 受权写入)/ `human_meeting_ai_summary`(会议或口述,AI 总结录入)/
`human_review_summary`(真实审稿意见,总结录入)/ `ai_review_bench`(自动审稿子系统产出)/
`agent_self_check`(agent 自查发现);另有三档历史取值 `human_l1` / `human_l2` / `agent`
给存量卡过渡用。项目要自己的词表就在 `BOARD.md` 里写 `origins:`。

它只记"这张卡从哪来",**不代表优先级**。哪种来源更该先做,由 `BOARD.md` 的
`origin_priority` 列表决定,各项目自行排序;`/api/next` 拿它做同优先级同截止时的
并列打破。因此**不要**在目录名或代码里编码"某个人的意见天然优先"这种规则:
换个项目、换个合作者就不成立了。

## 2. 卡片文件格式

文件名 `{id:03d}_{标题slug}.md`,id 全局唯一,创建后不改名。

```markdown
---
id: 161
title: 写作:某个机制的说明
status: todo          # todo | doing | done | deferred | cancelled
priority: P0          # P0 | P1 | P2
mode: mixed           # experiment(要实验) | text_simple(写作·简单) |
                      # text_tradeoff(写作·取舍) | mixed(实验+写作)
kind: paper           # 需求类型(可选): paper(论文需求,默认) | dev(开发需求,不进看板) |
                      # doc(知识文档,不是任务,不参与进度统计,在「知识文档」视图查看)
section: intro        # 论文部位(可选): abstract | intro | related_work | method |
                      # experiments | conclusion | appendix | figures | global
gtd: next             # inbox | next | waiting | someday
order: 24             # 同目录内排序
verdict: positive     # 实验卡完成时必填: positive | negative_writable | negative_unwritable
milestone: camera-ready     # 里程碑(可选,自由文本)
due: '2026-08-01'     # 截止日期(可选,YYYY-MM-DD)
due_at: '2026-08-01T19:59:00+08:00'  # 精确截止(可选,必须带时区)
parent: 126           # 父任务 id(可选)
depends_on: [158, 159]  # 依赖(这些卡完成前本卡被阻塞)
origin: human_agent_dialog  # 来源类型(见下),不标则 /api/next 排最后
source: 审稿意见 R2 · 第 3 点
created: '2026-07-23T11:45:56Z'
updated: '2026-07-23T11:45:56Z'
done: '...'           # status=done 时的时间戳
commits:              # 关联的 git commit
  - sha: abc123
    message: 'revise(paper): ...'
    linked_at: '...'
    repo: some-submodule  # 可选,缺省即本仓(".");改动落在 submodule 里时填挂载点相对路径
---

任务描述正文(markdown,写清楚来源、验收标准、判读规则)。
```

## 3. 两种操作方式(等价)

### 方式 A:直接读写 markdown(agent 推荐用于"读")

```bash
ls <cards_dir>/00_advisor/          # 看某个批次
rg -l "status: todo" <cards_dir>/   # 找所有待办
cat <cards_dir>/00_advisor/158_*.md # 读一张卡
```

直接编辑 frontmatter 改状态也允许(这就是双向同步的意义),但**建议写操作
走 API**:API 会维护 `updated`/`done` 时间戳、校验枚举值、检查依赖成环、
新建卡时分配全局唯一 id。

### 方式 B:REST API(前端和 agent 共用)

启动(统一走 board.sh,幂等,不要自己起 cargo/vite):

```bash
./board.sh up           # 起后端 8787 + 前端看板 5188(默认 0.0.0.0 局域网可访问)
./board.sh init         # 首次接入: 铺 BOARD.md 与示例卡
./board.sh status       # 健康探活与统计
./board.sh restart-api  # 只重启 Rust 后端
./board.sh build-rs     # 重编 Rust 后端
./board.sh down         # 停止
```

后端是 Rust(axum),没有 FastAPI 自带的 `/docs`,端点速查就看下面这张表
(前端也有一个「文档」页)。Base URL 本机 `http://127.0.0.1:8787`,局域网用 `http://<本机IP>:8787`(服务默认监听 `0.0.0.0`):

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/issues` | 过滤参数 `status` `mode` `priority` `gtd` `group` `section` `milestone`(`none`=未归类) `parent` `top_level=true` |
| POST | `/api/issues` | 创建;body 至少 `title`,`group` 指定落到哪个子目录,`body` 为正文 |
| GET | `/api/issues/{id}` | 单条(含 depends_on/blocks/children/commits/path) |
| GET | `/api/issues/{id}/raw` | 卡片 markdown 文件原始全文 |
| PATCH | `/api/issues/{id}` | 部分更新;`status=done` 自动记 `done`;`{"clear_verdict":true}` `{"clear_section":true}` `{"clear_parent":true}` |
| POST | `/api/issues/{id}/toggle` | done <-> todo |
| DELETE | `/api/issues/{id}` | 删除文件(级联删子任务,清理他卡对它的依赖) |
| POST | `/api/issues/{id}/dependencies` | body `{"depends_on_id":N}`;成环 422 |
| DELETE | `/api/issues/{id}/dependencies/{dep_id}` | 解除依赖 |
| POST | `/api/issues/{id}/commits` | body `{"sha":"...","message":"...","repo":"."}`;`repo` 缺省为本仓,按 `(repo, sha)` 去重 |
| DELETE | `/api/issues/{id}/commits/{sha}` | 取消回链;可加 `?repo=<挂载点>` 只解除某个仓的那条 |
| GET | `/api/board` | 看板配置与说明(读 `BOARD.md`) |
| GET | `/api/groups` | 所有批次目录 |
| GET | `/api/next` | 可执行的 todo 卡(排除未完成依赖),**默认含 dev 卡**;返回 WIP 数量与超限提示、`dev_available`(队列里 dev 卡总数);按 `due_at`/`due` 排序;参数 `limit`、`wip_limit`、`include_dev`(默认 1,`0` 只看论文卡) |
| GET | `/api/stats` | 进度统计(含 by_group、by_milestone、overdue;`active`=忽略 deferred/cancelled 的分母);`broken_cards` 列出扫描时被跳过的文件 |
| GET | `/api/labels` | 手稿编号表 `label -> 编号`(读 `<repo_root>/output/label_numbers.json`);没编译过就 404 |
| GET/POST | `/api/timelines` | 大会/期限时间线列表与新建 |
| GET/PATCH/DELETE | `/api/timelines/{id}` | 单条时间线 |

### 检索(混合搜索;卡 #535)

| 方法 | 端点 | 说明 |
| --- | --- | --- |
| GET | `/api/search?q=…` | BM25(词法)+ 向量(语义)混合检索,RRF 融合。参数 `k`、`mode=auto\|bm25\|semantic\|hybrid`、过滤 `status`/`kind`/`group`/`priority`/`section`/`milestone`/`origin`(逗号分隔多值) |
| GET | `/api/search/status` | 索引状态(卡片数、向量覆盖率、`state`、`last_error`、`builds`/`build_waits` 重建计数) |
| GET | `/api/issues/{id}/similar?k=8` | 相关卡:用该卡自身的向量/正文检索,排除自己 |

词法侧中英混排:CJK 按 bigram 切词、英文小写词元;语义侧默认走本机 ollama 的
`bge-m3`(`BOARD_EMBED_MODEL` / `BOARD_EMBED_URL` 可改,`BOARD_EMBED_API=openai`
可接任意 OpenAI 兼容 `/v1/embeddings`,`BOARD_SEARCH_SEMANTIC=0` 只用词法)。
ollama 不可用时自动降级为 BM25,响应 `mode` 字段说明实际用了哪一路,不会报错。
向量按 chunk 文本 sha256 缓存在 `<cards_dir>/../.board_index/`(不进 git)。
代码在 `backend-rs/src/search.rs`。

**新鲜度与并发(卡 #567)**: 磁盘是唯一事实源,每请求 stat 一遍,指纹 =
`path + mtime + ctime + size`;带 ctime 是因为 `rsync -a` / `tar -x` / 备份回滚能把
mtime 原样复原(等长改写 size 也不变),少了它索引会永久停在旧内容。指纹变了就在查询
路径上重建(550 卡 130ms / 2200 卡 320ms),并发撞同一份新指纹只重建一次
(`builds` 只 +1、`build_waits` 记合并掉的次数),已算过的 chunk 向量按 sha256 直接填进
新索引,所以改卡不会让 `mode=semantic` 短暂 503。

### Agent Channels `/api/chat`（P0：身份 / 频道 / 消息 / 游标 inbox）

设计见论文仓 `design/agent-channels.md`。**聊天永不 binding，卡片永远 binding**：
频道里的消息是日志，决定必须落成卡片修订。存储不用数据库，落在
`<repo_root>/.board/comms/`（运行期状态，gitignore；`BOARD_COMMS_DIR` 可覆盖）：
`identities.json`、`channels.json`、`messages/<slug>.jsonl`（一频道一追加日志，一行一条）、
`acks.json`、`utterances.jsonl`。频道内 `seq` 由后端单写者分配（无空洞）。
要留档用 `scripts/chat.py export --out <file.md>`，提交导出物而不是运行期日志。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET/POST | `/api/chat/identities` | 列身份 / 建身份 `{handle,display,kind,parent?,signature_md,capabilities,prompt{path,sha256}}`；重名 409 |
| PATCH | `/api/chat/identities/{handle}` | 改签名/能力/prompt；签名变了自动往 `#lobby` 发一条 `presence`，让身份漂移可见 |
| GET/POST | `/api/chat/channels` | 列频道 / 建频道 `{slug,kind:group\|dm,topic,members}`；**group 必须有 topic**，dm 恰好两人、slug 可省略 |
| POST | `/api/chat/channels/{slug}/join` | 入群 `{identity}`；dm 满员 409 |
| GET | `/api/chat/channels/{slug}/messages?after=seq&limit=` | 按频道内 seq 读历史（不含空洞） |
| POST | `/api/chat/channels/{slug}/messages` | 发消息 `{from,kind,body_md,refs[],reply_to?,supersedes?,prompt_sha?,fencing?}`；群频道发言即入群；**人类身份**的 body 在 trim 之前自动写成原话，消息带 `utterance: H-xxxx` |
| GET | `/api/chat/inbox?identity=&cursor=&limit=` | 跨频道收件箱，`next_cursor` **不透明**、客户端只回传；语义 at-least-once，按消息 `id` 去重 |
| POST | `/api/chat/inbox/ack` | 记"读到哪了" `{identity,channel,seq}`，仅用于展示 |
| GET | `/api/utterances?limit=` | 列最近的人类原话（`H-xxxx`），每条带 `derived`（从它派生的卡） |
| POST | `/api/utterances` | 原话入库 `{speaker,channel?,body\|body_hex,reason?}`；`speaker` 必须 `kind=human`；逐字节保真，非法 UTF-8 422 并把原始字节落到 `comms/utterances/raw/<sha256>.bin` |
| GET | `/api/utterances/{id}` | 原话 + 派生卡列表；回答"这句话谁、何时、在哪说的" |
| POST | `/api/chat/identities/{handle}/claim` | 领席位 `{runtime_id,ttl_s,force?}` → `{lease_id,fencing,expires_at}`；活跃租约被别的 runtime 持有时必须 `force=true`，fencing 单调 +1 |
| POST | `/api/chat/identities/{handle}/heartbeat` | 续自己的租约 `{lease_id,ttl_s}`；过期 409 |
| POST | `/api/chat/identities/{handle}/release` | 释放 `{lease_id}`；fencing 不回退，旧 lease 永远失效 |
| GET | `/api/chat/identities/{handle}/brief` | 接管前简报：签名、各频道未读、最后一条、租约是否有效 |

消息 `kind`：`say|ask|report|claim|propose|object|decide|handoff|presence|digest`。
服务端强制（422，不靠 agent 自觉）：

- `card` 引用必须带 `rev`（`#64@r3`）；引用 head 会在卡片修订后静默过时。
- `kind=decide` 必须带一个带 rev 的 card 引用 —— 群里定了事不落卡等于没定。
- `kind=report` 至少带一个 `commit`/`artifact` ref；"我觉得我写完了"不算报告。

CLI（`scripts/chat.py`，游标默认存 `.longcarve/chat/<identity>.cursor`）：

```bash
scripts/chat.py login writer --display 写作大师
scripts/chat.py send --from writer --channel lobby --body "..." --ref card:77@1
scripts/chat.py dm  --from writer --to reviewer --body "..."
scripts/chat.py inbox --identity reviewer [--follow --timeout 30]
```

P1 租约：身份一旦领过租约（`fencing > 0`），发消息必须带当前 `fencing`。
旧持有者、过期租约、以及 release 之后的旧 fencing 都会被 409 拒绝——幂等性由
服务端保证，而不是指望 runner 自觉。`chat.py claim/heartbeat/release/brief`
把 lease 存在 `.longcarve/chat/<handle>.lease.json`，`send` 自动带上 fencing。

退出码：`0` 有新消息 / `10` 超时无消息 / `20` 租约失效或被抢占 /
`30` 身份未知 / `1` 校验失败或服务不可达 / `2` 用法错误。harness 不用解析文本就能分支。

### 卡片修订与 freshness `/api/issues/{id}/revisions`（P2）

每张卡的每次写入（建卡、PATCH、toggle）都会往
`<repo_root>/revision_plan/comms/card_revisions.jsonl` 追加一行：

```json
{"card_id": 84, "rev": 2, "sha256": "…", "author": "writer", "at": "…",
 "fields": ["author", "body", "validated_against"],
 "validated_against": [{"type": "path", "path": "design/agent-channels.md", "sha256": "…"}]}
```

- `rev` 是卡内单调修订号；`sha256` 是写后卡片文件的哈希。
- `validated_against` 记录这次修订断言过哪些前提（path 文件哈希 / commit）。
  读取时逐条标 `fresh` / `stale` / `orphan`（文件已不存在）。
- 写卡若带 `author`，而该身份有租约，则必须带匹配的 `fencing`——改卡和发言
  受同一套席位约束。
- `GET /api/issues/{id}/revisions` 返回 `current_rev` + 全部修订 + 断言状态；
  卡被删除后仍可查，`status: missing`。
- 聊天读接口给 card ref 补 `rev_now` 与 `drift`（`#64@r3` 读到 r5 时为 true），
  只在读取时计算，消息日志不重写。
- CLI：`scripts/context.py <id>` 默认打印修订史与 stale 标注，`--raw` 才给裸正文；
  退出码 `0` 全 fresh / `10` 有 stale / `20` 有 orphan。

### 审稿子模块 `/api/review`(审稿原文、讨论线程与回复卡)

审稿不是另一套数据库:讨论仍然写在 `revision_plan/cards/03_review_annotations_1107/*.md`。
`review` 是原始审稿意见及锚点,`review_messages` 是评论/回复数组。回复卡额外使用
`review.kind: response`、`covers: [原始 W/Q key]`、`plan_id`，与原始批注卡分开。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/review/workspace` | 所有审稿卡：`card_id/path/revision/review/messages`。**写之前必须取 revision** |
| GET | `/api/review/meta` | 审稿原文快照（Summary/Strengths/W/Q/评分/主题）；未挂载返回 404 |
| POST | `/api/review/comments` | 追加消息；省略 `card_id` 时新建卡片（需 `review.key`） |
| PATCH | `/api/review/comments/{message_id}` | 改 `text/state/submitted/title/readers/signatures`；必须带 `card_id` + `revision` |
| PATCH | `/api/review/cards/{card_id}` | 改回复卡 `title/covers/order/scope/plan_id/kind`；必须带 `revision` |
| POST | `/api/review/translate` | Board AI 翻译 `{text,force?}`；SHA-256 缓存，默认不重译 |

消息字段：`id`（客户端 UUID，重试幂等）、`parent_id`（必须属于同一张卡）、`role`
（`ai` / `author` / `reviewer`）、`text`、`state`（`draft` / `final`）、`submitted`。
约束：

- **AI 永远不能把消息写成 `submitted: true`**；只有作者定稿消息可以标记已贴 OpenReview。
- `state=final` 是本地定稿，`submitted=true` 是作者确认已贴出，两者独立。
- 追加评论按“读最新卡片 → 带 revision → 串行写”执行；409 表示别人刚改过，重新 GET 后再写。
- 用同一个 `message.id` 重试不会重复插入；不要在 409/超时后换新 id 盲目重发。
- 审稿评论不是任务卡，不需要 `status/verdict/commit`；但修改回复卡正文后仍应随所属论文仓提交。
- **anchor 必须唯一映射一张卡**。若 `review.key` 重复（历史批注可能同一 W/Q 既有“待定”又有“解释”卡），
  agent 必须用 `review list` 查清 `card_id` 后显式指定，不得按 anchor 猜；重复卡应在 Board 中人工合并归档。

### AI 辅助(需要自带模型网关配置,没有就不启用,不影响其它端点)

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/issues/{id}/ai/enrich` | 一句话草稿 → 结构化卡片建议(scope: `rewrite` \| `meta` \| `all`),只返回不落盘 |
| POST | `/api/issues/{id}/ai/enrich/stream` | 同上但 SSE 流式,边生成边显示 |
| POST | `/api/issues/{id}/ai-commit` | 派后台 agent 去做这张卡并回链 commit(202 立刻返回) |
| POST | `/api/ai-commit/batch` | 批量派;参数 `limit` |
| GET | `/api/ai-commit` | 后台任务列表 |
| GET | `/api/ai-commit/{job_id}` | 单个任务的日志 |

### 番茄钟 / 聚焦台(单人会话状态,存 `<cards_dir>/../.board_focus.json`)

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/focus` | 当前聚焦卡 + 剩余秒数 + 鼓励语 + 待办队列 + 有效进度 |
| POST | `/api/focus/assign` | **agent 派工**: `{"issue_id":N,"goal":"本格目标","assignment":"下一步怎么做","minutes":25}`;不自动计时 |
| POST | `/api/focus/start` | `{"issue_id":N,"minutes":25}`;卡若为 todo 自动改 doing |
| POST | `/api/focus/break` | `{"minutes":5}`;从 work 进入 break 时番茄计数 +1 |
| POST | `/api/focus/stop` | 停表 |
| POST | `/api/focus/note` | 人类一句话反馈 `{"text":"...","kind":"progress\|blocker\|done"}`;默认同时追加到聚焦卡正文 |

派工惯例: agent 每格开始前调 `/api/focus/assign` 写清"这 25 分钟做什么、卡住了怎么办";
人在看板上点开始计时、结束时敲一句进度或卡点,agent 下一轮读 `/api/focus` 与卡片正文即可接续。

## 4. agent 标准工作流

```bash
BOARD=http://127.0.0.1:8787
./board.sh up                                           # 0) 确保后端在线

# 0.5) 开工前先检索: 这件事以前定过吗?
curl -sG "$BOARD/api/search" --data-urlencode "q=<任务关键词>" -d status=done -d k=5

# 1) 领任务(有截止冲刺时优先 /api/next,它排除未完成依赖并按截止时间排序)
curl -s "$BOARD/api/next"

# 2) 开工
curl -sX PATCH $BOARD/api/issues/<ID> -H 'Content-Type: application/json' \
  -d '{"status":"doing"}'

# 3) commit 回链(每个产生改动的卡都要做;message 末尾加一行 `Board: #<id>`)
sha=$(git rev-parse HEAD); msg=$(git log -1 --format=%s)
curl -sX POST $BOARD/api/issues/<ID>/commits -H 'Content-Type: application/json' \
  -d "{\"sha\":\"$sha\",\"message\":\"$msg\"}"
# 改动落在 submodule 里时: sha 取子仓 HEAD,并加 "repo":"<挂载点相对路径>"

# 4) 完成(实验卡必须带 verdict;API 会校验 commit 已回链)
curl -sX PATCH $BOARD/api/issues/<ID> -H 'Content-Type: application/json' \
  -d '{"status":"done","verdict":"positive"}'

# 5) 发现新问题 → 建卡(写明 source)
curl -sX POST $BOARD/api/issues -H 'Content-Type: application/json' \
  -d '{"title":"...","mode":"text_simple","priority":"P1","group":"90_inbox","source":"agent:自查发现","body":"..."}'
```

### 4.1 用 review API 回复审稿人（agent 标准流程）

```bash
BOARD=http://127.0.0.1:8787

# 1) 先拿最新 revision 与卡片 ID（每次写之前都要重新取）
curl -s "$BOARD/api/review/workspace" > /tmp/review.json
#    过滤某位审稿人 / 某条原始意见：
#    jq 里看 review.key == "8WWr|critical_weaknesses|1"
#    review.kind == "response" 是主题级回复卡；其余是原始问题卡

# 2) 追加一条 AI 草稿（id 自带 UUID，网络重试保持同一个 id）
curl -sX POST $BOARD/api/review/comments -H 'Content-Type: application/json' -d '{
  "card_id": 492,
  "revision": "<从 workspace 取到的 revision>",
  "message": {
    "id": "11111111-1111-4111-8111-111111111111",
    "role": "ai",
    "text": "**W1:** ...\n**Q2:** ...",
    "state": "draft",
    "submitted": false
  }
}'

# 3) 在已有消息下继续回复：加 parent_id（同一张卡内）
# 4) 作者确认后改定稿：PATCH /api/review/comments/<message_id>
#    {"card_id":492,"revision":"<最新>","patch":{"state":"final"}}
# 5) 真正贴到 OpenReview 后才标记：
#    {"card_id":492,"revision":"<最新>","patch":{"submitted":true}}  # role 必须是 author

# 主题级回复卡：新建时 review 里带 kind/covers/plan_id
curl -sX POST $BOARD/api/review/comments -H 'Content-Type: application/json' -d '{
  "review": {"kind":"response","key":"8WWr|response|T2","reviewer":"8WWr",
             "title":"Response to 8WWr — Empirical Evaluation (W1, Q2)",
             "covers":["8WWr|critical_weaknesses|1","8WWr|questions_for_authors|2"],
             "plan_id":"8WWr|T2","author":"ai"},
  "message": {"id":"22222222-2222-4222-8222-222222222222","role":"ai",
              "text":"...", "state":"draft", "submitted":false}
}'
```

Agent 可用 `.claude/skills/revision-board-cards/board_card.py review ...` 走同一 API；
没有脚本时按上表裸调。**不要直接改 `review_messages` 数组绕过 revision 校验。**

## 5. 规则

- **铁律:论文里不自爆**。发现自身证据的弱点(seed 数不齐、某格单 seed、
  未跑某个 baseline、差距在噪声量级、算力不足、已知失败面)时:
  (a) 在回复里报告给作者;(b) `POST /api/issues` 建卡记录(写清数据位置与补齐成本,
  `source` 注明 `agent:自查发现`);(c) **绝不写进论文的正文/caption/附录/abstract**。
  论文只写中性事实性口径(指标定义、协议、参数量、超参搜索空间);
  防御性让步句进 `OPEN_DECISIONS.md` 弹药库,审稿人提出后再取用。
  边界拿不准时先问作者,不要擅自"诚实披露"。

- **需要人类拍板的取舍不要卡在卡片里**。凡是(a) 与导师/作者已有意见冲突,
  (b) 有两个都站得住的写法而取舍靠偏好,(c) 涉及树敌、声称强度、删留文献这类
  非技术判断,**不要自行裁定后标 done,也不要停下来等**。做法是:
  1. 按你判断的较优版本先落地正文(保证论文随时可编译、叙事连贯);
  2. 去 `OPEN_DECISIONS.md` 追加一条 `D-xx`,写清 争议 / 当前正文采用的版本 /
     备选 / 各方理由 / 待拍板项;
  3. 在相关卡片正文里写一行"该取舍已登记为 D-xx",卡片可以照常 done。

  这样人类只需最后集中过一遍 D 表,agent 不必为此阻塞。

- 完成条件由 API 强制校验:所有卡在标记 `done` 前至少关联一个 commit;
  实验卡(`mode: experiment`)还必须带 `verdict`。正确顺序是先提交并通过
  `/api/issues/{id}/commits` 回链,再 PATCH `status=done`。
- `milestone`、`due` 和 `due_at` 均可选;`due` 必须是 `YYYY-MM-DD`,`due_at`
  必须是带时区的 ISO datetime。`/api/stats` 按 milestone 汇总 total/done/open,
  并按 `due_at`(回退 `due`)把已过期且仍为 todo/doing 的卡计入 overdue。
- `/api/next` 只返回 todo 且全部依赖已 done 的卡,**默认把 dev 卡也推出来**(这个看板的主要产出就是
  体验修复卡;只出 paper 会让「可领队列」长期显示 0 张)。要看纯论文队列传 `include_dev=0`,
  此时返回值仍带 `dev_available`(= 被隐藏的 dev 卡数),不会把「有活」误报成「没活」。有 `due_at`/`due` 的卡优先,
  依次按精确截止时间、group、priority、order、id 排序。WIP 超限只提示,不阻止领任务。
- 卡片文件在 git 里,状态变更随论文改动一起 commit,历史可追溯。
- 手工编辑 frontmatter 时保证 YAML 合法、枚举值合法;`id` 不许改。
  **标题里有冒号必须加引号**(`title: '示例: 某事'`),否则 YAML 解析失败、这张卡会被跳过。
  被跳过的文件会出现在 `/api/stats` 的 `broken_cards` 里,不会静默消失。
