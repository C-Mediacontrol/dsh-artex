/**
 * Task 4: independent retests, the verifier session and the result tools.
 *
 * The retest model is fixed by docs/research/artex-backend-concepts.md §5 and
 * spec §2.4: one active retest per finding, five row states, a three-value
 * verdict with an explicit empty sentinel, and exactly one finding write-back
 * (`completed && fixed → findings.status = fixed`). A retest runs in its own
 * verifier child session, not as an intent, so these tests drive it through the
 * engine's `startRetest` with a fake subagents service.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { apply } from '../src/plugin.js'
import { createEngine, settleVerifier } from '../src/engine.js'
import { buildTask, nowIso } from '../src/model.js'
import { createMemoryStore } from '../src/store.js'
import { createTask } from '../src/taskops.js'
import { registerTools } from '../src/tools.js'
import { getFinding, putFinding } from '../src/findings.js'
import {
  ACTIVE_RETEST_STATUSES,
  RETEST_VERDICTS,
  RetestError,
  createRetest,
  createRetestRecord,
  finishRetest,
  isRetestVerdict,
  recordVerdict,
  retestForSession,
  retestView,
  startRetest,
} from '../src/retests.js'

const RETESTS = '/dsh-explore/api/retests'
const ACTIVE_RETESTS = '/dsh-explore/api/retests/active'

const PROFILE = {
  id: 'code-audit',
  coverageUnit: 'file',
  normalizeKey: (_kind, value) => value,
  findingSeverity: ['critical', 'high', 'medium', 'low', 'info'],
  prompts: { verifier: '复核提示（profile）' },
}

// ── shared fixtures ────────────────────────────────────────────────────────

/**
 * Write one persisted finding business row.
 * @param {object} store - memory store.
 * @param {{id?: string, taskId?: string, severity?: string}} [options] - overrides.
 * @returns {Promise<object>} stored row.
 */
async function makeFinding(store, { id = 'f1', taskId = 't1', severity = 'high' } = {}) {
  await putFinding(store, {
    id,
    taskId,
    name: '上传未鉴权',
    vulnclass: 'upload-auth',
    severity,
    summary: '上传接口缺少会话校验',
    evidence: 'src/api/uploads.js:20',
    assetIds: ['ent_1'],
  })
  return getFinding(store, id)
}

/**
 * Create one task with the given constraints.
 * @param {object} store - memory store.
 * @param {object[]} [constraints] - allow/deny entries.
 * @returns {Promise<object>} task record.
 */
async function makeTask(store, constraints = []) {
  const created = await createTask(store, {
    sessionId: 's1',
    cwd: null,
    target: 'fixtures/chain-demo',
    description: '复测任务',
    profileId: 'code-audit',
    goals: ['复核上传链路'],
    hints: [],
    budget: { maxRounds: 2, maxIntents: 10, maxWallclockMs: 60000, workers: 1 },
    constraints,
    source: 'user',
  })
  return created.task
}

