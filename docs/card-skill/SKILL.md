---
name: revision-board-cards
description: Create, triage, claim, and finish cards on the 雕龙 revision board (revision_plan/cards markdown + REST API on 8787 + web board on 5188), including replying to reviewers through /api/review. Use when the user reports a paper problem, asks to add/process/close a card, asks what to work on next, or asks to draft/edit/post a rebuttal reply.
---

# 雕龙看板:快速建卡与处理卡片

看板是「改论文的任务卡」系统:每张卡 = `revision_plan/cards/**.md` 一个文件,
后端 REST API(8787)读写这些 markdown,前端看板(5188)给人看。改卡有两种等价方式:
**直接编辑 markdown 文件**(推荐读)或 **走 API**(写,带校验)。

## 0. 先看板跑起来

```bash
./longcarve/board/board.sh up        # 后端 8787 + 前端 5188
./longcarve/board/board.sh status    # 看是否在跑
```
前端 `http://127.0.0.1:5188`,API 文档是前端「文档」页或 `longcarve/board/PROTOCOL.md`
(Rust 后端没有 FastAPI 的 `/docs`)。
**只做后端任务就 `up-api`**,前端是给人看的。

## 1. 最短路径(用本目录下的脚本)

```bash
S=.claude/skills/revision-board-cards/board_card.py

python3 $S new "Fig1(a) 的基线图跟 LoRA 原文风格不一致"        # 一句话成卡
python3 $S list --origin human_l2 --status todo                  # 看人提的还没做的
python3 $S next                                                  # 该做哪张(人类问题优先)
python3 $S claim 123                                             # 认领(status=doing)
python3 $S patch 123 priority=P0 section=figures                  # 改字段
python3 $S enrich 123                                            # AI 补全(只打印建议)
python3 $S enrich 123 --apply                                    # 确认后应用(会打印撤销命令)
python3 $S link 123                                               # 回链 HEAD(sha 可省)
python3 $S link 123 $(git rev-parse HEAD) "feat: ..."            # 回链指定 commit
python3 $S done 123 --commit $(git rev-parse HEAD)                # 完成 + 回链
python3 $S done 123 --defer                                       # 「稍后补 commit」: 欠款记账,先放行
python3 $S stats

# 检索: 开工前先找旧卡与定案(见第 0.5 节)
python3 $S search "学习率审计" --status done --limit 5
python3 $S similar 524
```

人不想马上 commit 时(**别让他停下来**):

```bash
curl -sX POST "localhost:8787/api/issues/123/toggle?defer_commit=1"        # 标 done,记 commit_pending
curl -s "localhost:8787/api/issues?commit_pending=1"                        # 列出所有欠 commit 的卡
curl -sX POST localhost:8787/api/issues/123/ai-commit -H 'Content-Type: application/json' \
  -d '{"hint":"只提交 31_motivation.tex","also_finish":true}'               # 让后台 codewhale agent 去提交+回链(202 立即返回)
curl -s localhost:8787/api/ai-commit?only_running=1                         # 查后台进度
```

等价的裸 API(脚本不可用时):

```bash
curl -sX POST localhost:8787/api/issues -H 'Content-Type: application/json' \
  -d '{"title":"一句话问题","origin":"human_l2","group":"90_inbox"}'
curl -sX PATCH localhost:8787/api/issues/123 -H 'Content-Type: application/json' -d '{"status":"doing"}'
curl -sX POST localhost:8787/api/issues/123/commits -H 'Content-Type: application/json' \
  -d '{"sha":"'"$(git rev-parse HEAD)"'","message":"feat: ..."}'
```

## 1.5 开工前先检索: 这件事以前定过吗

卡片有五百多张,同一个问题很容易被讨论第二遍。**接到新任务、或进入一个新 context 时,
先检索一次旧卡**(尤其是 `status=done` 的定案),把相关卡号写进新卡的 `source`
或正文("沿用 #524 的结论"),别重复讨论、更别推翻已定的事而不自知。

```bash
S=.claude/skills/revision-board-cards/board_card.py
python3 $S search "关键词或一句话"              # 混合检索: BM25 + 向量
python3 $S search "关键词" --status done        # 只看已定案的
python3 $S search "tab:glue" --mode bm25        # 想精确匹配术语/文件名时用词法
python3 $S similar 524                         # 这张卡和哪些卡讲的是同一件事
```

