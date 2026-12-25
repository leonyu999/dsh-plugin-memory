/**
 * 记忆插件 — Host 半部
 *
 * 能力：
 * - 注入：注册 systemPrompt 段落，每次组装系统提示词时按记忆分倒序注入 top N 条（对话开始即生效）。
 *   段落关闭插值（interpolate:false），记忆正文含 "{{…}}" 也不会被当作变量引用；子代理会话不注入。
 * - 工具：注册 `memory` 工具（remember / recall / update / forget / list），供 agent 主动登记与召回。
 * - 自动识别：监听 session/event，在一轮对话结束（turn/end, completed）后用模型提取四类记忆并入库；
 *   串行队列有上限、同会话只保留最新一轮、插件卸载时中止在途任务；子代理会话不触发。
 * - 反馈归因：监听 feedback/message-put、feedback/message-delete，把用户对回答的点赞/点踩折算进对应记忆的评分；
 *   反馈早于入库到达时，入库后回放该会话已有反馈。
 * - 面板接口：/memory/api 前缀路由（通过 ctx.inject 等待 webServer 就绪），供左侧"记忆"面板管理。
 *
 * 存储：<dataDir>/memories.json（由 bundle patch 以 dshHomePath('memory') 指定）。
 */
import { homedir } from 'node:os'
import { join } from 'node:path'

import { captureTurn } from './lib/capture.js'
import { KIND_WEIGHT_RANGE, renderMemorySection, renderRecallText } from './lib/prompt.js'
import { KINDS, TONES, resolveParams } from './lib/score.js'
import { MemoryStore, normalizeRecord, toView, validateRecord } from './lib/store.js'

export const name = 'memory'

/** 系统提示词与工具注册表是硬依赖；webServer、llm、messageFeedback 为可选服务。 */
export const inject = ['systemPrompt', 'tools']

/** 面板接口前缀。 */
const API_PREFIX = '/memory/api'

/** 系统提示词段落位置：人格（0）之后、策略（500）之前。 */
const SECTION_ORDER = 300

/** 自动识别队列上限：超出时丢弃最旧的待处理轮次。 */
const CAPTURE_QUEUE_LIMIT = 5

/** 单次自动识别的超时。 */
const CAPTURE_TIMEOUT_MS = 120_000

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function finite(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/** 子代理会话（delegationDepth>0 或 origin=subagent）不注入、不自动识别。 */
function isSubagent(session) {
  const header = session?.header
  return Boolean(header) && ((Number(header.delegationDepth) || 0) > 0 || header.origin === 'subagent')
}

/** 读取请求体 JSON（上限 1 MiB，超限返回 413 而不是直接断开连接）。 */
function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let settled = false
    req.on('data', (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > 1024 * 1024) {
        settled = true
        req.resume()
        reject(Object.assign(new Error('请求体超过 1 MiB 限制'), { status: 413 }))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      const body = Buffer.concat(chunks).toString('utf8')
      if (body.trim() === '') return resolve(null)
      try {
        resolve(JSON.parse(body))
      } catch {
        reject(new Error('请求体不是合法 JSON'))
      }
    })
    req.on('error', (error) => {
      if (!settled) reject(error)
    })
  })
}

function writeJson(res, status, payload) {
  if (res.writableEnded) return
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(payload))
}

/** 面向接口与工具的类别元信息（不含本地化文案，面板自行翻译）。 */
function kindsMeta(params) {
  return KINDS.map((kind) => ({
    kind,
    weightRange: KIND_WEIGHT_RANGE[kind],
    weight: params.kindWeights[kind],
    halfLifeDays: params.halfLifeDays * params.kindHalfLife[kind],
  }))
}

/** 面板只读的评分参数。 */
function publicParams(params) {
  return {
    halfLifeDays: params.halfLifeDays,
    accessScale: params.accessScale,
    weightTime: params.weightTime,
    weightAccess: params.weightAccess,
    weightFeedback: params.weightFeedback,
    recallLimit: params.recallLimit,
    injectLimit: params.injectLimit,
    expireThreshold: params.expireThreshold,
    expireMinAgeDays: params.expireMinAgeDays,
    autoCapture: params.autoCapture,
    autoExpire: params.autoExpire,
    captureIdleMs: params.captureIdleMs,
    captureMinUserChars: params.captureMinUserChars,
    captureMaxPerTurn: params.captureMaxPerTurn,
    captureMinConfidence: params.captureMinConfidence,
    captureExistingLimit: params.captureExistingLimit,
    autoExpireMinAgeDays: params.autoExpireMinAgeDays,
    captureProbationDays: params.captureProbationDays,
    tones: TONES.map((tone) => ({ tone })),
  }
}