async function waitFor(predicate, label, timeoutMs = 3000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

// ── module: unique active + lifecycle ─────────────────────────────────────

test('复测唯一活跃：pending/running 时重复发起返回既有记录，结束后才允许新一轮', async () => {
  const store = createMemoryStore()
  await makeFinding(store)

  const first = await createRetest(store, { findingId: 'f1', notes: '  使用原测试账号验证  ' })
  assert.equal(first.status, 'pending')
  assert.equal(first.verdict, '')
  assert.equal(first.sessionRef, null)
  assert.equal(first.notes, '使用原测试账号验证')
  assert.equal(first.summary, '')
  assert.equal(first.evidence, '')
  assert.equal(first.error, '')
  assert.equal(first.startedAt, null)
  assert.equal(first.finishedAt, null)
  assert.equal(first.snapshot, null)

  // A second create while pending returns the same row and records nothing new.
  const reused = await createRetest(store, { findingId: 'f1', notes: '另一条' })
  assert.equal(reused.id, first.id)
  assert.equal(reused.notes, '使用原测试账号验证')
  assert.equal(store.listRetestRows('f1').length, 1)

  const started = await startRetest(store, first.id)
  assert.equal(started.status, 'running')
  assert.ok(started.startedAt)
  // The active slot stays taken while running.
  assert.equal((await createRetest(store, { findingId: 'f1' })).id, first.id)
  // A non-pending row cannot be started again.
  assert.equal(await startRetest(store, first.id), null)
  assert.equal(await startRetest(store, 'retest_missing'), null)

  await finishRetest(store, first.id, 'stopped', '用户停止')
  const next = await createRetest(store, { findingId: 'f1' })
  assert.notEqual(next.id, first.id)
  assert.equal(store.listRetestRows('f1').length, 2)
  assert.deepEqual(
    store.listRetestRows('f1').map((row) => row.status),
    ['stopped', 'pending'],
  )
})

test('createRetestRecord 区分新建与复用；非法输入/未知 finding 有类型化错误码', async () => {
  const store = createMemoryStore()
  await makeFinding(store)

  const created = await createRetestRecord(store, { findingId: 'f1' })
  assert.equal(created.created, true)
  const reused = await createRetestRecord(store, { findingId: 'f1' })
  assert.equal(reused.created, false)
  assert.equal(reused.retest.id, created.retest.id)

  await assert.rejects(
    () => createRetest(store, { findingId: '   ' }),
    (error) => error instanceof RetestError && error.code === 'invalid_retest',
  )
  await assert.rejects(
    () => createRetest(store, { findingId: 'f1', notes: 42 }),
    (error) => error instanceof RetestError && error.code === 'invalid_retest',
  )
  // The model layer does not resolve the finding; the HTTP layer answers 404 and
  // the engine refuses to dispatch without one. A row may therefore exist for an
  // id whose finding is missing (useful for orphaned history).
  const orphan = await createRetest(store, { findingId: 'finding_missing' })
  assert.equal(orphan.findingId, 'finding_missing')
  assert.equal(orphan.status, 'pending')
  assert.equal(store.listRetestRows('finding_missing').length, 1)
  assert.deepEqual([...ACTIVE_RETEST_STATUSES], ['pending', 'running'])
})

// ── module: verdict + finish ──────────────────────────────────────────────

test('verdict 白名单、仅 running、同结论幂等、不同结论拒绝', async () => {
  const store = createMemoryStore()
  await makeFinding(store)
  const retest = await createRetest(store, { findingId: 'f1' })

  // Whitelist is exactly the three saved verdicts (empty is the unsaved state).
  assert.deepEqual([...RETEST_VERDICTS], ['reproduced', 'fixed', 'inconclusive'])
  assert.equal(isRetestVerdict('fixed'), true)
  assert.equal(isRetestVerdict(''), false)
  assert.equal(isRetestVerdict('resolved'), false)
  assert.equal(isRetestVerdict(null), false)

  // Pending is not running, and an unknown verdict is refused before the state.
  await assert.rejects(
    () => recordVerdict(store, retest.id, 'bogus', 's', 'e'),
    (error) => error instanceof RetestError && error.code === 'invalid_verdict',
  )
  await assert.rejects(
    () => recordVerdict(store, retest.id, 'fixed', 's', 'e'),
    (error) => error instanceof RetestError && error.code === 'retest_not_running',
  )

  await startRetest(store, retest.id)
  const first = await recordVerdict(store, retest.id, 'reproduced', '仍可复现', 'curl -i /api/uploads → 200')
  assert.equal(first.verdict, 'reproduced')
  assert.equal(first.summary, '仍可复现')
  assert.equal(first.evidence, 'curl -i /api/uploads → 200')

  // The same verdict may be replayed; it refreshes the body.
  const replay = await recordVerdict(store, retest.id, 'reproduced', '复现成功', '新证据')
  assert.equal(replay.verdict, 'reproduced')
  assert.equal(replay.summary, '复现成功')
  assert.equal(replay.evidence, '新证据')

  // A bare same-verdict replay keeps the saved body instead of wiping it.
  const bareReplay = await recordVerdict(store, retest.id, 'reproduced')
  assert.equal(bareReplay.summary, '复现成功')
  assert.equal(bareReplay.evidence, '新证据')

  // A second, different verdict is a conflict and leaves the stored one alone.
  await assert.rejects(
    () => recordVerdict(store, retest.id, 'fixed', '改口', 'e'),
    (error) => error instanceof RetestError && error.code === 'verdict_conflict',
  )
  assert.equal(store.getRetestRow(retest.id).verdict, 'reproduced')

  await assert.rejects(
    () => recordVerdict(store, 'retest_missing', 'fixed', 's', 'e'),
    (error) => error instanceof RetestError && error.code === 'unknown_retest',
  )

  const settled = await finishRetest(store, retest.id, 'completed')
  assert.equal(settled.status, 'completed')
  assert.ok(settled.finishedAt)
  // A settled row refuses further verdict writes.
  await assert.rejects(
    () => recordVerdict(store, retest.id, 'reproduced', 's', 'e'),
    (error) => error instanceof RetestError && error.code === 'retest_not_running',
  )
})

test('finish：completed 无 verdict 降级 failed；fixed 写回 finding；其余结论不写回', async () => {
  const store = createMemoryStore()
  await makeFinding(store, { id: 'f1' })
  await makeFinding(store, { id: 'f2' })

  const noVerdict = await createRetest(store, { findingId: 'f1' })
  await startRetest(store, noVerdict.id)
  const failed = await finishRetest(store, noVerdict.id, 'completed')
  assert.equal(failed.status, 'failed')
  assert.match(failed.error, /without a verdict/)
  assert.equal(getFinding(store, 'f1').status, 'pending')
  // The first terminal write wins; a late settle cannot flip it back.
  assert.equal((await finishRetest(store, noVerdict.id, 'completed')).status, 'failed')

  const fixed = await createRetest(store, { findingId: 'f2' })
  await startRetest(store, fixed.id)
  await recordVerdict(store, fixed.id, 'fixed', '补丁后不再复现', 'npm test')
  const completed = await finishRetest(store, fixed.id, 'completed')
  assert.equal(completed.status, 'completed')
  assert.equal(completed.verdict, 'fixed')
  const written = getFinding(store, 'f2')
  assert.equal(written.status, 'fixed')
  assert.equal(written.statusChangedBy, 'retest')

  // `reproduced` completes the round but never rewrites the finding.
  const reproduced = await createRetest(store, { findingId: 'f2' })
  await startRetest(store, reproduced.id)
  await recordVerdict(store, reproduced.id, 'reproduced', '仍存在', 'curl')
  assert.equal((await finishRetest(store, reproduced.id, 'completed')).status, 'completed')
  assert.equal(getFinding(store, 'f2').status, 'fixed')

  await assert.rejects(
    () => finishRetest(store, reproduced.id, 'done'),
    (error) => error instanceof RetestError && error.code === 'invalid_status',
  )
  assert.equal(await finishRetest(store, 'retest_missing', 'failed'), null)
})

// ── tools: verifier context + result ──────────────────────────────────────

/**
 * Register the kernel tools against one memory store.
 * @returns {{store: object, definitions: object[]}} harness.
 */
function setupTools() {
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

/**
 * Call one registered tool and parse its JSON text output.
 * @param {object[]} definitions - registered definitions.
 * @param {string} name - tool name.
 * @param {object} args - tool arguments.
 * @param {string} agentId - calling session id.
 * @returns {Promise<object>} parsed output.
 */
async function callTool(definitions, name, args, agentId = 'worker-1') {
  const definition = definitions.find((candidate) => candidate.name === name)
  assert.ok(definition, `missing tool ${name}`)
  const text = await definition.execute(args, { agent: { id: agentId, session: {} } })
  return JSON.parse(text)
}

test('verifier 工具只认当前会话；上下文含快照与约束；结论只写复测行', async () => {
  const { store, definitions } = setupTools()
  const task = await makeTask(store, [{ kind: 'allow', text: '只读 src/' }])
  await makeFinding(store, { id: 'f1', taskId: task.id })
  const retest = await createRetest(store, { findingId: 'f1', notes: '最小复核' })
  const snapshot = {
    finding: getFinding(store, 'f1'),
    constraints: task.constraints,
    capturedAt: nowIso(),
  }
  await startRetest(store, retest.id, { sessionRef: 'verifier-1', snapshot })

  // A commander/worker session has no retest bound to it.
  const outsider = await callTool(definitions, 'explore_get_retest_context', {}, 'worker-1')
  assert.equal(outsider.retest, null)
  assert.equal(outsider.finding, null)
  assert.deepEqual(outsider.constraints, [])
  assert.match(outsider.error, /verifier-only/)
  const outsiderWrite = await callTool(definitions, 'explore_record_retest_result', { verdict: 'fixed' }, 'worker-1')
  assert.equal(outsiderWrite.recorded, false)
  assert.match(outsiderWrite.error, /verifier-only/)

  const context = await callTool(definitions, 'explore_get_retest_context', {}, 'verifier-1')
  assert.equal(context.retest.id, retest.id)
  assert.equal(context.retest.status, 'running')
  assert.equal(context.retest.snapshot, undefined)
  assert.equal(context.finding.id, 'f1')
  assert.equal(context.finding.name, '上传未鉴权')
  assert.deepEqual(context.constraints, [{ kind: 'allow', text: '只读 src/' }])
  assert.equal(retestForSession(store, 'verifier-1').id, retest.id)
  assert.equal(retestForSession(store, 'worker-1'), undefined)

  const recorded = await callTool(definitions, 'explore_record_retest_result', {
    verdict: 'reproduced',
    summary: '仍可复现',
    evidence: 'curl -i /api/uploads → 200',
  }, 'verifier-1')
  assert.equal(recorded.recorded, true)
  assert.equal(recorded.retest.verdict, 'reproduced')
  assert.equal(store.getRetestRow(retest.id).verdict, 'reproduced')

  // A verdict alone is not reviewable proof: the schema requires the body too.
  const resultTool = definitions.find((definition) => definition.name === 'explore_record_retest_result')
  assert.deepEqual(resultTool.parameters.required, ['verdict', 'summary', 'evidence'])
  // ... and whitespace-only values are refused at execution time.
  const noBody = await callTool(definitions, 'explore_record_retest_result', { verdict: 'fixed' }, 'verifier-1')
  assert.equal(noBody.recorded, false)
  assert.match(noBody.error, /summary is required/)
  const blankEvidence = await callTool(definitions, 'explore_record_retest_result', {
    verdict: 'fixed',
    summary: '补丁后不再复现',
    evidence: '   ',
  }, 'verifier-1')
  assert.equal(blankEvidence.recorded, false)
  assert.match(blankEvidence.error, /evidence is required/)
  assert.equal(store.getRetestRow(retest.id).verdict, 'reproduced')

  const invalid = await callTool(definitions, 'explore_record_retest_result', { verdict: 'maybe' }, 'verifier-1')
  assert.equal(invalid.recorded, false)
  assert.match(invalid.error, /verdict must be one of/)
  const conflict = await callTool(definitions, 'explore_record_retest_result', {
    verdict: 'fixed',
    summary: '改口',
    evidence: 'e',
  }, 'verifier-1')
  assert.equal(conflict.recorded, false)
  assert.match(conflict.error, /already has verdict reproduced/)
  // The original finding is read-only for the verifier.
  assert.equal(getFinding(store, 'f1').status, 'pending')
  assert.equal(getFinding(store, 'f1').summary, '上传接口缺少会话校验')
})

test('verifier 会话写工具一律被拒：create_intents 不变图，worker 仍可写', async () => {
  const { store, definitions } = setupTools()
  const task = await makeTask(store)
  await makeFinding(store, { id: 'f1', taskId: task.id })
  const retest = await createRetest(store, { findingId: 'f1' })
  await startRetest(store, retest.id, { sessionRef: 'verifier-1' })
  const intentCount = () => store.listNodes(task.id).filter((node) => node.kind === 'intent').length

  // A verifier session is bound to a retest row, so the gate resolves it even
  // though the task session differs. The write is refused and nothing is created.
  const blocked = await callTool(definitions, 'explore_create_intents', {
    taskId: task.id,
    intents: JSON.stringify([{ summary: 'verifier 想派意图' }]),
  }, 'verifier-1')
  assert.equal(blocked.created, 0)
  assert.match(blocked.error, /verifier session/)
  assert.equal(intentCount(), 0)

  const todoBlocked = await callTool(definitions, 'explore_set_todo', {
    taskId: task.id,
    todo: JSON.stringify(['verifier 想改待办']),
  }, 'verifier-1')
  assert.equal(todoBlocked.error, 'verifier sessions may not change the todo list')
  assert.deepEqual(store.getTask(task.id).todo, [])

  // The same planner tool still accepts a non-verifier child session.
  const allowed = await callTool(definitions, 'explore_create_intents', {
    taskId: task.id,
    intents: JSON.stringify([{ summary: 'worker 派意图', entityIds: [] }]),
  }, 'worker-1')
  assert.equal(allowed.created, 1)
  assert.equal(intentCount(), 1)
})

// ── engine: independent verifier child ────────────────────────────────────

/**
 * Build an engine over a memory store with a fake subagents service.
 * @param {{withAgent?: boolean, get?: Function, resume?: Function, createAgent?: Function, list?: Function}} [options]
 *   whether the task session has a live agent, plus optional host agent-service
 *   fakes (`get` / `resume` / `createAgent` / `list`) for the closed-session
 *   dispatch paths.
 * @returns {object} harness with store, calls, engine and tool definitions.
 */
function engineHarness(options = {}) {
  const store = createMemoryStore()
  const calls = []
  const definitions = []
  let handler = () => Promise.resolve({ stopReason: 'completed', output: [] })
  const taskAgent = { id: 's1', session: { cwd: null, header: {} }, inject() {} }
  const subagents = {
    ...(options.rootOf ? { rootOf: options.rootOf } : {}),
    startActivation(spec) {
      calls.push(spec)
      // A shutdown can race the dispatch; never start a verifier whose signal is
      // already aborted, or the test would wait forever for a result.
      if (spec.signal.aborted) {
        return Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      }
      return Promise.resolve({ childId: spec.childId, result: handler(spec) })
    },
  }
  const agents = {
    get: options.get ?? ((id) => (options.withAgent === false || id !== 's1' ? null : taskAgent)),
    ...(options.resume ? { resume: options.resume } : {}),
    ...(options.createAgent ? { createAgent: options.createAgent } : {}),
    ...(options.list ? { list: options.list } : {}),
  }
  const state = {
    ctx: {
      subagents,
      agents,
      tools: { register(definition) { definitions.push(definition) } },
    },
    settings: { digest: false },
    profiles: { 'code-audit': PROFILE },
    storePromise: Promise.resolve(store),
  }
  const engine = createEngine(state)
  registerTools(state)
  return {
    store,
    calls,
    definitions,
    taskAgent,
    engine,
    setHandler(next) {
      handler = next
    },
  }
}

test('startRetest 派发 explore-verifier：快照/会话绑定/verdict=fixed 完成并写回', async () => {
  const harness = engineHarness()
  const { store, calls, definitions, engine } = harness
  harness.setHandler((spec) => (async () => {
    // The verifier saves its verdict through its own tool before the turn ends.
    const recorded = await callTool(definitions, 'explore_record_retest_result', {
      verdict: 'fixed',
      summary: '补丁后不再复现',
      evidence: 'npm test',
    }, spec.childId)
    assert.equal(recorded.recorded, true)
    return { stopReason: 'completed', output: [] }
  })())

  const task = await makeTask(store, [{ kind: 'deny', text: '不要修改生产配置' }])
  task.scope = [{ kind: 'file', key: 'src/api/uploads.js' }]
  await store.putTask(task)
  await makeFinding(store, { id: 'f1', taskId: task.id })
  const retest = await createRetest(store, { findingId: 'f1', notes: '使用原测试账号验证' })

  const run = await engine.startRetest(task.id, retest.id)
  assert.equal(run.started, true)
  // Dispatch resolves before the review round ends: the route must not block on
  // the verifier. Settlement happens in the background and is polled below.
  assert.equal(run.retest.status, 'running')

  // One independent child, parented to the task session, carrying the finding
  // snapshot and the original constraints.
  assert.equal(calls.length, 1)
  const spec = calls[0]
  assert.equal(spec.provider, 'spawn')
  assert.equal(spec.label, 'explore-verifier')
  assert.equal(spec.delivery, 'caller')
  assert.equal(spec.parent, harness.taskAgent)
  assert.ok(spec.childId)
  assert.ok(spec.signal instanceof AbortSignal)
  const prompt = spec.prompt[0].text
  assert.match(prompt, /explore_get_retest_context/)
  assert.match(prompt, /explore_record_retest_result/)
  assert.match(prompt, /上传未鉴权/)
  assert.match(prompt, /不要修改生产配置/)
  assert.match(prompt, /使用原测试账号验证/)
  assert.match(prompt, /复核提示（profile）/)
  assert.match(prompt, /不得修改 finding 原文/)
  // The scope block is spread into the prompt (a missing `...` used to render
  // an array as one comma-joined line).
  assert.match(prompt, /测试范围（scope）：/)
  assert.match(prompt, /- file：src\/api\/uploads\.js/)

  await waitFor(() => store.getRetestRow(retest.id)?.status === 'completed', 'verifier completed')
  const settled = store.getRetestRow(retest.id)
  assert.equal(settled.status, 'completed')
  assert.equal(settled.verdict, 'fixed')
  assert.equal(settled.sessionRef, spec.childId)
  assert.ok(settled.startedAt)
  assert.ok(settled.finishedAt)
  assert.equal(settled.snapshot.finding.id, 'f1')
  assert.equal(settled.snapshot.finding.evidence, 'src/api/uploads.js:20')
  assert.deepEqual(settled.snapshot.constraints, [{ kind: 'deny', text: '不要修改生产配置' }])
  assert.equal(getFinding(store, 'f1').status, 'fixed')
  // The retest never becomes an intent or touches the task's worker run.
  assert.equal(store.listNodes(task.id).some((node) => node.kind === 'intent'), false)
  assert.equal(engine.running(task.id), false)
})

test('verifier 正常结束但没有 verdict：复测 failed，finding 不被写回', async () => {
  const harness = engineHarness()
  harness.setHandler(() => Promise.resolve({ stopReason: 'completed', output: [] }))
  const { store, engine } = harness
  const task = await makeTask(store)
  await makeFinding(store, { id: 'f1', taskId: task.id })
  const retest = await createRetest(store, { findingId: 'f1' })

  const run = await engine.startRetest(task.id, retest.id)
  assert.equal(run.started, true)
  assert.equal(run.retest.status, 'running')
  await waitFor(() => store.getRetestRow(retest.id)?.status === 'failed', 'verifier failed')
  const settled = store.getRetestRow(retest.id)
  assert.equal(settled.status, 'failed')
  assert.match(settled.error, /without a verdict/)
  assert.equal(settled.verdict, '')
  assert.equal(getFinding(store, 'f1').status, 'pending')
})

test('verifier 异常结束落 failed；无活跃任务会话时不派发并直接 failed', async () => {
  const abnormal = engineHarness()
  abnormal.setHandler(() => Promise.resolve({ stopReason: 'error', output: [] }))
  const taskA = await makeTask(abnormal.store)
  await makeFinding(abnormal.store, { id: 'f1', taskId: taskA.id })
  const retestA = await createRetest(abnormal.store, { findingId: 'f1' })
  await abnormal.engine.startRetest(taskA.id, retestA.id)
  await waitFor(
    () => abnormal.store.getRetestRow(retestA.id)?.status === 'failed',
    'verifier abnormal stop',
  )
  const failedRow = abnormal.store.getRetestRow(retestA.id)
  assert.equal(failedRow.status, 'failed')
  assert.match(failedRow.error, /verifier ended with error/)

  // A retest whose task session is gone cannot spawn a child: fail closed.
  const offline = engineHarness({ withAgent: false })
  const taskB = await makeTask(offline.store)
  await makeFinding(offline.store, { id: 'f2', taskId: taskB.id })
  const retestB = await createRetest(offline.store, { findingId: 'f2' })
  const dispatch = await offline.engine.startRetest(taskB.id, retestB.id)
  assert.equal(dispatch.started, false)
  assert.equal(offline.calls.length, 0)
  const offlineRow = offline.store.getRetestRow(retestB.id)
  assert.equal(offlineRow.status, 'failed')
  assert.match(offlineRow.error, /no live task session/)
})

test('任务已 done 后仍可复测：无 live agent 时用 agents.resume 恢复任务会话', async () => {
  const resumed = []
  const disposed = []
  let harness
  harness = engineHarness({
    withAgent: false,
    resume: async (resumeOptions) => {
      resumed.push({ resumeOptions })
      return {
        agent: harness.taskAgent,
        dispose: async () => { disposed.push(resumeOptions.resumeSessionId) },
      }
    },
  })
  const { store, calls, definitions, engine } = harness
  harness.setHandler((spec) => (async () => {
    await callTool(definitions, 'explore_record_retest_result', {
      verdict: 'fixed',
      summary: '补丁后不再复现',
      evidence: 'npm test',
    }, spec.childId)
    return { stopReason: 'completed', output: [] }
  })())

  const task = await makeTask(store)
  // The task settled: the host holds no live agent for its session any more.
  await store.putTask({
    ...store.getTask(task.id),
    status: 'done',
    state: 'done',
    finishedAt: nowIso(),
  })
  await makeFinding(store, { id: 'f1', taskId: task.id })
  const retest = await createRetest(store, { findingId: 'f1' })

  const run = await engine.startRetest(task.id, retest.id)
  assert.equal(run.started, true)
  assert.equal(run.retest.status, 'running')
  // The persisted identity is resumed on the plugin context, and the verifier is
  // parented to the resumed agent (not to a phantom live session).
  assert.equal(resumed.length, 1)
  assert.equal(resumed[0].resumeOptions.resumeSessionId, task.sessionId)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].parent, harness.taskAgent)

  await waitFor(() => store.getRetestRow(retest.id)?.status === 'completed', 'resumed verifier completed')
  assert.equal(store.getRetestRow(retest.id).verdict, 'fixed')
  assert.equal(getFinding(store, 'f1').status, 'fixed')
  // The transient owner is released once the round settled.
  await waitFor(() => disposed.length === 1, 'resumed owner released')
  assert.equal(disposed[0], task.sessionId)
})

