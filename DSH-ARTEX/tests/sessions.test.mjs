import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { apply } from '../src/plugin.js'
import { buildNode, buildTask } from '../src/model.js'
import { createMemoryStore } from '../src/store.js'
import { createEngine } from '../src/engine.js'
import { registerTools } from '../src/tools.js'
import {
  INTENT_CONTROL_ACTIONS,
  canControlIntent,
  controlIntent,
  listSessions,
  normalizeEvents,
  pageSessionEvents,
  transcriptFrom,
} from '../src/sessions.js'

const SESSIONS = '/dsh-explore/api/sessions'
const EVENTS = '/dsh-explore/api/sessions/events'
const MESSAGE = '/dsh-explore/api/sessions/message'
const INTERRUPT = '/dsh-explore/api/sessions/interrupt'
const CONTROL = '/dsh-explore/api/intents/control'

const SAME_ORIGIN = Object.freeze({
  host: '127.0.0.1:5572',
  origin: 'http://127.0.0.1:5572',
  'sec-fetch-site': 'same-origin',
  'content-type': 'application/json',
})

// ── harness ───────────────────────────────────────────────────────────────

/**
 * Minimal table-backed domain look-alike (put/get/delete/entries).
 * @returns {object} domain handle plus a test-only table accessor.
 */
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
      delete(key) {
        return rows.delete(key)
      },
      entries() {
        return [...rows.entries()]
      },
    }
  }
  return { table, close() {} }
}

/**
 * Fake Cordis context covering exactly what `apply` touches, with per-test
 * `agents`/`subagents`/`sessionQuery` overrides.
 * @param {object} domain - fake storage domain.
 * @param {object} [options] - service overrides.
 * @returns {{ctx: object, routes: object[], cleanups: Function[]}} context, routes and effect disposers.
 */
function createFakeContext(domain, options = {}) {
  const routes = []
  const cleanups = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    storageDomain: { open: async () => domain },
    tools: { register() {} },
    commands: { register() {} },
    subagents: options.subagents ?? { startActivation: async () => ({ result: Promise.resolve() }) },
    agents: options.agents ?? { get: () => null },
    ...(options.sessionQuery ? { sessionQuery: options.sessionQuery } : {}),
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
  return { ctx, routes, cleanups }
}

/**
 * Mount the plugin with a fake host and let restart reconciliation run while
 * the task table is empty (otherwise it would pause inserted running intents).
 * @param {object} [options] - service overrides.
 * @returns {Promise<{domain, routes, ctx, dispose: Function}>} harness.
 */
async function setup(options = {}) {
  const domain = createFakeDomain()
  const { ctx, routes, cleanups } = createFakeContext(domain, options)
  apply(ctx, { digest: false })
  await new Promise((resolve) => setTimeout(resolve, 0))
  return {
    domain,
    routes,
    ctx,
    dispose() {
      for (const cleanup of cleanups.reverse()) cleanup()
    },
  }
}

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

function insertNode(domain, overrides) {
  const node = buildNode(overrides)
  domain.table('nodes').put(node.id, node)
  return node
}

function insertEdge(domain, overrides) {
  const edge = {
    id: `edge_${Math.random().toString(36).slice(2)}`,
    taskId: overrides.taskId,
    from: overrides.from,
    to: overrides.to,
    relation: overrides.relation ?? 'yields',
  }
  domain.table('edges').put(edge.id, edge)
  return edge
}

function insertFinding(domain, taskId, overrides = {}) {
  const row = {
    id: `finding_${Math.random().toString(36).slice(2)}`,
    taskId,
    nodeId: null,
    name: 'auth bypass',
    vulnclass: null,
    severity: 'high',
    summary: '',
    evidence: '',
    report: '',
    assetIds: [],
    worker: null,
    reportStale: false,
    status: 'confirmed',
    statusChangedBy: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
  domain.table('findings').put(row.id, row)
  return row
}

function insertRetest(domain, findingId, overrides = {}) {
  const row = {
    id: `retest_${Math.random().toString(36).slice(2)}`,
    findingId,
    sessionRef: null,
    status: 'pending',
    verdict: '',
    notes: '',
    snapshot: null,
    summary: '',
    evidence: '',
    error: '',
    createdAt: '2026-01-01T00:00:00.000Z',
    startedAt: null,
    finishedAt: null,
    ...overrides,
  }
  domain.table('retests').put(row.id, row)
  return row
}

async function post(routes, path, body, headerOverrides = {}) {
  const route = routes.find((item) => item.path === path.split('?')[0])
  assert.ok(route?.handler, `missing handler route ${path}`)

  const request = new EventEmitter()
  request.method = 'POST'
  request.url = path
  request.headers = { ...SAME_ORIGIN, ...headerOverrides }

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

  const pending = route.handler(request, response)
  request.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)))
  request.emit('end')
  await pending

  let payload = null
  try {
    payload = response.body === '' ? null : JSON.parse(response.body)
  } catch {
    payload = null
  }
  return { status: response.statusCode, payload, raw: response.body }
}

async function getJson(routes, path) {
  const route = routes.find((item) => item.path === path.split('?')[0])
  assert.ok(route?.resource, `missing resource route ${path}`)
  const response = await route.resource({ url: `http://127.0.0.1:5572${path}` })
  return { status: response.status, payload: await response.json() }
}

function makeAgent(id = 's1') {
  const injected = []
  return {
    id,
    session: { cwd: null },
    inject(message) {
      injected.push(message)
    },
    injected,
  }
}

