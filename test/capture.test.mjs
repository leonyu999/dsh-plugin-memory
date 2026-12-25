import assert from 'node:assert/strict'
import test from 'node:test'

import {
  buildCaptureInput,
  collectTurnTexts,
  parseCaptureResponse,
  renderExistingMemories,
  shouldSkipCapture,
} from '../lib/capture.js'

test('预筛：无用户输入、过短、纯命令跳过；显式记忆指令与实质内容不跳过', () => {
  const options = { minUserChars: 12 }
  assert.equal(shouldSkipCapture({ userText: '' }, options), '无用户亲自输入')
  assert.equal(shouldSkipCapture({ userText: '嗯' }, options), '用户输入过短')
  assert.ok(shouldSkipCapture({ userText: '/tts off' }, options), '纯命令应跳过')
  assert.ok(shouldSkipCapture({ userText: '/memory' }, options), '短命令应跳过')
  assert.equal(shouldSkipCapture({ userText: '请记住：我优先保证可维护性' }, options), null, '含显式记忆指令的短文本不跳过')
  assert.equal(shouldSkipCapture({ userText: '帮我分析一下这个插件的性能瓶颈在哪里' }, options), null)
  assert.equal(shouldSkipCapture({ userText: '1234567890123' }, options), null)
})

test('collectTurnTexts：多轮合并、取最后一个助手消息 id、过滤非用户来源', () => {
  const events = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第一轮问题' }] } },
    { type: 'user/message', data: { source: { kind: 'system-prompt' }, content: [{ type: 'text', text: '合成上下文' }] } },
    { type: 'assistant/message', data: { turn: 1, message: { id: 'm1', content: [{ type: 'text', text: '第一轮回复' }] } } },
    { type: 'turn/end', data: { turn: 1 } },
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第二轮问题' }] } },
    { type: 'assistant/message', data: { turn: 2, message: { id: 'm2', content: [{ type: 'text', text: '第二轮回复' }] } } },
    { type: 'turn/end', data: { turn: 2 } },
  ]
  const single = collectTurnTexts(events, 1)
  assert.deepEqual(single, { userText: '第一轮问题', assistantText: '第一轮回复', messageId: 'm1' })
  const merged = collectTurnTexts(events, [1, 2])
  assert.match(merged.userText, /第一轮问题/)
  assert.match(merged.userText, /第二轮问题/)
  assert.match(merged.assistantText, /第一轮回复/)
  assert.match(merged.assistantText, /第二轮回复/)
  assert.equal(merged.messageId, 'm2', '多轮合并取最后一个可用于反馈归因的消息 id')
  assert.doesNotMatch(merged.userText, /合成上下文/)
  assert.equal(collectTurnTexts(events, [99]).userText, '')
})

test('parseCaptureResponse：置信度截断到 0–1、targetId 透传、按置信度降序并截断', () => {
  const raw = JSON.stringify({
    memories: [
      { kind: 'value', confidence: 0.9, title: '高', content: 'a' },
      { kind: 'best', confidence: 2.5, title: '超界', content: 'b', boundary: '边界', targetId: 'mem-1' },
      { kind: 'experience', tone: 'bad', title: '无置信度', gap: '落差', content: 'c' },
      { kind: 'principle', title: '', content: '无标题被丢弃' },
      { kind: 'nope', title: '非法类别', content: 'd' },
    ],
  })
  const items = parseCaptureResponse(`好的，结果如下：${raw}`, { maxItems: 5 })
  assert.equal(items.length, 3)
  assert.deepEqual(
    items.map((item) => item.title),
    ['超界', '高', '无置信度'],
    '按置信度降序排列',
  )
  const over = items[0]
  assert.equal(over.confidence, 1, '置信度截断到 1')
  assert.equal(over.targetId, 'mem-1')
  assert.equal(items[2].confidence, 0.5, '未提供置信度时默认 0.5')
  assert.equal(items[2].tone, 'bad')
  assert.equal(parseCaptureResponse(raw, { maxItems: 2 }).length, 2)
  assert.deepEqual(parseCaptureResponse('不是 JSON'), [])
})

test('renderExistingMemories：渲染类别标签与 id；空清单为空串', () => {
  assert.equal(renderExistingMemories([]), '')
  assert.equal(renderExistingMemories(null), '')
  const text = renderExistingMemories(
    [
      { id: 'mem-a', kind: 'best', title: '原子写文件' },
      { id: 'mem-b', kind: 'experience', title: '并发写覆盖' },
    ],
    { limit: 10 },
  )
  assert.match(text, /现有记忆清单/)
  assert.match(text, /\[最佳实践\] 原子写文件（id mem-a）/)
  assert.match(text, /\[经验\] 并发写覆盖（id mem-b）/)
  const clipped = renderExistingMemories([{ id: 'mem-c', kind: 'value', title: '很'.repeat(80) }], { maxTitleChars: 10 })
  assert.ok(clipped.length < 80)
})

test('buildCaptureInput：含现有清单时不产生连续空行', () => {
  const withExisting = buildCaptureInput(
    { userText: '问题', assistantText: '回答', existingText: '【现有记忆清单】\n- [原则] 示例' },
    {},
  )
  assert.doesNotMatch(withExisting, /\n\n\n/)
  const without = buildCaptureInput({ userText: '问题', assistantText: '回答' }, {})
  assert.doesNotMatch(without, /\n\n\n/)
  assert.match(without, /【用户】/)
})
