/**
 * 记忆评分（纯函数，无副作用）。
 *
 * 最终记忆分 = 类别保留权重 × 保留度，取值 [0, 1]。
 *
 * - 类别保留权重（kindWeights）：按"长期保留"的启发式层级取值——
 *   价值观（立身）35–40%、原则 30–35%、最佳实践 20%、经验 5–10%，
 *   默认取各区间中值，使用时归一化为和为 1。
 * - 保留度（retention）由三部分构成：
 *   1) 修改时间衰减 recency：按 updatedAt 计算年龄，半衰期 = halfLifeDays × 类别倍率
 *      （价值观/原则衰减慢、经验衰减快，体现"经验应尽快压缩进上面三层"）；
 *   2) 访问次数 utility：accessCount 越高越接近 1；
 *   3) 用户反馈 feedback：对产生该记忆的回答点赞/点踩，(赞+1)/(赞+踩+2)，
 *      无反馈时为中性 0.5。
 *   retention = (1 - weightFeedback) × (weightTime × recency + weightAccess × utility)
 *             + weightFeedback × feedback
 */

/** 四类记忆。 */
export const KINDS = ['value', 'principle', 'best', 'experience']

/** 经验的两种倾向：好的（good case）/ 不好的（避坑指南，bad case）。 */
export const TONES = ['good', 'bad']

/** 各类别默认长期保留权重（区间中值；求和后归一化）。 */
export const DEFAULT_KIND_WEIGHTS = Object.freeze({
  value: 0.375,
  principle: 0.325,
  best: 0.2,
  experience: 0.075,
})

/** 各类别默认半衰期倍率：数值越大衰减越慢。 */
export const DEFAULT_KIND_HALF_LIFE = Object.freeze({
  value: 6,
  principle: 6,
  best: 3,
  experience: 1,
})

/** 默认评分与运行参数。 */
export const DEFAULT_PARAMS = Object.freeze({
  /** 基础半衰期（天），实际半衰期 = halfLifeDays × kindHalfLife[kind]。 */
  halfLifeDays: 30,
  /** 访问次数的饱和尺度：accessCount 达到该值时 utility ≈ 63%。 */
  accessScale: 5,
  /** 时间在保留度基础项中的占比（与 weightAccess 归一化）。 */
  weightTime: 0.6,
  /** 访问在保留度基础项中的占比。 */
  weightAccess: 0.4,
  /** 用户反馈在保留度中的占比（0–0.9）。 */
  weightFeedback: 0.25,
  kindWeights: DEFAULT_KIND_WEIGHTS,
  kindHalfLife: DEFAULT_KIND_HALF_LIFE,
  /** 召回条数上限（按记忆分倒序取 top N）。 */
  recallLimit: 50,
  /** 对话开始时注入的记忆条数上限。 */
  injectLimit: 20,
  /** 注入总字符预算。 */
  injectBudget: 6000,
  /** 单条注入内容的最大字符数。 */
  injectMaxChars: 400,
  /**
   * 保留度低于该值且满足最小年龄的记忆会被过期。
   * 作用于"保留度"而非最终分，避免低权重的类别（经验）整体被误清理。
   */
  expireThreshold: 0.15,
  /** 过期前至少存活的天数，避免新记忆刚登记就被过期。 */
  expireMinAgeDays: 7,
  /** 会话中自动识别并记录。 */
  autoCapture: true,
  /** 写入后自动执行过期。 */
  autoExpire: true,
  /** 自动识别时送入模型的单侧文本上限。 */
  captureMaxChars: 8000,
  /**
   * 自动识别的空闲窗（毫秒）：同一会话的多轮结束先合并等待，空闲该时长后才提取一次。
   * 0 表示每轮结束立即提取（旧行为，不推荐）。
   */
  captureIdleMs: 300_000,
  /** 预筛：用户亲自输入低于该长度且不含显式记忆指令的轮次直接跳过提取。 */
  captureMinUserChars: 12,
  /** 单次提取最多入库条数（模型输出按置信度排序后截断）。 */
  captureMaxPerTurn: 2,
  /** 提取置信度门槛：模型给出的 confidence 低于该值的新记忆直接丢弃。 */
  captureMinConfidence: 0.7,
  /** 送入提取提示词的"现有记忆清单"条数上限（按记忆分倒序），0 表示不传入。 */
  captureExistingLimit: 80,
  /** auto 来源记忆的过期最小存活天数（比手动登记更短，让未命中的自动记忆更快退场）。 */
  autoExpireMinAgeDays: 3,
  /**
   * auto 新记忆的观察期天数：观察期内不参与注入，被召回命中、点赞或人工确认后立即转正；
   * 观察期结束时仍零访问、零反馈则直接过期。0 表示关闭观察期。
   */
  captureProbationDays: 3,
})

