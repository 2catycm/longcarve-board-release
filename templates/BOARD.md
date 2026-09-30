---
title: 雕龍簡 · <论文名> 修改看板
subtitle: <会议或期刊> · <关键截止>
# 来源可信度排序: 越靠前的越先被 /api/next 推出来(同优先级同截止时才起作用)。
# 这只是出厂默认值,按你项目的实际情况重排。经验是: 人类亲手写的卡往往较散,
# 与 agent 讨论过几轮再落下来的反而更可执行,所以默认没把 human_direct 排最前。
origin_priority:
  - human_agent_dialog        # 人类与 agent 讨论几轮后, agent 受权写入
  - human_direct              # 人类直接写入
  - human_review_summary      # 真实审稿人意见, 经总结录入
  - human_meeting_ai_summary  # 人类会议/口述, 由 AI 总结录入
  - ai_review_bench           # 自动审稿子系统的产出
  - agent_self_check          # agent 自查发现
# 可选: 本项目允许哪些 origin 取值(配了就以此为准,不配就是内置的九档)。
# origins: [human_direct, human_agent_dialog, ai_review_bench, agent_self_check]
# 可选: 判定"这是别人论文里的编号"的项目术语(别人家的方法名/数据集名)。
# 写在数据里而不是代码里: 换个论文项目它就不成立,不该进 git 管的代码。
# external_terms: [某个模型名, 某个数据集名]
---

# 这块看板是干什么的

（写给人和 agent 看:这篇论文当前处在什么阶段、最近的硬截止是什么、
哪些是不可动的冻结物、哪些区域鼓励大改。）

## 当前阶段

- 目标场次:
- 硬截止:
- 已冻结不可动的产物:

## 批次目录(group)约定

`<cards_dir>/` 下的子目录就是批次,目录名前缀数字只决定**展示顺序**,
不代表可信度。可信度看卡片的 `origin` 字段与本文件的 `origin_priority`。

## 这个项目特有的规矩

（例如:哪个文件是冻结的、哪些编号不能变、哪些术语有固定口径。
通用协议在看板仓的 `PROTOCOL.md` 里,不要抄到这里;这里只写本项目的例外。）
