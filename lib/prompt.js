/**
 * 记忆的文本呈现：注入系统提示词、工具结果与面板共用同一套标签。
 */
import { KINDS } from './score.js'

/** 四类记忆的中文标签。 */
export const KIND_LABEL = Object.freeze({
  value: '价值观',
  principle: '原则',
  best: '最佳实践',
  experience: '经验',
})

/** 经验倾向标签。 */
export const TONE_LABEL = Object.freeze({ good: '好的经验', bad: '避坑指南' })

/** 四类记忆回答的问题（面板与提取提示词共用）。 */
export const KIND_QUESTION = Object.freeze({
  value: '我要什么、我在意谁',
  principle: '遇到这类事该怎么判',
  best: '具体该怎么做',
  experience: '当时发生了什么',
})

/** 长期保留权重区间（展示用）。 */
export const KIND_WEIGHT_RANGE = Object.freeze({
  value: '35–40%',
  principle: '30–35%',
  best: '20%',
  experience: '5–10%',
})

/** 记忆的写作要求：经验记落差、原则少而稳、实践带边界。 */
export const KIND_RULE = Object.freeze({
  value: '记在意的、承诺的与重要的关系',
  principle: '少而稳：只记通用、稳定的判断准则',
  best: '带边界：标明环境、版本与前提',
  experience: '记落差：情境、结果与预期差距',
})

function clip(value, maxChars) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text.length <= maxChars) return text
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`
}

/**
 * 单条记忆的一行文本。
 * @param {object} entry 记忆视图或记录
 * @param {{ maxChars?: number }} options
 */
export function formatEntry(entry, { maxChars = 400 } = {}) {
  if (!entry) return ''
  const label = KIND_LABEL[entry.kind] ?? entry.kind
  if (entry.kind === 'experience') {
    const tone = entry.tone === 'bad' ? '避坑' : '好的经验'
    const parts = [`[${label}·${tone}] ${entry.title}`]
    if (entry.situation) parts.push(`情境：${clip(entry.situation, maxChars)}`)
    if (entry.outcome) parts.push(`结果：${clip(entry.outcome, maxChars)}`)
    if (entry.gap) parts.push(`落差：${clip(entry.gap, maxChars)}`)
    if (parts.length === 1 && entry.content) parts.push(clip(entry.content, maxChars))
    return parts.join('；')
  }
  const parts = [`[${label}] ${entry.title}`]
  if (entry.content) parts.push(clip(entry.content, maxChars))
  if (entry.boundary) parts.push(`边界：${clip(entry.boundary, maxChars)}`)
  return parts.join('；')
}

/**
 * 渲染注入系统提示词的记忆段落：按类别分组，组内按记忆分倒序，受条数与字符预算约束。
 * 没有可注入的记忆时返回空串。
 */
export function renderMemorySection(entries, params = {}) {
  const limit = Math.max(1, Number(params.injectLimit) || 20)
  const budget = Math.max(200, Number(params.injectBudget) || 6000)
  const maxChars = Math.max(20, Number(params.injectMaxChars) || 400)
  if (!Array.isArray(entries) || entries.length === 0) return ''
  const picked = []
  let used = 0
  for (const entry of entries) {
    if (picked.length >= limit) break
    const line = formatEntry(entry, { maxChars })
    if (used + line.length > budget) break
    picked.push({ entry, line })
    used += line.length
  }
  if (picked.length === 0) return ''
  const lines = [
    '## 长期记忆',
    `以下是已沉淀的长期记忆，按重要度排序（共 ${entries.length} 条，展示前 ${picked.length} 条）。` +
      '它们记录了用户在意的、判断准则、标准做法与经验教训，供参考；若与用户当前指令冲突，以当前指令为准。',
  ]
  for (const kind of KINDS) {
    const group = picked.filter((item) => item.entry.kind === kind)
    if (group.length === 0) continue
    lines.push(`### ${KIND_LABEL[kind]}`)
    for (const item of group) lines.push(`- ${item.line}`)
  }
  lines.push('需要按关键词查找或查看更多时，调用 memory 工具（action=recall）。')
  return lines.join('\n')
}

/** 工具/接口返回用的紧凑文本。 */
export function renderRecallText(items, { header = '' } = {}) {
  if (!Array.isArray(items) || items.length === 0) return header ? `${header}\n（无匹配记忆）` : '（无匹配记忆）'
  const lines = items.map((item, index) => `${index + 1}. ${formatEntry(item)}  （评分 ${Number(item.score).toFixed(3)}，id ${item.id}）`)
  return [header, ...lines].filter(Boolean).join('\n')
}