裸 API:

```bash
curl -sG localhost:8787/api/search --data-urlencode "q=学习率审计" -d k=10
curl -sG localhost:8787/api/search --data-urlencode "q=学习率审计" -d status=done
curl -s "localhost:8787/api/issues/524/similar?k=8"
curl -s localhost:8787/api/search/status        # 索引/向量覆盖率/降级状态
```

响应里的 `mode` 是这次**实际**用的检索路数: ollama 没起时自动退回 `bm25`,
不是报错;`snippet` + `highlights`(字符区间)直接拿去引用卡片内容。

### 卡片属性都能当筛子(卡 #584)

**面与面之间 AND,同一面内逗号分隔多值 OR**,不传 = 不限,`none` = 该字段为空。
CLI 参数与 API 参数同名(CLI 用 `--card-mode`,API 用 `card_mode`)。

| 类别 | 参数 | 备注 |
| --- | --- | --- |
| 等值 | `status` `priority` `kind` `group` `section` `milestone` `origin` `gtd` `verdict` `creator` | 封闭词表写错会 **422 并列出合法取值**,不会静默 0 条 |
| 等值 | `card_mode` | 卡片的 `mode`(工作模式)。**不是 `mode`** —— 那个是检索方式 |
| 子串 | `source` | 大小写不敏感,如 `--source 审稿意见` |
| 关系 | `parent` `depends_on` | 卡片号;`parent=none` = 顶层卡,`depends_on=none` = 没依赖 |
| 布尔 | `requires_commit` `commit_pending` | `1` 只要真 / `0` 只要假 / 不传不限 |
| 时间 | `created|updated|done|due` 各配 `_after` / `_before` | `YYYY-MM-DD` 或 ISO,**含端点**,只给到天时含当天;按 UTC 比 |

```bash
# 已定案的实验卡里找旧结论
python3 $S search "核" --status done --card-mode experiment
# 本周改过、来源是审稿意见的卡
python3 $S search "回复" --source 审稿意见 --updated-after 2026-11-09
# 还没做完但快到期的
curl -sG localhost:8787/api/search --data-urlencode "q=主表" -d status=todo,doing -d due_before=2026-11-30
```

带过滤时响应会回显 `filters`(后端认下的条件)与 `matched`(通过过滤的卡片数,与关键词
无关),CLI 直接打在第二行。**0 条结果先看 `matched`**: 它是 0 说明条件本身没人满足
(值写错 / 组合太窄),大于 0 才是关键词没搜到 —— 别一上来就换关键词。

## 2. 谁提的(`origin`)—— 不许乱标

| 档位 | 取值 | 什么时候用 |
| --- | --- | --- |
| 一级人类问题 | `human_l1` | 只有**人在前端亲手打字**建卡(脚本/API 永远不要用这档) |
| 二级人类问题 | `human_l2` | **转述人的意见**:人自己看论文看出、会上讨论、口述让 agent 代建卡、聊天里让 agent 去改。**绝大多数人类意见是这一档** |
| AI 问题 | `agent` | agent 自己发现或推断、人类**尚未确认**的问题(数值不一致 / 方法不严谨 / "你说的其实是另一个问题")。默认就是它 |

- agent 编辑人类问题的卡时**不许**把它降级成 `agent`;只有人自己确认"这确实是我说的"才升二级。
- AI 问题可能是幻觉:执行前先核实(翻原文、查数据),证伪了就在卡里写明并标 `done`,不要照单全收硬改论文。
- 排序权重 `human_l1 > human_l2 > agent`,`/api/next`、列表、聚焦队列都按它排。

## 3. 收尾规则(别在这些地方翻车)

- **标 done 要有 commit 回链**,否则 API 拦下。三条合规出路:
  - 正常:`link ID` 回链后再 `done ID`;
  - 纯记录卡(只留决策/沟通、没有东西可提交):`done ID`(不带 commit)会写
    `requires_commit: false` 留痕;
  - **改动还没提交但人不想被打断**:`done ID --defer`,卡上留 `commit_pending: true`,
    之后可以用 `/api/ai-commit` 让后台 agent 补上,或自己在卡里关联 sha(自动销账)。
