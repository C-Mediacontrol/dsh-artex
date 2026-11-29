import test from 'node:test'
import assert from 'node:assert/strict'
import { buildNode } from '../src/model.js'
import { createMemoryStore } from '../src/store.js'
import { createTask, originOf } from '../src/taskops.js'
import { registerTools } from '../src/tools.js'

const PROFILE = {
  id: 'code-audit',
  coverageUnit: 'file',
  normalizeKey: (_kind, value) => value,
  findingSeverity: ['critical', 'high', 'medium', 'low', 'info'],
  prompts: {},
}

function setup() {
  const store = createMemoryStore()
  const definitions = []
  const state = {
    ctx: { tools: { register(definition) { definitions.push(definition) } } },
    settings: {},
    storePromise: Promise.resolve(store),
    profiles: { 'code-audit': PROFILE },
    engine: { start: async () => false, running: () => false },
  }
  registerTools(state)
  return { store, definitions }
}

async function makeTask(store, goals = ['审计鉴权']) {
  const created = await createTask(store, {
    sessionId: 's1',
    cwd: null,
    target: 'fixtures/chain-demo',
    description: '测试任务',
    profileId: 'code-audit',
    goals,
    hints: [],
    budget: { maxRounds: 2, maxIntents: 10, maxWallclockMs: 60000, workers: 1 },
    source: 'user',
  })
  return created.task
}

async function call(definitions, name, args, agentId = 'worker-1') {
  const definition = definitions.find((candidate) => candidate.name === name)
  assert.ok(definition, `missing tool ${name}`)
  const text = await definition.execute(args, { agent: { id: agentId, session: {} } })
  return JSON.parse(text)
}

async function createIntent(store, taskId, summary) {
  const node = buildNode({ taskId, kind: 'intent', state: 'open', payload: { summary } })
  await store.putNode(node)
  return node.id
}

async function makeRunningIntent(store, taskId, summary) {
  const id = await createIntent(store, taskId, summary)
  assert.equal(await store.compareAndSetIntent(id, 'open', 'running'), true)
  return id
}

test('explore_create_intents 初始 state=open，并挂到 goal 的 spawns 边', async () => {
  const { store, definitions } = setup()
  const task = await makeTask(store)

  const out = await call(definitions, 'explore_create_intents', {
    taskId: task.id,
    intents: JSON.stringify([{ summary: '检查路由鉴权' }]),
  }, 'planner-1')

  assert.equal(out.created, 1)
  const intent = store.getNode(out.intents[0].id)
  assert.equal(intent.kind, 'intent')
  assert.equal(intent.state, 'open')
  const goal = store.listNodes(task.id).find((node) => node.kind === 'goal')
  const edge = store.listEdges(task.id)
    .find((candidate) => candidate.relation === 'spawns'
      && candidate.from === goal.id
      && candidate.to === intent.id)
  assert.ok(edge)
})

test('record_fact/record_finding 只接受 running', async () => {
  const { store, definitions } = setup()
  const task = await makeTask(store)
  const open = await createIntent(store, task.id, '未领取')

  const rejectedFact = await call(definitions, 'explore_record_fact', {
    taskId: task.id,
    intentId: open,
    summary: '不该写入',
  })
  assert.equal(rejectedFact.recorded, false)
  assert.match(rejectedFact.error, /not running/)
  assert.equal((await call(definitions, 'explore_record_finding', {
    taskId: task.id,
    intentId: open,
    title: '不该写入',
    severity: 'high',
    evidence: 'e',
  })).recorded, false)

  // Claim first, then the worker tools accept the write.
  assert.equal(await store.compareAndSetIntent(open, 'open', 'running'), true)
  const fact = await call(definitions, 'explore_record_fact', {
    taskId: task.id,
    intentId: open,
    summary: 'guard 缺少会话校验',
    evidence: 'src/auth/guard.js:12',
  })
  assert.equal(fact.recorded, true)
  const factNode = store.getNode(fact.factId)
  assert.equal(factNode.state, 'confirmed')
  assert.equal(factNode.kind, 'fact')
  assert.equal(factNode.ownerIntentId, open)
  const yields = store.listEdges(task.id)
    .find((edge) => edge.relation === 'yields' && edge.from === open && edge.to === fact.factId)
  assert.ok(yields)

  const finding = await call(definitions, 'explore_record_finding', {
    taskId: task.id,
    intentId: open,
    title: '上传未鉴权',
    severity: 'critical',
    evidence: 'src/api/uploads.js:20',
  })
  assert.equal(finding.recorded, true)
  assert.equal(store.getNode(finding.findingId).kind, 'finding')
})