test('任务会话不可恢复时借用 agents.list 的 live root 作为 verifier 父级', async () => {
  const attempts = []
  const root = { id: 'root-live', session: { cwd: null, header: { origin: 'root' } }, inject() {} }
  const child = {
    id: 'child-live',
    session: { cwd: null, header: { origin: 'subagent' } },
    root,
    inject() {},
  }
  const harness = engineHarness({
    get: (id) => {
      attempts.push(`get:${id}`)
      return undefined
    },
    resume: async (resumeOptions) => {
      attempts.push(`resume:${resumeOptions.resumeSessionId}`)
      throw new Error('cannot get property "resumeSessionId" without inject')
    },
    createAgent: async (_ctx, createOptions) => {
      attempts.push(`createAgent:${typeof createOptions?.sessionId}`)
      throw new Error('createAgent unavailable')
    },
    list: () => {
      attempts.push('list')
      // A subagent is listed first: the live root must still win.
      return [child, root]
    },
    rootOf: (agent) => agent.root ?? agent,
  })
  const { store, calls, definitions, engine } = harness
  harness.setHandler((spec) => (async () => {
    await callTool(definitions, 'explore_record_retest_result', {
      verdict: 'fixed',
      summary: '补丁后不再复现',
      evidence: 'npm test',
    }, spec.childId)
    return { stopReason: 'completed', output: [] }
  })())

  const task = await makeTask(store)
  // The task settled and its session cannot be resumed or recreated.
  await store.putTask({
    ...store.getTask(task.id),
    status: 'done',
    state: 'done',
    finishedAt: nowIso(),
  })
  await makeFinding(store, { id: 'f1', taskId: task.id })
  const retest = await createRetest(store, { findingId: 'f1' })

  const run = await engine.startRetest(task.id, retest.id)
  assert.equal(run.started, true)
  assert.equal(run.retest.status, 'running')
  // Every documented resolution step was attempted, in order, before borrowing.
  assert.deepEqual(attempts, [
    `get:${task.sessionId}`,
    `resume:${task.sessionId}`,
    'createAgent:string',
    'list',
  ])
  assert.equal(calls.length, 1)
  // The borrowed owner is the live root, not the listed subagent.
  assert.equal(calls[0].parent, root)
  assert.equal(run.retest.sessionRef, calls[0].childId)

  await waitFor(
    () => store.getRetestRow(retest.id)?.status === 'completed',
    'borrowed verifier completed',
  )
  assert.equal(store.getRetestRow(retest.id).verdict, 'fixed')
  assert.equal(getFinding(store, 'f1').status, 'fixed')
})