async function waitFor(predicate, label, timeoutMs = 3000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

const PROFILE = { id: 'code-audit', title: 'test', coverageUnit: 'file', prompts: {} }

function engineHarness(subagents) {
  const store = createMemoryStore()
  const state = {
    ctx: { subagents },
    settings: { digest: false, noProgressRounds: 3 },
    profiles: { 'code-audit': PROFILE },
    storePromise: Promise.resolve(store),
  }
  return { store, state, engine: createEngine(state) }
}

function engineTask(store, overrides = {}) {
  const task = {
    ...buildTask({
      sessionId: 's1',
      profile: 'code-audit',
      target: 'fixtures/chain-demo',
      budget: { maxRounds: 1, maxIntents: 10, maxWallclockMs: 600000, workers: 1 },
    }),
    ...overrides,
  }
  store.putTask(task)
  return task
}

// ── normalizeEvents ───────────────────────────────────────────────────────

test('normalizeEvents 把工具调用折叠成 use/result 行', () => {
  const rows = normalizeEvents([
    { type: 'tool_use', toolName: 'read', toolUseId: 'u1', input: { path: 'a.js' } },
    { type: 'tool_result', toolUseId: 'u1', isError: false, content: 'ok' },
    { type: 'text', content: 'hello', timestamp: 1700000000000 },
    null,
    'garbage',
  ])
  assert.equal(rows.length, 3)
  assert.deepEqual(rows[0], {
    kind: 'tool_use',
    tool: 'read',
    toolUseId: 'u1',
    summary: '{"path":"a.js"}',
    detail: null,
    isError: false,
    at: null,
  })
  assert.equal(rows[1].kind, 'tool_result')
  assert.equal(rows[1].toolUseId, 'u1')
  assert.equal(rows[1].detail, 'ok')
  assert.equal(rows[2].kind, 'text')
  assert.equal(rows[2].at, new Date(1700000000000).toISOString())
  assert.deepEqual(normalizeEvents(undefined), [])
  assert.deepEqual(normalizeEvents({}), [])
})

test('normalizeEvents 适配宿主 DSH 事件形状并把超长内容截断', () => {
  const longArguments = JSON.stringify({ command: 'x'.repeat(600) })
  const rows = normalizeEvents([
    { type: 'tool/call', seq: 1, time: 1700000000000, data: { callId: 'c1', name: 'bash', arguments: longArguments } },
    { type: 'tool/result', seq: 2, time: 1700000000001, data: { message: { toolCallId: 'c1', isError: true } } },
    { type: 'assistant/message', seq: 3, time: 1700000000002, data: { message: { content: [{ type: 'text', text: 'done' }] } } },
    { type: 'user/message', seq: 4, time: 1700000000003, data: { message: { content: 'go' } } },
    { type: 'system/message', seq: 5, time: 1700000000004, data: { message: { content: 'rules' } } },
    { type: 'plugin:custom', seq: 6, time: 1700000000005, data: {} },
  ])
  assert.equal(rows[0].kind, 'tool_use')
  assert.equal(rows[0].tool, 'bash')
  assert.equal(rows[0].toolUseId, 'c1')
  assert.ok(rows[0].summary.startsWith('{"command":"xxx'))
  assert.equal(rows[0].summary.length, 401)
  assert.ok(rows[0].summary.endsWith('…'))
  assert.equal(rows[0].at, new Date(1700000000000).toISOString())

  assert.equal(rows[1].kind, 'tool_result')
  assert.equal(rows[1].toolUseId, 'c1')
  assert.equal(rows[1].isError, true)
  assert.equal(rows[2].kind, 'text')
  assert.match(rows[2].detail, /done/)
  assert.equal(rows[3].kind, 'user')
  assert.equal(rows[4].kind, 'system')
  // An unrecognized host event keeps its own kind instead of being dropped.
  assert.equal(rows[5].kind, 'plugin:custom')
})

test('normalizeEvents 真实 tool/result 与 assistant/message 的 detail 取 message.content 文本', () => {
  const rows = normalizeEvents([
    {
      type: 'tool/result',
      seq: 1,
      data: { message: { toolCallId: 'c1', isError: false, content: 'ok' } },
    },
    {
      type: 'tool/result',
      seq: 2,
      data: {
        message: {
          toolCallId: 'c2',
          isError: false,
          content: [{ type: 'text', text: 'line-1' }, { type: 'text', text: 'line-2' }],
        },
      },
    },
    {
      type: 'assistant/message',
      seq: 3,
      data: { message: { content: [{ type: 'text', text: 'done' }] } },
    },
    {
      type: 'assistant/message',
      seq: 4,
      data: { message: { content: 'plain text' } },
    },
    {
      // An unreadable body (image-only) must stay empty instead of dumping the
      // transport envelope (`toolCallId`/`isError`) as the detail.
      type: 'tool/result',
      seq: 5,
      data: { message: { toolCallId: 'c5', isError: false, content: [{ type: 'image', data: 'x' }] } },
    },
  ])

  assert.equal(rows[0].detail, 'ok')
  assert.equal(rows[0].summary, 'ok')
  assert.equal(rows[0].toolUseId, 'c1')
  assert.equal(rows[1].detail, 'line-1\nline-2')
  assert.equal(rows[2].detail, 'done')
  assert.equal(rows[2].summary, 'done')
  assert.equal(rows[3].detail, 'plain text')
  assert.equal(rows[4].detail, null)
  for (const row of rows) {
    assert.doesNotMatch(String(row.detail), /toolCallId|"isError"/)
    assert.doesNotMatch(String(row.summary), /"type":"text"/)
  }
})

test('pageSessionEvents 按 seq 反向分页；无 seq 时按偏移退化', () => {
  const sequenced = Array.from({ length: 10 }, (_, index) => ({
    type: 'text',
    seq: index,
    time: 1700000000000 + index,
    content: `event-${index}`,
  }))
  const first = pageSessionEvents(sequenced, { limit: 3 })
  assert.deepEqual(first.events.map((row) => row.summary), ['event-9', 'event-8', 'event-7'])
  assert.equal(first.nextBefore, 7)
  assert.equal(first.hasMore, true)
  assert.equal(first.total, 10)

  const second = pageSessionEvents(sequenced, { before: first.nextBefore, limit: 3 })
  assert.deepEqual(second.events.map((row) => row.summary), ['event-6', 'event-5', 'event-4'])
  assert.equal(second.nextBefore, 4)

  const legacy = pageSessionEvents([
    { type: 'text', content: 'a' },
    { type: 'text', content: 'b' },
    { type: 'text', content: 'c' },
  ], { before: 1, limit: 1 })
  assert.deepEqual(legacy.events.map((row) => row.summary), ['b'])
  assert.equal(legacy.nextBefore, 2)
})

// ── transcriptFrom ───────────────────────────────────────────────────────

test('transcriptFrom 以读取成功判可用，而不是 events.length', () => {
  // A successful read that returned no rows is an empty transcript.
  assert.deepEqual(transcriptFrom({ listed: [], snapshot: null }), {
    events: [],
    unavailable: false,
  })
  assert.deepEqual(transcriptFrom({ listed: null, snapshot: [] }), {
    events: [],
    unavailable: false,
  })
  // Every read failed: only now is the log unavailable.
  assert.deepEqual(transcriptFrom({ listed: null, snapshot: null }), {
    events: [],
    unavailable: true,
  })
  assert.deepEqual(transcriptFrom(), { events: [], unavailable: true })
  assert.deepEqual(transcriptFrom({ listed: 'garbage' }), { events: [], unavailable: true })
})

test('transcriptFrom 优先带 payload 的清单，否则用完整快照', () => {
  const lightweight = [{ seq: 1, type: 'tool/call', time: 1, surface: 'current' }]
  const full = [
    {
      seq: 1,
      type: 'tool/call',
      time: 1,
      data: { callId: 'c1', name: 'read', arguments: '{"path":"a.js"}' },
    },
  ]
  assert.deepEqual(transcriptFrom({ listed: lightweight, snapshot: full }), {
    events: full,
    unavailable: false,
  })
  // A payload-bearing listing is already usable; the snapshot is not needed.
  assert.deepEqual(transcriptFrom({ listed: full, snapshot: full }), {
    events: full,
    unavailable: false,
  })
  // Only the lightweight listing exists: still an available log.
  assert.deepEqual(transcriptFrom({ listed: lightweight, snapshot: null }), {
    events: lightweight,
    unavailable: false,
  })
})

// ── canControlIntent ─────────────────────────────────────────────────────

test('canControlIntent 动作与状态矩阵', () => {
  assert.equal(canControlIntent('running', 'pause'), true)
  assert.equal(canControlIntent('paused', 'pause'), false)
  assert.equal(canControlIntent('blocked', 'rerun'), true)

  const expected = {
    open: ['cancel'],
    running: ['pause', 'cancel'],
    paused: ['resume', 'cancel'],
    done: [],
    blocked: ['rerun'],
    exhausted: ['rerun'],
    stopped: ['rerun'],
    deleted: [],
  }
  for (const [state, actions] of Object.entries(expected)) {
    for (const action of INTENT_CONTROL_ACTIONS) {
      assert.equal(
        canControlIntent(state, action),
        actions.includes(action),
        `${state} × ${action}`,
      )
    }
  }
  assert.equal(canControlIntent('running', 'explode'), false)
  assert.equal(canControlIntent(undefined, 'pause'), false)
  assert.equal(canControlIntent('running', undefined), false)
})

// ── listSessions ─────────────────────────────────────────────────────────

test('listSessions 聚合 main/planner/worker/system 并标出 unknown ref', async () => {
  const store = createMemoryStore()
  const task = {
    ...buildTask({
      sessionId: 'sess-main',
      profile: 'code-audit',
      target: 'fixtures/chain-demo',
      budget: { maxRounds: 2, maxIntents: 5, maxWallclockMs: 60000, workers: 1 },
    }),
    createdAt: '2026-01-01T00:00:00.000Z',
    startedAt: '2026-01-01T00:00:00.000Z',
    description: '',
  }
  await store.putTask(task)

  const open = buildNode({ taskId: task.id, kind: 'intent', state: 'open', payload: { summary: 'queued only' } })
  const running = buildNode({
    taskId: task.id,
    kind: 'intent',
    state: 'running',
    payload: { summary: 'live worker', workerSessionRef: 'child-w1' },
  })
  const done = buildNode({
    taskId: task.id,
    kind: 'intent',
    state: 'done',
    payload: { summary: 'done worker', workerSessionRef: 'child-w2', finishedAt: '2026-01-01T00:02:00.000Z' },
  })
  const legacy = buildNode({ taskId: task.id, kind: 'intent', state: 'blocked', payload: { summary: 'legacy' } })
  for (const node of [open, running, done, legacy]) await store.putNode(node)

  await store.putActivity({
    id: 'a1', taskId: task.id, intentId: null, kind: 'planner', text: 'round 1 start',
    sessionRef: 'child-p1', phase: 'start', createdAt: '2026-01-01T00:00:10.000Z',
  })
  await store.putActivity({
    id: 'a2', taskId: task.id, intentId: null, kind: 'planner', text: 'round 1 end',
    sessionRef: 'child-p1', phase: 'end', outcome: 'done',
    createdAt: '2026-01-01T00:00:40.000Z',
  })
  await store.putActivity({
    id: 'a3', taskId: task.id, intentId: null, kind: 'planner', text: 'round 2 start',
    sessionRef: 'child-p2', phase: 'start', createdAt: '2026-01-01T00:01:00.000Z',
  })
  // Legacy planner activity: no sessionRef, no phase.
  await store.putActivity({
    id: 'a4', taskId: task.id, intentId: null, kind: 'planner', text: 'round 0 start',
    createdAt: '2026-01-01T00:00:05.000Z',
  })
  // The worker activity must be filed under the owning task (an intent id here
  // would make `listActivities(task.id)` miss it and the row would lose its
  // span/activity metadata).
  await store.putActivity({
    id: 'a5', taskId: task.id, intentId: running.id, kind: 'worker', text: 'dispatch',
    sessionRef: 'child-w1', createdAt: '2026-01-01T00:00:20.000Z',
  })
  await store.putActivity({
    id: 'a6', taskId: task.id, intentId: null, kind: 'system', text: 'engine audit',
    sessionRef: 'child-sys', createdAt: '2026-01-01T00:00:30.000Z',
  })

  const ledger = listSessions(store, task, { running: true, now: Date.parse('2026-01-01T00:03:00.000Z') })

  // main
  assert.equal(ledger.groups.main.length, 1)
  const main = ledger.groups.main[0]
  assert.equal(main.role, 'main')
  assert.equal(main.ref, 'sess-main')
  assert.equal(main.refKnown, true)
  assert.equal(main.status, 'running')
  assert.equal(main.startedAt, '2026-01-01T00:00:00.000Z')
  assert.equal(main.durationMs, 180000)
  assert.equal(main.lastActivityAt, '2026-01-01T00:01:00.000Z')

  // planner: p1 closed, p2 live, legacy bucket unknown
  const planners = new Map(ledger.groups.planner.map((row) => [row.ref, row]))
  assert.equal(planners.get('child-p1').status, 'done')
  assert.equal(planners.get('child-p1').durationMs, 30000)
  assert.equal(planners.get('child-p1').endedAt, '2026-01-01T00:00:40.000Z')
  assert.equal(planners.get('child-p2').status, 'running')
  assert.equal(planners.get('child-p2').endedAt, null)
  assert.equal(planners.get('unknown').refKnown, false)
  assert.equal(planners.get('unknown').status, 'running')

  // worker: live + done + legacy unknown; the open intent is not a session
  const workers = new Map(ledger.groups.worker.map((row) => [row.ref === 'unknown' ? row.intentId : row.ref, row]))
  const live = workers.get('child-w1')
  assert.equal(live.status, 'running')
  assert.equal(live.intentId, running.id)
  // The live worker's span and metadata come from its recorded activity (the
  // task-scoped list), not from the intent's creation time.
  assert.equal(live.startedAt, '2026-01-01T00:00:20.000Z')
  assert.equal(live.durationMs, 160000)
  assert.equal(live.activityCount, 1)
  assert.equal(live.lastActivityAt, '2026-01-01T00:00:20.000Z')
  assert.equal(live.lastActivity, 'dispatch')
  assert.equal(live.error, null)
  assert.equal(workers.get('child-w2').status, 'done')
  assert.equal(workers.get('child-w2').endedAt, '2026-01-01T00:02:00.000Z')
  assert.equal(workers.get(legacy.id).ref, 'unknown')
  assert.equal(workers.get(legacy.id).refKnown, false)
  assert.equal(workers.get(legacy.id).status, 'blocked')
  assert.equal(workers.has(open.id), false)

  // system
  assert.equal(ledger.groups.system.length, 1)
  assert.equal(ledger.groups.system[0].ref, 'child-sys')
  assert.equal(ledger.groups.system[0].status, 'unknown')

  assert.equal(ledger.counts.total, ledger.sessions.length)
  assert.equal(ledger.counts.main, 1)
  assert.equal(ledger.counts.planner, 3)
  assert.equal(ledger.counts.worker, 3)
  assert.equal(ledger.counts.system, 1)
})

test('listSessions 的 worker 行按 rerun 后的当前执行周期算跨度与耗时', async () => {
  const store = createMemoryStore()
  const task = {
    ...buildTask({
      sessionId: 's-rerun',
      profile: 'code-audit',
      target: 't',
      budget: { maxRounds: 1, maxIntents: 5, maxWallclockMs: 60000, workers: 1 },
    }),
    createdAt: '2026-01-01T00:00:00.000Z',
    startedAt: '2026-01-01T00:00:00.000Z',
  }
  await store.putTask(task)

  const rerun = {
    ...buildNode({
      taskId: task.id,
      kind: 'intent',
      state: 'blocked',
      payload: {
        summary: 'rerun worker',
        workerSessionRef: 'child-new',
        // The first execution started at 10s and ended at 40s; the rerun mark
        // is 60s and the new execution ends at 80s (a 20s run).
        rerunAt: '2026-01-01T00:01:00.000Z',
        finishedAt: '2026-01-01T00:00:40.000Z',
        settledAt: '2026-01-01T00:01:20.000Z',
      },
    }),
    createdAt: '2026-01-01T00:00:05.000Z',
    updatedAt: '2026-01-01T00:01:20.000Z',
  }
  const plain = {
    ...buildNode({
      taskId: task.id,
      kind: 'intent',
      state: 'done',
      payload: {
        summary: 'single-run worker',
        workerSessionRef: 'child-plain',
        finishedAt: '2026-01-01T00:00:40.000Z',
      },
    }),
    createdAt: '2026-01-01T00:00:05.000Z',
    updatedAt: '2026-01-01T00:00:40.000Z',
  }
  await store.putNode(rerun)
  await store.putNode(plain)

  const activity = (id, intentId, text, sessionRef, createdAt) => ({
    id, taskId: task.id, intentId, kind: 'worker', text, sessionRef, createdAt,
  })
  const activities = [
    // Old execution: 10s → 40s.
    activity('r1', rerun.id, `dispatch ${rerun.id}`, 'child-old', '2026-01-01T00:00:10.000Z'),
    activity('r2', rerun.id, `finished ${rerun.id}`, 'child-old', '2026-01-01T00:00:40.000Z'),
    // New execution: 60s → 80s.
    activity('r3', rerun.id, `dispatch ${rerun.id}`, 'child-new', '2026-01-01T00:01:00.000Z'),
    activity('r4', rerun.id, `finished ${rerun.id}`, 'child-new', '2026-01-01T00:01:20.000Z'),
    // A worker without a rerun mark keeps the old single-cycle behavior.
    activity('p1', plain.id, `dispatch ${plain.id}`, 'child-plain', '2026-01-01T00:00:10.000Z'),
    activity('p2', plain.id, `finished ${plain.id}`, 'child-plain', '2026-01-01T00:00:40.000Z'),
  ]
  for (const row of activities) await store.putActivity(row)

  const ledger = listSessions(store, task, { now: Date.parse('2026-01-01T00:02:00.000Z') })
  const rerunRow = ledger.groups.worker.find((row) => row.intentId === rerun.id)
  assert.equal(rerunRow.ref, 'child-new')
  // Span and duration describe the current execution, not history[0].
  assert.equal(rerunRow.startedAt, '2026-01-01T00:01:00.000Z')
  assert.equal(rerunRow.endedAt, '2026-01-01T00:01:20.000Z')
  assert.equal(rerunRow.durationMs, 20_000)
  assert.equal(rerunRow.activityCount, 2)
  assert.equal(rerunRow.lastActivityAt, '2026-01-01T00:01:20.000Z')
  assert.equal(rerunRow.lastActivity, `finished ${rerun.id}`)

  const plainRow = ledger.groups.worker.find((row) => row.intentId === plain.id)
  assert.equal(plainRow.startedAt, '2026-01-01T00:00:10.000Z')
  assert.equal(plainRow.endedAt, '2026-01-01T00:00:40.000Z')
  assert.equal(plainRow.durationMs, 30_000)
  assert.equal(plainRow.activityCount, 2)
})

test('listSessions 的 planner 行按 settle outcome 判态；legacy end 不再无条件 done', async () => {
  const store = createMemoryStore()
  const task = {
    ...buildTask({
      sessionId: 's-plan',
      profile: 'code-audit',
      target: 't',
      budget: { maxRounds: 4, maxIntents: 5, maxWallclockMs: 60000, workers: 1 },
    }),
    createdAt: '2026-01-01T00:00:00.000Z',
    startedAt: '2026-01-01T00:00:00.000Z',
  }
  await store.putTask(task)

  const plannerActivity = (id, ref, at, extra = {}) => ({
    id,
    taskId: task.id,
    intentId: null,
    kind: 'planner',
    text: `${ref} ${extra.phase ?? 'start'}`,
    sessionRef: ref,
    createdAt: at,
    ...extra,
  })
  const rows = [
    plannerActivity('done-s', 'child-done', '2026-01-01T00:00:00.000Z', { phase: 'start' }),
    plannerActivity('done-e', 'child-done', '2026-01-01T00:00:10.000Z', { phase: 'end', outcome: 'done' }),
    plannerActivity('fail-s', 'child-failed', '2026-01-01T00:00:00.000Z', { phase: 'start' }),
    plannerActivity('fail-e', 'child-failed', '2026-01-01T00:00:10.000Z', {
      phase: 'end',
      outcome: 'failed',
      error: 'planner round 1 failed: boom',
    }),
    plannerActivity('stop-s', 'child-stopped', '2026-01-01T00:00:00.000Z', { phase: 'start' }),
    plannerActivity('stop-e', 'child-stopped', '2026-01-01T00:00:10.000Z', {
      phase: 'end',
      outcome: 'stopped',
      error: 'planner round 1 stopped',
    }),
    // Written before the engine recorded a settle outcome.
    plannerActivity('legacy-s', 'child-legacy', '2026-01-01T00:00:00.000Z', { phase: 'start' }),
    plannerActivity('legacy-e', 'child-legacy', '2026-01-01T00:00:10.000Z', { phase: 'end' }),
  ]
  for (const row of rows) await store.putActivity(row)

  const ledger = listSessions(store, task, { running: true, now: Date.parse('2026-01-01T00:05:00.000Z') })
  const byRef = new Map(ledger.groups.planner.map((row) => [row.ref, row]))
  assert.equal(byRef.get('child-done').status, 'done')
  assert.equal(byRef.get('child-done').error, null)
  assert.equal(byRef.get('child-failed').status, 'blocked')
  assert.match(byRef.get('child-failed').error, /boom/)
  assert.equal(byRef.get('child-stopped').status, 'stopped')
  assert.match(byRef.get('child-stopped').error, /stopped/)
  // No recorded outcome: prove nothing, keep the live task status.
  assert.equal(byRef.get('child-legacy').status, 'running')

  // Once the task settles, the legacy row follows the task status.
  const finished = { ...store.getTask(task.id), status: 'done', state: 'done', finishedAt: '2026-01-01T00:04:00.000Z' }
  await store.putTask(finished)
  const settled = new Map(listSessions(store, finished).groups.planner.map((row) => [row.ref, row]))
  assert.equal(settled.get('child-legacy').status, 'done')
  assert.equal(settled.get('child-failed').status, 'blocked')
  assert.equal(settled.get('child-stopped').status, 'stopped')
})

test('listSessions 的 main 行按暂停位与终态派生状态', async () => {
  const store = createMemoryStore()
  const paused = {
    ...buildTask({ sessionId: 's-paused', profile: 'code-audit', target: 't', budget: { maxRounds: 1, maxIntents: 1, maxWallclockMs: 1, workers: 1 } }),
    paused: true,
  }
  const done = {
    ...buildTask({ sessionId: 's-done', profile: 'code-audit', target: 't', budget: { maxRounds: 1, maxIntents: 1, maxWallclockMs: 1, workers: 1 } }),
    status: 'done',
    state: 'done',
    finishedAt: '2026-01-01T01:00:00.000Z',
  }
  await store.putTask(paused)
  await store.putTask(done)

  assert.equal(listSessions(store, paused).groups.main[0].status, 'paused')
  const finished = listSessions(store, done)
  assert.equal(finished.groups.main[0].status, 'done')
  assert.equal(finished.groups.main[0].endedAt, '2026-01-01T01:00:00.000Z')
  assert.deepEqual(listSessions(store, 'task_missing').sessions, [])
})

test('listSessions 把 retest verifier 会话作为独立组并入台账', async () => {
  const store = createMemoryStore()
  const task = {
    ...buildTask({
      sessionId: 's-verify',
      profile: 'code-audit',
      target: 't',
      budget: { maxRounds: 1, maxIntents: 5, maxWallclockMs: 60000, workers: 1 },
    }),
    createdAt: '2026-01-01T00:00:00.000Z',
    startedAt: '2026-01-01T00:00:00.000Z',
  }
  const otherTask = {
    ...buildTask({
      sessionId: 's-other',
      profile: 'code-audit',
      target: 't',
      budget: { maxRounds: 1, maxIntents: 5, maxWallclockMs: 60000, workers: 1 },
    }),
  }
  await store.putTask(task)
  await store.putTask(otherTask)
  const finding = {
    id: 'finding_auth', taskId: task.id, nodeId: 'finding_auth', name: 'auth bypass',
    vulnclass: null, severity: 'high', summary: '', evidence: '', report: '', assetIds: [],
    worker: null, reportStale: false, status: 'confirmed', statusChangedBy: null,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  }
  await store.putFindingRow(finding)
  // A finding of another task: its verifier must never enter this ledger.
  await store.putFindingRow({
    ...finding, id: 'finding_other', taskId: otherTask.id, name: 'other finding',
  })

  const retest = (overrides) => ({
    id: 'retest_x',
    findingId: finding.id,
    sessionRef: null,
    status: 'pending',
    verdict: '',
    notes: '',
    snapshot: null,
    summary: '',
    evidence: '',
    error: '',
    createdAt: '2026-01-01T00:00:05.000Z',
    startedAt: null,
    finishedAt: null,
    ...overrides,
  })

  await store.putRetestRow(retest({
    id: 'retest-running', sessionRef: 'verifier-run', status: 'running',
    startedAt: '2026-01-01T00:00:10.000Z', summary: '按证据复核鉴权分支',
  }))
  await store.putRetestRow(retest({
    id: 'retest-done', sessionRef: 'verifier-done', status: 'completed', verdict: 'fixed',
    startedAt: '2026-01-01T00:00:10.000Z', finishedAt: '2026-01-01T00:00:40.000Z',
  }))
  await store.putRetestRow(retest({
    id: 'retest-failed', sessionRef: 'verifier-failed', status: 'failed',
    startedAt: '2026-01-01T00:00:10.000Z', finishedAt: '2026-01-01T00:00:20.000Z',
    error: 'verifier crashed',
  }))
  await store.putRetestRow(retest({
    id: 'retest-stopped', sessionRef: 'verifier-stopped', status: 'stopped',
    startedAt: '2026-01-01T00:00:10.000Z', finishedAt: '2026-01-01T00:00:15.000Z',
    error: 'interrupted by restart',
  }))
  // Never dispatched: no host session, so no ledger row (like an open intent).
  await store.putRetestRow(retest({ id: 'retest-pending' }))
  await store.putRetestRow(retest({
    id: 'retest-other', findingId: 'finding_other', sessionRef: 'verifier-other', status: 'running',
  }))

  const ledger = listSessions(store, task, { now: Date.parse('2026-01-01T00:02:00.000Z') })
  const verifiers = new Map(ledger.groups.verifier.map((row) => [row.ref, row]))
  assert.equal(verifiers.size, 4)
  assert.equal(verifiers.has('verifier-other'), false)
  assert.equal(verifiers.has('verifier-pending'), false)

  const running = verifiers.get('verifier-run')
  assert.equal(running.role, 'verifier')
  assert.equal(running.refKnown, true)
  assert.equal(running.retestId, 'retest-running')
  assert.equal(running.findingId, finding.id)
  assert.equal(running.intentId, null)
  assert.equal(running.status, 'running')
  assert.match(running.label, /auth bypass/)
  assert.equal(running.startedAt, '2026-01-01T00:00:10.000Z')
  assert.equal(running.endedAt, null)
  // A live verifier is still running: its duration follows the injected clock.
  assert.equal(running.durationMs, 110_000)
  assert.equal(running.lastActivityAt, '2026-01-01T00:00:10.000Z')
  assert.equal(running.lastActivity, '按证据复核鉴权分支')
  assert.equal(running.activityCount, 0)
  assert.equal(running.error, null)

  const done = verifiers.get('verifier-done')
  assert.equal(done.status, 'completed')
  assert.equal(done.retestId, 'retest-done')
  assert.equal(done.endedAt, '2026-01-01T00:00:40.000Z')
  assert.equal(done.durationMs, 30_000)
  assert.equal(done.lastActivityAt, '2026-01-01T00:00:40.000Z')
  assert.equal(done.error, null)

  assert.equal(verifiers.get('verifier-failed').status, 'failed')
  assert.match(verifiers.get('verifier-failed').error, /crashed/)
  assert.equal(verifiers.get('verifier-failed').durationMs, 10_000)
  assert.equal(verifiers.get('verifier-stopped').status, 'stopped')
  assert.equal(verifiers.get('verifier-stopped').endedAt, '2026-01-01T00:00:15.000Z')

  // The rows live in the ledger projection (`sessions`), which is what
  // `sessionInTask` scans to resolve a transcript ref.
  assert.ok(ledger.sessions.some((row) => row.role === 'verifier' && row.ref === 'verifier-done'))
  assert.equal(ledger.counts.verifier, 4)
  assert.equal(ledger.counts.total, ledger.sessions.length)

  // A task with no retest keeps the same five groups, verifier empty.
  const empty = listSessions(store, 'task_missing')
  assert.deepEqual(empty.groups.verifier, [])
  assert.equal(empty.counts.verifier, 0)
})

// ── GET /sessions ───────────────────────────────────────────────────────

test('GET /sessions：200 台账，缺 taskId 400，未知任务 404', async () => {
  const { domain, routes } = await setup()
  const task = insertTask(domain)
  insertNode(domain, {
    taskId: task.id,
    kind: 'intent',
    state: 'running',
    payload: { summary: 'worker', workerSessionRef: 'child-1' },
  })

  const response = await getJson(routes, `${SESSIONS}?taskId=${encodeURIComponent(task.id)}`)
  assert.equal(response.status, 200)
  assert.equal(response.payload.taskId, task.id)
  assert.equal(response.payload.groups.main[0].ref, 's1')
  assert.equal(response.payload.groups.worker.length, 1)
  assert.equal(response.payload.groups.worker[0].ref, 'child-1')
  assert.equal(response.payload.groups.worker[0].status, 'running')
  assert.equal(response.payload.counts.total, 2)

  assert.equal((await getJson(routes, SESSIONS)).status, 400)
  assert.equal((await getJson(routes, `${SESSIONS}?taskId=task_missing`)).status, 404)
})

// ── GET /sessions/events ────────────────────────────────────────────────

test('GET /sessions/events：归一化分页；缺服务或读取失败降级 unavailable', async () => {
  const calls = []
  const sessionQuery = {
    async listEvents(ref) {
      calls.push(ref)
      if (ref === 'child-broken') throw new Error('session log unavailable')
      return [
        { type: 'tool_use', seq: 1, toolName: 'read', toolUseId: 'u1', input: { path: 'a.js' } },
        { type: 'tool_result', seq: 2, toolUseId: 'u1', isError: false, content: 'ok' },
        { type: 'text', seq: 3, content: 'done' },
      ]
    },
  }
  const { domain, routes } = await setup({ sessionQuery })
  const task = insertTask(domain)
  insertNode(domain, {
    taskId: task.id,
    kind: 'intent',
    state: 'running',
    payload: { workerSessionRef: 'child-1' },
  })
  insertNode(domain, {
    taskId: task.id,
    kind: 'intent',
    state: 'running',
    payload: { workerSessionRef: 'child-broken' },
  })
  const base = `${EVENTS}?taskId=${encodeURIComponent(task.id)}`

  const first = await getJson(routes, `${base}&ref=child-1&limit=2`)
  assert.equal(first.status, 200)
  assert.equal(first.payload.unavailable, false)
  assert.deepEqual(first.payload.events.map((row) => row.kind), ['text', 'tool_result'])
  assert.equal(first.payload.nextBefore, 2)
  assert.equal(first.payload.hasMore, true)

  const second = await getJson(routes, `${base}&ref=child-1&before=2&limit=2`)
  assert.deepEqual(second.payload.events.map((row) => row.kind), ['tool_use'])
  assert.equal(second.payload.hasMore, false)
  assert.deepEqual(calls, ['child-1', 'child-1'])

  assert.equal((await getJson(routes, `${EVENTS}?ref=child-1`)).status, 400)
  assert.equal((await getJson(routes, `${EVENTS}?taskId=task_missing&ref=child-1`)).status, 404)
  assert.equal((await getJson(routes, `${EVENTS}?taskId=${task.id}`)).status, 400)
  assert.equal((await getJson(routes, `${base}&ref=child-1&before=abc`)).status, 400)
  assert.equal((await getJson(routes, `${base}&ref=child-1&limit=0`)).status, 200)

  const broken = await getJson(routes, `${base}&ref=child-broken`)
  assert.equal(broken.status, 200)
  assert.deepEqual(broken.payload, { events: [], unavailable: true })

  // No sessionQuery service at all: the same explicit degraded payload, but
  // only after the ref resolved inside the named task.
  const bare = await setup()
  const bareTask = insertTask(bare.domain)
  insertNode(bare.domain, {
    taskId: bareTask.id,
    kind: 'intent',
    state: 'running',
    payload: { workerSessionRef: 'child-1' },
  })
  const degraded = await getJson(
    bare.routes,
    `${EVENTS}?taskId=${bareTask.id}&ref=child-1`,
  )
  assert.equal(degraded.status, 200)
  assert.deepEqual(degraded.payload, { events: [], unavailable: true })
})

test('GET /sessions/events：读取成功但为空是空日志，不是 unavailable', async () => {
  const sessionQuery = {
    async listEvents() {
      return []
    },
    async readSession() {
      return { events: [] }
    },
  }
  const { domain, routes } = await setup({ sessionQuery })
  const task = insertTask(domain)
  insertNode(domain, {
    taskId: task.id,
    kind: 'intent',
    state: 'done',
    payload: { workerSessionRef: 'child-empty' },
  })

  const empty = await getJson(routes, `${EVENTS}?taskId=${task.id}&ref=child-empty`)
  assert.equal(empty.status, 200)
  assert.deepEqual(empty.payload.events, [])
  assert.equal(empty.payload.unavailable, false)
  assert.equal(empty.payload.total, 0)
  assert.equal(empty.payload.hasMore, false)

  // The index read failed but the full-log read succeeded with no events: the
  // snapshot is a successful read, so the transcript is empty and available.
  const onlySnapshot = await setup({
    sessionQuery: {
      async listEvents() {
        throw new Error('index unavailable')
      },
      async readSession() {
        return { events: [] }
      },
    },
  })
  const snapshotTask = insertTask(onlySnapshot.domain)
  insertNode(onlySnapshot.domain, {
    taskId: snapshotTask.id,
    kind: 'intent',
    state: 'done',
    payload: { workerSessionRef: 'child-empty' },
  })
  const fromSnapshot = await getJson(
    onlySnapshot.routes,
    `${EVENTS}?taskId=${snapshotTask.id}&ref=child-empty`,
  )
  assert.equal(fromSnapshot.status, 200)
  assert.deepEqual(fromSnapshot.payload.events, [])
  assert.equal(fromSnapshot.payload.unavailable, false)
})

test('GET /sessions/events：轻量 listEvents 时用 readSession 补全真实 payload', async () => {
  const calls = []
  const sessionQuery = {
    async listEvents(ref) {
      calls.push(['listEvents', ref])
      return [
        { sessionId: ref, seq: 0, type: 'tool/call', time: 1700000000000, surface: 'current' },
        { sessionId: ref, seq: 1, type: 'tool/result', time: 1700000000001, surface: 'current' },
      ]
    },
    async readSession(ref) {
      calls.push(['readSession', ref])
      return {
        events: [
          {
            type: 'tool/call',
            seq: 0,
            time: 1700000000000,
            data: { callId: 'c1', name: 'read', arguments: '{"path":"a.js"}' },
          },
          {
            type: 'tool/result',
            seq: 1,
            time: 1700000000001,
            data: { message: { toolCallId: 'c1', isError: false, content: 'ok' } },
          },
        ],
      }
    },
  }
  const { domain, routes } = await setup({ sessionQuery })
  const task = insertTask(domain)
  insertNode(domain, {
    taskId: task.id,
    kind: 'intent',
    state: 'running',
    payload: { workerSessionRef: 'child-1' },
  })
  const response = await getJson(routes, `${EVENTS}?taskId=${task.id}&ref=child-1`)
  assert.equal(response.status, 200)
  assert.deepEqual(calls, [['listEvents', 'child-1'], ['readSession', 'child-1']])
  assert.equal(response.payload.unavailable, false)
  // Newest first: the tool result arrives after its call.
  assert.equal(response.payload.events[0].kind, 'tool_result')
  assert.equal(response.payload.events[0].toolUseId, 'c1')
  assert.match(response.payload.events[0].detail, /ok/)
  assert.equal(response.payload.events[1].kind, 'tool_use')
  assert.equal(response.payload.events[1].tool, 'read')
  assert.equal(response.payload.events[1].toolUseId, 'c1')

  // If the full-log read fails, the lightweight listing is still a usable page.
  const degraded = await setup({
    sessionQuery: {
      ...sessionQuery,
      async readSession() {
        throw new Error('log read failed')
      },
    },
  })
  const fallbackTask = insertTask(degraded.domain)
  insertNode(degraded.domain, {
    taskId: fallbackTask.id,
    kind: 'intent',
    state: 'running',
    payload: { workerSessionRef: 'child-1' },
  })
  const fallback = await getJson(
    degraded.routes,
    `${EVENTS}?taskId=${fallbackTask.id}&ref=child-1`,
  )
  assert.equal(fallback.status, 200)
  assert.equal(fallback.payload.unavailable, false)
  assert.deepEqual(fallback.payload.events.map((row) => row.kind), ['tool_result', 'tool_use'])
})

test('sessions 路由按 taskId 隔离 ref：跨任务注入 404，main 仍拒绝 steer', async () => {
  const agent = makeAgent('s1')
  const subagents = {
    async sendMessage() {
      return 'msg_ok'
    },
    interrupt() {},
  }
  const { domain, routes } = await setup({
    agents: { get: () => agent },
    subagents,
    sessionQuery: {
      async listEvents() {
        return []
      },
    },
  })
  const taskA = insertTask(domain)
  const taskB = insertTask(domain)
  insertNode(domain, {
    taskId: taskA.id,
    kind: 'intent',
    state: 'running',
    payload: { workerSessionRef: 'child-a' },
  })
  insertNode(domain, {
    taskId: taskB.id,
    kind: 'intent',
    state: 'running',
    payload: { workerSessionRef: 'child-b' },
  })

  // The ref is addressable through its own task.
  assert.equal((await getJson(routes, `${EVENTS}?taskId=${taskA.id}&ref=child-a`)).status, 200)
  // ... and invisible through another task: read, steer and kill all 404.
  assert.equal((await getJson(routes, `${EVENTS}?taskId=${taskA.id}&ref=child-b`)).status, 404)
  assert.equal(
    (await post(routes, MESSAGE, { taskId: taskA.id, ref: 'child-b', message: 'x' })).status,
    404,
  )
  assert.equal((await post(routes, INTERRUPT, { taskId: taskA.id, ref: 'child-b' })).status, 404)
  // The very same ref still works through the task that recorded it.
  assert.equal(
    (await post(routes, MESSAGE, { taskId: taskB.id, ref: 'child-b', message: 'x' })).status,
    200,
  )

  // taskId is mandatory for all three routes (body or query); an unknown task
  // is a 404 and never a ledger scan across tasks.
  assert.equal((await getJson(routes, `${EVENTS}?ref=child-a`)).status, 400)
  assert.equal((await post(routes, MESSAGE, { ref: 'child-a', message: 'x' })).status, 400)
  assert.equal((await post(routes, INTERRUPT, { ref: 'child-a' })).status, 400)
  assert.equal(
    (await post(routes, MESSAGE, { taskId: 'task_missing', ref: 'child-a', message: 'x' })).status,
    404,
  )
  // The query spelling is accepted for the POST bodies as well.
  assert.equal(
    (await post(routes, `${MESSAGE}?taskId=${taskA.id}`, { ref: 'child-a', message: 'x' })).status,
    200,
  )
  // A ref naming the task's own main session is in the ledger but remains
  // un-steerable.
  assert.equal(
    (await post(routes, MESSAGE, { taskId: taskA.id, ref: taskA.sessionId, message: 'x' })).status,
    400,
  )
})

test('GET /sessions/events：带 taskId 可读 retest verifier ref，空日志仍 available', async () => {
  const calls = []
  const sessionQuery = {
    async listEvents(ref) {
      calls.push(ref)
      if (ref === 'verifier-1') {
        return [
          {
            type: 'user/message',
            seq: 1,
            time: 1700000000000,
            data: { message: { content: '复核 finding finding_auth' } },
          },
          {
            type: 'assistant/message',
            seq: 2,
            time: 1700000001000,
            data: { message: { content: [{ type: 'text', text: '已复现' }] } },
          },
        ]
      }
      return []
    },
    async readSession() {
      return { events: [] }
    },
  }
  const { domain, routes } = await setup({ sessionQuery })
  const task = insertTask(domain)
  insertFinding(domain, task.id, { id: 'finding_auth' })
  insertRetest(domain, 'finding_auth', {
    id: 'retest_1',
    sessionRef: 'verifier-1',
    status: 'running',
    startedAt: '2026-01-01T00:00:10.000Z',
  })
  insertRetest(domain, 'finding_auth', {
    id: 'retest_empty',
    sessionRef: 'verifier-empty',
    status: 'completed',
    verdict: 'inconclusive',
    startedAt: '2026-01-01T00:00:10.000Z',
    finishedAt: '2026-01-01T00:00:20.000Z',
  })

  const page = await getJson(routes, `${EVENTS}?taskId=${task.id}&ref=verifier-1`)
  assert.equal(page.status, 200)
  assert.equal(page.payload.unavailable, false)
  assert.deepEqual(calls, ['verifier-1'])
  assert.equal(page.payload.total, 2)
  // Newest first, exactly like a worker transcript.
  assert.deepEqual(page.payload.events.map((row) => row.kind), ['text', 'user'])
  assert.equal(page.payload.events[0].detail, '已复现')
  assert.equal(page.payload.events[0].summary, '已复现')
  assert.equal(page.payload.events[1].summary, '复核 finding finding_auth')

  // A verifier whose log read succeeded with no events is an empty transcript:
  // available, never a missing session.
  const empty = await getJson(routes, `${EVENTS}?taskId=${task.id}&ref=verifier-empty`)
  assert.equal(empty.status, 200)
  assert.deepEqual(empty.payload.events, [])
  assert.equal(empty.payload.total, 0)
  assert.equal(empty.payload.hasMore, false)
  assert.equal(empty.payload.unavailable, false)

  // Without a sessionQuery service the read degrades like any other ref: the
  // ref still resolves in the task ledger, so the answer is a 200 with the
  // explicit unavailable flag, not a 404.
  const bare = await setup()
  const bareTask = insertTask(bare.domain)
  insertFinding(bare.domain, bareTask.id, { id: 'finding_bare' })
  insertRetest(bare.domain, 'finding_bare', {
    id: 'retest_bare',
    sessionRef: 'verifier-bare',
    status: 'running',
    startedAt: '2026-01-01T00:00:10.000Z',
  })
  const degraded = await getJson(bare.routes, `${EVENTS}?taskId=${bareTask.id}&ref=verifier-bare`)
  assert.equal(degraded.status, 200)
  assert.deepEqual(degraded.payload, { events: [], unavailable: true })
})

test('verifier ref 可读但不可 steer，跨任务仍 404', async () => {
  const agent = makeAgent('s1')
  const sends = []
  const subagents = {
    async sendMessage(...args) {
      sends.push(args)
      return 'msg_1'
    },
    interrupt(...args) {
      sends.push(['interrupt', ...args])
    },
  }
  const { domain, routes } = await setup({
    agents: { get: () => agent },
    subagents,
    sessionQuery: {
      async listEvents() {
        return []
      },
    },
  })
  const taskA = insertTask(domain)
  const taskB = insertTask(domain)
  insertFinding(domain, taskA.id, { id: 'finding_a' })
  insertRetest(domain, 'finding_a', {
    id: 'retest_a',
    sessionRef: 'verifier-a',
    status: 'running',
    startedAt: '2026-01-01T00:00:10.000Z',
  })

  // Readable through the task that owns the finding.
  assert.equal((await getJson(routes, `${EVENTS}?taskId=${taskA.id}&ref=verifier-a`)).status, 200)

  // A retest is not an intent: steer and interrupt refuse the verifier child
  // (400), and no host message/interrupt is ever attempted.
  const steer = await post(routes, MESSAGE, {
    taskId: taskA.id,
    ref: 'verifier-a',
    message: '把结论改一下',
  })
  assert.equal(steer.status, 400)
  assert.match(steer.payload.error, /verifier/)
  const kill = await post(routes, INTERRUPT, { taskId: taskA.id, ref: 'verifier-a' })
  assert.equal(kill.status, 400)
  assert.match(kill.payload.error, /verifier/)
  assert.deepEqual(sends, [])

  // Cross-task isolation: the ref is only addressable through the task whose
  // finding recorded it, so taskB answers 404 on all three routes.
  assert.equal((await getJson(routes, `${EVENTS}?taskId=${taskB.id}&ref=verifier-a`)).status, 404)
  assert.equal(
    (await post(routes, MESSAGE, { taskId: taskB.id, ref: 'verifier-a', message: 'x' })).status,
    404,
  )
  assert.equal((await post(routes, INTERRUPT, { taskId: taskB.id, ref: 'verifier-a' })).status, 404)
  // taskId stays mandatory even for a verifier ref.
  assert.equal((await getJson(routes, `${EVENTS}?ref=verifier-a`)).status, 400)
})

// ── POST /sessions/message ──────────────────────────────────────────────

test('POST /sessions/message：steer 参数、状态门禁与错误码', async () => {
  const agent = makeAgent('s1')
  const sends = []
  const subagents = {
    async sendMessage(...args) {
      sends.push(args)
      return 'msg_42'
    },
  }
  const { domain, routes } = await setup({ agents: { get: () => agent }, subagents })
  const task = insertTask(domain)
  insertNode(domain, {
    taskId: task.id,
    kind: 'intent',
    state: 'running',
    payload: { summary: 'live', workerSessionRef: 'child-live' },
  })
  insertNode(domain, {
    taskId: task.id,
    kind: 'intent',
    state: 'done',
    payload: { summary: 'finished', workerSessionRef: 'child-done' },
  })

  const ok = await post(routes, MESSAGE, { taskId: task.id, ref: 'child-live', message: '先看鉴权分支' })
  assert.equal(ok.status, 200)
  assert.equal(ok.payload.ok, true)
  assert.equal(ok.payload.ref, 'child-live')
  assert.equal(ok.payload.messageId, 'msg_42')
  assert.equal(sends.length, 1)
  const [sender, target, content, options] = sends[0]
  assert.equal(sender, agent)
  assert.equal(target, 'child-live')
  assert.deepEqual(content, [{ type: 'text', text: '先看鉴权分支' }])
  // The shipped host requires a real AbortSignal on the send options.
  assert.equal(typeof options.signal?.aborted, 'boolean')
  assert.equal(options.signal.aborted, false)

  // The task session cannot be steered through itself.
  assert.equal((await post(routes, MESSAGE, { taskId: task.id, ref: 's1', message: 'x' })).status, 400)
  assert.equal(
    (await post(routes, MESSAGE, { taskId: task.id, ref: 'child-missing', message: 'x' })).status,
    404,
  )
  assert.equal((await post(routes, MESSAGE, { taskId: task.id, ref: 'child-done', message: 'x' })).status, 409)
  assert.equal((await post(routes, MESSAGE, { taskId: task.id, ref: 'child-live' })).status, 400)
  assert.equal(
    (await post(routes, MESSAGE, { taskId: task.id, ref: 'child-live', message: '  ' })).status,
    400,
  )
  assert.equal(
    (await post(routes, MESSAGE, { taskId: task.id, ref: 'child-live', message: 'x', extra: 1 })).status,
    400,
  )
  assert.equal(
    (await post(routes, MESSAGE, {
      taskId: task.id,
      ref: 'child-live',
      message: 'x',
    }, { 'sec-fetch-site': 'cross-site' })).status,
    403,
  )
  assert.equal(
    (await post(routes, MESSAGE, {
      taskId: task.id,
      ref: 'child-live',
      message: 'x',
    }, { 'content-type': 'text/plain' })).status,
    403,
  )
  assert.equal((await post(routes, MESSAGE, '{')).status, 400)
})

test('POST /sessions/message：任务会话不活跃时 409', async () => {
  const { domain, routes } = await setup({ agents: { get: () => null } })
  const task = insertTask(domain)
  insertNode(domain, {
    taskId: task.id,
    kind: 'intent',
    state: 'running',
    payload: { workerSessionRef: 'child-live' },
  })
  const response = await post(routes, MESSAGE, { taskId: task.id, ref: 'child-live', message: 'x' })
  assert.equal(response.status, 409)
  assert.match(response.payload.error, /not live/)
})

// ── POST /sessions/interrupt ────────────────────────────────────────────

test('POST /sessions/interrupt：宿主 interrupt 参数、默认 reason 与门禁', async () => {
  const interrupts = []
  const subagents = {
    interrupt(...args) {
      interrupts.push(args)
    },
  }
  const { domain, routes } = await setup({ subagents })
  const task = insertTask(domain)
  insertNode(domain, {
    taskId: task.id,
    kind: 'intent',
    state: 'running',
    payload: { workerSessionRef: 'child-live' },
  })
  insertNode(domain, {
    taskId: task.id,
    kind: 'intent',
    state: 'stopped',
    payload: { workerSessionRef: 'child-stopped' },
  })

  const ok = await post(routes, INTERRUPT, { taskId: task.id, ref: 'child-live', reason: '卡住了' })
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.payload, { ok: true, ref: 'child-live', reason: '卡住了' })
  assert.deepEqual(interrupts[0], ['child-live', { kind: 'user', reason: '卡住了' }])

  const fallback = await post(routes, INTERRUPT, { taskId: task.id, ref: 'child-live' })
  assert.equal(fallback.status, 200)
  assert.deepEqual(interrupts[1], ['child-live', { kind: 'user', reason: 'user' }])

  assert.equal((await post(routes, INTERRUPT, { taskId: task.id, ref: 's1' })).status, 400)
  assert.equal((await post(routes, INTERRUPT, { taskId: task.id, ref: 'child-missing' })).status, 404)
  assert.equal((await post(routes, INTERRUPT, { taskId: task.id, ref: 'child-stopped' })).status, 409)
  assert.equal(
    (await post(routes, INTERRUPT, { taskId: task.id, ref: 'child-live', reason: 42 })).status,
    400,
  )
  assert.equal((await post(routes, INTERRUPT, { taskId: task.id, ref: 'child-live', other: 1 })).status, 400)
  assert.equal((await post(routes, INTERRUPT, { ref: 'child-live' })).status, 400)
  assert.equal(
    (await post(routes, INTERRUPT, { taskId: task.id, ref: 'child-live' }, { origin: 'http://evil.example' })).status,
    403,
  )
})

