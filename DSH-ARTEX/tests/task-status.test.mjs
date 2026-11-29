import test from 'node:test'
import assert from 'node:assert/strict'
import { isTerminal, normalizeTask, resolveTaskStatus } from '../src/task-status.js'
import { buildNode, buildTask } from '../src/model.js'
import { createMemoryStore } from '../src/store.js'
import { snapshotOf } from '../src/snapshot.js'
import { codeAuditProfile } from '../src/profiles/code-audit.js'

test('派生状态优先级', () => {
  const base = { status: 'created', paused: false, queued: false }
  assert.equal(resolveTaskStatus(base, false), 'created')
  assert.equal(resolveTaskStatus({ ...base, queued: true }, false), 'queued')
  assert.equal(resolveTaskStatus(base, true), 'running')
  assert.equal(resolveTaskStatus({ ...base, paused: true }, true), 'paused')
  assert.equal(resolveTaskStatus({ ...base, status: 'done', paused: true }, false), 'done')
  assert.equal(resolveTaskStatus({ ...base, status: 'timeout' }, false), 'timeout')
})

test('派生状态：终态 > 暂停 > 引擎 > 队列', () => {
  // 引擎运行时队列位不显示 queued。
  assert.equal(resolveTaskStatus({ status: 'created', paused: false, queued: true }, true), 'running')
  // 暂停位压过引擎运行态与队列位。
  assert.equal(resolveTaskStatus({ status: 'created', paused: true, queued: true }, true), 'paused')
  // 终态压过暂停位与引擎态。
  for (const status of ['done', 'failed', 'timeout']) {
    assert.equal(resolveTaskStatus({ status, paused: true, queued: true }, true), status)
  }
  assert.equal(resolveTaskStatus(null, true), 'created')
})

test('isTerminal 只认 done/failed/timeout', () => {
  for (const status of ['done', 'failed', 'timeout']) {
    assert.equal(isTerminal({ status }), true, status)
  }
  for (const status of ['created', 'running', 'paused', 'queued', undefined]) {
    assert.equal(isTerminal({ status }), false, String(status))
  }
  // 旧值经读时归一后同样算终态。
  assert.equal(isTerminal({ state: 'stopped' }), true)
  assert.equal(isTerminal(null), false)
  assert.equal(isTerminal(undefined), false)
})

test('旧任务读时归一：state → status + paused 位', () => {
  const running = normalizeTask({ id: 't1', state: 'running' })
  assert.equal(running.status, 'created')
  assert.equal(running.paused, false)

  const paused = normalizeTask({ id: 't2', state: 'paused' })
  assert.equal(paused.status, 'created')
  assert.equal(paused.paused, true)

  const interrupted = normalizeTask({ id: 't3', state: 'interrupted' })
  assert.equal(interrupted.status, 'created')
  assert.equal(interrupted.paused, true)

  const stopped = normalizeTask({ id: 't4', state: 'stopped' })
  assert.equal(stopped.status, 'done')
  assert.equal(stopped.paused, false)
  assert.equal(resolveTaskStatus(stopped, false), 'done')

  const failed = normalizeTask({ id: 't5', state: 'failed' })
  assert.equal(failed.status, 'failed')
  assert.equal(isTerminal(failed), true)

  // 补齐字段，不改写入参、不批量改写。
  const original = { id: 't6', state: 'running' }
  const normalized = normalizeTask(original)
  assert.deepEqual(normalized.constraints, [])
  assert.deepEqual(normalized.scope, [])
  assert.equal(normalized.description, '')
  assert.equal(normalized.queued, false)
  assert.equal('status' in original, false)
  assert.equal('paused' in original, false)
})

test('合法 status 优先于旧 state，不被重新归一', () => {
  // status 一旦落盘即为权威，旧 state 只作兼容镜像。
  assert.equal(normalizeTask({ state: 'stopped', status: 'created' }).status, 'created')
  assert.equal(normalizeTask({ state: 'running', status: 'timeout' }).status, 'timeout')
  assert.equal(resolveTaskStatus({ state: 'stopped', status: 'created', paused: false, queued: false }, false), 'created')
})

test('半迁移任务：非粗粒度 status 同样按旧值归一', () => {
  const stopped = normalizeTask({ id: 't1', status: 'stopped' })
  assert.equal(stopped.status, 'done')
  assert.equal(isTerminal(stopped), true)

  const running = normalizeTask({ id: 't2', status: 'running' })
  assert.equal(running.status, 'created')
  assert.equal(running.paused, false)

  const paused = normalizeTask({ id: 't3', status: 'paused' })
  assert.equal(paused.status, 'created')
  assert.equal(paused.paused, true)

  // 明确的粗粒度 status 不会被 state 覆盖。
  assert.equal(normalizeTask({ status: 'done', state: 'running' }).status, 'done')
})

test('normalizeTask 保留既有布尔位与数组引用', () => {
  const constraints = [{ kind: 'allow', text: '只读' }]
  const scope = [{ kind: 'file', key: 'src/a.js' }]
  const task = normalizeTask({
    id: 't1',
    status: 'created',
    paused: true,
    queued: false,
    description: '检查鉴权',
    constraints,
    scope,
  })
  assert.equal(task.paused, true)
  assert.equal(task.description, '检查鉴权')
  assert.equal(task.constraints, constraints)
  assert.equal(task.scope, scope)
})

