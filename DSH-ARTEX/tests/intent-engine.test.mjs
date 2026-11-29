import test from 'node:test'
import assert from 'node:assert/strict'
import { createEngine } from '../src/engine.js'
import { createMemoryStore } from '../src/store.js'
import { buildNode, buildTask } from '../src/model.js'
import { registerCommands } from '../src/commands.js'

// No `report`: finish() then skips report-file writes.
const PROFILE = {
  id: 'code-audit',
  title: '测试 profile',
  coverageUnit: 'file',
  prompts: {},
}

function budget(overrides = {}) {
  return { maxRounds: 1, maxIntents: 10, maxWallclockMs: 600000, workers: 1, ...overrides }
}

function makeTask(store, overrides = {}) {
  const task = {
    ...buildTask({
      sessionId: 's1',
      profile: 'code-audit',
      target: 'fixtures/chain-demo',
      budget: budget(),
    }),
    ...overrides,
  }
  store.putTask(task)
  return task
}

/**
 * Fake subagents. `handler(spec)` returns the activation result promise, so a
 * test can observe the claim mid-flight, resolve, or reject with a timeout.
 * @param {Function} [handler] - per-activation result factory.
 * @returns {object} fake subagents service with call records.
 */
function createFakeSubagents(handler) {
  const calls = []
  const fake = {
    calls,
    startActivation(spec) {
      calls.push(spec)
      return Promise.resolve({ result: handler ? handler(spec) : Promise.resolve() })
    },
  }
  return fake
}

function harness(handler) {
  const store = createMemoryStore()
  const fake = createFakeSubagents(handler)
  const state = {
    ctx: { subagents: fake },
    settings: { digest: false, noProgressRounds: 3 },
    profiles: { 'code-audit': PROFILE },
    storePromise: Promise.resolve(store),
  }
  return { store, fake, state, engine: createEngine(state) }
}

function makeAgent(id = 's1') {
  const injected = []
  return {
    id,
    session: { cwd: null },
    status: 'idle',
    model: { current: () => ({ provider: 'fake', model: 'fake' }), select() {} },
    inject(message) {
      injected.push(message)
    },
    injected,
  }
}

function commandHarness({ store, engine, state }) {
  let definition
  registerCommands({
    ctx: { commands: { register(value) { definition = value } } },
    settings: state.settings,
    storePromise: state.storePromise,
    profiles: state.profiles,
    engine,
  })
  return definition
}