// ── explore_start verifier gate ─────────────────────────────────────────

test('explore_start 拒绝 verifier 会话且不创建任务，其他会话不受影响', async () => {
  const store = createMemoryStore()
  const definitions = []
  const state = {
    ctx: { tools: { register(definition) { definitions.push(definition) } } },
    settings: { maxRounds: 2, maxIntents: 5, maxWallclockMs: 60000, workers: 1 },
    storePromise: Promise.resolve(store),
    profiles: { 'code-audit': PROFILE },
    engine: { start: async () => false, running: () => false },
  }
  registerTools(state)
  await store.putRetestRow({
    id: 'retest-1',
    findingId: 'finding-1',
    status: 'running',
    sessionRef: 'verifier-1',
    verdict: '',
    notes: '',
    summary: '',
    evidence: '',
    error: '',
  })
  const start = definitions.find((definition) => definition.name === 'explore_start')
  assert.ok(start)

  const blocked = JSON.parse(await start.execute(
    { target: 'fixtures/chain-demo' },
    { agent: { id: 'verifier-1', session: {} } },
  ))
  assert.equal(blocked.started, false)
  assert.match(blocked.error, /verifier sessions may not start exploration tasks/)
  assert.equal(store.listTasks().length, 0)

  // The gate is scoped to verifier sessions, not a blanket refusal.
  const allowed = JSON.parse(await start.execute(
    { target: 'fixtures/chain-demo' },
    { agent: { id: 'worker-1', session: {} } },
  ))
  assert.equal(allowed.started, false) // the fake engine declines to start
  assert.equal(typeof allowed.taskId, 'string')
  assert.equal(store.listTasks().length, 1)
})

