import test from 'node:test'
import assert from 'node:assert/strict'
import { createEngine } from '../src/engine.js'
import { createMemoryStore } from '../src/store.js'
import { buildNode, buildTask } from '../src/model.js'
import { reviveTask } from '../src/taskops.js'
import { registerCommands } from '../src/commands.js'
import { isTerminal } from '../src/task-status.js'

// No `report`: finish() then skips report-file writes, and the lifecycle
// assertions do not depend on the filesystem.
const PROFILE = {
  id: 'code-audit',
  title: '测试 profile',
  coverageUnit: 'file',
  prompts: {},
}

function budget(overrides = {}) {
  return { maxRounds: 1, maxIntents: 5, maxWallclockMs: 600000, workers: 1, ...overrides }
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
 * Fake subagents whose planner activations can be held open. `auto` resolves
 * every new activation immediately; `releaseAll` resolves the held ones.
 * `result(spec)` may override the resolved value per activation.
 * @returns {object} fake service with call records.
 */
function createFakeSubagents() {
  const calls = []
  const pending = []
  const fake = {
    calls,
    auto: true,
    result: null,
    startActivation(spec) {
      const call = { spec, resolve: null }
      const result = new Promise((resolve) => {
        call.resolve = resolve
      })
      calls.push(call)
      pending.push(call)
      if (fake.auto) call.resolve(fake.result?.(spec))
      return Promise.resolve({ result })
    },
    releaseAll(value) {
      for (const call of pending.splice(0)) call.resolve(value)
    },
  }
  return fake
}

function harness() {
  const store = createMemoryStore()
  const fake = createFakeSubagents()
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

/**
 * Register the real `/explore` command against a fake command registry so the
 * resume/stop/goal paths are exercised without a host context.
 * @param {object} options - store, engine and plugin state.
 * @returns {object} registered command definition.
 */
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

test('正常 run → done：写终态、finishedAt 与兼容镜像', async () => {
  const { store, fake, engine } = harness()
  const task = makeTask(store, { budget: budget({ maxRounds: 1 }) })

  assert.equal(await engine.start(task.id, makeAgent()), true)
  await waitFor(() => !engine.running(task.id), 'run settle')

  const done = store.getTask(task.id)
  assert.equal(done.status, 'done')
  assert.equal(done.state, 'done')
  assert.equal(done.paused, false)
  assert.equal(done.queued, false)
  assert.equal(done.stoppedReason, 'max_rounds')
  assert.equal(typeof done.finishedAt, 'string')
  assert.equal(isTerminal(done), true)
  assert.ok(fake.calls.length >= 1)
})

test('pause → resume：替换忽略 abort 的 zombie run，且不写矛盾镜像', async () => {
  const { store, fake, engine, state } = harness()
  fake.auto = false
  const task = makeTask(store, { budget: budget({ maxRounds: 3 }) })
  const agent = makeAgent()
  const command = commandHarness({ store, engine, state })

  assert.equal(await engine.start(task.id, agent), true)
  await waitFor(() => fake.calls.length === 1, 'first planner round')
  await engine.pause(task.id)

  const paused = store.getTask(task.id)
  assert.equal(paused.paused, true)
  assert.equal(paused.state, 'paused')
  // The fake planner ignores the abort, so pause leaves the stale run behind.
  assert.equal(engine.running(task.id), true)

  const result = await command.handler({ agent, rawInput: 'resume' })
  assert.equal(result.kind, 'success', result.text)
  await waitFor(() => fake.calls.length >= 2, 'replacement planner round')

  const resumed = store.getTask(task.id)
  assert.equal(resumed.paused, false)
  // The historical bug wrote state:'paused' while clearing paused.
  assert.notEqual(resumed.state, 'paused')

  fake.auto = true
  fake.releaseAll()
  await waitFor(() => !engine.running(task.id), 'resumed run settle')

  const done = store.getTask(task.id)
  assert.equal(done.status, 'done')
  assert.equal(isTerminal(done), true)
  assert.ok(fake.calls.length >= 2)
})

test('start 写入失败只清理自己的 run，不误删接管的新 run', async () => {
  const { store, fake, engine } = harness()
  // A suspended planner keeps the replacement run registered for inspection.
  fake.auto = false
  const task = makeTask(store, { budget: budget() })

  let failed = false
  const originalPutTask = store.putTask
  store.putTask = async (row) => {
    // Fail only the first reservation write, after a tick so the replacement
    // start is already queued behind it (mutations of one task are serialized).
    if (!failed && row.state === 'running') {
      failed = true
      await new Promise((resolve) => setTimeout(resolve, 5))
      throw new Error('simulated write failure')
    }
    return originalPutTask(row)
  }

  const first = engine.start(task.id, makeAgent())
  await new Promise((resolve) => setTimeout(resolve, 1))
  assert.equal(engine.running(task.id), true)

  // Abort the reservation without persisting a pause, so a replacement run is
  // admitted (the same path resume takes for a zombie run).
  engine.stop(task.id)
  const replacement = engine.start(task.id, makeAgent())
  assert.equal(await first, false)
  assert.equal(await replacement, true)
  assert.equal(engine.running(task.id), true)
  // The failed reservation settles late; identity-guarded cleanup must not
  // delete the replacement run that now owns the task id.
  assert.equal(engine.running(task.id), true)

  engine.shutdown()
  fake.releaseAll()
})

test('stop：中止运行并落 done（user）', async () => {
  const { store, fake, engine, state } = harness()
  fake.auto = false
  const task = makeTask(store, { budget: budget({ maxRounds: 3 }) })
  const agent = makeAgent()
  const command = commandHarness({ store, engine, state })

  assert.equal(await engine.start(task.id, agent), true)
  await waitFor(() => fake.calls.length === 1, 'planner round')

  const result = await command.handler({ agent, rawInput: 'stop' })
  assert.equal(result.kind, 'success', result.text)

  const stopped = store.getTask(task.id)
  assert.equal(stopped.status, 'done')
  assert.equal(stopped.stoppedReason, 'user')
  assert.equal(stopped.paused, false)
  assert.equal(stopped.queued, false)
  assert.equal(typeof stopped.finishedAt, 'string')

  fake.releaseAll()
  await waitFor(() => !engine.running(task.id), 'stopped run settle')
})

test('wallclock timeout 使用 startedAt 而非 createdAt', async () => {
  const { store, fake, engine } = harness()
  const task = makeTask(store, {
    // createdAt is now, so a deadline anchored on it would not expire.
    createdAt: new Date().toISOString(),
    startedAt: new Date(Date.now() - 5000).toISOString(),
    budget: budget({ maxRounds: 5, maxWallclockMs: 1000 }),
  })

  assert.equal(await engine.start(task.id, makeAgent()), true)
  await waitFor(() => !engine.running(task.id), 'timeout settle')

  const timedOut = store.getTask(task.id)
  assert.equal(timedOut.status, 'timeout')
  assert.equal(timedOut.state, 'timeout')
  assert.equal(timedOut.stoppedReason, 'wallclock')
  assert.equal(timedOut.finishedAt !== null, true)
  assert.equal(fake.calls.length, 0)
})

test('legacy 归一：旧 stopped 视为终态，旧 running 可启动', async () => {
  const { store, engine } = harness()
  const createdAt = new Date().toISOString()
  store.putTask({
    id: 'task_legacy_stopped',
    sessionId: 's2',
    target: 'fixtures/chain-demo',
    profile: 'code-audit',
    state: 'stopped',
    rounds: 0,
    createdAt,
    budget: budget(),
  })
  assert.equal(store.getTask('task_legacy_stopped').status, 'done')
  assert.equal(await engine.start('task_legacy_stopped', makeAgent('s2')), false)

  store.putTask({
    id: 'task_legacy_running',
    sessionId: 's3',
    target: 'fixtures/chain-demo',
    profile: 'code-audit',
    state: 'running',
    rounds: 0,
    createdAt,
    budget: budget({ maxRounds: 1 }),
  })
  assert.equal(store.getTask('task_legacy_running').status, 'created')
  assert.equal(await engine.start('task_legacy_running', makeAgent('s3')), true)
  await waitFor(() => !engine.running('task_legacy_running'), 'legacy run settle')
  assert.equal(store.getTask('task_legacy_running').status, 'done')
})

test('复活 timeout：刷新 startedAt 后至少进入一轮 planner', async () => {
  const { store, fake, engine } = harness()
  const oldStart = new Date(Date.now() - 60000).toISOString()
  const task = makeTask(store, {
    status: 'timeout',
    state: 'timeout',
    paused: false,
    queued: false,
    stoppedReason: 'wallclock',
    rounds: 4,
    startedAt: oldStart,
    finishedAt: new Date(Date.now() - 59000).toISOString(),
    reportPath: 'C:/reports/old-timeout.md',
    budget: budget({ maxRounds: 4, maxIntents: 10, maxWallclockMs: 1000 }),
  })

  assert.equal(isTerminal(store.getTask(task.id)), true)
  const revived = await reviveTask(store, task)
  assert.equal(revived.status, 'created')
  assert.equal(revived.state, 'created')
  assert.equal(revived.rounds, 0)
  assert.equal(revived.paused, false)
  assert.equal(revived.queued, false)
  assert.equal(revived.finishedAt, null)
  assert.equal(revived.stoppedReason, null)
  // A revived task must not advertise the previous window's report.
  assert.equal(revived.reportPath, null)
  // A timeout is not a budget exhaustion: the round cap stays as configured.
  assert.equal(revived.budget.maxRounds, 4)
  assert.ok(Date.parse(revived.startedAt) > Date.parse(oldStart))

  assert.equal(await engine.start(revived.id, makeAgent()), true)
  await waitFor(() => !engine.running(revived.id), 'revived timeout run settle')

  const done = store.getTask(revived.id)
  // Without the startedAt refresh the loop would settle as timeout with 0 rounds.
  assert.notEqual(done.status, 'timeout')
  assert.ok(fake.calls.length >= 1)
})

test('复活预算耗尽：扩 maxRounds/maxIntents 后至少进入一轮 planner', async () => {
  const { store, fake, engine } = harness()
  const task = makeTask(store, {
    status: 'done',
    state: 'done',
    paused: false,
    queued: false,
    stoppedReason: 'max_intents',
    rounds: 1,
    finishedAt: new Date().toISOString(),
    budget: budget({ maxRounds: 1, maxIntents: 1 }),
  })
  store.putNode(buildNode({
    taskId: task.id,
    kind: 'intent',
    state: 'done',
    payload: { summary: '旧意图' },
  }))

  const revived = await reviveTask(store, task)
  assert.equal(revived.status, 'created')
  assert.equal(revived.rounds, 0)
  assert.equal(revived.budget.maxRounds, 2) // rounds (1) + old maxRounds (1)
  assert.equal(revived.budget.maxIntents, 2) // intents (1) + old maxIntents (1)
  assert.equal(revived.finishedAt, null)

  assert.equal(await engine.start(revived.id, makeAgent()), true)
  await waitFor(() => !engine.running(revived.id), 'revived budget run settle')

  // Without the extension the loop would settle at max_intents with 0 rounds.
  assert.ok(fake.calls.length >= 1)
  assert.equal(store.getTask(revived.id).stoppedReason, 'max_rounds')
})

test('goal 追加复活 timeout 任务并重跑', async () => {
  const { store, fake, engine, state } = harness()
  fake.auto = false
  const oldStart = new Date(Date.now() - 60000).toISOString()
  const task = makeTask(store, {
    status: 'timeout',
    state: 'timeout',
    stoppedReason: 'wallclock',
    rounds: 2,
    startedAt: oldStart,
    budget: budget({ maxRounds: 2, maxWallclockMs: 1000 }),
  })
  const agent = makeAgent()
  const command = commandHarness({ store, engine, state })

  const result = await command.handler({ agent, rawInput: 'goal 继续审计鉴权' })
  assert.equal(result.kind, 'success', result.text)

  const revived = store.getTask(task.id)
  assert.notEqual(revived.status, 'timeout')
  assert.ok(Date.parse(revived.startedAt) > Date.parse(oldStart))

  await waitFor(() => fake.calls.length >= 1, 'revived goal planner round')
  fake.auto = true
  fake.releaseAll()
  await waitFor(() => !engine.running(task.id), 'revived goal run settle')
  assert.notEqual(store.getTask(task.id).status, 'timeout')
})

test('resume 刷新非终态 paused 的 startedAt：旧窗口不会先 timeout', async () => {
  const { store, fake, engine, state } = harness()
  fake.auto = false
  // Restart reconciliation parks a live task as `created/paused` but keeps the
  // previous `startedAt`; without the resume refresh the loop would recompute
  // the deadline from 60s ago and settle as timeout before round 1.
  const oldStart = new Date(Date.now() - 60000).toISOString()
  const task = makeTask(store, {
    status: 'created',
    state: 'created',
    paused: true,
    stoppedReason: 'interrupted by restart',
    rounds: 2,
    startedAt: oldStart,
    budget: budget({ maxRounds: 5, maxWallclockMs: 1000 }),
  })
  const agent = makeAgent()
  const command = commandHarness({ store, engine, state })

  const result = await command.handler({ agent, rawInput: 'resume' })
  assert.equal(result.kind, 'success', result.text)

  const resumed = store.getTask(task.id)
  assert.equal(resumed.paused, false)
  assert.ok(Date.parse(resumed.startedAt) > Date.parse(oldStart))
  await waitFor(() => fake.calls.length >= 1, 'resumed planner round')
  assert.notEqual(store.getTask(task.id).status, 'timeout')

  fake.auto = true
  fake.releaseAll()
  await waitFor(() => !engine.running(task.id), 'resumed run settle')
  assert.notEqual(store.getTask(task.id).status, 'timeout')
})

test('worker 被中断（stopReason=aborted）落 stopped，而不是 blocked', async () => {
  const { store, fake, engine } = harness()
  fake.result = (spec) => (spec.label === 'explore-worker' ? { stopReason: 'aborted' } : undefined)
  const task = makeTask(store, { budget: budget({ maxRounds: 1, maxIntents: 5 }) })
  const intent = buildNode({
    taskId: task.id,
    kind: 'intent',
    state: 'open',
    payload: { summary: '会被中断的意图' },
  })
  store.putNode(intent)

  assert.equal(await engine.start(task.id, makeAgent()), true)
  await waitFor(() => !engine.running(task.id), 'worker abort run settle')

  const settled = store.getNode(intent.id)
  // An interrupted turn is a stop: `blocked` would claim the worker failed.
  assert.equal(settled.state, 'stopped')
  assert.equal(settled.payload.note, 'worker interrupted')
  // The run itself still completed normally.
  assert.equal(store.getTask(task.id).status, 'done')
})
