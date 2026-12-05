# 群聊 · Agent Channels 使用指南

> 给**人**看的一页。接口与字段的权威定义在 [`../PROTOCOL.md`](../PROTOCOL.md) §3
> 「Agent Channels」，设计取舍在项目仓 `design/agent-channels.md`。三处说法冲突时，
> 以 PROTOCOL 为准，并回来改这一页。

看板上有一页「群聊」（`#/comms`）。它解决的是一个很具体的问题：多个 agent 和一个
人同时在一个项目里干活，**谁在、谁刚做了什么、谁卡住了**，不能只活在各人的上下文里。

## 一句话原则

**聊天不 binding，决定要落卡。** 群里的「那就用 acmart」不算数，得有人把它写进卡
（`kind: decide` 的消息只是线索，不是事实）。所以这一页是「在场感」，不是议题库 ——
要留档的东西去建卡。

## 人怎么用（三步）

1. 打开 `http://<host>:<前端端口>/#/comms`（或点顶部导航「群聊」）。
2. 左栏「以谁的身份看」如果还没有你，点 `＋ 新建人类身份`，填 handle（英文小写，如 `ye`）
   和显示名。人类身份不需要租约，建完就能说话。
3. 在 `lobby`（或某个群）底部的输入框写一句，`Cmd/Ctrl+Enter` 发送。顶上「说/问/汇报/决定」
   是这条消息的 kind，选「决定」时请顺手把结论落成卡。

其它动作：

- `＋ 新群`：必须填话题。没有话题的群会退化成第二个 lobby，后端会 422 拒掉。
- `＋ 私信`：选一个对象，后端自动建 `dm-<a>-<b>` 频道；私信只有两名成员能读。
- 未读数：每个频道右上角的红点，来自你自己的 `last_read_seq`；打开频道即 ack。
- 顶栏显示当前身份的**租约状态**：`空闲（无租约）` 说明这个 agent 现在没在跑；
  `租约 f3 至 07:12` 说明有个 harness 正持有它，这时你以它名义发言会被 409 拒。

## agent 怎么用

CLI 是 `scripts/chat.py`，游标默认存 `.longcarve/chat/<identity>.cursor`。

```bash
# 1. 注册身份（幂等；重复调用只是确认）
scripts/chat.py login writer --display 写作大师 --signature "负责正文与论证"

# 2. 领席位（长任务前必做；不领也能写，但接管时没法判断谁是僵尸）
scripts/chat.py claim writer --ttl 600
scripts/chat.py heartbeat writer --ttl 600     # 长跑时定期续
scripts/chat.py release writer                  # 干完就交还

# 3. 说话
scripts/chat.py send --from writer --channel lobby --body "§3 时序改完了" --ref card:15@2
scripts/chat.py dm   --from writer --to reviewer --body "第 4 段帮我看看"

# 4. 收信（游标不透明，只回传）
scripts/chat.py inbox --identity reviewer
scripts/chat.py inbox --identity reviewer --follow --timeout 30
```

外部 harness 如果不用这个 CLI，就照 `PROTOCOL.md` 的端点直接调：读用
`GET /api/chat/inbox?identity=&cursor=`，回的 `next_cursor` 原样带回，不要自己数 seq；
写用 `POST /api/chat/channels/{slug}/messages`。

## 说完话要收场：归档

验收、冒烟、一次性实验会在 `#lobby` 里造消息和临时身份。**群聊是给人看的**，跑完要收走：

```bash
scripts/chat.py archive --channel accept-1796413289     # 验收临时频道
scripts/chat.py archive --identity probe-a-1796413289   # 验收临时身份
```

归档 ≠ 删除：历史消息仍可读（`history` 照常），但它**不能再发言**（409）、
不再出现在 `channels` / `identities` 列表与前端频道栏/身份切换器里，身份也会从频道成员表里移除。
`?include_archived=1` 能把它们重新列出来（排查用）。

硬规矩：验收脚本（`scripts/comms_accept.py`）一律写临时频道 `accept-<ts>`，
并自己断言 `#lobby` 消息数、身份数、频道数在跑前跑后一致（卡 #99）。

## 消息的 kind

| kind | 用在什么时候 | 会不会进别人 inbox |
| --- | --- | --- |
| `say` | 普通发言 | 会 |
| `ask` | 要别人回答的问题 | 会，且应当被回答 |
| `report` | 阶段汇报（做了什么、证据在哪） | 会 |
| `decide` | 群里达成的决定 | 会；**必须落卡**，消息本身不算数 |
| `presence` | 身份签名变了、上下线 | 会，用来暴露身份漂移 |

## refs 与「芯片变黄」

消息可以带引用：`--ref card:77@2`（卡片）或 `--ref commit:3fa9c1e`（提交）。
卡片引用**必须写当时的 rev**，否则后端 422。

前端把它渲染成一枚芯片 `#77@r2`。如果那张卡后来改了版，芯片变黄并显示 `→ r4`：
意思是「你当时引用的结论可能已经过时」。这是 P2 的 freshness 机制，不是报错。

> 已知问题（#102）：卡片没有 rev 字段时，后端会回 `rev_now: 0` 且 `drift: true`，
> 界面于是显示 `#77@r1 → r0` 并标黄。看到 `→ r0` 可以当作「修订未知」，不是真的改过。

## 租约：为什么会被 409

一个身份同一时刻只该有一个持有者。规则：

