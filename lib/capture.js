/**
 * 自动识别：会话空闲后，用模型从"用户消息 + 助手回复"（可合并连续多轮）中提取四类长期记忆。
 *
 * 设计要点（防高频记录）：
 * - 预筛：用户没有亲自输入、输入过短、纯命令的轮次直接跳过，不发起模型调用；
 * - 宁缺毋滥：提示词把"大多数轮次无内容"写成硬约束，并要求每条记忆给出置信度；
 * - 增量维护：把现有记忆清单传给模型，同主题输出 targetId 走更新而不是新建；
 * - 输出严格 JSON，解析时容忍代码块包裹与前后杂讯；
 * - 结果经归一化、校验、置信度过滤、去重/强化后入库，任何失败只记日志、不影响会话。
 */
import { KINDS, TONES } from './score.js'
import { KIND_LABEL } from './prompt.js'

/** 提取提示词（系统）。 */
export const CAPTURE_SYSTEM = `你是一个"长期记忆提取器"。阅读一段用户与助手的对话（可能合并了同一会话的连续多轮），判断是否值得沉淀为长期记忆，并按四类提取。宁缺毋滥：大多数日常对话轮没有值得记录的内容，直接输出 {"memories":[]}；不确定值不值得记时，一律不记。

四类：
1. value（价值观·立身）：用户明确表达在意什么、看重谁、做出的承诺、重要关系——回答"我要什么、我在意谁"。
2. principle（原则·判断准则）：可复用、稳定、通用的判断准则——回答"遇到这类事该怎么判"。要少而稳：只在准则明确、通用且不依赖具体环境时才提取。
3. best（最佳实践·标准动作）：具体该怎么做——标准动作、清单、配置方法。必须标明适用边界（环境/版本/前提），并且必须是用户在对话中亲自确认有效或明确认可的做法；助手自己摸索、尚未经用户确认的排障步骤不算。
4. experience（经验·情境/结果/落差）：用户亲自经历并表达出"预期与实际的差距"的事件；tone=good 表示验证有效的好的做法，tone=bad 表示踩坑与避坑指南。助手的内部工作过程、未经用户证实的落差不算。

严格禁止记录：
- 工作流程日志（"先做了 A 再做了 B"、步骤流水账、任务进度、文件改动清单）；
- 临时代码片段、命令输出、文件路径、临时数据、会话细节；
- 无法跨会话复用的一次性事实，以及用户没有表达过的推测；
- 与【现有记忆清单】重复的主题（同一主题请更新 targetId，而不是新建）。

每条记忆必须给出 confidence（0–1 的小数，表示"值得长期保留"的确信度）：只有非常确定（≥0.8）的内容才值得输出。
如果本轮内容与【现有记忆清单】中某条记忆是同一主题，输出该条的 targetId 做增量更新（补充新信息），不要新建重复条目；全新主题才省略 targetId。

只输出严格的 JSON，不要 markdown 代码块，不要任何解释：
{"memories":[{"kind":"value|principle|best|experience","tone":"good|bad","confidence":0.8,"targetId":"mem-…（仅更新已有页时提供）","title":"简短标题","content":"正文","boundary":"适用边界（best 必填）","situation":"情境（experience）","outcome":"结果（experience）","gap":"落差（experience 必填）","tags":["标签"]}]}
其中 tone 仅 experience 需要。没有值得保留的内容时输出 {"memories":[]}。最多输出 2 条。`

/** 用户显式要求记忆时绕过预筛的关键词。 */
const CAPTURE_HINT = /(记住|记一下|记下来|记录一下|别忘了|remember)/i

/** 纯命令轮次：以 / 开头的短指令（如 /tts off），没有可提取的记忆价值。 */
const COMMAND_ONLY = /^\/[\w:-]+(\s+\S+)*\s*$/

/**
 * 预筛：判断一轮对话是否值得发起模型提取。返回跳过原因（字符串）或 null（不跳过）。
 * @param {{ userText?: string, assistantText?: string }} texts
 * @param {{ minUserChars?: number }} options
 */
