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
const truncateZh = (s, n = 46) => { const t = String(s ?? ''); return t.length > n ? `${t.slice(0, n)}…` : t }

// meta.topics 只表达"同主题"这种弱关系，会把不相干的 W/Q 串成一条链。
// 真正的回复粒度由 Q↔W 二分图的边决定: meta.links 里一条 {reviewer,w,q,why} 就是
// "这个 W 正好由这个 Q 追问"。没有 links 的会场退回按 topic 共享推导边。
export function deriveLinksFromTopics(items, topics) {
  const links = []
  for (const t of topics) {
    const members = (t.keys || []).filter((k) => items.some((i) => i.key === k))
    const ws = members.filter((k) => k.includes('critical_weaknesses'))
    const qs = members.filter((k) => k.includes('questions_for_authors'))
    for (const w of ws) {
      for (const q of qs) links.push({ reviewer: String(w).split('|')[0], w, q, why: `同主题 ${t.id}（自动推导）` })
    }
  }
  return links
}

// 单个审稿人内部的 Q↔W 二分图 + 连通分量。
// 一个分量 = 一条 comment 的天然粒度: 一个 W 配多个 Q，或多个 W 共用一个 Q，都在同一条回复里解决。
export function buildQWGraph(reviewers, items, links) {
  const itemByKey = new Map(items.map((i) => [i.key, i]))
  const edges = (links || []).filter((l) => itemByKey.has(l.w) && itemByKey.has(l.q)
    && String(l.w).split('|')[0] === String(l.q).split('|')[0])
  const parent = new Map()
  const find = (k) => {
    if (!parent.has(k)) parent.set(k, k)
    let r = k
    while (parent.get(r) !== r) r = parent.get(r)
    parent.set(k, r)
    return r
  }
  const union = (a, b) => { const ra = find(a); const rb = find(b); if (ra !== rb) parent.set(ra, rb) }
  edges.forEach((e) => union(e.w, e.q))

  // 指向每个节点的边，用来判断"多 Q 共一 W" / "多 W 共一 Q"
  const qToW = new Map()
  const wToQ = new Map()
  edges.forEach((e) => {
    if (!qToW.has(e.q)) qToW.set(e.q, [])
    if (!wToQ.has(e.w)) wToQ.set(e.w, [])
    if (!qToW.get(e.q).includes(e.w)) qToW.get(e.q).push(e.w)
    if (!wToQ.get(e.w).includes(e.q)) wToQ.get(e.w).push(e.q)
  })

  const groups = reviewers.map((r) => {
    const keys = items.filter((i) => i.reviewer === r.id).map((i) => i.key)
    keys.forEach(find)
    const buckets = new Map()
    keys.forEach((k) => {
      const root = find(k)
      if (!buckets.has(root)) buckets.set(root, [])
      buckets.get(root).push(k)
    })
    const components = [...buckets.values()].map((members) => {
      const wk = members.filter((k) => k.includes('critical_weaknesses'))
        .sort((a, b) => itemByKey.get(a).index - itemByKey.get(b).index)
      const qk = members.filter((k) => k.includes('questions_for_authors'))
        .sort((a, b) => itemByKey.get(a).index - itemByKey.get(b).index)
      // 锚点 = 挂最多 Q 的那个 W（并列取编号小的）；纯 Q 分量锚在第一个 Q
      const anchorW = wk.slice().sort((a, b) => (wToQ.get(b)?.length || 0) - (wToQ.get(a)?.length || 0))[0] || null
      const anchor = anchorW || qk[0]
      return {
        reviewer: r.id, anchor, weaknessKeys: wk, questionKeys: qk,
        // 多 W 共一 Q / 一 W 多 Q 的显式标记，供 UI 提示"合并收益"
        sharedQuestions: qk.filter((q) => (qToW.get(q)?.length || 0) > 1),
        fanoutWeaknesses: wk.filter((w) => (wToQ.get(w)?.length || 0) > 1),
      }
    })
    return { reviewer: r.id, components }
  })
  return { edges, groups, qToW, wToQ }
}

// 建议的回复规划: 二分图每个连通分量 = 一条 comment。
// 一个 W 配多个 Q 时一条回复同时答完；多个 W 共用一个 Q 时该 Q 只答一次，两处 W 都引用它。
// 返回未持久化的建议; 作者点"创建回复卡"后才落成卡片(review.kind=response)。
export function buildSuggestedPlan(reviewers, items, topics, links) {
  const primary = (key) => topics.find((t) => (t.keys || []).includes(key)) || null
  const itemByKey = new Map(items.map((i) => [i.key, i]))
  const effLinks = Array.isArray(links) && links.length ? links : deriveLinksFromTopics(items, topics)
  const graph = buildQWGraph(reviewers, items, effLinks)
  const plan = [{
    id: 'general', scope: 'general', reviewer: 'all',
    title: 'General Response · 总回复', topicIds: [],
    weaknessKeys: [], questionKeys: [], covers: [],
    note: '先发给所有审稿人：概述修订与新增实验，统一回答共性问题，呼应 Critical Strengths。',
  }]
  for (const g of graph.groups) {
    const sugs = g.components.map((comp) => {
      const anchorItem = itemByKey.get(comp.anchor)
      const topicIds = [...new Set(comp.weaknessKeys.concat(comp.questionKeys)
        .map((k) => primary(k)?.id).filter(Boolean))]
      const anchorRef = comp.weaknessKeys.length
        ? shortRef(comp.weaknessKeys.slice().sort((a, b) => itemByKey.get(a).index - itemByKey.get(b).index)[0])
        : shortRef(comp.anchor)
      const multiW = comp.weaknessKeys.length > 1
      return {
        id: `${g.reviewer}|${anchorRef}`, scope: 'reviewer', reviewer: g.reviewer,
        title: truncateZh(firstClause(anchorItem?.zh)),
        topicIds,
        weaknessKeys: comp.weaknessKeys, questionKeys: comp.questionKeys,
        covers: [...comp.weaknessKeys, ...comp.questionKeys],
        sharedQuestions: comp.sharedQuestions, fanoutWeaknesses: comp.fanoutWeaknesses,
        note: multiW
          ? `合并 ${comp.weaknessKeys.length} 个 Weakness：它们指向同一个问题（${comp.questionKeys.map(shortRef).join('/') || '同一定义缺口'}），分开写会重复同一段解释。`
          : '逐个 Question 明确回答，再检查 Weakness 是否真正消除（Answer ≠ Resolve）。',
      }
    })
    // 一条 W 都不含的孤立 Q 归到最后一条"其余问题"，避免占掉一个 comment 名额
    const orphan = sugs.filter((s) => !s.weaknessKeys.length)
    const kept = sugs.filter((s) => s.weaknessKeys.length)
    if (kept.length) plan.push(...kept)
    if (orphan.length) {
      plan.push({
        id: `${g.reviewer}|misc`, scope: 'reviewer', reviewer: g.reviewer,
        title: '其余问题 · 未挂到具体 Weakness',
        topicIds: [...new Set(orphan.flatMap((s) => s.topicIds))],
        weaknessKeys: [], questionKeys: orphan.flatMap((s) => s.questionKeys),
        covers: orphan.flatMap((s) => s.questionKeys),
        sharedQuestions: [], fanoutWeaknesses: [],
        note: '这些 Question 没有对应的 Critical Weakness，简短回答即可，不必单独占一条 comment。',
      })
    }
  }
  return plan
}
