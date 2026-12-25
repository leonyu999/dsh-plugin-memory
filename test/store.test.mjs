import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { resolveParams } from '../lib/score.js'
import { MemoryStore, matchesQuery, similarity, validateRecord, normalizeRecord } from '../lib/store.js'

const silent = { error() {}, warn() {}, info() {} }

async function withStore(overrides, run) {
  const dir = await mkdtemp(join(tmpdir(), 'memory-store-'))
  let clock = 1_700_000_000_000
  const store = new MemoryStore({
    file: join(dir, 'nested', 'memories.json'),
    params: resolveParams({ autoExpire: false, ...overrides }),
    now: () => clock,
    logger: silent,
  })
  await store.load()
  try {
    await run(store, () => {
      clock += 86_400_000
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('登记 → 持久化 → 重新加载一致', async () => {
  await withStore({}, async (store) => {
    const { entry, duplicate } = await store.add({
      kind: 'principle',
      title: '先读后改',
      content: '修改代码前先阅读现有文件。',
      source: 'manual',
    })
    assert.ok(entry.id.startsWith('mem-'))
    assert.equal(duplicate, null)
    const saved = JSON.parse(await readFile(store.file, 'utf8'))
    assert.equal(saved.entries.length, 1)
    assert.equal(saved.entries[0].title, '先读后改')

    const again = new MemoryStore({ file: store.file, params: resolveParams(), logger: silent })
    await again.load()
    assert.equal(again.entries.length, 1)
    assert.equal(again.entries[0].kind, 'principle')
  })
})

test('类别校验：经验必须有落差，最佳实践必须带边界', async () => {
  await withStore({}, async (store) => {
    await assert.rejects(
      () => store.add({ kind: 'experience', title: '无落差', content: '' }),
      /落差/,
    )
    await assert.rejects(
      () => store.add({ kind: 'best', title: '无边界', content: '直接重启' }),
      /边界/,
    )
    const ok = await store.add({
      kind: 'experience',
      tone: 'bad',
      title: '并发写文件',
      situation: '两个进程同时写同一文件',
      outcome: '内容互相覆盖',
      gap: '预期顺序写入，实际未加锁导致覆盖',
    })
    assert.equal(ok.entry.tone, 'bad')
    assert.equal(ok.entry.kind, 'experience')
  })
  assert.equal(validateRecord(normalizeRecord({ kind: 'principle', title: 'x', content: 'y' })), null)
})

test('去重：高度相似的记录不会重复登记', async () => {
  await withStore({}, async (store) => {
    await store.add({ kind: 'principle', title: '先读后改', content: '修改代码前先阅读现有文件。' })
    const second = await store.add({ kind: 'principle', title: '先读后改', content: '修改代码前先阅读现有文件！' })
    assert.ok(second.duplicate, '应判定为重复')
    assert.equal(store.entries.length, 1)
  })
  assert.ok(similarity('修改代码前先阅读现有文件', '修改代码前先阅读现有文件！') > 0.75)
  assert.equal(similarity('', '任意'), 0)
})

test('召回按记忆分倒序取 top N，并累加访问次数', async () => {
  await withStore({ recallLimit: 2 }, async (store) => {
    await store.add({ kind: 'experience', title: '经验', gap: '落差', content: '内容' })
    await store.add({ kind: 'best', title: '实践', content: '内容', boundary: '仅在 Node 20 以上' })
    await store.add({ kind: 'value', title: '价值观', content: '内容' })
    await store.add({ kind: 'principle', title: '原则', content: '内容' })
    const rows = store.recall({ touch: true })
    assert.equal(rows.length, 2)
    assert.equal(rows[0].kind, 'value')
    assert.equal(rows[1].kind, 'principle')
    assert.equal(rows[0].accessCount, 1)
    assert.equal(rows[0].score >= rows[1].score, true)
    // 关键词过滤
    const filtered = store.recall({ q: '边界', touch: false })
    assert.equal(filtered.length, 0)
    const byTag = store.recall({ tags: ['nope'], touch: false })
    assert.equal(byTag.length, 0)
    assert.equal(matchesQuery({ title: 'Hello World', tags: ['api'] }, 'hello api'), true)
    assert.equal(matchesQuery({ title: 'Hello World', tags: ['api'] }, 'hello api missing'), false)
  })
})

test('置顶的记忆排在最前且不参与过期', async () => {
  await withStore({ expireThreshold: 0.2, expireMinAgeDays: 0 }, async (store, advance) => {
    const { entry: low } = await store.add({ kind: 'experience', title: '旧经验', gap: '落差', content: '内容' })
    await store.add({ kind: 'value', title: '价值观', content: '内容' })
    advance()
    advance()
    await store.setPinned(low.id, true)
    assert.equal(store.list()[0].id, low.id)
    const expired = await store.runExpire()
    assert.equal(expired.some((item) => item.id === low.id), false)
  })
})

test('过期：低分记忆退出召回，可恢复后重新参与', async () => {
  await withStore({}, async (store, advance) => {
    const { entry } = await store.add({ kind: 'experience', title: '很久的经验', gap: '落差', content: '内容' })
    assert.equal(store.expirableCount(), 0)
    for (let day = 0; day < 200; day += 1) advance()
    assert.equal(store.expirableCount(), 1)
    const expired = await store.runExpire()
    assert.equal(expired.length, 1)
    assert.equal(store.recall({ touch: false }).length, 0)
    assert.equal(store.stats().expired, 1)
    await store.restore(entry.id)
    assert.equal(store.recall({ touch: false }).length, 1)
  })
})

test('autoExpire：登记后自动清理低分记忆', async () => {
  await withStore({ autoExpire: true }, async (store, advance) => {
    await store.add({ kind: 'experience', title: '很久的经验', gap: '落差', content: '内容' })
    for (let day = 0; day < 200; day += 1) advance()
    await store.add({ kind: 'value', title: '新的价值观', content: '内容' })
    assert.equal(store.stats().expired, 1)
  })
})

test('恢复全部已过期记忆', async () => {
  await withStore({}, async (store, advance) => {
    await store.add({ kind: 'experience', title: '经验一', gap: '落差', content: '内容' })
    await store.add({ kind: 'experience', title: '经验二', gap: '落差', content: '内容' })
    for (let day = 0; day < 200; day += 1) advance()
    assert.equal((await store.runExpire()).length, 2)
    assert.equal(await store.restoreAll(), 2)
    assert.equal(store.stats().expired, 0)
  })
})

test('去重：边界不同的最佳实践仍是两条；跨类别同文不合并（类别是页骨架）', async () => {
  await withStore({}, async (store) => {
    await store.add({ kind: 'best', title: '原子写文件', content: '临时文件 + rename', boundary: '同一文件系统内' })
    const otherBoundary = await store.add({ kind: 'best', title: '原子写文件', content: '临时文件 + rename', boundary: '跨文件系统时先复制再 rename' })
    assert.equal(otherBoundary.duplicate, null)
    const otherKind = await store.add({ kind: 'principle', title: '原子写文件', content: '临时文件 + rename' })
    assert.equal(otherKind.duplicate, null, '与带边界的最佳实践文本被稀释到跨类阈值之下，不算重复')
    const crossKind = await store.add({ kind: 'value', title: '原子写文件', content: '临时文件 + rename' })
    assert.equal(crossKind.duplicate, null, '与原则同文也不跨类合并：否则一条价值观会被悄悄降级成原则')
    assert.equal(store.entries.length, 4)
  })
})

test('去重：同标题同正文但边界不同的最佳实践是两条，强化不会吞掉新边界', async () => {
  await withStore({}, async (store) => {
    const first = await store.add({ kind: 'best', title: 'TTS 回退方案', content: 'ffmpeg 转 amr，失败回退 mp3', boundary: 'wecom-bot' })
    const second = await store.add({ kind: 'best', title: 'TTS 回退方案', content: 'ffmpeg 转 amr，失败回退 mp3', boundary: 'wecom-bot v2 重构后' })
    assert.equal(second.duplicate, null, '边界冲突不算重复')
    assert.equal(first.entry.boundary, 'wecom-bot')
    assert.equal(store.entries.length, 2)
    // 边界相同（或一方为空）时仍走标题通道判定为重复并强化。
    const third = await store.add({ kind: 'best', title: 'TTS 回退方案', content: 'ffmpeg 转 amr，失败回退 mp3', boundary: 'wecom-bot' })
    assert.ok(third.duplicate)
  })
})

test('命中重复时强化已有页：刷新时间、合并标签与空缺字段、累计访问、转正观察期', async () => {
  await withStore({ captureProbationDays: 3 }, async (store, advance) => {
    const first = await store.add({ kind: 'principle', title: '先读后改', content: '修改代码前先阅读现有文件。', tags: ['代码'], source: 'auto' })
    assert.ok(first.entry.pendingUntil, 'auto 新记忆进入观察期')
    advance()
    const second = await store.add({ kind: 'principle', title: '先读后改', content: '修改代码前先阅读现有文件！', tags: ['习惯'] })
    assert.ok(second.duplicate)
    assert.equal(second.reinforced, true)
    assert.equal(second.entry.id, first.entry.id)
    assert.equal(second.entry.updatedAt, 1_700_000_000_000 + 86_400_000, 'updatedAt 刷新为强化时刻（重置衰减）')
    assert.deepEqual(second.entry.tags, ['代码', '习惯'])
    assert.equal(second.entry.accessCount, 1, '强化视为再次确认')
    assert.equal(second.entry.pendingUntil, null, '再次确认即转正')
    assert.equal(store.entries.length, 1)
  })
})

test('mergeInto：增量更新已有页，未提供字段沿用，标签取并集，转正观察期', async () => {
  await withStore({ captureProbationDays: 3 }, async (store, advance) => {
    const { entry } = await store.add({ kind: 'principle', title: '先读后改', content: '修改前先阅读现有文件', tags: ['代码'], source: 'auto' })
    assert.ok(entry.pendingUntil)
    advance()
    const merged = await store.mergeInto(entry.id, { content: '修改前先阅读现有文件，改完再跑测试', tags: ['测试'] })
    assert.equal(merged.title, '先读后改')
    assert.match(merged.content, /跑测试/)
    assert.deepEqual(merged.tags, ['代码', '测试'])
    assert.equal(merged.pendingUntil, null)
    assert.equal(merged.updatedAt, 1_700_000_000_000 + 86_400_000)
    await assert.rejects(() => store.mergeInto('mem-nope', { title: 'x' }), /不存在/)
  })
})

test('观察期：到期未转正的 auto 记忆直接过期；召回命中与正反馈都能转正', async () => {
  await withStore({ captureProbationDays: 3, autoExpire: false }, async (store, advance) => {
    const a = await store.add({ kind: 'experience', title: '无人问津的经验', gap: '落差', content: '内容', source: 'auto' })
    const b = await store.add({ kind: 'experience', title: '会被召回的经验', gap: '落差', content: '内容', source: 'auto' })
    const c = await store.add({ kind: 'experience', title: '被点赞的经验', gap: '落差', content: '内容', source: 'auto', sessionId: 's1', messageId: 'm1' })
    const manual = await store.add({ kind: 'experience', title: '手动登记不受观察期约束', gap: '落差', content: '内容', source: 'manual' })
    assert.ok(a.entry.pendingUntil && b.entry.pendingUntil && c.entry.pendingUntil)
    assert.equal(manual.entry.pendingUntil, null)
    for (let day = 0; day < 4; day += 1) advance()
    store.recall({ q: '会被召回', touch: true })
    await store.applyFeedback({ sessionId: 's1', messageId: 'm1', rating: 'positive' })
    assert.equal(b.entry.pendingUntil, null)
    assert.equal(c.entry.pendingUntil, null)
    const expired = await store.runExpire()
    assert.ok(expired.some((item) => item.id === a.entry.id), '观察期到期且零互动零反馈 → 直接退场')
    assert.equal(expired.some((item) => item.id === b.entry.id), false, '召回转正后按常规规则（retention 仍高）')
    assert.equal(expired.some((item) => item.id === c.entry.id), false, '点赞转正后按常规规则')
  })
})

test('非经验类别不保留情境/结果/落差字段', async () => {
  await withStore({}, async (store) => {
    const { entry } = await store.add({ kind: 'principle', title: '原则', content: '内容', situation: '不应保留', gap: '不应保留' })
    assert.equal(entry.situation, '')
    assert.equal(entry.gap, '')
  })
})

test('持久化链自愈：一次写入失败后，后续写入仍能落盘', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'memory-store-'))
  const blocked = join(dir, 'blocked', 'memories.json')
  const store = new MemoryStore({ file: blocked, params: resolveParams({ autoExpire: false }), logger: silent })
  await store.load()
  try {
    await writeFile(join(dir, 'blocked'), 'not a directory', 'utf8')
    await store.add({ kind: 'value', title: '第一条', content: '内容' })
    await store.pending
    await assert.rejects(() => readFile(blocked, 'utf8'))
    await rm(join(dir, 'blocked'), { force: true })
    await store.add({ kind: 'value', title: '第二条', content: '内容' })
    await store.pending
    const saved = JSON.parse(await readFile(blocked, 'utf8'))
    assert.equal(saved.entries.length, 2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('用户反馈归因：点赞提升记忆分，点踩降低，撤销恢复', async () => {
  await withStore({}, async (store) => {
    const { entry } = await store.add({
      kind: 'best',
      title: '带边界的实践',
      content: '内容',
      boundary: '边界',
      source: 'auto',
      sessionId: 's1',
      messageId: 'm1',
    })
    const before = store.scoreOf(entry).score
    await store.applyFeedback({ sessionId: 's1', messageId: 'm1', rating: 'positive' })
    const up = store.scoreOf(entry).score
    await store.applyFeedback({ sessionId: 's1', messageId: 'm1', rating: 'negative' })
    const down = store.scoreOf(entry).score
    await store.applyFeedback({ sessionId: 's1', messageId: 'm1', rating: null })
    const cleared = store.scoreOf(entry).score
    assert.ok(up > before)
    assert.ok(down < before)
    assert.ok(Math.abs(cleared - before) < 1e-9)
    assert.equal(entry.feedbackUp, 0)
    assert.equal(entry.feedbackDown, 0)
    // 其它会话的反馈不影响
    assert.deepEqual(await store.applyFeedback({ sessionId: 's2', messageId: 'm1', rating: 'positive' }), [])
  })
})

test('修改刷新 updatedAt 并重新校验；删除后不可再取', async () => {
  await withStore({}, async (store, advance) => {
    const { entry } = await store.add({ kind: 'principle', title: '旧标题', content: '旧内容' })
    advance()
    advance()
    const stale = store.scoreOf(entry).score
    await store.update(entry.id, { title: '新标题', content: '新内容', tags: ['a', 'A', 'b'] })
    assert.equal(entry.title, '新标题')
    assert.deepEqual(entry.tags, ['a', 'b'])
    assert.ok(store.scoreOf(entry).score > stale)
    await assert.rejects(() => store.update(entry.id, { kind: 'best', content: 'x', title: 'y' }), /边界/)
    assert.equal(await store.remove(entry.id), true)
    assert.equal(await store.remove(entry.id), false)
    assert.equal(store.get(entry.id), null)
  })
})

test('损坏的存储文件回退为空库而不是崩溃', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'memory-store-'))
  try {
    const file = join(dir, 'memories.json')
    await writeFile(file, '{ not json', 'utf8')
    const store = new MemoryStore({ file, params: resolveParams(), logger: silent })
    await store.load()
    assert.equal(store.entries.length, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