// ── POST /intents/control ───────────────────────────────────────────────

test('POST /intents/control：pause/resume 成功与 409', async () => {
  const { domain, routes } = await setup()
  const task = insertTask(domain)
  const running = insertNode(domain, {
    taskId: task.id,
    kind: 'intent',
    state: 'running',
    payload: { summary: 'running' },
  })
  const paused = insertNode(domain, {
    taskId: task.id,
    kind: 'intent',
    state: 'paused',
    payload: { summary: 'paused' },
  })

  const pausedResponse = await post(routes, CONTROL, { intentId: running.id, action: 'pause' })
  assert.equal(pausedResponse.status, 200)
  assert.equal(pausedResponse.payload.ok, true)
  assert.equal(pausedResponse.payload.intent.state, 'paused')
  assert.equal(pausedResponse.payload.aborted, false)
  const pausedNode = domain.table('nodes').get(running.id)
  assert.equal(pausedNode.state, 'paused')
  assert.equal(pausedNode.payload.pausedBy, 'user')
  assert.equal(pausedNode.payload.note, 'paused by user')

  assert.equal((await post(routes, CONTROL, { intentId: running.id, action: 'pause' })).status, 409)

  const resumed = await post(routes, CONTROL, { intentId: paused.id, action: 'resume' })
  assert.equal(resumed.status, 200)
  assert.equal(resumed.payload.intent.state, 'open')
  assert.equal(domain.table('nodes').get(paused.id).payload.resumedBy, 'user')

  assert.equal((await post(routes, CONTROL, { intentId: paused.id, action: 'resume' })).status, 409)
})