export function shouldSkipCapture({ userText = '', assistantText = '' } = {}, { minUserChars = 12 } = {}) {
  const user = (typeof userText === 'string' ? userText : '').trim()
  if (user === '') return '无用户亲自输入'
  if (CAPTURE_HINT.test(user)) return null
  if (user.length < Math.max(1, minUserChars)) return '用户输入过短'
  if (COMMAND_ONLY.test(user) && user.length <= 40) return '纯命令轮次'
  return null
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

/**
 * 收集一轮或多轮的用户文本与助手文本（多轮合并后仍按时间顺序拼接）。
 * @param {readonly object[]} events 会话事件（SessionEvent[]）
 * @param {number | readonly number[]} turns 轮次或轮次数组
 * @returns {{ userText: string, assistantText: string, messageId: string | null }}
 */
export function collectTurnTexts(events, turns) {
  const wanted = Array.isArray(turns) ? [...new Set(turns)] : [turns]
  const list = Array.isArray(events) ? events : []
  const segments = []
  for (const turn of wanted) {
    let start = -1
    let end = list.length
    for (let index = 0; index < list.length; index += 1) {
      const event = list[index]
      if (event?.type === 'turn/start' && event.data?.turn === turn && start < 0) start = index
      if (event?.type === 'turn/end' && event.data?.turn === turn) {
        end = index
        break
      }
    }
    if (start < 0) continue
    const userParts = []
    const assistantParts = []
    let messageId = null
    for (let index = start + 1; index < end; index += 1) {
      const event = list[index]
      if (event?.type === 'user/message') {
        // 只收集用户亲自输入的消息；agent.inject() 等合成上下文（技能正文、AGENTS.md、通知）同样落在此事件类型下。
        const sourceKind = event.data?.source?.kind
        if (sourceKind !== undefined && sourceKind !== 'user') continue
        const text = textOf(event.data?.content)
        if (text.trim() !== '') userParts.push(text)
      } else if (event?.type === 'assistant/message' && event.data?.turn === turn && !event.data?.interrupted) {
        const text = textOf(event.data?.message?.content)
        if (text.trim() !== '') {
          assistantParts.push(text)
          if (typeof event.data?.message?.id === 'string') messageId = event.data.message.id
        }
      }
    }
    segments.push({ userParts, assistantParts, messageId })
  }
  if (segments.length === 0) return { userText: '', assistantText: '', messageId: null }
  const userText = segments.map((segment) => segment.userParts.join('\n\n')).filter(Boolean).join('\n\n')
  const assistantText = segments.map((segment) => segment.assistantParts.join('\n\n')).filter(Boolean).join('\n\n')
  const messageId = [...segments].reverse().find((segment) => segment.messageId !== null)?.messageId ?? null
  return { userText, assistantText, messageId }
}

/** 渲染"现有记忆清单"段落：让模型优先做增量更新，而不是新建重复主题。 */
export function renderExistingMemories(entries, { limit = 80, maxTitleChars = 60 } = {}) {
  if (!Array.isArray(entries) || entries.length === 0 || !(limit > 0)) return ''
  const lines = []
  for (const entry of entries.slice(0, limit)) {
    const title = (typeof entry?.title === 'string' ? entry.title : '').trim()
    if (title === '') continue
    const label = KIND_LABEL[entry?.kind] ?? entry?.kind ?? '?'
    const idText = typeof entry?.id === 'string' && entry.id !== '' ? `（id ${entry.id}）` : ''
    lines.push(`- [${label}] ${title.slice(0, maxTitleChars)}${idText}`)
  }
  if (lines.length === 0) return ''
  return [
    '【现有记忆清单】如本轮内容与下面某条是同一主题，请输出该条 targetId 做增量更新，不要新建：',
    ...lines,
  ].join('\n')
}

/** 构造提取请求的用户消息。 */
export function buildCaptureInput({ userText, assistantText, existingText = '' }, { maxChars = 8000 } = {}) {
  const clip = (value) => (value.length > maxChars ? `${value.slice(0, maxChars)}…（已截断）` : value)
  return [
    '请从下面的对话中提取长期记忆。',
    '',
    existingText || '',
    '',
    '【用户】',
    clip(userText || '（无）'),
    '',
    '【助手】',
    clip(assistantText || '（无）'),
  ]
    .filter((part, index, all) => !(part === '' && all[index - 1] === ''))
    .join('\n')
}

/** 从模型输出中解析记忆数组：取第一个 { 到最后一个 }，校验类别并丢弃非法项，按置信度降序截断。 */
export function parseCaptureResponse(text, { maxItems = 2 } = {}) {
  const raw = typeof text === 'string' ? text : ''
  const begin = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (begin < 0 || end <= begin) return []
  let parsed
  try {
    parsed = JSON.parse(raw.slice(begin, end + 1))
  } catch {
    return []
  }
  const list = Array.isArray(parsed?.memories) ? parsed.memories : []
  const result = []
  for (const item of list) {
    if (!item || typeof item !== 'object' || !KINDS.includes(item.kind)) continue
    const title = typeof item.title === 'string' ? item.title.trim() : ''
    if (title === '') continue
    const str = (value) => (typeof value === 'string' ? value.trim() : '')
    const confidence =
      typeof item.confidence === 'number' && Number.isFinite(item.confidence)
        ? Math.min(1, Math.max(0, item.confidence))
        : 0.5
    result.push({
      kind: item.kind,
      tone: item.kind === 'experience' && TONES.includes(item.tone) ? item.tone : item.kind === 'experience' ? 'good' : null,
      confidence,
      targetId: str(item.targetId) || null,
      title,
      content: str(item.content),
      boundary: str(item.boundary),
      situation: str(item.situation),
      outcome: str(item.outcome),
      gap: str(item.gap),
      tags: Array.isArray(item.tags) ? item.tags.map((tag) => String(tag).trim()).filter(Boolean) : [],
    })
  }
  result.sort((left, right) => right.confidence - left.confidence)
  return result.slice(0, Math.max(1, maxItems))
}

/** 调用模型并以文本形式返回结果。 */
export async function streamText(llm, { provider, model, system, input, maxTokens = 3000, signal }) {
  let text = ''
  let finish = null
  const stream = llm.stream({
    provider,
    model,
    system,
    messages: [{ role: 'user', content: [{ type: 'text', text: input }] }],
    maxTokens,
    signal,
  })
  for await (const chunk of stream) {
    if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
    else if (chunk?.type === 'finish') finish = chunk.reason
  }
  if (finish && typeof finish === 'object' && 'kind' in finish && finish.kind !== 'stop' && finish.kind !== 'tool-calls') {
    throw new Error(`模型调用未正常结束：${finish.kind}`)
  }
  return text
}

/**
 * 对一批轮次（通常为同一会话空闲窗口内累积的轮次）执行提取。
 * @param {{
 *   llm: object, provider: string, model: string,
 *   events: readonly object[], turns: number | readonly number[],
 *   existing?: readonly object[], skipMinUserChars?: number,
 *   maxChars?: number, maxItems?: number, signal?: AbortSignal,
 * }} options
 * @returns {Promise<{ skipped: boolean, reason: string | null, memories: object[], messageId: string | null }>}
 */
export async function captureTurn({
  llm,
  provider,
  model,
  events,
  turns,
  existing,
  skipMinUserChars,
  maxChars,
  maxItems,
  signal,
}) {
  const { userText, assistantText, messageId } = collectTurnTexts(events, turns)
  const skipReason = shouldSkipCapture({ userText, assistantText }, { minUserChars: skipMinUserChars })
  if (skipReason) return { skipped: true, reason: skipReason, memories: [], messageId }
  const existingText = renderExistingMemories(existing)
  const input = buildCaptureInput({ userText, assistantText, existingText }, { maxChars })
  const text = await streamText(llm, { provider, model, system: CAPTURE_SYSTEM, input, signal })
  return { skipped: false, reason: null, memories: parseCaptureResponse(text, { maxItems }), messageId }
}
