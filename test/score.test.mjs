import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DEFAULT_PARAMS,
  KINDS,
  feedbackOf,
  isExpirable,
  normalizeKindWeights,
  recencyOf,
  resolveParams,
  scoreEntry,
  utilityOf,
} from '../lib/score.js'

const DAY = 86_400_000
const NOW = 1_700_000_000_000

function entry(patch = {}) {
  return {
    kind: 'principle',
    title: '示例',
    content: '示例内容',
    createdAt: NOW - DAY,
    updatedAt: NOW - DAY,
    accessCount: 0,
    feedbackUp: 0,
    feedbackDown: 0,
    pinned: false,
    expiredAt: null,
    ...patch,
  }
}

test('类别权重归一化后和为 1，且保持层级顺序', () => {
  const weights = normalizeKindWeights({})
  const sum = KINDS.reduce((acc, kind) => acc + weights[kind], 0)
  assert.ok(Math.abs(sum - 1) < 1e-9)
  assert.ok(weights.value > weights.principle)
  assert.ok(weights.principle > weights.best)
  assert.ok(weights.best > weights.experience)
  // 默认区间中值：35–40% / 30–35% / 20% / 5–10%
  assert.ok(weights.value >= 0.35 && weights.value <= 0.4)
  assert.ok(weights.principle >= 0.3 && weights.principle <= 0.35)
  assert.ok(Math.abs(weights.best - 0.2) < 0.01)
  assert.ok(weights.experience >= 0.05 && weights.experience <= 0.1)
})

test('全零或非法权重回退默认', () => {
  const weights = normalizeKindWeights({ value: -1, principle: 'x', best: null, experience: Number.NaN })
  assert.deepEqual(weights, normalizeKindWeights({}))
  assert.deepEqual(normalizeKindWeights({ value: 0, principle: 0, best: 0, experience: 0 }), normalizeKindWeights({}))
})

test('显式 0 权重被保留：该类不参与长期保留', () => {
  const weights = normalizeKindWeights({ value: 0 })
  assert.equal(weights.value, 0)
  assert.ok(Math.abs(weights.principle + weights.best + weights.experience - 1) < 1e-9)
})

test('resolveParams 归一化时间/访问权重并修正非法值', () => {
  const params = resolveParams({ weightTime: 3, weightAccess: 1, weightFeedback: 5, recallLimit: 0, halfLifeDays: -1 })
  assert.equal(params.weightTime, 0.75)
  assert.equal(params.weightAccess, 0.25)
  assert.equal(params.weightFeedback, 0.9)
  assert.equal(params.recallLimit, 1)
  assert.equal(params.halfLifeDays, 0.1)
  assert.equal(resolveParams().recallLimit, DEFAULT_PARAMS.recallLimit)
})

test('同一条件下，类别保留权重决定分数层级', () => {
  const params = resolveParams()
  const scores = KINDS.map((kind) => scoreEntry(entry({ kind }), params, NOW).score)
  const [value, principle, best, experience] = scores
  assert.ok(value > principle && principle > best && best > experience)
})

test('修改时间越久分数越低，且经验衰减比原则快', () => {
  const params = resolveParams()
  const fresh = scoreEntry(entry(), params, NOW).score
  const stale = scoreEntry(entry({ updatedAt: NOW - 30 * DAY }), params, NOW).score
  assert.ok(fresh > stale)
  // 30 天后：经验的半衰期是 30 天（recency=0.5），原则是 180 天（recency≈0.89）
  assert.ok(Math.abs(recencyOf(entry({ kind: 'experience', updatedAt: NOW - 30 * DAY }), params, NOW) - 0.5) < 1e-9)
  assert.ok(recencyOf(entry({ kind: 'principle', updatedAt: NOW - 30 * DAY }), params, NOW) > 0.88)
})

test('访问次数越高分数越高，并趋于饱和', () => {
  const params = resolveParams()
  const none = scoreEntry(entry({ accessCount: 0 }), params, NOW).score
  const some = scoreEntry(entry({ accessCount: 5 }), params, NOW).score
  const many = scoreEntry(entry({ accessCount: 50 }), params, NOW).score
  assert.ok(none < some && some < many)
  assert.ok(utilityOf(entry({ accessCount: 5 }), params) > 0.6)
  assert.ok(utilityOf(entry({ accessCount: 100000 }), params) <= 1)
  assert.ok(utilityOf(entry({ accessCount: 100000 }), params) > 0.999)
})