/** 允许显式配置为 0 的整数参数（0 = 关闭对应机制）。 */
const ZERO_ALLOWED_KEYS = new Set([
  'captureMinUserChars',
  'captureExistingLimit',
  'autoExpireMinAgeDays',
  'captureProbationDays',
  'captureIdleMs',
])

function num(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallback
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

/**
 * 把各类别权重归一化为和为 1。
 * 显式 0 表示"该类不参与长期保留"，会被保留；负数、非数字等非法值回退默认；全部为 0 时整体回退默认。
 */
export function normalizeKindWeights(raw = {}) {
  const out = {}
  let sum = 0
  for (const kind of KINDS) {
    const value = raw?.[kind]
    const weight = typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : DEFAULT_KIND_WEIGHTS[kind]
    out[kind] = weight
    sum += weight
  }
  if (sum <= 0) {
    for (const kind of KINDS) out[kind] = DEFAULT_KIND_WEIGHTS[kind]
    sum = KINDS.reduce((acc, kind) => acc + DEFAULT_KIND_WEIGHTS[kind], 0)
  }
  // 超大数值相加溢出为 Infinity 时同样回退默认，避免全部权重归零。
  if (!Number.isFinite(sum) || sum <= 0) {
    for (const kind of KINDS) out[kind] = DEFAULT_KIND_WEIGHTS[kind]
    sum = KINDS.reduce((acc, kind) => acc + DEFAULT_KIND_WEIGHTS[kind], 0)
  }
  for (const kind of KINDS) out[kind] = out[kind] / sum
  return out
}

/** 合并用户配置与默认值，并归一化各类权重。 */
export function resolveParams(overrides = {}) {
  const source = overrides && typeof overrides === 'object' ? overrides : {}
  const params = { ...DEFAULT_PARAMS }
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && value !== null && key in DEFAULT_PARAMS) params[key] = value
  }
  params.kindWeights = normalizeKindWeights({
    ...DEFAULT_KIND_WEIGHTS,
    ...(source.kindWeights && typeof source.kindWeights === 'object' ? source.kindWeights : {}),
  })
  params.kindHalfLife = {
    ...DEFAULT_KIND_HALF_LIFE,
    ...(source.kindHalfLife && typeof source.kindHalfLife === 'object' ? source.kindHalfLife : {}),
  }
  for (const kind of KINDS) {
    params.kindHalfLife[kind] = Math.max(0.01, num(params.kindHalfLife[kind], DEFAULT_KIND_HALF_LIFE[kind]))
  }
  params.halfLifeDays = Math.max(0.1, num(params.halfLifeDays, DEFAULT_PARAMS.halfLifeDays))
  params.accessScale = Math.max(0.1, num(params.accessScale, DEFAULT_PARAMS.accessScale))
  const time = Math.max(0, num(params.weightTime, DEFAULT_PARAMS.weightTime))
  const access = Math.max(0, num(params.weightAccess, DEFAULT_PARAMS.weightAccess))
  const base = time + access > 0 ? time + access : 1
  params.weightTime = time / base
  params.weightAccess = access / base
  params.weightFeedback = clamp(num(params.weightFeedback, DEFAULT_PARAMS.weightFeedback), 0, 0.9)
  for (const key of [
    'recallLimit',
    'injectLimit',
    'injectBudget',
    'injectMaxChars',
    'expireMinAgeDays',
    'captureMaxChars',
    'captureMinUserChars',
    'captureMaxPerTurn',
    'captureExistingLimit',
    'autoExpireMinAgeDays',
    'captureProbationDays',
    'captureIdleMs',
  ]) {
    // 允许取 0 的参数（0 = 关闭对应机制）保留显式 0；其余走 Math.max(1, floor) 清洗。
    const raw = source[key]
    const zeroAllowed = ZERO_ALLOWED_KEYS.has(key)
    params[key] =
      zeroAllowed && typeof raw === 'number' && Number.isFinite(raw) && raw <= 0
        ? 0
        : Math.max(1, Math.floor(num(raw, DEFAULT_PARAMS[key])))
  }
  params.expireThreshold = clamp(num(params.expireThreshold, DEFAULT_PARAMS.expireThreshold), 0, 1)
  params.captureMinConfidence = clamp(num(params.captureMinConfidence, DEFAULT_PARAMS.captureMinConfidence), 0, 1)
  params.autoCapture = params.autoCapture !== false
  params.autoExpire = params.autoExpire !== false
  return params
}