test('POST /intents/control：cancel soft 保节点写 delete_reason；hard 删节点与独占边', async () => {
  const { domain, routes } = await setup()
  const task = insertTask(domain)
  const open = insertNode(domain, { taskId: task.id, kind: 'intent', state: 'open', payload: { summary: 'open' } })
  const paused = insertNode(domain, { taskId: task.id, kind: 'intent', state: 'paused', payload: { summary: 'paused' } })
  const running = insertNode(domain, { taskId: task.id, kind: 'intent', state: 'running', payload: { summary: 'running' } })
  const anchor = insertNode(domain, { taskId: task.id, kind: 'fact', state: 'confirmed', payload: { summary: 'fact' } })
  const incident = insertEdge(domain, { taskId: task.id, from: running.id, to: anchor.id })
  const unrelated = insertEdge(domain, { taskId: task.id, from: task.id, to: anchor.id, relation: 'derived_from' })

  const soft = await post(routes, CONTROL, { intentId: open.id, action: 'cancel' })
  assert.equal(soft.status, 200)
  assert.equal(soft.payload.mode, 'soft')
  assert.equal(soft.payload.intent.state, 'deleted')
  const softNode = domain.table('nodes').get(open.id)
  assert.equal(softNode.state, 'deleted')
  assert.equal(softNode.payload.delete_reason, 'deleted by user')

  const withReason = await post(routes, CONTROL, {
    intentId: paused.id,
    action: 'cancel',
    mode: 'soft',
    reason: '重复意图',
  })
  assert.equal(withReason.status, 200)
  assert.equal(domain.table('nodes').get(paused.id).payload.delete_reason, '重复意图')

  const hard = await post(routes, CONTROL, { intentId: running.id, action: 'cancel', mode: 'hard' })
  assert.equal(hard.status, 200)
  assert.equal(hard.payload.mode, 'hard')
  assert.equal(hard.payload.intentId, running.id)
  assert.equal(hard.payload.removedEdges, 1)
  assert.equal(domain.table('nodes').get(running.id), undefined)
  assert.equal(domain.table('edges').get(incident.id), undefined)
  // An edge between surviving nodes is not "exclusive" to the deleted intent.
  assert.ok(domain.table('edges').get(unrelated.id))

  assert.equal((await post(routes, CONTROL, { intentId: running.id, action: 'cancel' })).status, 404)
})