test('用户反馈影响分数：好评提升、差评下降、无反馈居中', () => {
  const params = resolveParams()
  const neutral = scoreEntry(entry(), params, NOW).score
  const up = scoreEntry(entry({ feedbackUp: 1 }), params, NOW).score
  const down = scoreEntry(entry({ feedbackDown: 1 }), params, NOW).score
  assert.ok(up > neutral)
  assert.ok(down < neutral)
  assert.equal(feedbackOf(entry()), 0.5)
  assert.ok(feedbackOf(entry({ feedbackUp: 3, feedbackDown: 1 })) > feedbackOf(entry({ feedbackUp: 1, feedbackDown: 3 })))
})

test('反馈权重为 0 时反馈不影响分数', () => {
  const params = resolveParams({ weightFeedback: 0 })
  const neutral = scoreEntry(entry(), params, NOW).score
  assert.equal(scoreEntry(entry({ feedbackUp: 5 }), params, NOW).score, neutral)
})

test('过期判断：低分、超龄、非置顶才过期', () => {
  const params = resolveParams({ expireThreshold: 0.3, expireMinAgeDays: 7 })
  const old = entry({ kind: 'experience', createdAt: NOW - 400 * DAY, updatedAt: NOW - 400 * DAY })
  const retention = scoreEntry(old, params, NOW).retention
  assert.ok(retention < 0.3)
  assert.equal(isExpirable(old, retention, params, NOW), true)
  assert.equal(isExpirable({ ...old, pinned: true }, retention, params, NOW), false)
  assert.equal(isExpirable({ ...old, createdAt: NOW - DAY }, retention, params, NOW), false)
  assert.equal(isExpirable({ ...old, expiredAt: NOW }, retention, params, NOW), false)
})

test('默认参数下，刚满最小年龄的"经验"即使零访问也不会被过期（阈值作用于保留度而非最终分）', () => {
  const params = resolveParams()
  const fresh = entry({ kind: 'experience', createdAt: NOW - 8 * DAY, updatedAt: NOW - 8 * DAY })
  const { retention, score } = scoreEntry(fresh, params, NOW)
  // 经验的最终分上限只有约 0.07；但保留度远高于阈值 0.15。
  assert.ok(score < 0.08)
  assert.ok(retention > params.expireThreshold)
  assert.equal(isExpirable(fresh, retention, params, NOW), false)
  assert.deepEqual(normalizeKindWeights({ value: 1e308, principle: 1e308 }), normalizeKindWeights({}))
})

test('观察期规则：期内不清理，到期零互动直接退场，有互动走常规规则', () => {
  const params = resolveParams({ captureProbationDays: 3 })
  const inProbation = entry({ kind: 'experience', source: 'auto', createdAt: NOW - 30 * DAY, updatedAt: NOW - 30 * DAY, pendingUntil: NOW + DAY })
  assert.equal(isExpirable(inProbation, 0.01, params, NOW), false)
  const overUntouched = entry({ kind: 'experience', source: 'auto', createdAt: NOW - 30 * DAY, updatedAt: NOW - 30 * DAY, pendingUntil: NOW - DAY })
  assert.equal(isExpirable(overUntouched, 0.9, params, NOW), true, '到期未转正的自动记忆即使分数高也退场')
  const overTouched = entry({ kind: 'experience', source: 'auto', createdAt: NOW - 30 * DAY, updatedAt: NOW - 30 * DAY, pendingUntil: NOW - DAY, accessCount: 1 })
  assert.equal(isExpirable(overTouched, 0.9, params, NOW), false, '有访问记录的条目按常规规则判断')
})

test('auto 来源使用更短的最小存活天数，手动登记不受影响', () => {
  const params = resolveParams({ autoExpireMinAgeDays: 3 })
  const stale = { createdAt: NOW - 4 * DAY, updatedAt: NOW - 400 * DAY }
  const autoEntry = entry({ kind: 'experience', source: 'auto', ...stale })
  const manualEntry = entry({ kind: 'experience', ...stale })
  const retention = scoreEntry(autoEntry, params, NOW).retention
  assert.ok(retention < params.expireThreshold)
  assert.equal(isExpirable(autoEntry, retention, params, NOW), true)
  assert.equal(isExpirable(manualEntry, retention, params, NOW), false, '手动登记仍需满 7 天')
})