test('agents.list 为空时复测 failed（没有可用 Agent）且可重试', async () => {
  const harness = engineHarness({
    get: () => undefined,
    resume: async () => { throw new Error('cannot get property "resumeSessionId" without inject') },
    createAgent: async () => { throw new Error('createAgent unavailable') },
    list: () => [],
  })
  const { store, calls, engine } = harness
  const task = await makeTask(store)
  await makeFinding(store, { id: 'f1', taskId: task.id })
  const retest = await createRetest(store, { findingId: 'f1' })

  const dispatch = await engine.startRetest(task.id, retest.id)
  assert.equal(dispatch.started, false)
  assert.equal(dispatch.retest.id, retest.id)
  assert.equal(calls.length, 0)
  const failed = store.getRetestRow(retest.id)
  assert.equal(failed.status, 'failed')
  assert.match(failed.error, /没有可用 Agent/)
  assert.match(failed.error, /open the task session first/)
  assert.match(failed.error, /cannot get property "resumeSessionId" without inject/)

  // A failed row is terminal, so the unique-active slot is free for a retry.
  const retry = await createRetestRecord(store, { findingId: 'f1' })
  assert.equal(retry.created, true)
  assert.notEqual(retry.retest.id, retest.id)
  assert.equal(retry.retest.status, 'pending')
})