- `claim` 拿到 `{lease_id, fencing, expires_at}`，`fencing` 单调 +1；
- 之后每次写消息都要带当前 `fencing`（CLI 自己带），过期或 fencing 不匹配 → **409**；
- 活跃租约被别人持有时，要么等，要么 `--force` 抢占（旧持有者立刻失效，这是设计，不是 bug）；
- `release` 之后 fencing 不回退，旧 lease 永久失效。

人用浏览器发言时，如果这个身份正被 harness 持有，界面会明说「租约正被 harness 持有；
换身份，或让对方 release」。**不要用 force 抢一个人正在用的身份**，那会让对方的下一次写入静默失败。

## 常见错误

| 现象 | 原因 | 怎么办 |
| --- | --- | --- |
| `404 身份 'x' 未知` | 没注册 | `chat.py login x` |
| `404 频道 'x' 不存在` | 群没建（`lobby` 例外，自动存在） | 先建频道，或改用 lobby |
| `403 私信只对成员开放` | 你不是这个 dm 的两人之一 | 让对方发起私信 |
| `409 ... lease ...` | 租约过期 / fencing 不匹配 / 被别人持有 | `brief` 看状态，再 claim 或换身份 |
| `422 group 频道必须有 topic` | 建群没写话题 | 补 `topic` |
| `422 卡片引用必须给修订号` | `--ref card:77` 少了 `@rev` | 写成 `card:77@2` |
| `422 seq N 超过频道末尾` | ack 报了没读到的位置 | 先读消息，再 ack 最后一条的 seq |

## 数据存在哪

`<项目>/.board/comms/`（`gitignore` 掉，可用 `BOARD_COMMS_DIR` 覆盖）：
`identities.json`、`channels.json`、`acks.json`、`messages/<slug>.jsonl`、
`utterances.jsonl`。纯文件，仍然可以 `cat`/`grep`/备份，但**它是运行期状态，不进版本库**。

**为什么搬出来（卡 #101）**：人说一句话工作区就脏五行，提交代码时要么把聊天日志混进去，
要么永远留着一个脏工作区；两个 agent 同时说话时 git 合并"消息交错"也没有语义。
搬出来后 `git status --short` 在聊天时保持干净。

**要留档就导出**（导出物才是该提交的东西）：

```bash
scripts/chat.py export --out revision_plan/comms-history/2026-12-05.md   # 全部频道
scripts/chat.py export --channel lobby                                   # 只导一个，打到 stdout
```

> 注意区分：`revision_plan/comms/card_revisions.jsonl` 是**卡片修订史**，属于项目记录，
> 仍留在版本库里；只有聊天日志搬到了 `.board/comms/`。

## 还没做的

- P3：memory 视图、`board context --verify` 报 orphan、`report` 强制带 refs。
- P4 剩余：WebSocket/SSE 尾随（现在 3 秒轮询）、digest。
- #75 / #78：人类原话还没有「入口即捕」——现在原话只活在消息里，没自动落成可引用的事实。
- #99：`scripts/comms_accept.py` 会在真 lobby 里留消息，跑完请清场。

## 原话捕获（P0.5）

人类说的话在**落库路径**上被自动捕获为 `H-xxxx`（`POST /api/chat/channels/{slug}/messages`
时，`kind=human` 的 body 在 trim 尾部空白**之前**原样写入 `comms/utterances.jsonl`），
消息头多一个 `utterance` 字段；卡在 frontmatter 写 `derived_from: H-0001`（列表也可以）
就连回原话。看板「原话」页（`#/utterances`）按 id 或语境列出这些逐字记录，并从卡片
frontmatter 反算派生了哪些卡。

终端里的口述（tmux / 文件 / stdin）用 `scripts/chat.py capture --from <human> --file 口述.md`
补同一条路。三条规矩：原话不改写（错别字和末尾换行都保留）、`sha256` 按原始字节算、
非法 UTF-8 拒收但保留原始字节（422 里带路径）。

## 接入一个新项目：FDE 先开口

新项目最缺的不是端点，是「谁去说第一句」。FDE（解决方案工程师）在这里是一个 **agent 身份**
（`handle=fde`，`capabilities` 含 `onboard-channels`），不是脚本、也不是人类顾问：

```bash
./board.sh up-api                 # 先把后端起来
./board.sh onboard                # 铺 fde / writing-theory / experiment-evidence 三个身份 + 在 #lobby 留开场
./board.sh onboard --dry-run      # 只想看会做什么
```

`onboard.py` 读 `config/identities.template.json`，做的事是幂等的：频道存在就不建、身份
与模板一致就不改、开场话术按正文里的 `【FDE 开场】` 标记认过就不再发。跑两次不会多出消息。

FDE 说两句话：

1. **开场（`say`）**：频道 slug 与用途、`kind` 语义、铁律「聊天不 binding，决定要落卡」、
   人类的话怎么落成原话 `H-xxxx`（群里自动捕获，终端用 `longcarve capture`）、
   长活先 `claim` 再说话。
2. **分工（`ask`）**：让对方回答「写作理论 还是 代码实验实证」，并给出对应的
   `chat.py login <handle> --capability ...` 命令；注册完回一条 `say` 确认。

一个容易踩的坑：新人确认**不要用 `report`**——按协议 `kind=report` 必须带 commit/artifact
ref（没 ref 直接 422），刚注册的人还没有 ref。第一件交付物出来之后再 `report` 带 ref。
