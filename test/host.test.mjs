import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { apply } from '../index.js'

const silent = { error() {}, warn() {}, info() {} }

/** 模拟 Cordis 上下文：捕获段落、工具、监听器与路由；webServer 经 ctx.inject 注入。 */
function mockContext({ llm, messageFeedback }) {
  const state = { sections: [], tools: [], listeners: {}, routes: [] }
  const webServer = {
    register(route) {
      state.routes.push(route)
      return () => {}
    },
  }
  const ctx = {
    logger: silent,
    webServer,
    systemPrompt: {
      section(section) {
        state.sections.push(section)
        return () => {}
      },
    },
    tools: {
      register(tool) {
        state.tools.push(tool)
        return () => {}
      },
    },
    on(name, handler) {
      state.listeners[name] = handler
      return () => {}
    },
    effect(factory) {
      return factory() ?? (() => {})
    },
    inject(deps, callback) {
      assert.deepEqual(deps, ['webServer'])
      return callback(ctx)
    },
    get(name) {
      if (name === 'llm') return llm
      if (name === 'webServer') return webServer
      if (name === 'messageFeedback') return messageFeedback
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'default', model: 'default-model' }) }
      return undefined
    },
  }
  return { ctx, state }
}

function mockLlm(reply) {
  return {
    calls: [],
    async *stream(options) {
      this.calls.push(options)
      yield { type: 'text-delta', text: typeof reply === 'function' ? await reply(options) : reply }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}

function mockSession(events, header = {}) {
  const id = header.id ?? 'session-1'
  return { id, header: { id, delegationDepth: 0, ...header }, readEvents: async () => events }
}

function turnEvents() {
  return [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'request/header', data: { header: { config: { provider: 'p', model: 'm' } } } },
    { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '请记住：我优先保证可维护性' }] } },
    { type: 'user/message', data: { role: 'user', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: '技能正文：这是一段合成上下文，不应被送入提取器' }] } },
    { type: 'assistant/message', data: { turn: 1, step: 1, message: { id: 'msg-1', role: 'assistant', content: [{ type: 'text', text: '好的，已记住。' }] } } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
}

