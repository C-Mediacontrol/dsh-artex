import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { apply } from '../src/plugin.js'
import { buildNode, buildTask } from '../src/model.js'

const GOALS = '/dsh-explore/api/goals'
const CONSTRAINTS = '/dsh-explore/api/constraints'
const SCOPE = '/dsh-explore/api/scope'

const SAME_ORIGIN = Object.freeze({
  host: '127.0.0.1:5572',
  origin: 'http://127.0.0.1:5572',
  'sec-fetch-site': 'same-origin',
  'content-type': 'application/json',
})

/**
 * Minimal table-backed domain look-alike for `openStore`/`createStore`.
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
      entries() {
        return [...rows.entries()]
      },
    }
  }
  return { table, close() {} }
}

/**
 * Fake Cordis context covering exactly what `apply` touches.
 * @param {object} domain - fake storage domain.
 * @returns {{ctx: object, routes: object[]}} context and registered routes.
 */
function createFakeContext(domain) {
  const routes = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    storageDomain: { open: async () => domain },
    tools: { register() {} },
    commands: { register() {} },
    subagents: { startActivation: async () => ({ result: Promise.resolve() }) },
    agents: { get: () => null },
    effect(fn) {
      if (typeof fn === 'function') fn()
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
  return { ctx, routes }
}

function setup() {
  const domain = createFakeDomain()
  const { ctx, routes } = createFakeContext(domain)
  apply(ctx, { digest: false })
  return { domain, routes }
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

/**
 * Invoke the registered POST handler with a real event-shaped request.
 * @param {object[]} routes - routes captured during apply.
 * @param {string} path - exact route path.
 * @param {object|string} body - JSON object or raw string body.
 * @param {object} [headerOverrides] - per-request header overrides.
 * @returns {Promise<{status: number, payload: object|null, raw: string}>} response.
 */
async function post(routes, path, body, headerOverrides = {}) {
  const route = routes.find((item) => item.path === path)
  assert.ok(route?.handler, `missing handler route ${path}`)

  const request = new EventEmitter()
  request.method = 'POST'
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

test('POST /goals：200/400/403/404 与重复删除 409', async () => {
  const { domain, routes } = setup()
  const task = insertTask(domain)

  const ok = await post(routes, GOALS, { taskId: task.id, action: 'add', text: '补审鉴权' })
  assert.equal(ok.status, 200)
  assert.equal(ok.payload.ok, true)
  assert.equal(ok.payload.started, false)
  assert.equal(ok.payload.revived, false)
  const queued = domain.table('tasks').get(task.id)
  assert.equal(queued.queued, true)
  assert.equal(queued.state, 'queued')

  assert.equal((await post(routes, GOALS, '{')).status, 400)
  assert.equal((await post(routes, GOALS, { taskId: task.id, action: 'add' })).status, 400)
  assert.equal((await post(routes, GOALS, { taskId: task.id, action: 'rename', text: 'x' })).status, 400)
  assert.equal(
    (await post(routes, GOALS, { taskId: task.id, action: 'add', text: 'x' }, { 'sec-fetch-site': 'cross-site' })).status,
    403,
  )
  assert.equal(
    (await post(routes, GOALS, { taskId: task.id, action: 'add', text: 'x' }, { origin: 'http://evil.example' })).status,
    403,
  )
  assert.equal(
    (await post(routes, GOALS, { taskId: task.id, action: 'add', text: 'x' }, { 'content-type': 'text/plain' })).status,
    403,
  )
  assert.equal(
    (await post(routes, GOALS, { taskId: task.id, action: 'add', text: 'x' }, { 'content-type': undefined })).status,
    403,
  )
  assert.equal(
    (await post(routes, GOALS, { taskId: 'task_missing', action: 'add', text: 'x' })).status,
    404,
  )
  assert.equal(
    (await post(routes, GOALS, { taskId: task.id, action: 'delete', goalId: 'node_missing' })).status,
    404,
  )

  const deleted = await post(routes, GOALS, { taskId: task.id, action: 'delete', goalId: ok.payload.goal.id })
  assert.equal(deleted.status, 200)
  const again = await post(routes, GOALS, { taskId: task.id, action: 'delete', goalId: ok.payload.goal.id })
  assert.equal(again.status, 409)
})

test('POST /goals 复活终态任务：重置窗口并扩预算', async () => {
  const { domain, routes } = setup()
  const oldStart = new Date(Date.now() - 60000).toISOString()
  const task = insertTask(domain, {
    status: 'done',
    state: 'done',
    paused: false,
    queued: false,
    stoppedReason: 'max_intents',
    rounds: 3,
    startedAt: oldStart,
    finishedAt: new Date().toISOString(),
    budget: { maxRounds: 3, maxIntents: 2, maxWallclockMs: 60000, workers: 1 },
  })
  insertNode(domain, { taskId: task.id, kind: 'intent', state: 'done', payload: { summary: 'i1' } })
  insertNode(domain, { taskId: task.id, kind: 'intent', state: 'done', payload: { summary: 'i2' } })

  const response = await post(routes, GOALS, { taskId: task.id, action: 'add', text: '复活后继续' })
  assert.equal(response.status, 200)
  assert.equal(response.payload.revived, true)

  const revived = domain.table('tasks').get(task.id)
  assert.equal(revived.status, 'created')
  assert.equal(revived.rounds, 0)
  assert.equal(revived.paused, false)
  assert.equal(revived.finishedAt, null)
  assert.equal(revived.stoppedReason, null)
  assert.ok(Date.parse(revived.startedAt) > Date.parse(oldStart))
  assert.equal(revived.budget.maxRounds, 6) // rounds 3 + old 3
  assert.equal(revived.budget.maxIntents, 4) // intents 2 + old 2
  // No live agent in this harness: the revived task waits in the queue.
  assert.equal(revived.queued, true)
  assert.equal(revived.state, 'queued')
})

test('POST /constraints：200/400/403/404', async () => {
  const { domain, routes } = setup()
  const task = insertTask(domain)

  const ok = await post(routes, CONSTRAINTS, {
    taskId: task.id,
    action: 'add',
    kind: 'deny',
    text: '不要修改生产配置',
  })
  assert.equal(ok.status, 200)
  assert.equal(ok.payload.ok, true)
  assert.deepEqual(ok.payload.constraints, [{ kind: 'deny', text: '不要修改生产配置' }])

  assert.equal(
    (await post(routes, CONSTRAINTS, { taskId: task.id, action: 'add', kind: 'deny' })).status,
    400,
  )
  assert.equal(
    (await post(routes, CONSTRAINTS, { taskId: task.id, action: 'add', kind: 'maybe', text: 'x' })).status,
    400,
  )
  assert.equal(
    (await post(routes, CONSTRAINTS, { taskId: task.id, action: 'add', kind: 'deny', text: 'x' }, {
      'sec-fetch-site': 'cross-site',
    })).status,
    403,
  )
  assert.equal(
    (await post(routes, CONSTRAINTS, { taskId: 'task_missing', action: 'add', kind: 'deny', text: 'x' })).status,
    404,
  )
  assert.equal(
    (await post(routes, CONSTRAINTS, {
      taskId: task.id,
      action: 'delete',
      kind: 'deny',
      text: '不存在',
    })).status,
    404,
  )
})

test('POST /scope：200/400/403/404，add 建实体、delete 保留实体', async () => {
  const { domain, routes } = setup()
  const task = insertTask(domain)

  const ok = await post(routes, SCOPE, { taskId: task.id, action: 'add', kind: 'file', key: 'src/index.js' })
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.payload.scope, [{ kind: 'file', key: 'src/index.js' }])
  assert.ok(ok.payload.entityId)
  assert.ok(domain.table('entities').get(ok.payload.entityId))

  assert.equal(
    (await post(routes, SCOPE, { taskId: task.id, action: 'add', kind: 'file' })).status,
    400,
  )
  assert.equal(
    (await post(routes, SCOPE, { taskId: task.id, action: 'add', key: 'x' })).status,
    400,
  )
  assert.equal(
    (await post(routes, SCOPE, { taskId: task.id, action: 'add', kind: 'file', key: 'x' }, {
      'content-type': 'text/plain',
    })).status,
    403,
  )
  assert.equal(
    (await post(routes, SCOPE, { taskId: 'task_missing', action: 'add', kind: 'file', key: 'a' })).status,
    404,
  )
  assert.equal(
    (await post(routes, SCOPE, { taskId: task.id, action: 'delete', kind: 'file', key: 'missing.js' })).status,
    404,
  )

  const removed = await post(routes, SCOPE, { taskId: task.id, action: 'delete', kind: 'file', key: 'src/index.js' })
  assert.equal(removed.status, 200)
  assert.deepEqual(removed.payload.scope, [])
  // Removing a scope entry keeps the entity itself.
  assert.ok(domain.table('entities').get(ok.payload.entityId))
})