test('agents.list 只有子代理时借用第一个 live agent', async () => {
  const first = {
    id: 'child-1',
    session: { cwd: null, header: { origin: 'subagent' } },
    inject() {},
  }
  const second = {
    id: 'child-2',
    session: { cwd: null, header: { origin: 'subagent' } },
    inject() {},
  }
  const harness = engineHarness({
    get: () => undefined,
    list: () => [first, second],
  })
  const { store, calls, engine } = harness
  const task = await makeTask(store)
  await makeFinding(store, { id: 'f1', taskId: task.id })
  const retest = await createRetest(store, { findingId: 'f1' })

  const run = await engine.startRetest(task.id, retest.id)
  assert.equal(run.started, true)
  assert.equal(calls.length, 1)
  // No root is on offer: a retest still runs, parented to the first live agent.
  assert.equal(calls[0].parent, first)
  await waitFor(
    () => store.getRetestRow(retest.id)?.status === 'failed',
    'subagent-borrowed verifier settled',
  )
})

test('无法恢复任务会话时错误明确要求先打开会话，且失败后可重试', async () => {
  const harness = engineHarness({
    withAgent: false,
    resume: async () => { throw new Error('session persistence is unavailable') },
  })
  const { store, calls, engine } = harness
  const task = await makeTask(store)
  await makeFinding(store, { id: 'f1', taskId: task.id })
  const retest = await createRetest(store, { findingId: 'f1' })

  const dispatch = await engine.startRetest(task.id, retest.id)
  assert.equal(dispatch.started, false)
  assert.equal(calls.length, 0)
  const failed = store.getRetestRow(retest.id)
  assert.equal(failed.status, 'failed')
  assert.match(failed.error, /no live task session/)
  assert.match(failed.error, /open the task session first/)
  assert.match(failed.error, /session persistence is unavailable/)

  // A failed row is terminal, so the unique-active slot is free for a retry.
  const retry = await createRetestRecord(store, { findingId: 'f1' })
  assert.equal(retry.created, true)
  assert.notEqual(retry.retest.id, retest.id)
})