- **实验卡 done 需要 verdict + evidence**;文字卡不需要。
- 卡片之间有依赖就用 `depends_on`;一个卡被别的卡挡住时看板会显示"被挡住",不要硬做。
- 看板没有"删除",只有**存档**(`DELETE` → `cards/_archive/`),别怕误删。
- 拒绝执行用 `status: rejected` 并在描述里写原因,别直接删卡。

## 3.5 审稿回复: 用同一套 API 写讨论

审稿不是另一套系统：`revision_plan/cards/03_review_annotations_1107/*.md` 的
`review_messages` 就是讨论线程。**写之前先 `review list` 拿 card_id 与最新 revision**；
不要把 `review_messages` 当整块直接改，也不要用旧 revision 重发。

```bash
S=.claude/skills/revision-board-cards/board_card.py

# 找审稿人的原始 W/Q、卡片 ID、revision 与已有消息
python3 $S review list --reviewer 8WWr
python3 $S review list --anchor '8WWr|critical_weaknesses|1'

# 追加 AI 草稿（自动带 UUID，网络重试幂等；默认 role=ai/state=draft）
python3 $S review add --anchor '8WWr|critical_weaknesses|1' --role ai \
  --text '**W1:** ... **Q2:** ...'

# 在某条消息下继续回复（parent 必须是同一张卡的消息 id）
python3 $S review add --anchor '8WWr|critical_weaknesses|1' --role ai \
  --parent <message-id> --text '...'

# 作者定稿；只有作者消息才能标记已贴 OpenReview
python3 $S review edit <message-id> --state final
python3 $S review edit <message-id> --submitted

# Board AI 翻译（原文 SHA-256 缓存；--force 才重译）
python3 $S review translate 'English review text'
```

裸 API（脚本不可用时）:

```bash
BOARD=http://127.0.0.1:8787
curl -s $BOARD/api/review/workspace          # 取 card_id + revision
curl -sX POST $BOARD/api/review/comments -H 'Content-Type: application/json' -d '{
  "card_id":492,"revision":"<latest>","message":{
    "id":"11111111-1111-4111-8111-111111111111","role":"ai",
    "text":"...","state":"draft","submitted":false}}'
curl -sX PATCH $BOARD/api/review/comments/<message-id> -H 'Content-Type: application/json' \
  -d '{"card_id":492,"revision":"<latest>","patch":{"state":"final"}}'
```

规则：`state=final` 是本地定稿，`submitted=true` 才是作者确认已贴 OpenReview，两者独立；
AI 不能被标记 submitted。评论 409 表示卡片刚被别人改过，重新 list 后再写。
若某 anchor 对应多张卡（历史重复），`review add` 会拒绝并要求 `--card-id`，先查清再写。
端点全表见 `longcarve/board/PROTOCOL.md` 的「审稿子模块」。

## 4. 给人类的省事提示

- 人在前端只要打一句话就能成卡,元信息后面慢慢补(选填项都不要填)。
- 卡片标题在抽屉里点「✎ 改标题」就地改(回车保存 / Esc 取消)。
- 抽屉里有「✨ AI 补全」:出建议 → 逐项勾选 → 「应用选中」→ 不满意点「↩ 撤销上一次 AI 补全」。
  AI 不动状态与提出者,也不会偷偷写文件。
- 遇到拿不准的英语语法/排版问题:**提一张卡**,别硬改也别放着(见 `给人类协作者的tips.md` 6.2)。

## 5. 相关文件

- `longcarve/board/PROTOCOL.md` —— 卡片格式与 API 全约定(写卡前必读一次)
- `给人类协作者的tips.md` —— 给协作同学的口径
- `longcarve/board/board.sh` —— 启停
- `longcarve/board/backend-rs/src/` —— 后端(store.rs 是 markdown 读写与校验;search.rs 是检索;
  review.rs 是审稿讨论/回复卡/翻译)。
  (Python/FastAPI 版已于 2026-09-26 归档到 `longcarve/board/deprecated/`,不再维护;
  本 skill 走 HTTP 调 API,与后端用什么语言无关)