test('explore_finish_work 只接受 running；done/blocked/failed 的映射', async () => {
  const { store, definitions } = setup()
  const task = await makeTask(store)
  const old = await createIntent(store, task.id, '已完成')

  const notRunning = await call(definitions, 'explore_finish_work', {
    intentId: old,
    outcome: 'done',
  })
  assert.equal(notRunning.finished, false)
  assert.match(notRunning.error, /not running/)

  const done = await makeRunningIntent(store, task.id, '正常结束')
  const settled = await call(definitions, 'explore_finish_work', {
    intentId: done,
    outcome: 'done',
    note: '完成',
  })
  assert.deepEqual(settled, { finished: true, intentId: done, state: 'done' })
  assert.equal(store.getNode(done).payload.finishedAt !== undefined, true)

  // A settled claim can no longer be finished again.
  const again = await call(definitions, 'explore_finish_work', { intentId: done, outcome: 'done' })
  assert.equal(again.finished, false)
  assert.match(again.error, /not running/)

  const blocked = await makeRunningIntent(store, task.id, '出错')
  assert.equal((await call(definitions, 'explore_finish_work', {
    intentId: blocked,
    outcome: 'blocked',
  })).state, 'blocked')

  // Legacy `failed` is accepted but written as `blocked`.
  const legacy = await makeRunningIntent(store, task.id, '旧失败词')
  const mapped = await call(definitions, 'explore_finish_work', {
    intentId: legacy,
    outcome: 'failed',
  })
  assert.equal(mapped.state, 'blocked')
  assert.equal(store.getNode(legacy).state, 'blocked')

  const invalid = await makeRunningIntent(store, task.id, '非法结论')
  const rejected = await call(definitions, 'explore_finish_work', {
    intentId: invalid,
    outcome: 'exhausted',
  })
  assert.equal(rejected.finished, false)
  assert.equal(store.getNode(invalid).state, 'running')
})

test('explore_run_worker 仍是废弃占位，不领取任何 intent', async () => {
  const { store, definitions } = setup()
  const task = await makeTask(store)
  const intent = await createIntent(store, task.id, '不应被领取')

  const out = await call(definitions, 'explore_run_worker', {
    taskId: task.id,
    intentId: intent,
  }, 'planner-1')
  assert.equal(out.ran, false)
  assert.match(out.error, /dispatched by the engine/)
  assert.equal(store.getNode(intent).state, 'open')

  const claim = await call(definitions, 'explore_claim_intent', { taskId: task.id }, 'worker-2')
  assert.equal(claim.intent, null)
  assert.match(claim.note, /Deprecated/)
  assert.match(claim.note, /compare-and-set/)
  assert.equal(store.getNode(intent).state, 'open')
})

