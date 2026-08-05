// 把多张任务卡拼接成一份「任务执行书」——上下文完整、规则式拼接,
// 直接复制给 Claude Code 执行(实验卡 → 远端实验机;文字卡 → 本地)。

const MODE_CN = {
  experiment: '实验',
  text_simple: '文字·简单',
  text_tradeoff: '文字·取舍',
  mixed: '混合',
}
const SECTION_CN = {
  abstract: '摘要',
  intro: '引言',
  related_work: '相关工作',
  method: '方法',
  experiments: '实验',
  conclusion: '结论',
  appendix: '附录',
  figures: '图表',
  global: '全文',
}
const VERDICT_CN = {
  positive: 'positive(正向,支持声称)',
  negative_writable: 'negative_writable(负向但可写进论文)',
  negative_unwritable: 'negative_unwritable(负向且不宜写)',
}

// 选区里只要有实验卡,默认按「实验执行书(远端)」;否则按「文字改进(本地)」。
export function guessTarget(cards) {
  return cards.some((c) => c.mode === 'experiment') ? 'remote' : 'local'
}

function titleLine(c) {
  const bits = [`#${c.id}`, c.title, `[${c.priority}]`, `[${MODE_CN[c.mode] || c.mode}]`]
  if (c.section) bits.push(`[§${SECTION_CN[c.section] || c.section}]`)
  if (c.verdict) bits.push(`[verdict:${c.verdict}]`)
  return bits.join(' ')
}

function relations(c, byId) {
  const lines = []
  const deps = (c.depends_on || []).filter((d) => byId[d])
  if (deps.length) {
    lines.push(
      '  - 依赖(需先完成): ' +
        deps.map((d) => `#${d} ${byId[d].title}${byId[d].status === 'done' ? ' ✓' : ' (未完成)'}`).join('; '),
    )
  }
  if ((c.blocks || []).length) lines.push('  - 完成后解除阻塞: ' + c.blocks.map((b) => `#${b}`).join(' '))
  if (c.parent && byId[c.parent]) lines.push(`  - 父任务: #${c.parent} ${byId[c.parent].title}`)
  const kids = (c.children || []).filter((k) => byId[k])
  if (kids.length) lines.push('  - 子任务: ' + kids.map((k) => `#${k} ${byId[k].title}`).join('; '))
  return lines
}

const HEADER = {
  remote: {
    title: '实验执行书 · LongCarve Board',
    audience: '远端实验机器上的 Claude Code',
    rules: [
      '这是一批**实验任务**。请在远端 GPU 机器上按顺序执行。',
      '实验卡完成时**必须回填 verdict**:positive / negative_writable / negative_unwritable(判读规则见卡片正文)。',
      '每产生改动的卡都要 `git commit`,message 末尾加一行 `Board: #<id>`(多个用逗号分隔)。',
      '若本机能访问看板 API(`http://127.0.0.1:8787`,或通过隧道),commit 后调用 `POST /api/issues/<id>/commits` 回链;不能访问就把 sha 记在回复里带回。',
      '严格遵守卡片正文里写明的验收标准与判读规则,不要擅自放宽。',
    ],
  },
  local: {
    title: '文字改进执行书 · LongCarve Board',
    audience: '本地工作区的 Claude Code',
    rules: [
      '这是一批**写作/文字改进任务**。请在本地论文工作区按顺序执行。',
      '先读卡片正文里的「来源」与「验收标准」,改动要贴合审稿意见/导师意见的原意。',
      '每张卡的改动单独 `git commit`,message 末尾加一行 `Board: #<id>`;commit 后调 `POST http://127.0.0.1:8787/api/issues/<id>/commits` 回链。',
      '涉及 LaTeX 的改动遵守 `AGENTS.md`:编译产物统一进 `output/`,不要自己乱起编译。',
      '完成后 `PATCH /api/issues/<id> {"status":"done"}`。',
    ],
  },
}

// cards: 已带 raw 字段的完整卡片数组(按选择顺序);byId: 全部卡片索引(补关系)。
export function buildBrief(cards, target, byId, nowIso) {
  const h = HEADER[target]
  const L = []
  L.push(`# ${h.title}`)
  L.push('')
  L.push(`> 生成时间: ${nowIso}`)
  L.push(`> 执行方: **${h.audience}**`)
  L.push(`> 任务数: ${cards.length}  ·  来源: Revision Board 多选打包`)
  L.push('')

  L.push('## 0. 全局上下文')
  L.push('- 任务的唯一事实来源: `revision_plan/cards/<批次>/<id>_<标题>.md`(一卡一 markdown 文件)')
  L.push('- 完整协议: `revision_plan/BOARD_PROTOCOL.md`;agent 总则: `AGENTS.md`')
  L.push('- 看板 API: `http://127.0.0.1:8787`(交互文档 `/docs`)')
  L.push('')

  L.push('## 1. 本批任务清单(执行顺序)')
  cards.forEach((c, i) => {
    L.push(`${i + 1}. ${titleLine(c)}`)
    relations(c, byId).forEach((r) => L.push(r))
  })
  L.push('')

  L.push('## 2. 任务卡全文(逐张,含 frontmatter,即磁盘原文)')
  cards.forEach((c, i) => {
    L.push('')
    L.push(`### 任务 ${i + 1} / ${cards.length} — #${c.id} ${c.title}`)
    L.push(`- 文件: \`revision_plan/cards/${c.path}\``)
    L.push(`- 模式: ${MODE_CN[c.mode] || c.mode}  ·  优先级: ${c.priority}  ·  当前状态: ${c.status}`)
    if (c.section) L.push(`- 论文部位: ${SECTION_CN[c.section] || c.section}(改动应集中在这一部分)`)
    if (c.source) L.push(`- 来源: ${c.source}`)
    if (c.mode === 'experiment') {
      L.push(`- 完成判读: 必须给出 verdict —— ${Object.values(VERDICT_CN).join(' / ')}`)
    }
    L.push('')
    L.push('````markdown')
    L.push((c.raw || '').trimEnd())
    L.push('````')
  })
  L.push('')

  L.push('## 3. 执行要求')
  h.rules.forEach((r, i) => L.push(`${i + 1}. ${r}`))
  L.push('')
  L.push('## 4. 完成后回执')
  L.push('请按任务逐条回报:是否完成、关键改动摘要、对应 commit sha' +
    (target === 'remote' ? '、verdict 判读及依据。' : '。'))
  L.push('')

  return L.join('\n')
}