test('POST /intents/control：rerun 重开并清空 workerSessionRef；未知 404、非法 400', async () => {
  const { domain, routes } = await setup()
  const task = insertTask(domain)
  const blocked = insertNode(domain, {
    taskId: task.id,
    kind: 'intent',
    state: 'blocked',
    payload: { summary: 'blocked', workerSessionRef: 'child-old' },
  })
  const exhausted = insertNode(domain, { taskId: task.id, kind: 'intent', state: 'exhausted' })
  const stopped = insertNode(domain, { taskId: task.id, kind: 'intent', state: 'stopped' })
  const done = insertNode(domain, { taskId: task.id, kind: 'intent', state: 'done' })

  const rerun = await post(routes, CONTROL, { intentId: blocked.id, action: 'rerun', reason: '再试一次' })
  assert.equal(rerun.status, 200)
  assert.equal(rerun.payload.intent.state, 'open')
  assert.equal(rerun.payload.intent.workerSessionRef, null)
  const rerunNode = domain.table('nodes').get(blocked.id)
  assert.equal(rerunNode.state, 'open')
  assert.equal(rerunNode.payload.workerSessionRef, null)
  assert.equal(rerunNode.payload.rerunBy, 'user')
  assert.equal(rerunNode.payload.note, '再试一次')

  assert.equal((await post(routes, CONTROL, { intentId: exhausted.id, action: 'rerun' })).status, 200)
  assert.equal((await post(routes, CONTROL, { intentId: stopped.id, action: 'rerun' })).status, 200)
  assert.equal((await post(routes, CONTROL, { intentId: done.id, action: 'rerun' })).status, 409)

  assert.equal((await post(routes, CONTROL, { intentId: 'node_missing', action: 'pause' })).status, 404)
  assert.equal((await post(routes, CONTROL, { action: 'pause' })).status, 400)
  assert.equal((await post(routes, CONTROL, { intentId: blocked.id, action: 'explode' })).status, 400)
  assert.equal((await post(routes, CONTROL, { intentId: blocked.id, action: 'pause', mode: 'hard' })).status, 400)
  assert.equal((await post(routes, CONTROL, { intentId: blocked.id, action: 'cancel', mode: 'purge' })).status, 400)
  assert.equal((await post(routes, CONTROL, { intentId: blocked.id, action: 'pause', reason: 5 })).status, 400)
  assert.equal((await post(routes, CONTROL, { intentId: blocked.id, action: 'pause', extra: 1 })).status, 400)
  assert.equal(
    (await post(routes, CONTROL, { intentId: blocked.id, action: 'pause' }, { 'sec-fetch-site': 'cross-site' })).status,
    403,
  )
})