test('宿主既不支持 resume 时用临时 verifier agent 派发', async () => {
  const created = []
  const harness = engineHarness({
    withAgent: false,
    createAgent: async (ownerCtx, options) => {
      created.push(options)
      return {
        agent: { id: options.sessionId, session: { cwd: null }, inject() {} },
        dispose: async () => {},
      }
    },
  })
  const { store, calls, engine } = harness
  const task = await makeTask(store)
  await makeFinding(store, { id: 'f1', taskId: task.id })
  const retest = await createRetest(store, { findingId: 'f1' })

  const run = await engine.startRetest(task.id, retest.id)
  assert.equal(run.started, true)
  assert.equal(created.length, 1)
  assert.equal(typeof created[0].sessionId, 'string')
  assert.equal(calls.length, 1)
  // A temporary root owns the verifier: it is not the task session's agent.
  assert.equal(calls[0].parent.id, created[0].sessionId)
  await waitFor(() => store.getRetestRow(retest.id)?.status === 'failed', 'temporary verifier settled')
})

test('verifier 超时拒绝（TimeoutError）落 failed，而不是 stopped', async () => {
  const harness = engineHarness()
  harness.setHandler(() => Promise.reject(Object.assign(new Error('deadline'), { name: 'TimeoutError' })))
  const { store, engine } = harness
  const task = await makeTask(store)
  await makeFinding(store, { id: 'f1', taskId: task.id })
  const retest = await createRetest(store, { findingId: 'f1' })

  const dispatch = await engine.startRetest(task.id, retest.id)
  assert.equal(dispatch.started, true)
  assert.equal(dispatch.retest.status, 'running')
  await waitFor(
    () => store.getRetestRow(retest.id)?.status === 'failed',
    'verifier timeout failure',
  )
  const row = store.getRetestRow(retest.id)
  assert.equal(row.status, 'failed')
  assert.match(row.error, /timed out/)
  assert.equal(getFinding(store, 'f1').status, 'pending')
})

test('settleVerifier：aborted 只在非超时时是 stopped，超时信号映射 failed', async () => {
  const store = createMemoryStore()
  await makeFinding(store)
  const stopped = await createRetest(store, { findingId: 'f1' })
  await startRetest(store, stopped.id)

  // Not aborted at all: an aborted turn is a stop.
  const plainSignal = new AbortController().signal
  const stoppedRow = await settleVerifier(store, stopped.id, { stopReason: 'aborted' }, plainSignal)
  assert.equal(stoppedRow.status, 'stopped')

  const timed = await createRetest(store, { findingId: 'f1' })
  await startRetest(store, timed.id)
  // A real AbortController reason mimics the deadline signal without keeping the
  // test alive on an unref'd AbortSignal.timeout timer.
  const timeout = new AbortController()
  setTimeout(() => {
    timeout.abort(Object.assign(new Error('deadline'), { name: 'TimeoutError' }))
  }, 0)
  await waitFor(() => timeout.signal.aborted, 'timeout signal')
  const timedRow = await settleVerifier(store, timed.id, { stopReason: 'aborted' }, timeout.signal)
  assert.equal(timedRow.status, 'failed')
  assert.match(timedRow.error, /timed out/)
})

test('插件关闭中止 verifier：复测落 stopped，不会被误标 failed', async () => {
  const harness = engineHarness()
  harness.setHandler((spec) => new Promise((_resolve, reject) => {
    spec.signal.addEventListener('abort', () => {
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    }, { once: true })
  }))
  const { store, engine } = harness
  const task = await makeTask(store)
  await makeFinding(store, { id: 'f1', taskId: task.id })
  const retest = await createRetest(store, { findingId: 'f1' })

  const dispatch = await engine.startRetest(task.id, retest.id)
  assert.equal(dispatch.retest.status, 'running')
  engine.shutdown()
  await waitFor(() => store.getRetestRow(retest.id)?.status === 'stopped', 'verifier stopped')

  const settled = store.getRetestRow(retest.id)
  assert.equal(settled.status, 'stopped')
  assert.equal(settled.error, 'verifier cancelled')
  assert.equal(getFinding(store, 'f1').status, 'pending')
})

// ── HTTP routes ───────────────────────────────────────────────────────────

function createFakeDomain() {
  const tables = new Map()
  const table = (name) => {
    if (!tables.has(name)) tables.set(name, new Map())
    const rows = tables.get(name)
    return {
      put(key, value) {
        rows.set(key, value)
        return value
      },
      get(key) {
        return rows.get(key)
      },
      entries() {
        return [...rows.entries()]
      },
    }
  }
  return { table, close() {} }
}

function createFakeContext(domain, options = {}) {
  const routes = []
  const cleanups = []
  const toolDefinitions = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    storageDomain: { open: async () => domain },
    tools: { register(definition) { toolDefinitions.push(definition) } },
    commands: { register() {} },
    subagents: options.subagents ?? { startActivation: async () => ({ result: Promise.resolve() }) },
    agents: options.agents ?? { get: () => null },
    effect(fn) {
      if (typeof fn === 'function') {
        const cleanup = fn()
        if (typeof cleanup === 'function') cleanups.push(cleanup)
      }
      return () => {}
    },
    inject(_deps, callback) {
      const scoped = {
        effect(fn) {
          if (typeof fn === 'function') fn()
          return () => {}
        },
        webServer: {
          register(route) {
            routes.push(route)
            return () => {}
          },
        },
      }
      callback(scoped)
    },
  }
  return { ctx, routes, cleanups, toolDefinitions }
}

function setupPlugin(options) {
  const domain = createFakeDomain()
  const { ctx, routes, cleanups, toolDefinitions } = createFakeContext(domain, options)
  apply(ctx, { digest: false })
  return {
    domain,
    routes,
    toolDefinitions,
    dispose() {
      for (const cleanup of cleanups.reverse()) cleanup()
    },
  }
}

/**
 * Insert one task directly into the fake domain.
 * @param {object} domain - fake storage domain.
 * @param {object} [overrides] - task field overrides.
 * @returns {object} task record.
 */
function insertTask(domain, overrides = {}) {
  const task = {
    ...buildTask({
      sessionId: 's1',
      profile: 'code-audit',
      target: 'fixtures/chain-demo',
      budget: { maxRounds: 2, maxIntents: 5, maxWallclockMs: 60000, workers: 1 },
    }),
    ...overrides,
  }
  domain.table('tasks').put(task.id, task)
  return task
}

/**
 * Insert one persisted finding business row.
 * @param {object} domain - fake storage domain.
 * @param {string|null} taskId - owning task.
 * @param {object} [overrides] - row overrides.
 * @returns {object} finding row.
 */