async function waitFor(predicate, label, timeoutMs = 3000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function timeoutError() {
  return Object.assign(new Error('worker timed out'), { name: 'TimeoutError' })
}

test('engine 只从 open 领取：CAS 到 running，无 finish_work 落 blocked', async () => {
  let task
  let intent
  const observed = []
  const { store, fake, engine } = harness((spec) => {
    if (spec.label === 'explore-worker') {
      const live = store.getNode(intent.id)
      observed.push({ state: live.state, claimedBy: live.payload.claimedBy })
    }
    return Promise.resolve()
  })
  task = makeTask(store)
  intent = buildNode({ taskId: task.id, kind: 'intent', state: 'open', payload: { summary: '检查路由' } })
  await store.putNode(intent)

  assert.equal(await engine.start(task.id, makeAgent()), true)
  await waitFor(() => !engine.running(task.id), 'run settle')

  // The worker prompt is built from a claimed node, not from `open`.
  assert.deepEqual(observed, [{ state: 'running', claimedBy: task.id }])
  assert.equal(fake.calls.filter((spec) => spec.label === 'explore-worker').length, 1)

  const settled = store.getNode(intent.id)
  assert.equal(settled.state, 'blocked')
  assert.equal(settled.payload.claimedBy, task.id)
  assert.match(settled.payload.note, /without finish_work/)
  assert.equal(store.listNodes(task.id).some((node) => node.state === 'queued'), false)
  assert.equal(store.getTask(task.id).status, 'done')
})

test('worker error.name 为 TimeoutError 时落 exhausted', async () => {
  const { store, engine } = harness((spec) => (
    spec.label === 'explore-worker' ? Promise.reject(timeoutError()) : Promise.resolve()
  ))
  const task = makeTask(store)
  const intent = buildNode({ taskId: task.id, kind: 'intent', state: 'open', payload: { summary: '超时意图' } })
  await store.putNode(intent)

  assert.equal(await engine.start(task.id, makeAgent()), true)
  await waitFor(() => !engine.running(task.id), 'timeout settle')

  const settled = store.getNode(intent.id)
  assert.equal(settled.state, 'exhausted')
  assert.match(settled.payload.note, /timed out/)
})

test('worker 非超时错误落 blocked', async () => {
  const { store, engine } = harness((spec) => (
    spec.label === 'explore-worker' ? Promise.reject(new Error('boom')) : Promise.resolve()
  ))
  const task = makeTask(store)
  const intent = buildNode({ taskId: task.id, kind: 'intent', state: 'open', payload: { summary: '报错意图' } })
  await store.putNode(intent)

  assert.equal(await engine.start(task.id, makeAgent()), true)
  await waitFor(() => !engine.running(task.id), 'error settle')

  const settled = store.getNode(intent.id)
  assert.equal(settled.state, 'blocked')
  assert.match(settled.payload.note, /worker error: boom/)
})

test('worker 仅 signal.reason 为 TimeoutError 时落 exhausted', async () => {
  const originalTimeout = AbortSignal.timeout
  // The production worker deadline is 15 minutes; an already-aborted timeout
  // signal exercises the same branch deterministically. The thrown error is an
  // AbortError, so only `signal.reason` can identify the timeout.
  AbortSignal.timeout = () => AbortSignal.abort(timeoutError())
  try {
    const { store, engine } = harness((spec) => {
      if (spec.label !== 'explore-worker') return Promise.resolve()
      assert.equal(spec.signal.reason?.name, 'TimeoutError')
      return Promise.reject(Object.assign(new Error('worker aborted'), { name: 'AbortError' }))
    })
    const task = makeTask(store)
    const intent = buildNode({ taskId: task.id, kind: 'intent', state: 'open', payload: { summary: '信号超时' } })
    await store.putNode(intent)

    assert.equal(await engine.start(task.id, makeAgent()), true)
    await waitFor(() => !engine.running(task.id), 'signal timeout settle')

    assert.equal(store.getNode(intent.id).state, 'exhausted')
  } finally {
    AbortSignal.timeout = originalTimeout
  }
})

test('planner activation reject：任务 failed，残留 running intent 置 stopped', async () => {
  const { store, engine } = harness((spec) => (
    spec.label === 'explore-planner' ? Promise.reject(new Error('planner exploded')) : Promise.resolve()
  ))
  const task = makeTask(store)
  const running = buildNode({ taskId: task.id, kind: 'intent', state: 'running' })
  await store.putNode(running)

  assert.equal(await engine.start(task.id, makeAgent()), true)
  await waitFor(() => !engine.running(task.id), 'failed settle')

  const failed = store.getTask(task.id)
  assert.equal(failed.status, 'failed')
  assert.match(failed.stoppedReason, /engine error: planner exploded/)
  assert.equal(store.getNode(running.id).state, 'stopped')
  assert.match(store.getNode(running.id).payload.note, /task failed/)
})

test('planner overview 的 facts 与 recentFacts 排除 origin', async () => {
  const prompts = []
  const { store, engine } = harness((spec) => {
    if (spec.label === 'explore-planner') prompts.push(spec.prompt[0].text)
    return Promise.resolve()
  })
  const task = makeTask(store)
  await store.putNode(buildNode({
    taskId: task.id,
    kind: 'fact',
    state: 'origin',
    payload: { summary: '任务根摘要-不应出现' },
  }))
  await store.putNode(buildNode({
    taskId: task.id,
    kind: 'fact',
    state: 'confirmed',
    payload: { summary: '真实事实-应出现' },
  }))

  assert.equal(await engine.start(task.id, makeAgent()), true)
  await waitFor(() => !engine.running(task.id), 'overview settle')

  assert.equal(prompts.length, 1)
  assert.match(prompts[0], /"facts": 1/)
  assert.equal(prompts[0].includes('任务根摘要-不应出现'), false)
  assert.equal(prompts[0].includes('真实事实-应出现'), true)
})

test('任务收尾把残留 open/running/paused 置 stopped，已结算的不动', async () => {
  const { store, engine } = harness()
  const task = makeTask(store)
  const open = buildNode({ taskId: task.id, kind: 'intent', state: 'open' })
  const running = buildNode({ taskId: task.id, kind: 'intent', state: 'running' })
  const paused = buildNode({ taskId: task.id, kind: 'intent', state: 'paused' })
  const done = buildNode({ taskId: task.id, kind: 'intent', state: 'done' })
  for (const node of [open, running, paused, done]) await store.putNode(node)

  await engine.finalize(task.id, 'done', 'user')

  for (const node of [open, running, paused]) {
    const settled = store.getNode(node.id)
    assert.equal(settled.state, 'stopped')
    assert.match(settled.payload.note, /task done/)
  }
  assert.equal(store.getNode(done.id).state, 'done')
  assert.equal(store.getTask(task.id).status, 'done')
})

test('pause 把 running 置 paused；resume 重开为 open 并重新领取', async () => {
  const { store, engine, state } = harness()
  const task = makeTask(store, { budget: budget({ maxRounds: 2 }) })
  const intent = buildNode({ taskId: task.id, kind: 'intent', state: 'running', payload: { summary: '被打断' } })
  await store.putNode(intent)
  const agent = makeAgent()
  const command = commandHarness({ store, engine, state })

  const pausedTask = await engine.pause(task.id)
  assert.equal(pausedTask.paused, true)
  assert.equal(store.getNode(intent.id).state, 'paused')

  const result = await command.handler({ agent, rawInput: 'resume' })
  assert.equal(result.kind, 'success', result.text)
  await waitFor(() => !engine.running(task.id), 'resumed run settle')

  const resumed = store.getNode(intent.id)
  assert.equal(resumed.state, 'blocked')
  assert.equal(resumed.payload.claimedBy, task.id)
  assert.equal(store.getTask(task.id).status, 'done')
})

test('旧 queued 意图可被引擎当 open 领取，领取后不再留 queued', async () => {
  let intent
  const observed = []
  const { store, engine } = harness((spec) => {
    if (spec.label === 'explore-worker') {
      const live = store.getNode(intent.id)
      observed.push({ state: live.state, claimedBy: live.payload.claimedBy })
    }
    return Promise.resolve()
  })
  const task = makeTask(store)
  intent = buildNode({ taskId: task.id, kind: 'intent', state: 'queued', payload: { summary: '旧前沿' } })
  await store.putNode(intent)

  assert.equal(await engine.start(task.id, makeAgent()), true)
  await waitFor(() => !engine.running(task.id), 'legacy run settle')

  assert.deepEqual(observed, [{ state: 'running', claimedBy: task.id }])
  assert.equal(store.getNode(intent.id).state, 'blocked')
  assert.equal(store.listNodes(task.id).some((node) => node.state === 'queued'), false)
})

test('deleted 意图不会被领取，也不被收尾改写', async () => {
  const { store, fake, engine } = harness()
  const task = makeTask(store)
  const deleted = buildNode({ taskId: task.id, kind: 'intent', state: 'deleted' })
  await store.putNode(deleted)

  assert.equal(await engine.start(task.id, makeAgent()), true)
  await waitFor(() => !engine.running(task.id), 'run settle')

  assert.equal(fake.calls.filter((spec) => spec.label === 'explore-worker').length, 0)
  assert.equal(store.getNode(deleted.id).state, 'deleted')
})

test('已有 running 意图不会被再次领取，并在收尾时落 stopped', async () => {
  const { store, fake, engine } = harness()
  const task = makeTask(store)
  const running = buildNode({ taskId: task.id, kind: 'intent', state: 'running' })
  await store.putNode(running)

  assert.equal(await engine.start(task.id, makeAgent()), true)
  await waitFor(() => !engine.running(task.id), 'run settle')

  // No open claim existed, so only the planner ran; the stale claim stopped.
  assert.equal(fake.calls.filter((spec) => spec.label === 'explore-worker').length, 0)
  assert.equal(store.getNode(running.id).state, 'stopped')
})
