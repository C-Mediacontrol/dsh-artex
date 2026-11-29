import test from 'node:test'
import assert from 'node:assert/strict'
import { buildNode, buildTask } from '../src/model.js'
import { createMemoryStore } from '../src/store.js'
import { addGoalNode, createTask, originOf } from '../src/taskops.js'
import { snapshotOf } from '../src/snapshot.js'
import { registerCommands } from '../src/commands.js'
import { codeAuditProfile } from '../src/profiles/code-audit.js'
import { docResearchProfile } from '../src/profiles/doc-research.js'

function creationSpec(overrides = {}) {
  return {
    sessionId: 's1',
    cwd: null,
    target: 'fixtures/chain-demo',
    description: '审计链式 demo 的鉴权与上传',
    profileId: 'code-audit',
    goals: ['审计鉴权', '审计上传'],
    hints: ['从路由入口开始'],
    budget: { maxRounds: 2, maxIntents: 10, maxWallclockMs: 60000, workers: 1 },
    source: 'user',
    ...overrides,
  }
}

function spawnsOf(store, taskId) {
  return store.listEdges(taskId).filter((edge) => edge.relation === 'spawns')
}

test('创建任务写唯一 origin fact，并为每个 goal 连 origin --spawns--> goal', async () => {
  const store = createMemoryStore()
  const created = await createTask(store, creationSpec())

  const origins = store.listNodes(created.task.id)
    .filter((node) => node.kind === 'fact' && node.state === 'origin')
  assert.equal(origins.length, 1)
  assert.equal(origins[0].id, created.origin.id)
  assert.equal(origins[0].payload.summary, '审计链式 demo 的鉴权与上传')
  assert.equal(originOf(store, created.task.id).id, created.origin.id)

  const spawns = spawnsOf(store, created.task.id)
  assert.equal(spawns.length, created.goals.length)
  assert.deepEqual(spawns.map((edge) => edge.from), created.goals.map(() => created.origin.id))
  assert.deepEqual(
    spawns.map((edge) => edge.to).sort(),
    created.goals.map((goal) => goal.id).sort(),
  )
  // Hints and the origin fact itself have no spawns edge.
  assert.equal(spawns.some((edge) => edge.to === created.origin.id), false)
})

test('description 为空时 origin summary 回退 target', async () => {
  const store = createMemoryStore()
  const created = await createTask(store, creationSpec({ description: '' }))
  assert.equal(created.origin.payload.summary, 'fixtures/chain-demo')
})

test('旧任务没有 origin 时不补写，追加 goal 只是少一条 spawns', async () => {
  const store = createMemoryStore()
  const task = buildTask({
    sessionId: 's_legacy',
    profile: 'code-audit',
    target: 'fixtures/chain-demo',
    budget: { maxRounds: 1, maxIntents: 5, maxWallclockMs: 60000, workers: 1 },
  })
  await store.putTask(task)

  const goal = await addGoalNode(store, task, '旧任务追加目标')
  assert.equal(originOf(store, task.id), null)
  assert.equal(store.listNodes(task.id).filter((node) => node.state === 'origin').length, 0)
  assert.equal(spawnsOf(store, task.id).length, 0)
  assert.equal(store.getNode(goal.id).kind, 'goal')
  assert.equal(store.getNode(goal.id).state, 'open')
})

test('已有 origin 的任务追加 goal 时补 spawns 边', async () => {
  const store = createMemoryStore()
  const created = await createTask(store, creationSpec({ goals: ['第一个目标'] }))

  const goal = await addGoalNode(store, created.task, '第二个目标', 'user')
  const spawns = spawnsOf(store, created.task.id)
  assert.equal(spawns.length, 2)
  const edge = spawns.find((candidate) => candidate.to === goal.id)
  assert.equal(edge.from, created.origin.id)
  assert.equal(store.getNode(goal.id).payload.text, '第二个目标')
})

test('origin 不计入 snapshot 的事实计数与列表；空任务 counts.facts=0', async () => {
  const store = createMemoryStore()
  const created = await createTask(store, creationSpec())

  let snapshot = snapshotOf(store, created.task, codeAuditProfile)
  assert.equal(snapshot.counts.facts, 0)
  assert.deepEqual(snapshot.facts, [])

  await store.putNode(buildNode({
    taskId: created.task.id,
    kind: 'fact',
    state: 'confirmed',
    payload: { summary: '真实观察' },
  }))
  snapshot = snapshotOf(store, created.task, codeAuditProfile)
  assert.equal(snapshot.counts.facts, 1)
  assert.deepEqual(snapshot.facts.map((fact) => fact.summary), ['真实观察'])
})

test('两个 profile 的报告事实统计排除 origin，origin 不进事实摘要', async () => {
  const store = createMemoryStore()
  const originSummary = 'ONLY-ORIGIN-SUMMARY-42'
  const created = await createTask(store, creationSpec({ description: originSummary }))

  const snapshot = {
    ...snapshotOf(store, created.task, codeAuditProfile),
    nodes: store.listNodes(created.task.id),
  }
  const codeReport = codeAuditProfile.report(created.task, snapshot)
  const docReport = docResearchProfile.report(created.task, snapshot)
  assert.match(codeReport, /事实：0/)
  assert.match(docReport, /事实：0/)
  // Task 8 titles the report with the task description, which is the same text
  // the origin node carries, so the summary may legitimately appear in the
  // title. It must never be counted or listed as a fact.
  assert.equal(codeReport.includes('## 事实摘要'), false)
  assert.equal(docReport.includes('## 事实摘要'), false)

  await store.putNode(buildNode({
    taskId: created.task.id,
    kind: 'fact',
    state: 'confirmed',
    payload: { summary: '真实事实摘要' },
  }))
  const withFact = {
    ...snapshotOf(store, created.task, codeAuditProfile),
    nodes: store.listNodes(created.task.id),
  }
  const codeWithFact = codeAuditProfile.report(created.task, withFact)
  assert.match(codeWithFact, /事实：1/)
  assert.equal(codeWithFact.includes('真实事实摘要'), true)
  assert.match(docResearchProfile.report(created.task, withFact), /事实：1/)
})

test('/explore start 的 --description 进入 buildTask 并成为 origin summary', async () => {
  const store = createMemoryStore()
  let definition
  registerCommands({
    ctx: { commands: { register(value) { definition = value } } },
    settings: { maxRounds: 1, maxIntents: 5, maxWallclockMs: 60000, workers: 1 },
    storePromise: Promise.resolve(store),
    profiles: { 'code-audit': codeAuditProfile },
    engine: { start: async () => false, running: () => false },
  })
  const agent = {
    id: 's_desc',
    session: { cwd: null },
    inject() {},
    followup() {},
    model: { current: () => ({ provider: 'fake', model: 'fake' }) },
  }

  const result = await definition.handler({
    agent,
    rawInput: 'start fixtures/chain-demo --description "审计上传入口" --goal "审计上传"',
  })
  assert.equal(result.kind, 'success', result.text)
  const task = store.taskForSession('s_desc')
  assert.equal(task.description, '审计上传入口')
  assert.equal(originOf(store, task.id).payload.summary, '审计上传入口')
})