function insertFinding(domain, taskId, overrides = {}) {
  const row = {
    id: 'finding_1',
    taskId,
    nodeId: null,
    name: '上传未鉴权',
    vulnclass: 'upload-auth',
    severity: 'high',
    summary: '上传接口缺少会话校验',
    evidence: 'src/api/uploads.js:20',
    report: '',
    assetIds: [],
    worker: 'worker-1',
    reportStale: false,
    status: 'pending',
    statusChangedBy: null,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    ...overrides,
  }
  domain.table('findings').put(row.id, row)
  return row
}

/**
 * Insert one retest row directly into the fake domain.
 * @param {object} domain - fake storage domain.
 * @param {object} overrides - row fields (`id` and `findingId` are required in practice).
 * @returns {object} retest row.
 */
function insertRetest(domain, overrides) {
  const row = {
    sessionRef: null,
    status: 'pending',
    verdict: '',
    notes: '',
    snapshot: null,
    summary: '',
    evidence: '',
    error: '',
    createdAt: nowIso(),
    startedAt: null,
    finishedAt: null,
    ...overrides,
  }
  domain.table('retests').put(row.id, row)
  return row
}

function createResponse() {
  const response = {
    statusCode: 0,
    headers: {},
    body: '',
    headersSent: false,
    setHeader(name, value) {
      response.headers[name.toLowerCase()] = value
    },
    writeHead(status, headers) {
      response.statusCode = status
      response.headersSent = true
      Object.assign(response.headers, headers)
    },
    end(text) {
      if (text !== undefined) response.body += String(text)
    },
  }
  return response
}

async function parseResponse(response) {
  let payload = null
  try {
    payload = response.body === '' ? null : JSON.parse(response.body)
  } catch {
    payload = null
  }
  return { status: response.statusCode, payload, headers: response.headers }
}

/**
 * Invoke the shared retest handler route.
 * @param {object[]} routes - routes captured during apply.
 * @param {{method?: string, query?: string, headers?: object, body?: object|string}} [options] - request shape.
 * @returns {Promise<{status: number, payload: object|null, headers: object}>} response.
 */
async function callRetests(routes, options = {}) {
  const { method = 'GET', query = '', headers = {}, body } = options
  const route = routes.find((item) => item.path === RETESTS)
  assert.ok(route?.handler, `missing handler route ${RETESTS}`)
  const request = new EventEmitter()
  request.method = method
  request.url = `${RETESTS}${query}`
  request.headers = { host: '127.0.0.1:5572', ...headers }
  const response = createResponse()
  const pending = route.handler(request, response)
  if (method === 'POST') {
    request.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body ?? {})))
    request.emit('end')
  }
  await pending
  return parseResponse(response)
}

async function postRetest(routes, body, headers = {}) {
  return callRetests(routes, {
    method: 'POST',
    headers: {
      host: '127.0.0.1:5572',
      origin: 'http://127.0.0.1:5572',
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
      ...headers,
    },
    body,
  })
}

async function callActiveRetests(routes, query = '') {
  const route = routes.find((item) => item.path === ACTIVE_RETESTS)
  assert.ok(route?.resource, `missing resource route ${ACTIVE_RETESTS}`)
  const response = await route.resource({ url: `http://127.0.0.1:5572${ACTIVE_RETESTS}${query}` })
  return { status: response.status, payload: await response.json() }
}

test('POST /retests：202 新建、200 复用活跃、400/403/404、GET 历史', async () => {
  const { domain, routes, dispose } = setupPlugin()
  const task = insertTask(domain)
  const finding = insertFinding(domain, task.id)

  const created = await postRetest(routes, { findingId: finding.id, notes: '使用原测试账号验证' })
  assert.equal(created.status, 202)
  assert.equal(created.payload.ok, true)
  assert.equal(created.payload.created, true)
  assert.equal(created.payload.notesApplied, true)
  // This harness has no live task session, so dispatch fails closed and the
  // record is already terminal when the POST answers.
  assert.equal(created.payload.started, false)
  assert.ok(created.payload.retest.id)
  assert.equal(created.payload.retest.findingId, finding.id)
  assert.equal(created.payload.retest.notes, '使用原测试账号验证')
  assert.equal(created.payload.retest.status, 'failed')
  // The snapshot stays internal; the wire view never ships it.
  assert.equal(created.payload.retest.snapshot, undefined)
  assert.ok(domain.table('retests').get(created.payload.retest.id))

  // The first row is terminal, so the active slot is free again: a new POST
  // creates another round instead of reusing it.
  const second = await postRetest(routes, { findingId: finding.id })
  assert.equal(second.status, 202)
  assert.notEqual(second.payload.retest.id, created.payload.retest.id)

  // A live active row is returned with 200 and never duplicated.
  const active = insertRetest(domain, { id: 'retest_active', findingId: finding.id, status: 'running' })
  const reused = await postRetest(routes, { findingId: finding.id })
  assert.equal(reused.status, 200)
  assert.equal(reused.payload.created, false)
  // The existing active row keeps its own notes; this POST's notes are dropped.
  assert.equal(reused.payload.notesApplied, false)
  assert.equal(reused.payload.started, false)
  assert.equal(reused.payload.retest.id, active.id)
  assert.equal(
    [...domain.table('retests').entries()].filter(([, row]) => row.status === 'running').length,
    1,
  )

  // Input shape: missing findingId, non-string notes, unexpected field.
  assert.equal((await postRetest(routes, {})).status, 400)
  assert.equal((await postRetest(routes, { findingId: finding.id, notes: 3 })).status, 400)
  assert.equal((await postRetest(routes, { findingId: finding.id, extra: true })).status, 400)
  // Unknown finding, and a finding whose task row does not exist.
  assert.equal((await postRetest(routes, { findingId: 'finding_missing' })).status, 404)
  insertFinding(domain, 'task_missing', { id: 'finding_orphan' })
  assert.equal((await postRetest(routes, { findingId: 'finding_orphan' })).status, 404)
  // Same anti-CSRF/content-type gate as the other write routes.
  assert.equal(
    (await postRetest(routes, { findingId: finding.id }, { 'sec-fetch-site': 'cross-site' })).status,
    403,
  )
  assert.equal(
    (await postRetest(routes, { findingId: finding.id }, { origin: 'http://evil.example' })).status,
    403,
  )
  assert.equal(
    (await postRetest(routes, { findingId: finding.id }, { 'content-type': 'text/plain' })).status,
    403,
  )
  assert.equal((await postRetest(routes, '{')).status, 400)

  // History is explicit about missing/unknown findings.
  const history = await callRetests(routes, { query: `?findingId=${finding.id}` })
  assert.equal(history.status, 200)
  assert.equal(history.payload.total, 3)
  assert.equal(history.payload.retests.length, 3)
  assert.equal((await callRetests(routes, { query: '' })).status, 400)
  assert.equal((await callRetests(routes, { query: '?findingId=finding_missing' })).status, 404)

  // One path serves GET and POST; other methods are refused.
  const wrongMethod = await callRetests(routes, { method: 'DELETE' })
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.headers.allow, 'GET, HEAD, POST')

  dispose()
})