async function withHost(options, run) {
  const dir = await mkdtemp(join(tmpdir(), 'memory-host-'))
  const llm = options.llm ?? mockLlm('{"memories":[]}')
  const { ctx, state } = mockContext({ llm, messageFeedback: options.messageFeedback })
  try {
    // 测试默认关闭空闲窗（立即提取），需要验证 debounce 的测试显式覆盖 captureIdleMs。
    await apply(ctx, { dataDir: dir, autoExpire: false, captureIdleMs: 0, ...options.config })
    await run({ state, llm, dir })
  } finally {
    // 归因/强化等链路存在 fire-and-forget 的异步写盘；rm 对 ENOTEMPTY 做有限重试，避免间歇性清理失败。
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => {})
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function request(handler, method, url, body) {
  return new Promise((resolve, reject) => {
    const req = new EventEmitter()
    req.method = method
    req.url = url
    req.resume = () => {}
    const res = {
      status: 0,
      headers: {},
      writableEnded: false,
      writeHead(status, headers) {
        this.status = status
        this.headers = headers
      },
      end(payload) {
        this.writableEnded = true
        this.body = payload ? JSON.parse(payload) : null
        resolve({ status: this.status, headers: this.headers, body: this.body })
      },
    }
    handler(req, res).catch(reject)
    if (body !== undefined) {
      process.nextTick(() => {
        req.emit('data', Buffer.from(JSON.stringify(body)))
        req.emit('end')
      })
    } else {
      process.nextTick(() => req.emit('end'))
    }
  })
}

test('apply：注册提示词段落、memory 工具、事件监听与接口路由', async () => {
  await withHost({}, async ({ state }) => {
    assert.equal(state.sections.length, 1)
    assert.equal(state.sections[0].name, 'memory')
    // 段落必须关闭 {{var}} 插值，否则含模板语法的记忆会让整轮请求报错。
    assert.equal(state.sections[0].interpolate, false)
    assert.equal(state.tools.length, 1)
    assert.equal(state.tools[0].name, 'memory')
    assert.ok(state.listeners['session/event'])
    assert.ok(state.listeners['session/disposed'])
    assert.equal(state.routes.length, 1)
    assert.equal(state.routes[0].path, '/memory/api')
    const health = await request(state.routes[0].handler, 'GET', '/memory/api/state')
    assert.equal(health.status, 200)
    assert.equal(health.body.stats.active, 0)
    assert.equal(health.body.stats.expirable, 0)
    assert.equal(health.body.kinds.length, 4)
    // 类别元信息只带数值，不带本地化文案（面板自行翻译）。
    assert.deepEqual(Object.keys(health.body.kinds[0]).sort(), ['halfLifeDays', 'kind', 'weight', 'weightRange'])
    assert.equal(health.body.params.autoCapture, true)
  })
})

test('注入段落：无记忆为空串，登记后按分数倒序出现四类；含 {{…}} 原样注入；子代理不注入', async () => {
  await withHost({}, async ({ state }) => {
    const tool = state.tools[0]
    assert.equal(state.sections[0].text({}), '')
    await tool.execute({ action: 'remember', kind: 'experience', tone: 'bad', title: '并发写覆盖', gap: '缺少文件锁', situation: '两个进程同时写', outcome: '内容覆盖' })
    await tool.execute({ action: 'remember', kind: 'value', title: '重视可维护性', content: '宁可多花时间也要可维护' })
    await tool.execute({ action: 'remember', kind: 'best', title: 'Vue 模板语法', content: '用 {{ item.name }} 渲染字段', boundary: 'Vue 2/3' })
    await tool.execute({ action: 'remember', kind: 'principle', title: '先读后改', content: '修改前先阅读' })
    const rendered = state.sections[0].text({})
    assert.ok(rendered.startsWith('## 长期记忆'))
    assert.ok(rendered.indexOf('### 价值观') < rendered.indexOf('### 原则'))
    assert.ok(rendered.indexOf('### 原则') < rendered.indexOf('### 最佳实践'))
    assert.ok(rendered.indexOf('### 最佳实践') < rendered.indexOf('### 经验'))
    assert.ok(rendered.includes('[经验·避坑] 并发写覆盖'))
    assert.ok(rendered.includes('落差：缺少文件锁'))
    assert.ok(rendered.includes('{{ item.name }}'))
    assert.ok(rendered.includes('边界：Vue 2/3'))
    // 子代理会话（无论是深度还是来源标记）都不注入。
    assert.equal(state.sections[0].text({ session: { header: { delegationDepth: 1 } } }), '')
    assert.equal(state.sections[0].text({ session: { header: { origin: 'subagent' } } }), '')
  })
})

test('工具：校验、去重、召回计数、修改、置顶与遗忘；输出为纯 JSON', async () => {
  await withHost({}, async ({ state }) => {
    const tool = state.tools[0]
    const bad = await tool.execute({ action: 'remember', kind: 'best', title: '无边界', content: '直接重启' })
    assert.equal(bad.ok, false)
    assert.match(bad.error, /边界/)
    const exp = await tool.execute({ action: 'remember', kind: 'experience', title: '无落差', content: '只有正文也不行' })
    assert.equal(exp.ok, false)
    assert.match(exp.error, /落差/)

    const first = await tool.execute({ action: 'remember', kind: 'principle', title: '先读后改', content: '修改前先阅读现有文件' })
    assert.equal(first.ok, true)
    assert.equal(first.item.source === undefined, true, '模型结果只回精简字段')
    assert.equal(typeof first.item.score, 'number')
    const dup = await tool.execute({ action: 'remember', kind: 'principle', title: '先读后改', content: '修改前先阅读现有文件！' })
    assert.equal(dup.duplicate, true)
    assert.equal(dup.id, first.id)

    const recalled = await tool.execute({ action: 'recall', q: '阅读', limit: 10 })
    assert.equal(recalled.count, 1)
    assert.equal(recalled.items[0].accessCount, undefined)
    assert.match(recalled.text, /评分/)
    // 无关键词的 recall 不累加访问次数。
    await tool.execute({ action: 'recall', limit: 10 })
    const listed = await tool.execute({ action: 'list' })
    assert.equal(listed.count, 1)

    const pinned = await tool.execute({ action: 'update', id: first.id, pinned: true, title: '先读后改（更新）' })
    assert.equal(pinned.item.pinned, undefined)
    const listAfter = await tool.execute({ action: 'list' })
    assert.equal(listAfter.items[0].title, '先读后改（更新）')

    const gone = await tool.execute({ action: 'forget', id: first.id })
    assert.equal(gone.ok, true)
    // 工具输出必须是不含 undefined 的纯 JSON，否则会被 DSH 工具管线判为 INVALID_TOOL_OUTPUT。
    assert.deepEqual(JSON.parse(JSON.stringify(gone)), gone)
    assert.equal('error' in gone, false)
    const missing = await tool.execute({ action: 'forget', id: first.id })
    assert.equal(missing.ok, false)
    assert.deepEqual(JSON.parse(JSON.stringify(missing)), missing)
    assert.equal(tool.isConcurrencySafe({ action: 'recall' }), true)
    assert.equal(tool.isConcurrencySafe({ action: 'list' }), true)
    assert.equal(tool.isConcurrencySafe({ action: 'remember' }), false)
    assert.equal(tool.output.render({}, { text: '纯文本' })[0].text, '纯文本')
    assert.equal(tool.output.render({}, { ok: true })[0].text, '{\n  "ok": true\n}')
  })
})

test('自动识别：turn/end 后用会话模型提取并入库，过滤合成消息，记录来源用于反馈归因', async () => {
  const llm = mockLlm(JSON.stringify({
    memories: [
      { kind: 'value', confidence: 0.9, title: '重视可维护性', content: '优先保证可维护性' },
      { kind: 'experience', tone: 'good', confidence: 0.95, title: '先读后改有效', situation: '改代码前先读文件', outcome: '一次改对', gap: '预期要反复修改，实际一次通过' },
      { kind: 'best', confidence: 0.9, title: '缺边界', content: 'x' },
      { kind: 'nope', title: '非法类别' },
    ],
  }))
  await withHost({ llm }, async ({ state, llm: model }) => {
    const session = mockSession(turnEvents())
    state.listeners['session/event'](session, { type: 'request/header', data: { header: { config: { provider: 'p', model: 'm' } } } })
    state.listeners['session/event'](session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await sleep(30)
    assert.equal(model.calls.length, 1)
    assert.equal(model.calls[0].provider, 'p')
    assert.equal(model.calls[0].model, 'm')
    assert.match(model.calls[0].system, /长期记忆提取器/)
    assert.match(model.calls[0].messages[0].content[0].text, /请记住：我优先保证可维护性/)
    assert.doesNotMatch(model.calls[0].messages[0].content[0].text, /技能正文/)
    const list = await state.tools[0].execute({ action: 'list' })
    assert.equal(list.count, 2, '缺边界的最佳实践与非法类别应被丢弃')
    const exp = list.items.find((item) => item.kind === 'experience')
    assert.equal(exp.title, '先读后改有效')

    // 用户对该回答点踩 → 该经验的分数下降；撤销后恢复。
    const scoreBefore = exp.score
    state.listeners['session/event'](session, { type: 'feedback/message-put', data: { sessionId: 'session-1', item: { messageId: 'msg-1', rating: 'negative' } } })
    await sleep(10)
    const after = (await state.tools[0].execute({ action: 'list' })).items.find((item) => item.kind === 'experience')
    assert.ok(after.score < scoreBefore)
    state.listeners['session/event'](session, { type: 'feedback/message-delete', data: { sessionId: 'session-1', messageId: 'msg-1' } })
    await sleep(10)
    const cleared = (await state.tools[0].execute({ action: 'list' })).items.find((item) => item.kind === 'experience')
    assert.ok(Math.abs(cleared.score - scoreBefore) < 1e-9)
    const snapshot = await request(state.routes[0].handler, 'GET', '/memory/api/state')
    assert.equal(snapshot.body.capture.turns, 1)
    assert.equal(snapshot.body.capture.captured, 2)
  })
})

test('反馈早于入库到达时，入库后回放该会话已有反馈', async () => {
  const llm = mockLlm(JSON.stringify({ memories: [{ kind: 'best', confidence: 0.9, title: '带边界', content: '内容', boundary: '边界' }] }))
  const messageFeedback = {
    list: async ({ sessionId }) => ({ ok: true, value: { items: [{ messageId: 'msg-1', rating: 'negative' }] } }),
  }
  await withHost({ llm, messageFeedback }, async ({ state }) => {
    state.listeners['session/event'](mockSession(turnEvents()), { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await sleep(30)
    const item = (await state.tools[0].execute({ action: 'list' })).items[0]
    assert.equal(item.title, '带边界')
    const detail = (await request(state.routes[0].handler, 'GET', '/memory/api/memories')).body.items[0]
    assert.equal(detail.feedbackDown, 1)
    assert.equal(detail.feedbackUp, 0)
  })
})

test('子代理会话不触发自动识别；autoCapture 关闭时不调用模型；非 completed 的轮次不触发', async () => {
  const llm = mockLlm('{"memories":[{"kind":"value","title":"x","content":"y"}]}')
  await withHost({ llm }, async ({ state, llm: model }) => {
    state.listeners['session/event'](mockSession(turnEvents(), { delegationDepth: 1 }), { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    state.listeners['session/event'](mockSession(turnEvents(), { origin: 'subagent' }), { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    state.listeners['session/event'](mockSession(turnEvents()), { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } })
    await sleep(10)
    assert.equal(model.calls.length, 0)
    state.listeners['session/disposed'](mockSession([]))
  })
  const llm2 = mockLlm('{"memories":[]}')
  await withHost({ llm: llm2, config: { autoCapture: false } }, async ({ state, llm: model }) => {
    state.listeners['session/event'](mockSession(turnEvents()), { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await sleep(10)
    assert.equal(model.calls.length, 0)
  })
})

test('队列背压：空闲等待任务超限丢弃最旧会话；同会话多轮合并不新增任务', async () => {
  const llm = mockLlm(async () => {
    await sleep(15)
    return '{"memories":[]}'
  })
  await withHost({ llm, config: { captureIdleMs: 20 } }, async ({ state }) => {
    const emit = (id, turn) =>
      state.listeners['session/event'](mockSession(turnEvents(), { id }), { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
    emit('a', 1)
    emit('a', 2) // 同会话合并进同一个待提取任务，不新增
    for (let index = 0; index < 7; index += 1) emit(`s${index}`, 1)
    await sleep(500)
    const snapshot = await request(state.routes[0].handler, 'GET', '/memory/api/state')
    // 8 个会话的待提取任务 > 5 上限：最旧的 3 个被丢弃（连同其空闲计时器）。
    assert.ok(snapshot.body.capture.dropped >= 3, `实际丢弃 ${snapshot.body.capture.dropped}`)
    assert.ok(snapshot.body.capture.turns <= 5, `实际处理 ${snapshot.body.capture.turns} 个任务`)
  })
})

function multiTurnEvents() {
  const turn = (n, text) => [
    { type: 'turn/start', data: { turn: n } },
    { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
    { type: 'assistant/message', data: { turn: n, message: { id: `m${n}`, content: [{ type: 'text', text: `第 ${n} 轮回复` }] } } },
    { type: 'turn/end', data: { turn: n, reason: { kind: 'completed' } } },
  ]
  return [
    ...turn(1, '第一轮的问题：记忆注入的成本怎么估算'),
    ...turn(2, '第二轮的问题：提取应当合并空闲窗口内的轮次'),
    ...turn(3, '第三轮的问题：观察期的记忆如何转正'),
  ]
}

test('空闲窗合并：同会话连续多轮只提取一次，输入合并多轮文本', async () => {
  const llm = mockLlm('{"memories":[]}')
  await withHost({ llm, config: { captureIdleMs: 40 } }, async ({ state, llm: model }) => {
    const session = mockSession(multiTurnEvents())
    for (const turn of [1, 2, 3]) {
      state.listeners['session/event'](session, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
    }
    await sleep(200)
    assert.equal(model.calls.length, 1, '多轮只应触发一次模型调用')
    const text = model.calls[0].messages[0].content[0].text
    assert.match(text, /第一轮的问题/)
    assert.match(text, /第二轮的问题/)
    assert.match(text, /第三轮的问题/)
  })
})

test('预筛：无用户输入、输入过短与纯命令轮次不发起提取', async () => {
  const llm = mockLlm('{"memories":[{"kind":"value","confidence":0.9,"title":"x","content":"y"}]}')
  const build = (userText, sourceKind = 'user') => [
    { type: 'turn/start', data: { turn: 1 } },
    ...(userText === null
      ? []
      : [{ type: 'user/message', data: { role: 'user', source: { kind: sourceKind }, content: [{ type: 'text', text: userText }] } }]),
    { type: 'assistant/message', data: { turn: 1, message: { id: 'm1', content: [{ type: 'text', text: '回复内容' }] } } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  await withHost({ llm }, async ({ state, llm: model }) => {
    state.listeners['session/event'](mockSession(build('嗯'), { id: 's-short' }), { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    state.listeners['session/event'](mockSession(build('/tts off'), { id: 's-cmd' }), { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    state.listeners['session/event'](mockSession(build('技能正文', 'system-prompt'), { id: 's-synth' }), { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    state.listeners['session/event'](mockSession(build(null), { id: 's-none' }), { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await sleep(50)
    assert.equal(model.calls.length, 0, '预筛命中的轮次不应调用模型')
    const snapshot = await request(state.routes[0].handler, 'GET', '/memory/api/state')
    assert.equal(snapshot.body.capture.skipped, 4)
  })
})

test('会话释放：空闲窗内 disposed 的会话取消待提取任务，不计入 failed', async () => {
  const llm = mockLlm('{"memories":[]}')
  await withHost({ llm, config: { captureIdleMs: 40 } }, async ({ state, llm: model }) => {
    const session = mockSession(turnEvents(), { id: 'gone' })
    state.listeners['session/event'](session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    state.listeners['session/disposed'](session)
    await sleep(120)
    assert.equal(model.calls.length, 0, '已释放会话不应再调用模型')
    const snapshot = await request(state.routes[0].handler, 'GET', '/memory/api/state')
    assert.equal(snapshot.body.capture.failed, 0)
    assert.equal(snapshot.body.capture.turns, 0)
  })
})

test('置信度门槛：低于 captureMinConfidence 的提取结果被丢弃', async () => {
  const llm = mockLlm(JSON.stringify({
    memories: [
      { kind: 'value', confidence: 0.9, title: '高置信', content: '内容A' },
      { kind: 'value', confidence: 0.75, title: '中置信', content: '内容B' },
      { kind: 'value', confidence: 0.5, title: '低置信', content: '内容C' },
    ],
  }))
  await withHost({ llm, config: { captureMaxPerTurn: 3 } }, async ({ state, llm: model }) => {
    state.listeners['session/event'](mockSession(turnEvents()), { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await sleep(30)
    assert.equal(model.calls.length, 1)
    const list = await state.tools[0].execute({ action: 'list' })
    assert.equal(list.count, 2)
    const snapshot = await request(state.routes[0].handler, 'GET', '/memory/api/state')
    assert.equal(snapshot.body.capture.captured, 2)
    assert.equal(snapshot.body.capture.rejected, 1)
  })
})

test('targetId 增量更新：同主题走合并而不是新建', async () => {
  const llm = mockLlm(async () => JSON.stringify({
    memories: [{ kind: 'principle', confidence: 0.9, targetId: 'mem-target', title: '先读后改', content: '补充：改完还要跑测试', tags: ['测试'] }],
  }))
  await withHost({ llm }, async ({ state, llm: model }) => {
    const tool = state.tools[0]
    const first = await tool.execute({ action: 'remember', kind: 'principle', title: '先读后改', content: '修改前先阅读现有文件', tags: ['代码'] })
    // 提取输出的 targetId 指向刚登记的记忆。
    llm.stream = async function* () {
      this.calls.push({})
      yield { type: 'text-delta', text: JSON.stringify({ memories: [{ kind: 'principle', confidence: 0.9, targetId: first.id, title: '先读后改', content: '补充：改完还要跑测试', tags: ['测试'] }] }) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
    state.listeners['session/event'](mockSession(turnEvents()), { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await sleep(30)
    const list = await tool.execute({ action: 'list' })
    assert.equal(list.count, 1, '不应新建条目')
    assert.equal(list.items[0].id, first.id)
    const item = (await request(state.routes[0].handler, 'GET', '/memory/api/memories')).body.items[0]
    assert.deepEqual(item.tags, ['代码', '测试'])
    assert.match(item.content, /跑测试/)
    assert.equal(item.pendingUntil, null, 'targetId 合并视为人工维护，转正观察期')
    const snapshot = await request(state.routes[0].handler, 'GET', '/memory/api/state')
    assert.equal(snapshot.body.capture.updated, 1)
    assert.equal(snapshot.body.capture.captured, 0)
  })
})

test('命中相似记忆时强化已有页而不是新建', async () => {
  const llm = mockLlm(async () => JSON.stringify({
    memories: [{ kind: 'principle', confidence: 0.9, title: '先读后改', content: '修改代码前先阅读现有文件', tags: ['习惯'] }],
  }))
  await withHost({ llm }, async ({ state }) => {
    const tool = state.tools[0]
    const first = await tool.execute({ action: 'remember', kind: 'principle', title: '先读后改', content: '修改代码前先阅读现有文件。', tags: ['代码'] })
    state.listeners['session/event'](mockSession(turnEvents()), { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await sleep(30)
    const list = await tool.execute({ action: 'list' })
    assert.equal(list.count, 1, '相似内容不应新建条目')
    const snapshot = await request(state.routes[0].handler, 'GET', '/memory/api/state')
    assert.equal(snapshot.body.capture.updated, 1)
    assert.equal(snapshot.body.capture.captured, 0)
    const detail = (await request(state.routes[0].handler, 'GET', '/memory/api/memories')).body.items[0]
    assert.equal(detail.id, first.id)
    assert.deepEqual(detail.tags, ['代码', '习惯'])
    assert.equal(detail.accessCount, 1, '强化视为再次确认')
  })
})

test('观察期：auto 新记忆不参与注入，召回命中或点赞即转正', async () => {
  const llm = mockLlm(JSON.stringify({ memories: [{ kind: 'value', confidence: 0.9, title: '重视可维护性', content: '优先保证可维护性' }] }))
  await withHost({ llm, config: { captureProbationDays: 3 } }, async ({ state }) => {
    const session = mockSession(turnEvents())
    state.listeners['session/event'](session, { type: 'request/header', data: { header: { config: { provider: 'p', model: 'm' } } } })
    state.listeners['session/event'](session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await sleep(30)
    const tool = state.tools[0]
    const list = await tool.execute({ action: 'list' })
    assert.equal(list.count, 1)
    assert.equal(state.sections[0].text({}), '', '观察期内的自动记忆不注入')
    // 召回命中即转正。
    await tool.execute({ action: 'recall', q: '可维护性' })
    assert.match(state.sections[0].text({}), /重视可维护性/)
    const detail = (await request(state.routes[0].handler, 'GET', '/memory/api/memories')).body.items[0]
    assert.equal(detail.pendingUntil, null)
  })
  // 点赞同样转正。
  await withHost({ llm, config: { captureProbationDays: 3 } }, async ({ state }) => {
    const session = mockSession(turnEvents())
    state.listeners['session/event'](session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await sleep(30)
    state.listeners['session/event'](session, { type: 'feedback/message-put', data: { sessionId: 'session-1', item: { messageId: 'msg-1', rating: 'positive' } } })
    // feedback-put 的归因写盘是异步链路，等待其完成后再结束用例，避免与临时目录清理竞争。
    await sleep(100)
    assert.match(state.sections[0].text({}), /重视可维护性/)
  })
})

test('接口：登记、列表、置顶、过期、恢复、删除、召回与状态码', async () => {
  await withHost({}, async ({ state }) => {
    const handler = state.routes[0].handler
    const created = await request(handler, 'POST', '/memory/api/memories', {
      kind: 'experience', tone: 'bad', title: '踩坑', situation: 's', outcome: 'o', gap: 'g', tags: ['a', 'b'],
    })
    assert.equal(created.status, 200)
    assert.equal(created.body.item.source, 'manual')
    assert.equal(created.body.duplicate, false)
    const id = created.body.item.id

    const invalid = await request(handler, 'POST', '/memory/api/memories', { kind: 'best', title: 'x', content: 'y' })
    assert.equal(invalid.status, 400)
    assert.match(invalid.body.error, /边界/)

    const list = await request(handler, 'GET', '/memory/api/memories?kind=experience')
    assert.equal(list.body.items.length, 1)
    assert.equal(list.body.items[0].tags.length, 2)
    assert.equal(list.body.items[0].scoreParts.retention > 0, true)
    const none = await request(handler, 'GET', '/memory/api/memories?kind=value')
    assert.equal(none.body.items.length, 0)

    // 修改：未提供的字段沿用原值。
    const updated = await request(handler, 'POST', '/memory/api/memories', { id, gap: '新的落差', tags: [] })
    assert.equal(updated.body.item.gap, '新的落差')
    assert.equal(updated.body.item.situation, 's')
    assert.equal(updated.body.item.title, '踩坑')
    const updateMissing = await request(handler, 'POST', '/memory/api/memories', { id: 'mem-nope', title: 'x' })
    assert.equal(updateMissing.status, 404)

    const pinned = await request(handler, 'POST', '/memory/api/memories/pin', { id, pinned: true })
    assert.equal(pinned.body.item.pinned, true)
    const pinMissing = await request(handler, 'POST', '/memory/api/memories/pin', { id: 'mem-nope', pinned: true })
    assert.equal(pinMissing.status, 404)
    const recalled = await request(handler, 'POST', '/memory/api/memories/recall', { q: '踩坑', limit: 5 })
    assert.equal(recalled.body.count, 1)
    assert.equal(recalled.body.items[0].accessCount, 1)

    await request(handler, 'POST', '/memory/api/memories/pin', { id, pinned: false })
    const expired = await request(handler, 'POST', '/memory/api/memories/expire', {})
    assert.equal(expired.status, 200)
    assert.equal(typeof expired.body.count, 'number')
    const restored = await request(handler, 'POST', '/memory/api/memories/restore', { id })
    assert.equal(restored.body.item.expiredAt, null)
    const restoredAll = await request(handler, 'POST', '/memory/api/memories/restore', { all: true })
    assert.equal(restoredAll.body.ok, true)
    const deleted = await request(handler, 'POST', '/memory/api/memories/delete', { id })
    assert.equal(deleted.status, 200)
    assert.equal(deleted.body.ok, true)
    const deletedAgain = await request(handler, 'POST', '/memory/api/memories/delete', { id })
    assert.equal(deletedAgain.status, 404)
    const missing = await request(handler, 'POST', '/memory/api/memories/restore', { id })
    assert.equal(missing.status, 404)
    const unknown = await request(handler, 'GET', '/memory/api/nope')
    assert.equal(unknown.status, 404)
    const wrongMethod = await request(handler, 'DELETE', '/memory/api/memories')
    assert.equal(wrongMethod.status, 405)
    const badJson = await request(handler, 'POST', '/memory/api/memories', 'not-json')
    assert.equal(badJson.status, 400)
  })
})