test('controlIntent 注入 abortWorker：调用了所属任务的 controller 钩子', async () => {
  const store = createMemoryStore()
  const task = {
    ...buildTask({ sessionId: 's1', profile: 'code-audit', target: 't', budget: { maxRounds: 1, maxIntents: 1, maxWallclockMs: 1, workers: 1 } }),
  }
  await store.putTask(task)
  const running = buildNode({ taskId: task.id, kind: 'intent', state: 'running', payload: { summary: 'x' } })
  await store.putNode(running)
  const aborts = []
  const result = await controlIntent(store, { intentId: running.id, action: 'pause' }, {
    abortWorker(taskId, intentId) {
      aborts.push([taskId, intentId])
      return true
    },
  })
  assert.deepEqual(aborts, [[task.id, running.id]])
  assert.equal(result.aborted, true)
  assert.equal(store.getNode(running.id).state, 'paused')

  // Hard cancel parks the node in `deleted` and then aborts before removing it;
  // an already-aborted hook is reported.
  const second = buildNode({ taskId: task.id, kind: 'intent', state: 'running', payload: {} })
  await store.putNode(second)
  const hard = await controlIntent(store, { intentId: second.id, action: 'cancel', mode: 'hard' }, {
    abortWorker(taskId, intentId) {
      aborts.push([taskId, intentId])
      return true
    },
  })
  assert.equal(hard.aborted, true)
  assert.equal(hard.removedEdges, 0)
  assert.equal(store.getNode(second.id), undefined)
})