test('buildTask 写入派生状态字段默认值', () => {
  const task = buildTask({
    sessionId: 's1',
    profile: 'code-audit',
    target: 'fixtures/chain-demo',
    budget: { maxRounds: 2, maxIntents: 4, maxWallclockMs: 60000, workers: 1 },
  })
  assert.equal(task.status, 'created')
  assert.equal(task.paused, false)
  assert.equal(task.queued, false)
  assert.equal(task.description, '')
  assert.deepEqual(task.constraints, [])
  assert.deepEqual(task.scope, [])
  assert.equal(isTerminal(task), false)
  assert.equal(resolveTaskStatus(task, false), 'created')
})

test('store 读时归一旧任务（getTask/listTasks/taskForSession 一致）', () => {
  const store = createMemoryStore()
  store.putTask({ id: 't1', sessionId: 's1', state: 'stopped' })
  store.putTask({ id: 't2', sessionId: 's2', state: 'running' })

  assert.equal(store.getTask('t1').status, 'done')
  assert.equal(store.taskForSession('s1').status, 'done')
  assert.equal(store.listTasks().find((task) => task.id === 't1').status, 'done')
  assert.equal(store.getTask('t2').status, 'created')
  assert.equal(store.getTask('t2').paused, false)
  // 读时归一返回副本，持久行本身不被改写（不批量迁移）。
  const copy = store.getTask('t2')
  copy.status = 'failed'
  assert.equal(store.getTask('t2').status, 'created')
})

test('buildTask 透传 description/constraints/scope', () => {
  const constraints = [{ kind: 'deny', text: '不要修改生产配置' }]
  const scope = [{ kind: 'file', key: 'src/api/routes.js' }]
  const task = buildTask({
    sessionId: 's1',
    profile: 'doc-research',
    target: 'docs',
    description: '审计文档中的矛盾',
    constraints,
    scope,
    budget: { maxRounds: 1, maxIntents: 1, maxWallclockMs: 1000, workers: 1 },
  })
  assert.equal(task.description, '审计文档中的矛盾')
  assert.deepEqual(task.constraints, constraints)
  assert.deepEqual(task.scope, scope)
})

/**
 * Seed one task in a fresh memory store.
 * @param {object} store - memory store.
 * @param {object} [overrides] - persisted-field overrides.
 * @returns {object} the stored task record.
 */
function seedTask(store, overrides = {}) {
  const task = {
    ...buildTask({
      sessionId: 's1',
      profile: 'code-audit',
      target: 'fixtures/status-demo',
      budget: { maxRounds: 2, maxIntents: 4, maxWallclockMs: 60000, workers: 1 },
    }),
    ...overrides,
  }
  store.putTask(task)
  return task
}

test('snapshotOf 增补派生状态：running/paused/终态/queued', () => {
  const store = createMemoryStore()
  const task = seedTask(store)

  // 旧调用方不传 running：回退到 created 派生，并带回暂停/队列位。
  const idle = snapshotOf(store, task, codeAuditProfile).task
  assert.equal(idle.displayStatus, 'created')
  assert.equal(idle.status, 'created')
  assert.equal(idle.paused, false)
  assert.equal(idle.queued, false)

  // 引擎在跑 → running。
  assert.equal(snapshotOf(store, task, codeAuditProfile, { running: true }).task.displayStatus, 'running')

  // 暂停位压过引擎运行态。
  const paused = seedTask(store, { paused: true })
  assert.equal(snapshotOf(store, paused, codeAuditProfile, { running: true }).task.displayStatus, 'paused')

  // 终态压过暂停位与引擎态。
  const done = seedTask(store, { status: 'done', paused: true })
  assert.equal(snapshotOf(store, done, codeAuditProfile, { running: true }).task.displayStatus, 'done')

  // 队列位在引擎未跑时生效，引擎一跑就不再显示 queued。
  const queued = seedTask(store, { queued: true })
  assert.equal(snapshotOf(store, queued, codeAuditProfile).task.displayStatus, 'queued')
  assert.equal(snapshotOf(store, queued, codeAuditProfile, { running: true }).task.displayStatus, 'running')

  // 旧任务（只有 state）经 snapshot 读时派生为 paused。
  const legacy = seedTask(store, { state: 'paused', status: undefined, paused: undefined, queued: undefined })
  assert.equal(snapshotOf(store, legacy, codeAuditProfile).task.displayStatus, 'paused')
})

test('snapshotOf 目标词表：proven → met，asserted 保留', () => {
  const store = createMemoryStore()
  const task = seedTask(store)
  for (const [state, text] of [['proven', '已证实目标'], ['asserted', '未证实目标'], ['open', '进行中目标']]) {
    store.putNode(buildNode({ taskId: task.id, kind: 'goal', state, payload: { text } }))
  }

  const goals = snapshotOf(store, task, codeAuditProfile).goals
  assert.deepEqual(
    goals.map((goal) => [goal.text, goal.state]),
    [['已证实目标', 'met'], ['未证实目标', 'asserted'], ['进行中目标', 'open']],
  )
  // client 的 met 统计在 proven→met 之后才正确。
  assert.equal(goals.filter((goal) => goal.state === 'met').length, 1)
})

