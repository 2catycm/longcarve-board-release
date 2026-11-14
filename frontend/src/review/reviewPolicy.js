// ICLR 2027 政策对齐常量与工具。
// 评分量表来源: ICLR 2027 OpenReview Official Review 表单(总分改 1–4 四档, 子分 1–3, confidence 1–4)。
// 评论规则来源: OpenReview "New Official Comment" 界面 + ICLR 2027 Author/Reviewer Guidelines。
// 往年(2025/2026)的 1–10 / 0–10 量表已作废, 前端一律按本模块渲染, 不得再写 /10。

export const VENUE = 'ICLR 2027'

// 总分 1–4: 取消了往年"略高/略低于接收线"的中间档
export const RATING = {
  max: 4,
  levels: {
    4: { zh: '明确接收', en: 'Clear acceptance', tone: 'done' },
    3: { zh: '倾向接收', en: 'Weak acceptance', tone: 'final' },
    2: { zh: '倾向拒稿', en: 'Weak rejection', tone: 'active' },
    1: { zh: '明确拒稿', en: 'Clear rejection', tone: 'danger' },
  },
}
export const ratingInfo = (v) => {
  const n = Number(v)
  const lv = RATING.levels[n] || { zh: '未知', en: 'Unknown', tone: 'todo' }
  return { value: n, max: RATING.max, ...lv }
}

// 子分 1–3 (原 contribution 换成 informativeness, 三项均由 4 档改 3 档)
export const SUBSCORE = {
  max: 3,
  soundness: {
    zh: '可靠性', en: 'Soundness',
    levels: { 1: '有严重且不易解决的问题', 2: '有小问题或可修复的问题', 3: '没有实质性问题' },
  },
  presentation: {
    zh: '表述', en: 'Presentation',
    levels: { 1: '仔细读也难以读懂', 2: '大体能懂，但部分地方很费力', 3: '清楚易读' },
  },
  informativeness: {
    zh: '信息量', en: 'Informativeness',
    levels: { 1: '几乎没学到新东西', 2: '学到了有意思或有用的东西', 3: '对问题有了明显更深的理解' },
  },
}
export const subInfo = (field, v) => {
  const def = SUBSCORE[field]
  if (!def) return null
  const n = Number(v)
  return { value: n, max: SUBSCORE.max, zh: def.zh, en: def.en, label: def.levels[n] || '—' }
}

// Confidence 1–4 (4 = 在该课题上有大量直接研究经验)
export const CONFIDENCE = {
  max: 4,
  levels: { 1: '不太熟悉', 2: '有一定了解', 3: '较为熟悉', 4: '大量直接研究经验' },
}
export const confidenceInfo = (v) => {
  const n = Number(v)
  return { value: n, max: CONFIDENCE.max, label: CONFIDENCE.levels[n] || '—' }
}

// OpenReview "New Official Comment" 表单规则
export const COMMENT = {
  maxChars: 5000,
  formatting: 'Markdown + LaTeX（TeX）；评论不支持图片，新图放进修订版 PDF 并用 Figure R1 / Table R1 标注位置。',
  // Readers: 前两项强制勾选; 其余可选。签名固定为作者。
  readers: [
    { id: 'program_chairs', label: 'Program Chairs', zh: '程序委员会主席', mandatory: true },
    { id: 'senior_area_chairs', label: 'Senior Area Chairs', zh: '高级领域主席', mandatory: true },
    { id: 'area_chairs', label: 'Area Chairs', zh: '领域主席', mandatory: false },
    { id: 'reviewers', label: 'Reviewers', zh: '审稿人', mandatory: false },
    { id: 'authors', label: 'Authors', zh: '作者', mandatory: false },
    { id: 'everyone', label: 'Everyone', zh: '所有人（公开）', mandatory: false },
  ],
  signature: 'Authors',
  defaultReaders: ['program_chairs', 'senior_area_chairs', 'area_chairs', 'reviewers', 'authors'],
}

// 把原始意见 key 缩成审稿人编号引用: 8WWr|critical_weaknesses|1 → W1; ...|questions_for_authors|3 → Q3
export const shortRef = (key) => {
  const parts = String(key || '').split('|')
  const field = parts[1] || ''
  const idx = parts[2] || ''
  if (field === 'critical_weaknesses') return `W${idx}`
  if (field === 'questions_for_authors') return `Q${idx}`
  return parts.slice(1).join('|') || key
}
export const refLabel = (key) => `${shortRef(key)}`

const firstClause = (zh) => String(zh || '').split(/[、：，]/)[0]

// 建议的回复规划: 把 27 条原始 Q/W 归纳成"一条 comment 一个主题"的粒度。
// 大主题 = comment 粒度(按 weakness 所属主题聚类), 细分 question 在 comment 内回答并 @ 编号。
// 返回未持久化的建议; 作者点"创建回复卡"后才落成卡片(review.kind=response)。
export function buildSuggestedPlan(reviewers, items, topics) {
  const primary = (key) => topics.find((t) => (t.keys || []).includes(key)) || null
  const plan = [{
    id: 'general', scope: 'general', reviewer: 'all',
    title: 'General Response · 总回复', topicIds: [],
    weaknessKeys: [], questionKeys: [], covers: [],
    note: '先发给所有审稿人：概述修订与新增实验，统一回答共性问题，呼应 Critical Strengths。',
  }]
  for (const r of reviewers) {
    const ws = items.filter((i) => i.reviewer === r.id && i.field === 'critical_weaknesses')
    const qs = items.filter((i) => i.reviewer === r.id && i.field === 'questions_for_authors')
    const byTopic = new Map()
    const misc = []
    for (const w of ws) {
      const t = primary(w.key)
      if (t) { if (!byTopic.has(t.id)) byTopic.set(t.id, []); byTopic.get(t.id).push(w) }
      else misc.push(w)
    }
    for (const [tid, wlist] of byTopic) {
      const t = topics.find((x) => x.id === tid)
      const qcover = qs.filter((q) => (t.keys || []).includes(q.key))
      plan.push({
        id: `${r.id}|${tid}`, scope: 'reviewer', reviewer: r.id,
        title: `${t.id} · ${firstClause(t.zh)}`, topicIds: [tid],
        weaknessKeys: wlist.map((w) => w.key),
        questionKeys: qcover.map((q) => q.key),
        covers: [...wlist.map((w) => w.key), ...qcover.map((q) => q.key)],
        note: '逐个 Question 明确回答，再检查 Weakness 是否真正消除（Answer ≠ Resolve）。',
      })
    }
    const coveredQ = new Set(plan.filter((p) => p.reviewer === r.id).flatMap((p) => p.questionKeys))
    const orphanQ = qs.filter((q) => !coveredQ.has(q.key))
    if (misc.length || orphanQ.length) {
      plan.push({
        id: `${r.id}|misc`, scope: 'reviewer', reviewer: r.id,
        title: 'Presentation & 其余问题', topicIds: [],
        weaknessKeys: misc.map((w) => w.key), questionKeys: orphanQ.map((q) => q.key),
        covers: [...misc.map((w) => w.key), ...orphanQ.map((q) => q.key)],
        note: '简短澄清定义/公式/表述以回应 Presentation 子分；次要问题合并简答。',
      })
    }
  }
  return plan
}
