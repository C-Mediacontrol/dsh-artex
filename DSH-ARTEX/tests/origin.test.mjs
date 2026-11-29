import test from 'node:test'
import assert from 'node:assert/strict'
import { buildTask } from '../src/model.js'
import { createMemoryStore } from '../src/store.js'
import { addGoalNode, createTask, originOf } from '../src/taskops.js'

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
