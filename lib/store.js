/**
 * 记忆存储：进程内持有全部条目，持久化为单个 JSON 文件（原子写、串行化）。
 *
 * 参照 LLM Wiki 的思路：每条记忆是一个可增量维护的"页"，有唯一 id、类别、正文、
 * 元数据（创建/修改时间、访问次数、用户反馈），支持登记、修改、召回、过期与恢复。
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import { KINDS, TONES, isExpirable, resolveParams, scoreEntry } from './score.js'

const FILE_VERSION = 1
const DUPLICATE_THRESHOLD = 0.75
/** 标题通道：标题高度相似 + 正文（不含边界）也相似时视为同一主题。 */
const TITLE_DUPLICATE_THRESHOLD = 0.6
const TITLE_BODY_THRESHOLD = 0.5
/** 最佳实践的边界差异仍视为不同实践（同一动作在不同环境是两条）。 */
const BOUNDARY_SAME_THRESHOLD = 0.75

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function textArray(value) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  for (const item of value) {
    const tag = text(item).toLowerCase()
    if (tag !== '') seen.add(tag)
  }
  return [...seen]
}

function asNumber(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/** 把输入归一化为一条完整的记忆记录（不包含 id 与时间戳）。 */
export function normalizeRecord(input = {}, existing = null) {
  const kind = KINDS.includes(input?.kind) ? input.kind : existing?.kind
  if (!kind) throw new Error('记忆类别无效')
  const tone = kind === 'experience' && TONES.includes(input?.tone) ? input.tone : existing?.tone ?? null
  // 未提供的字段沿用原值（修改语义）；显式传入空串则视为清空。
  const pickText = (key) => (input?.[key] !== undefined ? text(input[key]) : text(existing?.[key]))
  return {
    kind,
    tone: kind === 'experience' ? tone ?? 'good' : null,
    title: text(input?.title) || text(existing?.title),
    content: pickText('content'),
    boundary: pickText('boundary'),
    // 情境/结果/落差只对"经验"有意义，其它类别一律清空，避免隐藏字段参与去重与召回匹配。
    situation: kind === 'experience' ? pickText('situation') : '',
    outcome: kind === 'experience' ? pickText('outcome') : '',
    gap: kind === 'experience' ? pickText('gap') : '',
    tags: input?.tags !== undefined ? textArray(input.tags) : textArray(existing?.tags),
  }
}

/** 按类别校验"经验记落差、实践带边界"等质量要求；返回错误文案或 null。 */
export function validateRecord(record) {
  if (record.title === '') return '标题不能为空'
  if (record.kind === 'experience') {
    if (record.gap === '') return '经验需要记录“落差”（预期与实际的差距）'
  } else if (record.kind === 'best') {
    if (record.boundary === '') return '最佳实践需要标明适用边界'
  }
  if (record.kind !== 'experience' && record.content === '') return '内容不能为空'
  return null
}

/** 字符 bigram 集合（对中文与英文都有效）。 */
function bigrams(value) {
  const compact = text(value).toLowerCase().replace(/\s+/g, '')
  const set = new Set()
  for (let index = 0; index < compact.length - 1; index += 1) set.add(compact.slice(index, index + 2))
  if (set.size === 0 && compact !== '') set.add(compact)
  return set
}

/** 两个文本的 bigram Jaccard 相似度，0–1。 */
export function similarity(left, right) {
  const a = bigrams(left)
  const b = bigrams(right)
  if (a.size === 0 || b.size === 0) return 0
  let intersection = 0
  for (const item of a) if (b.has(item)) intersection += 1
  return intersection / (a.size + b.size - intersection)
}

/** 面向接口与工具的只读视图（附带分数与分项）。 */
export function toView(entry, score) {
  return {
    id: entry.id,
    kind: entry.kind,
    tone: entry.tone ?? null,
    title: entry.title,
    content: entry.content,
    boundary: entry.boundary ?? '',
    situation: entry.situation ?? '',
    outcome: entry.outcome ?? '',
    gap: entry.gap ?? '',
    tags: [...(entry.tags ?? [])],
    source: entry.source ?? 'manual',
    sessionId: entry.sessionId ?? null,
    messageId: entry.messageId ?? null,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    lastAccessedAt: entry.lastAccessedAt ?? null,
    accessCount: entry.accessCount ?? 0,
    feedbackUp: entry.feedbackUp ?? 0,
    feedbackDown: entry.feedbackDown ?? 0,
    pinned: Boolean(entry.pinned),
    expiredAt: entry.expiredAt ?? null,
    pendingUntil: entry.pendingUntil ?? null,
    score: score.score,
    scoreParts: {
      retention: score.retention,
      recency: score.recency,
      utility: score.utility,
      feedback: score.feedback,
      kindWeight: score.kindWeight,
    },
  }
}

/** 关键词匹配：多个词以空白分隔，全部命中才算匹配（不区分大小写）。 */
export function matchesQuery(entry, query) {
  const terms = text(query).toLowerCase().split(/\s+/).filter(Boolean)
  if (terms.length === 0) return true
  const haystack = [
    entry.title,
    entry.content,
    entry.boundary,
    entry.situation,
    entry.outcome,
    entry.gap,
    ...(entry.tags ?? []),
  ]
    .join('\n')
    .toLowerCase()
  return terms.every((term) => haystack.includes(term))
}

export class MemoryStore {
  /**
   * @param {{ file: string, params?: ReturnType<typeof resolveParams>, now?: () => number, logger?: Pick<Console, 'error' | 'warn' | 'info'> }} options
   */
  constructor({ file, params, now = () => Date.now(), logger = console }) {
    this.file = file
    this.params = params ?? resolveParams()
    this.now = now
    this.logger = logger
    this.entries = []
    this.loaded = false
    /** 变更序号：每次写入递增，供面板轮询判断是否需要刷新。 */
    this.revision = 0
    this.pending = Promise.resolve()
  }

  async load() {
    try {
      const raw = await readFile(this.file, 'utf8')
      const parsed = JSON.parse(raw)
      const list = Array.isArray(parsed?.entries) ? parsed.entries : []
      const invalid = list.filter(
        (item) => !(item && typeof item === 'object' && typeof item.id === 'string' && KINDS.includes(item.kind)),
      )
      // 有非法条目时先留一份备份，避免下一次写入把它们不可逆地覆盖掉。
      if (invalid.length > 0) {
        await mkdir(dirname(this.file), { recursive: true })
        await writeFile(`${this.file}.bak`, raw, 'utf8').catch(() => {})
        this.logger.warn(`[memory] 记忆库中有 ${invalid.length} 条无法识别的记录，已备份到 ${this.file}.bak`)
      }
      this.entries = list
        .filter((item) => item && typeof item === 'object' && typeof item.id === 'string' && KINDS.includes(item.kind))
        .map((item) => ({
          ...item,
          tone: item.kind === 'experience' ? (TONES.includes(item.tone) ? item.tone : 'good') : null,
          tags: textArray(item.tags),
          accessCount: asNumber(item.accessCount, 0),
          feedbackUp: asNumber(item.feedbackUp, 0),
          feedbackDown: asNumber(item.feedbackDown, 0),
          pinned: Boolean(item.pinned),
          expiredAt: asNumber(item.expiredAt, null) ?? null,
          pendingUntil: asNumber(item.pendingUntil, null) ?? null,
          boundary: text(item.boundary),
          situation: text(item.situation),
          outcome: text(item.outcome),
          gap: text(item.gap),
        }))
    } catch (error) {
      if (error?.code !== 'ENOENT') this.logger.error('[memory] 读取记忆库失败：', error?.message ?? error)
      this.entries = []
    }
    this.loaded = true
    return this
  }

  /** 串行持久化：所有写入排队执行，原子替换文件。 */
  persist() {
    this.revision += 1
    const write = async () => {
      await mkdir(dirname(this.file), { recursive: true })
      const payload = JSON.stringify({ version: FILE_VERSION, updatedAt: this.now(), entries: this.entries }, null, 2)
      const temp = `${this.file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
      await writeFile(temp, payload, 'utf8')
      await rename(temp, this.file)
    }
    // 失败在链内消化，保证下一次写入仍能进入队列（否则一次失败会让后续写入全部被跳过）。
    this.pending = this.pending.then(write).catch((error) => {
      this.logger.error('[memory] 写入记忆库失败：', error?.message ?? error)
      return undefined
    })
    return this.pending
  }

  get(id) {
    return this.entries.find((entry) => entry.id === id) ?? null
  }

  /** 计算一条记忆的分数（含分项）。 */
  scoreOf(entry) {
    return scoreEntry(entry, this.params, this.now())
  }

  /**
   * 查询：置顶优先，其余按记忆分倒序。
   * @param {{ includeExpired?: boolean, kind?: string, tone?: string, q?: string, tags?: string[] }} options
   */
  query({ includeExpired = false, kind, tone, q, tags } = {}) {
    const now = this.now()
    const wantedTags = textArray(tags)
    const rows = []
    for (const entry of this.entries) {
      if (!includeExpired && entry.expiredAt) continue
      if (kind && KINDS.includes(kind) && entry.kind !== kind) continue
      if (tone && TONES.includes(tone) && entry.tone !== tone) continue
      if (wantedTags.length > 0 && !wantedTags.every((tag) => entry.tags.includes(tag))) continue
      if (!matchesQuery(entry, q)) continue
      rows.push({ entry, score: scoreEntry(entry, this.params, now) })
    }
    rows.sort((a, b) => {
      if (Boolean(a.entry.pinned) !== Boolean(b.entry.pinned)) return a.entry.pinned ? -1 : 1
      if (b.score.score !== a.score.score) return b.score.score - a.score.score
      return b.entry.updatedAt - a.entry.updatedAt
    })
    return rows
  }

  /** 只看已过期的条目。 */
  expiredOnly(options = {}) {
    const now = this.now()
    return this.entries
      .filter((entry) => entry.expiredAt && (!options.kind || entry.kind === options.kind) && matchesQuery(entry, options.q))
      .map((entry) => ({ entry, score: scoreEntry(entry, this.params, now) }))
      .sort((a, b) => (b.entry.expiredAt ?? 0) - (a.entry.expiredAt ?? 0))
  }

  /** 列表视图。 */
  list(options = {}) {
    return this.query(options).map(({ entry, score }) => toView(entry, score))
  }

  /** 召回：按记忆分倒序取 top N；touch 为真时累加访问次数。 */
  recall({ q, kind, tone, tags, limit, touch = true } = {}) {
    const count = Math.max(1, Math.floor(asNumber(limit, this.params.recallLimit)))
    const rows = this.query({ q, kind, tone, tags }).slice(0, count)
    if (touch && rows.length > 0) {
      const now = this.now()
      for (const { entry } of rows) {
        entry.accessCount = (entry.accessCount ?? 0) + 1
        entry.lastAccessedAt = now
        // 召回命中即转正观察期。
        if (entry.pendingUntil) entry.pendingUntil = null
      }
      void this.persist()
    }
    return rows.map(({ entry, score }) => toView(entry, score))
  }

  /**
   * 查找与输入高度相似的未过期记忆（用于去重）。
   * 两个通道（取最高分）：
   * - 正文通道：标题+正文+落差+边界的 bigram 相似度 ≥0.75；
   * - 标题通道：标题相似 ≥0.6 且正文（不含边界）相似 ≥0.5。
   * 只在同一类别内去重：类别是"页骨架"（决定保留权重、半衰期、注入分组与校验规则），
   * 跨类合并会把一条价值观悄悄降级成原则；类别不同往往正是判断分歧的信号，应留给人工裁定。
   * 最佳实践在正文通道若边界明显不同则不算重复，保留"边界不同的最佳实践是两条"的设计。
   * @returns {{ entry: object, value: number } | null}
   */
  findDuplicate(input, excludeId = null) {
    const probeTitle = text(input?.title)
    const probe = `${probeTitle}\n${text(input?.content)}\n${text(input?.gap)}\n${text(input?.boundary)}`
    let best = null
    for (const entry of this.entries) {
      if (entry.expiredAt || entry.id === excludeId) continue
      if (entry.kind !== input?.kind) continue
      const candidate = `${entry.title}\n${entry.content}\n${entry.gap ?? ''}\n${entry.boundary ?? ''}`
      const value = similarity(probe, candidate)
      const inputBoundary = text(input?.boundary)
      const entryBoundary = text(entry.boundary)
      // 边界是最佳实践的"页骨架"：两边都有边界且明显不同，即使正文高度相似也不是同一页。
      const boundaryConflicts =
        input?.kind === 'best' &&
        inputBoundary !== '' &&
        entryBoundary !== '' &&
        similarity(inputBoundary, entryBoundary) < BOUNDARY_SAME_THRESHOLD
      let score = value >= DUPLICATE_THRESHOLD && !boundaryConflicts ? value : 0
      if (score === 0 && !boundaryConflicts) {
        const titleValue = similarity(probeTitle, text(entry.title))
        if (titleValue >= TITLE_DUPLICATE_THRESHOLD) {
          const bodyValue = similarity(
            `${text(input?.content)}\n${text(input?.gap)}`,
            `${text(entry.content)}\n${text(entry.gap ?? '')}`,
          )
          if (bodyValue >= TITLE_BODY_THRESHOLD) score = Math.max(titleValue, bodyValue)
        }
      }
      if (score > 0 && (!best || score > best.value)) best = { entry, value: score }
    }
    return best
  }

  /** auto 来源新记忆的观察期截止时间（不启用或非 auto 时为 null）。 */
  probationUntil(source) {
    const days = this.params.captureProbationDays
    if (source !== 'auto' || !(days > 0)) return null
    return this.now() + days * 86_400_000
  }

  /**
   * 命中重复时不丢弃新内容，而是强化已有"记忆页"：刷新时间（重置衰减）、
   * 合并标签与空缺字段、正文取更长版本、累计一次访问（视为再次确认）并立即转正观察期。
   */
  reinforce(entry, record) {
    const now = this.now()
    entry.updatedAt = now
    entry.accessCount = (entry.accessCount ?? 0) + 1
    entry.pendingUntil = null
    entry.tags = [...new Set([...(entry.tags ?? []), ...(record?.tags ?? [])])]
    for (const key of ['boundary', 'situation', 'outcome', 'gap']) {
      if (text(entry[key]) === '' && text(record?.[key]) !== '') entry[key] = record[key]
    }
    if (text(record?.content).length > text(entry.content).length) entry.content = record.content
    return entry
  }

  /**
   * 增量更新一条已有记忆（提取器 targetId 语义）：未提供的字段沿用原值，标签取并集，转正观察期。
   * @returns {Promise<object>} 更新后的条目
   */
  async mergeInto(id, patch) {
    const entry = this.get(id)
    if (!entry) throw new Error('记忆不存在')
    const merged = normalizeRecord(patch ?? {}, entry)
    merged.tags = [...new Set([...(entry.tags ?? []), ...(merged.tags ?? [])])]
    const error = validateRecord(merged)
    if (error) throw new Error(error)
    Object.assign(entry, merged, { updatedAt: this.now(), pendingUntil: null })
    await this.persist()
    return entry
  }

  /**
   * 登记一条记忆。
   * @returns {{ entry: object, duplicate: object | null }}
   */
  async add(input) {
    const now = this.now()
    const record = normalizeRecord(input)
    const error = validateRecord(record)
    if (error) throw new Error(error)
    const duplicate = this.findDuplicate(record)
    if (duplicate) {
      const reinforced = this.reinforce(duplicate.entry, record)
      await this.persist()
      return { entry: reinforced, duplicate: duplicate.entry, reinforced: true }
    }
    const entry = {
      id: `mem-${randomUUID()}`,
      ...record,
      source: ['auto', 'manual', 'agent'].includes(input?.source) ? input.source : 'manual',
      sessionId: text(input?.sessionId) || null,
      messageId: text(input?.messageId) || null,
      createdAt: now,
      updatedAt: now,
      lastAccessedAt: null,
      accessCount: 0,
      feedbackUp: 0,
      feedbackDown: 0,
      pinned: false,
      expiredAt: null,
      pendingUntil: this.probationUntil(input?.source),
    }
    this.entries.push(entry)
    await this.persist()
    if (this.params.autoExpire) await this.runExpire()
    return { entry, duplicate: null }
  }

  /** 修改一条记忆：刷新 updatedAt（影响时间衰减）；人工显式修改视为确认，转正观察期。 */
  async update(id, patch) {
    const entry = this.get(id)
    if (!entry) throw new Error('记忆不存在')
    const record = normalizeRecord(patch, entry)
    const error = validateRecord(record)
    if (error) throw new Error(error)
    Object.assign(entry, record, { updatedAt: this.now(), pendingUntil: null })
    if (patch?.pinned !== undefined) entry.pinned = Boolean(patch.pinned)
    if (entry.expiredAt && patch?.restore === true) entry.expiredAt = null
    await this.persist()
    return entry
  }

  async remove(id) {
    const index = this.entries.findIndex((entry) => entry.id === id)
    if (index < 0) return false
    this.entries.splice(index, 1)
    await this.persist()
    return true
  }

  async setPinned(id, pinned) {
    const entry = this.get(id)
    if (!entry) throw new Error('记忆不存在')
    entry.pinned = Boolean(pinned)
    if (entry.pinned) entry.expiredAt = null
    await this.persist()
    return entry
  }

  /** 执行过期：低分、非置顶、超过最小年龄的记忆标记 expiredAt，退出召回与注入。 */
  async runExpire() {
    const now = this.now()
    const expired = []
    for (const entry of this.entries) {
      const score = scoreEntry(entry, this.params, now)
      if (isExpirable(entry, score.retention, this.params, now)) {
        entry.expiredAt = now
        expired.push(toView(entry, score))
      }
    }
    if (expired.length > 0) await this.persist()
    return expired
  }

  /** 当前满足过期条件但尚未过期的条数（供面板显示"可清理"数量）。 */
  expirableCount() {
    const now = this.now()
    let count = 0
    for (const entry of this.entries) {
      if (isExpirable(entry, scoreEntry(entry, this.params, now).retention, this.params, now)) count += 1
    }
    return count
  }

  /** 恢复一条已过期的记忆。 */
  async restore(id) {
    const entry = this.get(id)
    if (!entry) throw new Error('记忆不存在')
    entry.expiredAt = null
    entry.updatedAt = this.now()
    await this.persist()
    return entry
  }

  /** 恢复全部已过期的记忆。 */
  async restoreAll() {
    const now = this.now()
    let count = 0
    for (const entry of this.entries) {
      if (entry.expiredAt) {
        entry.expiredAt = null
        entry.updatedAt = now
        count += 1
      }
    }
    if (count > 0) await this.persist()
    return count
  }

  /**
   * 用户反馈归因：对产生该记忆的回答点赞/点踩（rating 为 null 表示撤销）。
   * 反馈采用"替换"语义，与消息反馈的 put/delete 一致。
   */
  async applyFeedback({ sessionId, messageId, rating }) {
    const session = text(sessionId)
    const message = text(messageId)
    if (session === '' || message === '') return []
    const touched = []
    for (const entry of this.entries) {
      if (entry.sessionId !== session || entry.messageId !== message) continue
      entry.feedbackUp = rating === 'positive' ? 1 : 0
      entry.feedbackDown = rating === 'negative' ? 1 : 0
      // 用户给出正反馈即视为人工确认，转正观察期。
      if (rating === 'positive' && entry.pendingUntil) entry.pendingUntil = null
      touched.push(toView(entry, this.scoreOf(entry)))
    }
    if (touched.length > 0) await this.persist()
    return touched
  }

  /** 统计信息。 */
  stats() {
    const byKind = Object.fromEntries(KINDS.map((kind) => [kind, 0]))
    let active = 0
    let expired = 0
    let pinned = 0
    for (const entry of this.entries) {
      if (entry.expiredAt) {
        expired += 1
        continue
      }
      active += 1
      if (entry.pinned) pinned += 1
      byKind[entry.kind] = (byKind[entry.kind] ?? 0) + 1
    }
    return { total: this.entries.length, active, expired, pinned, byKind, revision: this.revision }
  }
}