/** 修改时间衰减：按 updatedAt 计算年龄，半衰期随类别倍率变化。 */
export function recencyOf(entry, params, now = Date.now()) {
  const updatedAt = num(entry?.updatedAt, num(entry?.createdAt, now))
  const ageDays = Math.max(0, (now - updatedAt) / 86_400_000)
  const factor = Math.max(0.01, num(params.kindHalfLife?.[entry?.kind], 1))
  const halfLife = Math.max(0.1, num(params.halfLifeDays, 30)) * factor
  return Math.exp((-Math.LN2 * ageDays) / halfLife)
}

/** 访问次数加成：1 - e^(-accessCount / accessScale)。 */
export function utilityOf(entry, params) {
  const count = Math.max(0, num(entry?.accessCount, 0))
  return 1 - Math.exp(-count / Math.max(0.1, num(params.accessScale, 5)))
}

/** 用户反馈净值：(赞 + 1) / (赞 + 踩 + 2)，无反馈时为 0.5。 */
export function feedbackOf(entry) {
  const up = Math.max(0, num(entry?.feedbackUp, 0))
  const down = Math.max(0, num(entry?.feedbackDown, 0))
  return (up + 1) / (up + down + 2)
}

/**
 * 计算一条记忆的分数及各分项。
 * @returns {{ score: number, retention: number, recency: number, utility: number, feedback: number, kindWeight: number }}
 */
export function scoreEntry(entry, params, now = Date.now()) {
  const recency = recencyOf(entry, params, now)
  const utility = utilityOf(entry, params)
  const feedback = feedbackOf(entry)
  const base = params.weightTime * recency + params.weightAccess * utility
  const retention = (1 - params.weightFeedback) * base + params.weightFeedback * feedback
  const kindWeight = params.kindWeights?.[entry?.kind] ?? 0
  return {
    score: clamp(kindWeight * retention, 0, 1),
    retention,
    recency,
    utility,
    feedback,
    kindWeight,
  }
}

/**
 * 判断一条记忆是否满足过期条件（置顶与已过期的除外）。
 * @param {number} retention 该记忆的保留度（scoreEntry().retention），而非最终分
 *
 * 规则：
 * - 观察期（pendingUntil）内一律不清理；到期后仍零访问、零反馈的自动记忆直接退场；
 * - auto 来源的条目使用更短的最小存活天数（autoExpireMinAgeDays），手动登记沿用 expireMinAgeDays。
 */
export function isExpirable(entry, retention, params, now = Date.now()) {
  if (!entry || entry.pinned || entry.expiredAt) return false
  const pendingUntil = num(entry.pendingUntil, null)
  if (pendingUntil !== null) {
    if (now < pendingUntil) return false
    const untouched =
      num(entry.accessCount, 0) === 0 && num(entry.feedbackUp, 0) === 0 && num(entry.feedbackDown, 0) === 0
    if (untouched) return true
    // 已被访问/反馈过的条目继续走常规规则（正常情况下它们此时已被转正）。
  }
  const createdAt = num(entry.createdAt, now)
  const ageDays = Math.max(0, (now - createdAt) / 86_400_000)
  const minAgeDays = entry.source === 'auto' ? params.autoExpireMinAgeDays : params.expireMinAgeDays
  if (ageDays < Math.max(0, num(minAgeDays, params.expireMinAgeDays))) return false
  return retention < params.expireThreshold
}