test('POST /retests 不阻塞到 verifier 结束：202 时 still running，结算后 completed', async () => {
  const domain = createFakeDomain()
  const task = insertTask(domain)
  const finding = insertFinding(domain, task.id)
  const activations = []
  let releaseResult
  const { ctx, routes, cleanups, toolDefinitions } = createFakeContext(domain, {
    agents: {
      get: (id) => (id === task.sessionId ? { id, session: { cwd: null }, inject() {} } : null),
    },
    subagents: {
      startActivation(spec) {
        activations.push(spec)
        return {
          childId: spec.childId,
          // Deliberately unresolved: the POST must not wait for this.
          result: new Promise((resolve) => { releaseResult = resolve }),
        }
      },
    },
  })
  apply(ctx, { digest: false })
  const dispose = () => {
    for (const cleanup of cleanups.reverse()) cleanup()
  }
  try {
    const created = await postRetest(routes, { findingId: finding.id, notes: '最小复核' })
    assert.equal(created.status, 202)
    assert.equal(created.payload.started, true)
    // The route answered while the review round is still in flight.
    assert.equal(created.payload.retest.status, 'running')
    assert.equal(activations.length, 1)
    assert.equal(domain.table('retests').get(created.payload.retest.id).status, 'running')
    assert.equal(typeof releaseResult, 'function')

    // The verifier's verdict lands through its own tool while the activation is
    // still open; then the result resolves and the background job settles.
    const recorded = await callTool(toolDefinitions, 'explore_record_retest_result', {
      verdict: 'fixed',
      summary: '补丁后不再复现',
      evidence: 'npm test',
    }, activations[0].childId)
    assert.equal(recorded.recorded, true)

    releaseResult({ stopReason: 'completed', output: [] })
    await waitFor(
      () => domain.table('retests').get(created.payload.retest.id)?.status === 'completed',
      'retest background settlement',
    )
    const row = domain.table('retests').get(created.payload.retest.id)
    assert.equal(row.verdict, 'fixed')
    assert.equal(domain.table('findings').get(finding.id).status, 'fixed')
  } finally {
    dispose()
  }
})

test('GET /retests/active：只返回该任务 pending/running，400/404 显式', async () => {
  const { domain, routes, dispose } = setupPlugin()
  const task = insertTask(domain)
  const other = insertTask(domain, { sessionId: 's2' })
  const finding = insertFinding(domain, task.id)
  const otherFinding = insertFinding(domain, other.id, { id: 'finding_2' })

  insertRetest(domain, { id: 'retest_pending', findingId: finding.id, status: 'pending' })
  insertRetest(domain, {
    id: 'retest_running',
    findingId: finding.id,
    status: 'running',
    startedAt: nowIso(),
  })
  insertRetest(domain, { id: 'retest_done', findingId: finding.id, status: 'completed', verdict: 'fixed' })
  insertRetest(domain, { id: 'retest_other', findingId: otherFinding.id, status: 'running' })

  const active = await callActiveRetests(routes, `?taskId=${task.id}`)
  assert.equal(active.status, 200)
  assert.equal(active.payload.total, 2)
  assert.deepEqual(active.payload.retests.map((row) => row.id).sort(), ['retest_pending', 'retest_running'])
  assert.equal(active.payload.retests.every((row) => row.snapshot === undefined), true)

  assert.equal((await callActiveRetests(routes, '')).status, 400)
  assert.equal((await callActiveRetests(routes, '?taskId=task_missing')).status, 404)

  dispose()
})

test('重启对账：遗留的 pending/running 复测置 stopped，释放唯一活跃槽', async () => {
  const domain = createFakeDomain()
  const task = insertTask(domain)
  const finding = insertFinding(domain, task.id)
  const staleAt = new Date(Date.now() - 60000).toISOString()
  insertRetest(domain, {
    id: 'retest_stale',
    findingId: finding.id,
    status: 'running',
    sessionRef: 'dead-session',
    createdAt: staleAt,
  })
  insertRetest(domain, {
    id: 'retest_pending_stale',
    findingId: finding.id,
    status: 'pending',
    createdAt: staleAt,
  })
  insertRetest(domain, {
    id: 'retest_done',
    findingId: finding.id,
    status: 'completed',
    verdict: 'fixed',
    createdAt: staleAt,
  })

  const { ctx, routes } = createFakeContext(domain)
  apply(ctx, { digest: false })
  await waitFor(
    () => domain.table('retests').get('retest_stale').status === 'stopped'
      && domain.table('retests').get('retest_pending_stale').status === 'stopped',
    'retest restart reconciliation',
  )
  const stale = domain.table('retests').get('retest_stale')
  assert.equal(stale.status, 'stopped')
  assert.match(stale.error, /interrupted by restart/)
  assert.ok(stale.finishedAt)
  // A settled row is not touched by reconciliation.
  assert.equal(domain.table('retests').get('retest_done').status, 'completed')

  // The active slot is free again: POST creates a new row (202), not 200.
  const created = await postRetest(routes, { findingId: finding.id })
  assert.equal(created.status, 202)
  assert.notEqual(created.payload.retest.id, 'retest_stale')
})

// ── shared helpers stay honest ────────────────────────────────────────────

test('retestView 去掉快照但保留 wire 字段；retestForSession 优先活跃行', async () => {
  const row = {
    id: 'retest_1',
    findingId: 'f1',
    sessionRef: 'sess-1',
    status: 'running',
    verdict: '',
    notes: 'n',
    snapshot: { finding: { id: 'f1' }, constraints: [], capturedAt: nowIso() },
    summary: '',
    evidence: '',
    error: '',
    createdAt: nowIso(),
    startedAt: null,
    finishedAt: null,
  }
  const view = retestView(row)
  assert.equal(view.snapshot, undefined)
  assert.equal(view.id, 'retest_1')
  assert.equal(view.sessionRef, 'sess-1')

  const store = createMemoryStore()
  store.putRetestRow({ ...row, id: 'retest_old', status: 'stopped', finishedAt: nowIso() })
  store.putRetestRow(row)
  assert.equal(retestForSession(store, 'sess-1').id, 'retest_1')
  assert.equal(retestForSession(store, ''), undefined)
  assert.equal(retestView(null), null)
})