test('explore_prove_goal 拒绝 origin/dismissed 作为证据，不写 proves 边、不置 proven', async () => {
  const { store, definitions } = setup()
  const task = await makeTask(store)
  const goal = store.listNodes(task.id).find((node) => node.kind === 'goal')
  const origin = originOf(store, task.id)

  const rejected = await call(definitions, 'explore_prove_goal', {
    goalId: goal.id,
    evidenceId: origin.id,
  }, 'planner-1')
  assert.equal(rejected.proven, false)
  assert.match(rejected.error, /confirmed/)
  assert.equal(store.getNode(goal.id).state, 'open')
  assert.equal(store.listEdges(task.id).some((edge) => edge.relation === 'proves'), false)

  const dismissed = buildNode({
    taskId: task.id,
    kind: 'fact',
    state: 'dismissed',
    payload: { summary: '已撤回的结论' },
  })
  await store.putNode(dismissed)
  const dismissedOut = await call(definitions, 'explore_prove_goal', {
    goalId: goal.id,
    evidenceId: dismissed.id,
  }, 'planner-1')
  assert.equal(dismissedOut.proven, false)
  assert.match(dismissedOut.error, /confirmed/)
  assert.equal(store.listEdges(task.id).some((edge) => edge.relation === 'proves'), false)

  // A confirmed fact is still a valid proof.
  const confirmed = buildNode({
    taskId: task.id,
    kind: 'fact',
    state: 'confirmed',
    payload: { summary: '可证明目标的观察' },
  })
  await store.putNode(confirmed)
  const proven = await call(definitions, 'explore_prove_goal', {
    goalId: goal.id,
    evidenceId: confirmed.id,
  }, 'planner-1')
  assert.equal(proven.proven, true)
  assert.deepEqual(proven.provesEdge, { from: confirmed.id, to: goal.id })
  assert.equal(store.getNode(goal.id).state, 'proven')
  assert.equal(
    store.listEdges(task.id).some((edge) => edge.relation === 'proves'
      && edge.from === confirmed.id
      && edge.to === goal.id),
    true,
  )
})

test('explore_upsert_entity 并发同一 key：锁内回查只产生一个实体', async () => {
  const { store, definitions } = setup()
  const task = await makeTask(store)
  const originalPut = store.putEntity
  // Publish the entity after a tick: with a pre-lock index both workers read
  // "no entity" before the first write lands and each creates its own row.
  store.putEntity = async (row) => {
    await new Promise((resolve) => setTimeout(resolve, 10))
    return originalPut(row)
  }
  try {
    const args = { taskId: task.id, kind: 'file', key: 'src/race.js' }
    const [first, second] = await Promise.all([
      call(definitions, 'explore_upsert_entity', args, 'worker-1'),
      call(definitions, 'explore_upsert_entity', args, 'worker-2'),
    ])
    assert.ok(first.entity?.id)
    // One logical `(kind, key)` is one entity: the second upsert merges into the
    // row the first one published instead of inventing a sibling.
    assert.equal(first.entity.id, second.entity.id)
    assert.equal(store.listEntities(task.id).length, 1)
  } finally {
    store.putEntity = originalPut
  }
})

test('explore_overview 的事实计数排除 origin', async () => {
  const { store, definitions } = setup()
  const task = await makeTask(store)

  const empty = await call(definitions, 'explore_overview', { taskId: task.id }, 's1')
  assert.equal(empty.counts.facts, 0)

  await store.putNode(buildNode({
    taskId: task.id,
    kind: 'fact',
    state: 'confirmed',
    payload: { summary: '真实观察' },
  }))
  const counted = await call(definitions, 'explore_overview', { taskId: task.id }, 's1')
  assert.equal(counted.counts.facts, 1)
})

test('explore_start 的 description 进入 buildTask 并成为 origin summary', async () => {
  const { store, definitions } = setup()
  const out = await call(definitions, 'explore_start', {
    target: 'fixtures/chain-demo',
    description: '审计上传链路',
    goals: JSON.stringify(['审计上传']),
  }, 's_owner')

  assert.equal(out.started, false)
  const task = store.getTask(out.taskId)
  assert.equal(task.description, '审计上传链路')
  assert.equal(originOf(store, task.id).payload.summary, '审计上传链路')
})