test('controlIntent hard cancel 与并发 claim/settle 竞争时回 409 且不删节点', async () => {
  const store = createMemoryStore()
  const task = {
    ...buildTask({ sessionId: 's1', profile: 'code-audit', target: 't', budget: { maxRounds: 1, maxIntents: 5, maxWallclockMs: 1, workers: 1 } }),
  }
  await store.putTask(task)
  const anchor = buildNode({ taskId: task.id, kind: 'fact', state: 'confirmed', payload: { summary: 'fact' } })
  await store.putNode(anchor)
  const aborts = []

  // A dispatcher claims `open → running` between the route's read and the
  // hard-delete CAS. Both go through the store's serial queue, so the later
  // delete CAS observes `running` and must lose.
  const open = buildNode({ taskId: task.id, kind: 'intent', state: 'open', payload: { summary: 'race' } })
  await store.putNode(open)
  const edge = { id: 'edge_hard_race', taskId: task.id, from: open.id, to: anchor.id, relation: 'yields' }
  await store.putEdge(edge)
  const claim = store.compareAndSetIntent(open.id, 'open', 'running')
  const deleteOpen = controlIntent(store, { intentId: open.id, action: 'cancel', mode: 'hard' }, {
    abortWorker() {
      aborts.push(open.id)
      return true
    },
  })
  await assert.rejects(
    deleteOpen,
    (error) => error?.code === 'intent_conflict' && error.status === 409,
  )
  assert.equal(await claim, true)
  assert.equal(store.getNode(open.id).state, 'running')
  assert.equal(store.getNode(open.id).payload.delete_reason, undefined)
  assert.ok(store.listEdges(task.id).some((row) => row.id === edge.id))
  // The lost CAS never aborts the claim that won.
  assert.deepEqual(aborts, [])

  // The worker settles `running → done` first: the human hard delete is a 409,
  // not a race that deletes a finished claim.
  const running = buildNode({ taskId: task.id, kind: 'intent', state: 'running', payload: { summary: 'settling' } })
  await store.putNode(running)
  const settle = store.compareAndSetIntent(running.id, 'running', 'done', {
    payload: { finishedAt: '2026-01-01T00:00:40.000Z' },
  })
  const deleteRunning = controlIntent(store, { intentId: running.id, action: 'cancel', mode: 'hard' }, {
    abortWorker() {
      aborts.push(running.id)
      return true
    },
  })
  await assert.rejects(
    deleteRunning,
    (error) => error?.code === 'intent_conflict' && error.status === 409,
  )
  assert.equal(await settle, true)
  assert.equal(store.getNode(running.id).state, 'done')
  assert.equal(store.getNode(running.id).payload.delete_reason, undefined)
  assert.deepEqual(aborts, [])

  // A hard cancel that wins the CAS still removes the node and its edges.
  const doomed = buildNode({ taskId: task.id, kind: 'intent', state: 'running', payload: { summary: 'doomed' } })
  await store.putNode(doomed)
  const doomedEdge = { id: 'edge_hard_win', taskId: task.id, from: doomed.id, to: anchor.id, relation: 'yields' }
  await store.putEdge(doomedEdge)
  const removed = await controlIntent(store, { intentId: doomed.id, action: 'cancel', mode: 'hard' }, {
    abortWorker() {
      aborts.push(doomed.id)
      return true
    },
  })
  assert.equal(removed.mode, 'hard')
  assert.equal(removed.aborted, true)
  assert.equal(removed.removedEdges, 1)
  assert.equal(store.getNode(doomed.id), undefined)
  assert.equal(store.listEdges(task.id).some((row) => row.id === doomedEdge.id), false)
})

// ── engine session refs + abort ─────────────────────────────────────────

test('engine 把 activation.childId 写入 intent.workerSessionRef 与 activity.sessionRef', async () => {
  const calls = []
  const subagents = {
    startActivation(spec) {
      calls.push(spec)
      const childId = spec.label === 'explore-worker' ? 'child-worker-1' : 'child-planner-1'
      return Promise.resolve({ childId, result: Promise.resolve() })
    },
  }
  const { store, engine } = engineHarness(subagents)
  const task = engineTask(store)
  const intent = buildNode({ taskId: task.id, kind: 'intent', state: 'open', payload: { summary: 'w' } })
  await store.putNode(intent)

  assert.equal(await engine.start(task.id, makeAgent()), true)
  await waitFor(() => !engine.running(task.id), 'run settle')

  const settled = store.getNode(intent.id)
  assert.equal(settled.state, 'blocked') // settled without finish_work
  assert.equal(settled.payload.workerSessionRef, 'child-worker-1')

  const activities = store.listActivities(task.id)
  const dispatch = activities.find((activity) => activity.kind === 'worker' && activity.intentId === intent.id)
  assert.equal(dispatch.sessionRef, 'child-worker-1')

  const plannerStart = activities.find((activity) => activity.kind === 'planner' && activity.phase === 'start')
  const plannerEnd = activities.find((activity) => activity.kind === 'planner' && activity.phase === 'end')
  assert.equal(plannerStart.sessionRef, 'child-planner-1')
  assert.equal(plannerEnd.sessionRef, 'child-planner-1')
  assert.match(plannerStart.text, /round 1 start/)
  assert.match(plannerEnd.text, /round 1 end/)
  // A successful activation records its settle disposition, so the ledger can
  // tell `done` from a failed/stopped round instead of inferring it from `end`.
  assert.equal(plannerEnd.outcome, 'done')
  assert.equal(plannerEnd.error, undefined)

  // Engine-level audit rows form the `system` group (no host child id).
  assert.ok(activities.some((activity) => activity.kind === 'system' && /run started/.test(activity.text)))
  assert.ok(activities.some((activity) => activity.kind === 'system' && /task settled/.test(activity.text)))

  // The ledger exposes the recorded identities.
  const ledger = listSessions(store, store.getTask(task.id))
  assert.equal(ledger.groups.worker[0].ref, 'child-worker-1')
  assert.equal(ledger.groups.planner[0].ref, 'child-planner-1')
  assert.equal(ledger.groups.planner[0].status, 'done')
  assert.equal(ledger.groups.planner[0].error, null)
  assert.equal(ledger.groups.system.length, 1)
  assert.equal(ledger.groups.system[0].ref, 'unknown')
  assert.equal(ledger.groups.system[0].refKnown, false)
  assert.equal(calls.filter((spec) => spec.label === 'explore-worker').length, 1)
})

test('engine 的 planner 失败把 failed/error 写进 end 活动与台账', async () => {
  const subagents = {
    startActivation(spec) {
      if (spec.label === 'explore-planner') {
        return Promise.resolve({
          childId: 'child-planner-bad',
          result: Promise.reject(new Error('planner boom')),
        })
      }
      return Promise.resolve({ childId: 'child-worker-x', result: Promise.resolve() })
    },
  }
  const { store, engine } = engineHarness(subagents)
  const task = engineTask(store)

  assert.equal(await engine.start(task.id, makeAgent()), true)
  await waitFor(() => !engine.running(task.id), 'run settle')

  const end = store.listActivities(task.id)
    .find((activity) => activity.kind === 'planner' && activity.phase === 'end')
  assert.equal(end.sessionRef, 'child-planner-bad')
  assert.equal(end.outcome, 'failed')
  assert.match(end.error, /planner boom/)
  assert.equal(store.getTask(task.id).status, 'failed')

  const ledger = listSessions(store, store.getTask(task.id))
  const row = ledger.groups.planner.find((item) => item.ref === 'child-planner-bad')
  assert.equal(row.status, 'blocked')
  assert.match(row.error, /planner boom/)
})

test('engine.abortWorker 只中断目标 intent 的 worker，不越权中止任务 run', async () => {
  let workerSignal = null
  const subagents = {
    startActivation(spec) {
      if (spec.label === 'explore-worker') {
        return Promise.resolve({
          childId: 'child-worker-1',
          result: new Promise((_resolve, reject) => {
            workerSignal = spec.signal
            spec.signal.addEventListener('abort', () => {
              reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
            }, { once: true })
          }),
        })
      }
      return Promise.resolve({
        childId: 'child-planner-1',
        result: new Promise((_resolve, reject) => {
          spec.signal.addEventListener('abort', () => {
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          }, { once: true })
        }),
      })
    },
  }
  const { store, engine } = engineHarness(subagents)
  const task = engineTask(store)
  const intent = buildNode({ taskId: task.id, kind: 'intent', state: 'open', payload: { summary: 'hang' } })
  await store.putNode(intent)

  assert.equal(await engine.start(task.id, makeAgent()), true)
  await waitFor(() => workerSignal !== null, 'worker dispatch')
  await waitFor(() => store.getNode(intent.id).state === 'running', 'worker claim')

  assert.equal(engine.abortWorker(task.id, 'node_missing'), false)
  assert.equal(engine.abortWorker('task_missing', intent.id), false)
  assert.equal(engine.abortWorker(task.id, intent.id), true)
  assert.equal(workerSignal.aborted, true)
  // The aborted job settles and drops its controller before the next probe.
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(engine.abortWorker(task.id, intent.id), false)

  // The engine deliberately leaves the intent state to the pause/cancel route.
  assert.equal(store.getNode(intent.id).state, 'running')

  engine.shutdown()
  await waitFor(() => !engine.running(task.id), 'shutdown settle')
})