/** 面板与工具共用的精简视图（模型结果不再回完整 pretty JSON）。 */
function briefView(item) {
  return { id: item.id, kind: item.kind, tone: item.tone, title: item.title, score: item.score }
}

/** 从请求体提取记忆字段（登记与修改共用）；未提供的字段保持 undefined 以沿用原值。 */
function recordFromBody(body) {
  const optional = (key) => (body?.[key] === undefined ? undefined : text(body[key]))
  return {
    kind: optional('kind') || undefined,
    tone: optional('tone') || undefined,
    title: optional('title'),
    content: optional('content'),
    boundary: optional('boundary'),
    situation: optional('situation'),
    outcome: optional('outcome'),
    gap: optional('gap'),
    tags: Array.isArray(body?.tags) ? body.tags : undefined,
  }
}

/**
 * 插件入口。
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Record<string, unknown>} config bundle patch 中的 config
 */
export async function apply(ctx, config = {}) {
  const logger = ctx.logger ?? console
  const params = resolveParams(config)
  const dataDir = text(config.dataDir) || join(homedir(), '.dsh', 'memory')
  const store = new MemoryStore({ file: join(dataDir, 'memories.json'), params, logger })
  await store.load()

  /* ---------- 注入：系统提示词段落 ---------- */
  // 同一 revision、同一小时内的渲染结果缓存，避免分数随时间微变导致系统提示词在会话中途频繁更新。
  const sectionCache = { key: '', value: '' }
  ctx.systemPrompt.section({
    name: 'memory',
    order: SECTION_ORDER,
    // 关闭 {{var}} 插值：记忆正文可能包含模板语法示例。
    interpolate: false,
    text: (context) => {
      try {
        if (isSubagent(context?.session)) return ''
        const now = Date.now()
        // 观察期（pendingUntil）内的自动记忆不参与注入，直到被召回/反馈/人工确认转正。
        // 观察期到点不改变 revision，因此把"下一个到点时间"纳入缓存 key，到期后立即重新渲染。
        const items = store.list().filter((item) => !item.pendingUntil || item.pendingUntil <= now)
        const pending = store.list().map((item) => item.pendingUntil).filter((value) => value && value > now)
        const nextPendingAt = pending.length > 0 ? Math.min(...pending) : 0
        const key = `${store.revision}:${Math.floor(now / 3_600_000)}:${nextPendingAt}`
        if (sectionCache.key !== key) {
          sectionCache.key = key
          sectionCache.value = renderMemorySection(items, params)
        }
        return sectionCache.value
      } catch (error) {
        logger.warn('[memory] 注入段落渲染失败：', String(error?.message ?? error))
        return ''
      }
    },
  })

  /* ---------- 工具：memory ---------- */
  const recordFromArgs = (args, existing) =>
    normalizeRecord(
      {
        kind: args?.kind,
        tone: args?.tone,
        title: args?.title,
        content: args?.content,
        boundary: args?.boundary,
        situation: args?.situation,
        outcome: args?.outcome,
        gap: args?.gap,
        tags: args?.tags,
      },
      existing,
    )

  ctx.tools.register({
    name: 'memory',
    description:
      '长期记忆库：记录并召回四类记忆——价值观（立身）、原则（判断准则）、最佳实践（标准动作，须带边界）、经验（情境/结果/落差，good case 或避坑指南）。' +
      '只记可长期复用的内容，不记工作流程日志。recall 按记忆分倒序返回（类别保留权重 × 修改时间/访问次数/用户反馈），默认 top 50。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['remember', 'recall', 'update', 'forget', 'list'],
          description: 'remember 登记；recall 按关键词召回并累加访问；update 修改；forget 删除；list 按记忆分倒序列出。',
        },
        kind: {
          type: 'string',
          enum: KINDS,
          description: '记忆类别：value 价值观（我要什么、在意谁）；principle 原则（少而稳的判断准则）；best 最佳实践（须带边界）；experience 经验（须记落差）。',
        },
        tone: { type: 'string', enum: TONES, description: '仅 experience：good 验证有效的好的做法；bad 踩坑与避坑指南。' },
        title: { type: 'string', description: '简短标题。' },
        content: { type: 'string', description: '正文。' },
        boundary: { type: 'string', description: '适用边界（环境/版本/前提），best 必填。' },
        situation: { type: 'string', description: 'experience：当时的情境。' },
        outcome: { type: 'string', description: 'experience：实际结果。' },
        gap: { type: 'string', description: 'experience：预期与实际的落差，必填。' },
        tags: { type: 'array', items: { type: 'string' }, description: '标签。' },
        id: { type: 'string', description: 'update / forget 要操作的记忆 id。' },
        q: { type: 'string', description: 'recall / list 的关键词，多个词以空格分隔。' },
        limit: { type: 'integer', description: 'recall / list 返回条数上限，默认 50。' },
        pinned: { type: 'boolean', description: 'update 时是否置顶（置顶的记忆不参与过期）。' },
      },
      required: ['action'],
    },
    output: {
      schema: { type: 'object' },
      render: (args, value) => [
        { type: 'text', text: typeof value === 'string' ? value : typeof value?.text === 'string' ? value.text : JSON.stringify(value ?? null, null, 2) },
      ],
    },
    // 只有只读操作可与会话中的其它工具并发。
    isConcurrencySafe: (args) => args?.action === 'recall' || args?.action === 'list',
    async execute(args, exec) {
      if (exec?.signal?.aborted) return { ok: false, error: '已取消' }
      const action = text(args?.action)
      if (action === 'remember') {
        const record = recordFromArgs(args ?? {})
        const error = validateRecord(record)
        if (error) return { ok: false, error }
        const { entry, duplicate } = await store.add({ ...record, source: 'agent' })
        if (duplicate) {
          return {
            ok: true,
            duplicate: true,
            reinforced: true,
            id: duplicate.id,
            note: '已存在高度相似的记忆，未新建；已合并标签并刷新该记忆页。',
            item: briefView(toView(duplicate, store.scoreOf(duplicate))),
          }
        }
        return { ok: true, duplicate: false, id: entry.id, item: briefView(toView(entry, store.scoreOf(entry))) }
      }
      if (action === 'recall') {
        const limit = finite(args?.limit, params.recallLimit)
        const q = text(args?.q)
        const items = store.recall({ q: q || undefined, kind: text(args?.kind) || undefined, tone: text(args?.tone) || undefined, limit, touch: q !== '' })
        return { ok: true, count: items.length, items: items.map(briefView), text: renderRecallText(items) }
      }
      if (action === 'list') {
        const items = store.list({ q: text(args?.q) || undefined, kind: text(args?.kind) || undefined }).slice(0, finite(args?.limit, params.recallLimit))
        return { ok: true, count: items.length, items: items.map(briefView), text: renderRecallText(items) }
      }
      if (action === 'update') {
        const entry = store.get(text(args?.id))
        if (!entry) return { ok: false, error: '记忆不存在' }
        const record = recordFromArgs(args ?? {}, entry)
        const error = validateRecord(record)
        if (error) return { ok: false, error }
        const updated = await store.update(entry.id, { ...record, pinned: args?.pinned })
        return { ok: true, id: updated.id, item: briefView(toView(updated, store.scoreOf(updated))) }
      }
      if (action === 'forget') {
        const removed = await store.remove(text(args?.id))
        // 返回值必须是无 undefined 的纯 JSON，否则会被工具管线判为无效输出。
        return removed ? { ok: true } : { ok: false, error: '记忆不存在' }
      }
      return { ok: false, error: `未知操作：${action}` }
    },
  })

  /* ---------- 自动识别与反馈归因：监听会话日志事件 ---------- */
  /** 每个会话最近一次模型请求使用的 provider/model，自动识别时复用。 */
  const sessionModels = new Map()
  /** 待处理的空闲窗任务：同一会话的多轮合并为一个任务，空闲到点后移入串行队列。 */
  const pendingTurns = new Map()
  const queue = []
  let draining = false
  const captureStats = { turns: 0, captured: 0, updated: 0, skipped: 0, rejected: 0, failed: 0, dropped: 0, lastError: null }

  function resolveCaptureModel(sessionId) {
    if (text(config.captureProvider) !== '' && text(config.captureModel) !== '') {
      return { provider: text(config.captureProvider), model: text(config.captureModel) }
    }
    const tracked = sessionModels.get(sessionId)
    if (tracked) return tracked
    const selection = ctx.get('agentDefaultModel')?.currentSelection?.()
    if (selection?.provider && selection?.model) return { provider: selection.provider, model: selection.model }
    return null
  }

  /** 入库后回放该会话已有的消息反馈，补上早于入库到达的点赞/点踩。 */
  async function replayFeedback(sessionId) {
    const messageFeedback = ctx.get('messageFeedback')
    if (messageFeedback?.list === undefined) return
    try {
      const result = await messageFeedback.list({ sessionId })
      const items = result?.ok ? result.value?.items : []
      for (const item of items ?? []) {
        await store.applyFeedback({ sessionId, messageId: text(item?.messageId), rating: item?.rating })
      }
    } catch (error) {
      logger.warn('[memory] 回放消息反馈失败：', String(error?.message ?? error))
    }
  }

  async function captureSessionTurn(job, signal) {
    const { session, turns } = job
    if (!params.autoCapture || isSubagent(session)) return
    const llm = ctx.get('llm')
    if (llm === undefined) {
      logger.warn('[memory] 自动识别缺少 llm 服务，已跳过')
      return
    }
    const route = resolveCaptureModel(session.id)
    if (route === null) {
      logger.warn('[memory] 自动识别缺少可用模型，已跳过')
      return
    }
    try {
      // 现有记忆清单：让模型对同主题做增量更新（targetId），而不是新建重复条目。
      const existing = params.captureExistingLimit > 0 ? store.list().slice(0, params.captureExistingLimit) : []
      const { skipped, reason, memories: found, messageId } = await captureTurn({
        llm,
        provider: route.provider,
        model: route.model,
        events: await session.readEvents(),
        turns,
        existing,
        skipMinUserChars: params.captureMinUserChars,
        maxChars: params.captureMaxChars,
        maxItems: params.captureMaxPerTurn,
        signal,
      })
      if (skipped) {
        captureStats.skipped += 1
        if (reason) logger.info(`[memory] 本批轮次无需提取（${reason}）`)
        return
      }
      captureStats.turns += 1
      let added = false
      let touched = false
      for (const raw of found) {
        // 置信度门槛：模型不确定的内容直接丢弃（宁缺毋滥）。
        if (Number.isFinite(raw.confidence) && raw.confidence < params.captureMinConfidence) {
          captureStats.rejected += 1
          continue
        }
        const record = normalizeRecord(raw)
        if (validateRecord(record) !== null) continue
        // targetId 指向有效未过期记忆 → 增量更新已有"页"。
        const target = typeof raw.targetId === 'string' && raw.targetId !== '' ? store.get(raw.targetId) : null
        if (target && !target.expiredAt) {
          await store.mergeInto(target.id, record)
          captureStats.updated += 1
          touched = true
          continue
        }
        const { duplicate } = await store.add({ ...record, source: 'auto', sessionId: session.id, messageId })
        if (!duplicate) {
          captureStats.captured += 1
          added = true
        } else {
          // 命中相似记忆：未新建，已强化已有页（合并标签、刷新时间）。
          captureStats.updated += 1
          touched = true
        }
      }
      if (added || touched) await replayFeedback(session.id)
    } catch (error) {
      if (signal?.aborted) return
      captureStats.failed += 1
      captureStats.lastError = String(error?.message ?? error)
      logger.warn('[memory] 自动识别失败：', captureStats.lastError)
    }
  }

  // 在途任务的 AbortController：单任务超时各自中止，插件卸载时全部中止。
  const controllers = new Set()
  function controllerAbort() {
    for (const controller of controllers) controller.abort()
  }

  async function drain() {
    if (draining) return
    draining = true
    try {
      while (queue.length > 0) {
        const job = queue.shift()
        const controller = new AbortController()
        controllers.add(controller)
        const timer = setTimeout(() => controller.abort(), CAPTURE_TIMEOUT_MS)
        timer.unref?.()
        try {
          await captureSessionTurn(job, controller.signal)
        } finally {
          clearTimeout(timer)
          controllers.delete(controller)
        }
      }
    } finally {
      draining = false
    }
  }

  /** 空闲计时到点：把该会话的待提取任务移入串行队列。 */
  function scheduleDrain(key) {
    const timer = setTimeout(() => {
      const job = pendingTurns.get(key)
      if (!job) return
      pendingTurns.delete(key)
      queue.push(job)
      void drain().catch((error) => logger.warn('[memory] 自动识别队列异常：', String(error?.message ?? error)))
      // 空闲窗为 0 时 setTimeout(0) 仍会延迟到下一轮事件循环，不会同步递归；无需特殊处理。
    }, params.captureIdleMs)
    timer.unref?.()
    return timer
  }

  function enqueueCapture(session, turn) {
    if (!params.autoCapture || isSubagent(session)) return
    const key = session.id
    const previous = pendingTurns.get(key)
    if (previous) {
      // 同一会话的后续轮次合并进同一个待提取任务，并重置空闲计时。
      if (!previous.turns.includes(turn)) previous.turns.push(turn)
      clearTimeout(previous.timer)
      previous.timer = scheduleDrain(key)
      return
    }
    const job = { key, session, turns: [turn], timer: null }
    job.timer = scheduleDrain(key)
    pendingTurns.set(key, job)
    // 空闲等待中的任务超限时丢弃最旧（连同其计时器）。
    while (pendingTurns.size > CAPTURE_QUEUE_LIMIT) {
      const oldestKey = pendingTurns.keys().next().value
      const oldest = pendingTurns.get(oldestKey)
      clearTimeout(oldest?.timer)
      pendingTurns.delete(oldestKey)
      captureStats.dropped += 1
    }
  }

  // 插件卸载时中止在途的模型调用并清空空闲计时，避免继续写盘。
  ctx.effect(
    () => () => {
      for (const job of pendingTurns.values()) clearTimeout(job.timer)
      queue.length = 0
      pendingTurns.clear()
      controllerAbort()
    },
    'memory: capture queue',
  )

  ctx.on('session/event', (session, event) => {
    if (!session || !event || typeof event.type !== 'string') return
    switch (event.type) {
      case 'request/header': {
        const callConfig = event.data?.header?.config
        if (callConfig?.provider && callConfig?.model) {
          sessionModels.set(session.id, { provider: callConfig.provider, model: callConfig.model })
        }
        return
      }
      case 'turn/end': {
        if (event.data?.reason?.kind !== 'completed') return
        enqueueCapture(session, event.data.turn)
        return
      }
      case 'feedback/message-put': {
        const item = event.data?.item
        void store
          .applyFeedback({ sessionId: text(event.data?.sessionId) || session.id, messageId: text(item?.messageId), rating: item?.rating })
          .catch((error) => logger.warn('[memory] 反馈归因失败：', String(error?.message ?? error)))
        return
      }
      case 'feedback/message-delete': {
        void store
          .applyFeedback({ sessionId: text(event.data?.sessionId) || session.id, messageId: text(event.data?.messageId), rating: null })
          .catch((error) => logger.warn('[memory] 反馈撤销失败：', String(error?.message ?? error)))
        return
      }
      default:
    }
  })

  ctx.on('session/disposed', (session) => {
    const id = session?.id
    sessionModels.delete(id)
    // 会话已释放：取消其空闲窗内尚未提取的任务，避免到点后对已失效会话 readEvents 报错并误计 failed。
    const pending = id !== undefined ? pendingTurns.get(id) : undefined
    if (pending) {
      clearTimeout(pending.timer)
      pendingTurns.delete(id)
    }
  })

  /* ---------- 面板接口（等待 webServer 就绪后注册） ---------- */
  async function handle(req, res) {
    let path = ''
    let method = ''
    let query
    try {
      const url = new URL(req.url ?? '/', 'http://dsh.local')
      path = url.pathname.replace(/\/+$/, '') || API_PREFIX
      method = (req.method ?? 'GET').toUpperCase()
      query = url.searchParams

      if (path === `${API_PREFIX}/state`) {
        if (method !== 'GET') return writeJson(res, 405, { error: '方法不允许' })
        return writeJson(res, 200, {
          stats: { ...store.stats(), expirable: store.expirableCount() },
          params: publicParams(params),
          kinds: kindsMeta(params),
          capture: captureStats,
        })
      }

      if (path === `${API_PREFIX}/memories` && method === 'GET') {
        const view = query.get('view') ?? 'active'
        const options = { kind: query.get('kind') ?? undefined, tone: query.get('tone') ?? undefined, q: query.get('q') ?? undefined }
        const items = view === 'expired' ? store.expiredOnly(options).map(({ entry, score }) => toView(entry, score)) : store.list(options)
        return writeJson(res, 200, { items, stats: { ...store.stats(), expirable: store.expirableCount() } })
      }

      if (path === `${API_PREFIX}/memories` && method === 'POST') {
        const body = await readJson(req)
        const id = text(body?.id)
        if (id !== '') {
          if (!store.get(id)) return writeJson(res, 404, { error: '记忆不存在' })
          const updated = await store.update(id, { ...recordFromBody(body), pinned: body?.pinned })
          return writeJson(res, 200, { ok: true, item: toView(updated, store.scoreOf(updated)) })
        }
        const { entry, duplicate } = await store.add({ ...recordFromBody(body), source: 'manual' })
        return writeJson(res, 200, { ok: true, duplicate: Boolean(duplicate), item: toView(entry, store.scoreOf(entry)) })
      }

      if (path === `${API_PREFIX}/memories/delete` && method === 'POST') {
        const body = await readJson(req)
        const removed = await store.remove(text(body?.id))
        return removed ? writeJson(res, 200, { ok: true }) : writeJson(res, 404, { ok: false, error: '记忆不存在' })
      }

      if (path === `${API_PREFIX}/memories/pin` && method === 'POST') {
        const body = await readJson(req)
        if (!store.get(text(body?.id))) return writeJson(res, 404, { error: '记忆不存在' })
        const entry = await store.setPinned(text(body?.id), body?.pinned === true)
        return writeJson(res, 200, { ok: true, item: toView(entry, store.scoreOf(entry)) })
      }

      if (path === `${API_PREFIX}/memories/expire` && method === 'POST') {
        await readJson(req)
        const expired = await store.runExpire()
        return writeJson(res, 200, { ok: true, count: expired.length, items: expired.map(briefView) })
      }

      if (path === `${API_PREFIX}/memories/restore` && method === 'POST') {
        const body = await readJson(req)
        if (body?.all === true) {
          const count = await store.restoreAll()
          return writeJson(res, 200, { ok: true, count })
        }
        if (!store.get(text(body?.id))) return writeJson(res, 404, { error: '记忆不存在' })
        const entry = await store.restore(text(body?.id))
        return writeJson(res, 200, { ok: true, item: toView(entry, store.scoreOf(entry)) })
      }

      if (path === `${API_PREFIX}/memories/recall` && method === 'POST') {
        const body = await readJson(req)
        const limit = finite(body?.limit, params.recallLimit)
        const q = text(body?.q)
        const items = store.recall({
          q: q || undefined,
          kind: text(body?.kind) || undefined,
          tone: text(body?.tone) || undefined,
          limit,
          touch: body?.touch !== false && q !== '',
        })
        return writeJson(res, 200, { ok: true, count: items.length, items })
      }

      if (path === `${API_PREFIX}/memories` || path.startsWith(`${API_PREFIX}/memories/`)) {
        return writeJson(res, 405, { error: '方法不允许' })
      }
      return writeJson(res, 404, { error: '未知接口' })
    } catch (error) {
      const status = Number(error?.status) || 400
      if (status >= 500) logger.error('[memory] 接口处理失败：', method, path, error?.message ?? error)
      if (!res.writableEnded) writeJson(res, status, { error: String(error?.message ?? error) })
    }
  }

  ctx.inject(['webServer'], (scoped) => {
    scoped.effect(() => {
      const unregister = scoped.webServer.register({ kind: 'prefix', path: API_PREFIX, handler: handle })
      return () => unregister?.()
    }, 'memory: api routes')
  })

  logger.info(`[memory] 已加载 ${store.stats().active} 条记忆（${store.file}）`)
}
