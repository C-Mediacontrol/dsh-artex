import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { apply } from '../src/plugin.js'
import { buildNode, buildTask } from '../src/model.js'
import { createMemoryStore } from '../src/store.js'
import {
  ApprovalRequired,
  getFinding,
  putFinding,
  requestApproval,
  setFindingStatus,
} from '../src/findings.js'
import {
  ApprovalError,
  approvalView,
  createApproval,
  decideApproval,
  listApprovals,
  timeoutApproval,
} from '../src/approvals.js'

const APPROVALS = '/dsh-explore/api/approvals'
const DECIDE = '/dsh-explore/api/approvals/decide'
const FINDINGS = '/dsh-explore/api/findings'

const SAME_ORIGIN = Object.freeze({
  host: '127.0.0.1:5572',
  origin: 'http://127.0.0.1:5572',
  'sec-fetch-site': 'same-origin',
  'content-type': 'application/json',
})

// ── plugin route harness (same shape as tests/findings.test.mjs) ──────────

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

function createFakeContext(domain) {
  const routes = []
  const cleanups = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    storageDomain: { open: async () => domain },
    tools: { register() {} },
    commands: { register() {} },
    subagents: { startActivation: async () => ({ result: Promise.resolve() }) },
    agents: { get: () => null },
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

function setupPlugin() {
  const domain = createFakeDomain()
  const { ctx, routes, cleanups } = createFakeContext(domain)
  apply(ctx, { digest: false })
  return {
    domain,
    routes,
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

/**
 * Invoke one `handler` route.
 * @param {object[]} routes - routes captured during apply.
 * @param {string} path - exact route path.
 * @param {object} [options] - method, query string, headers and body.
 * @returns {Promise<{status: number, payload: object|null, headers: object}>} response.
 */
async function callRoute(routes, path, options = {}) {
  const { method = 'GET', query = '', headers = {}, body } = options
  const route = routes.find((item) => item.path === path)
  assert.ok(route?.handler, `missing handler route ${path}`)
  const request = new EventEmitter()
  request.method = method
  request.url = `${path}${query}`
  request.headers = { host: '127.0.0.1:5572', ...headers }
  const response = createResponse()
  const pending = route.handler(request, response)
  if (method === 'POST' || method === 'PATCH') {
    request.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body ?? {})))
    request.emit('end')
  }
  await pending
  let payload = null
  try {
    payload = response.body === '' ? null : JSON.parse(response.body)
  } catch {
    payload = null
  }
  return { status: response.statusCode, payload, headers: response.headers }
}

/**
 * Invoke one registered GET `resource` route through the Response API.
 * @param {object[]} routes - routes captured during apply.
 * @param {string} path - exact route path plus query string.
 * @returns {Promise<{status: number, payload: object|null}>} parsed response.
 */
async function getJson(routes, path) {
  const route = routes.find((item) => item.path === path.split('?')[0])
  assert.ok(route?.resource, `missing resource route ${path}`)
  const response = await route.resource({ url: `http://127.0.0.1:5572${path}` })
  return { status: response.status, payload: await response.json() }
}

/** Patch one finding's status through the shared findings route. */
function patchFinding(routes, body) {
  return callRoute(routes, FINDINGS, { method: 'PATCH', headers: SAME_ORIGIN, body })
}

// ── module: record, list, decision lifecycle ──────────────────────────────

test('createApproval：pending / human / not_started，taskId 与 severity 可推断', async () => {
  const store = createMemoryStore()
  await putFinding(store, { id: 'f1', taskId: 't1', name: '上传未鉴权', severity: 'high' })

  const explicit = await createApproval(store, { taskId: 't1', findingId: 'f1', severity: 'high' })
  assert.match(explicit.id, /^approval_/)
  assert.equal(explicit.taskId, 't1')
  assert.equal(explicit.findingId, 'f1')
  assert.equal(explicit.severity, 'high')
  assert.equal(explicit.status, 'pending')
  assert.equal(explicit.decisionSource, 'human')
  assert.equal(explicit.reason, '')
  assert.equal(explicit.executionStatus, 'not_started')
  assert.equal(explicit.decidedAt, null)
  assert.ok(Date.parse(explicit.createdAt))
  // The row is persisted and readable through the store method.
  assert.deepEqual(store.getApprovalRow(explicit.id), explicit)

  // taskId/severity default to the finding's own values.
  const inferred = await createApproval(store, { findingId: 'f1' })
  assert.equal(inferred.taskId, 't1')
  assert.equal(inferred.severity, 'high')
  assert.notEqual(inferred.id, explicit.id)

  await assert.rejects(
    () => createApproval(store, { taskId: 't1' }),
    (error) => error instanceof ApprovalError && error.code === 'invalid_approval',
  )
})

test('listApprovals：任务隔离、status/decisionSource 过滤、newest-first、非法 taskId', async () => {
  const store = createMemoryStore()
  await putFinding(store, { id: 'f1', taskId: 't1', severity: 'high' })
  await putFinding(store, { id: 'f2', taskId: 't1', severity: 'critical' })
  await putFinding(store, { id: 'f3', taskId: 't2', severity: 'high' })

  const first = await createApproval(store, { findingId: 'f1', severity: 'high' })
  const second = await createApproval(store, { findingId: 'f2', severity: 'critical' })
  await createApproval(store, { findingId: 'f3', severity: 'high' })
  // Pin distinct timestamps: two rows created inside the same millisecond are
  // ordered by their id tie-break, which is not what this case is about.
  await store.putApprovalRow({ ...first, createdAt: '2026-01-01T00:00:00.000Z' })
  await store.putApprovalRow({ ...second, createdAt: '2026-01-02T00:00:00.000Z' })
  await decideApproval(store, first.id, 'allowed', 'ok')

  assert.equal(listApprovals(store, 't1').length, 2)
  assert.deepEqual(listApprovals(store, 't1').map((row) => row.id), [second.id, first.id])
  assert.deepEqual(listApprovals(store, 't1', { status: 'allowed' }).map((row) => row.id), [first.id])
  assert.deepEqual(listApprovals(store, 't1', { status: 'pending' }).map((row) => row.id), [second.id])
  assert.equal(listApprovals(store, 't1', { decisionSource: 'human' }).length, 2)
  assert.equal(listApprovals(store, 't1', { decisionSource: 'rule' }).length, 0)
  assert.equal(listApprovals(store, 't2').length, 1)
  assert.throws(
    () => listApprovals(store, ''),
    (error) => error instanceof ApprovalError && error.code === 'invalid_approval',
  )
})

test('decideApproval allowed：finding 转 confirmed、执行态 succeeded、reason/decidedAt 落库', async () => {
  const store = createMemoryStore()
  await putFinding(store, { id: 'f1', taskId: 't1', severity: 'critical' })
  const row = await createApproval(store, { findingId: 'f1' })

  const done = await decideApproval(store, row.id, 'allowed', '  已人工确认  ')
  assert.equal(done.status, 'allowed')
  assert.equal(done.executionStatus, 'succeeded')
  assert.equal(done.reason, '已人工确认')
  assert.ok(Date.parse(done.decidedAt))
  assert.equal(done.decisionSource, 'human')
  // Decision layer and finding agree after the call.
  assert.equal(getFinding(store, 'f1').status, 'confirmed')
  assert.equal(getFinding(store, 'f1').statusChangedBy, 'approval')
  assert.deepEqual(store.getApprovalRow(row.id), done)
})

test('decideApproval denied：finding 转 false_positive、执行态 not_executed', async () => {
  const store = createMemoryStore()
  await putFinding(store, { id: 'f1', taskId: 't1', severity: 'high' })
  const row = await createApproval(store, { findingId: 'f1' })

  const done = await decideApproval(store, row.id, 'denied', '误报')
  assert.equal(done.status, 'denied')
  assert.equal(done.executionStatus, 'not_executed')
  assert.equal(done.reason, '误报')
  assert.equal(getFinding(store, 'f1').status, 'false_positive')
})

test('decideApproval 幂等边界：重复决策 409、未知 404、非法 400、note 非字符串', async () => {
  const store = createMemoryStore()
  await putFinding(store, { id: 'f1', taskId: 't1', severity: 'high' })
  const row = await createApproval(store, { findingId: 'f1' })
  const done = await decideApproval(store, row.id, 'allowed')

  await assert.rejects(
    () => decideApproval(store, row.id, 'denied'),
    (error) => error instanceof ApprovalError && error.code === 'already_decided',
  )
  // The replay may not rewrite the settled row or the finding.
  assert.deepEqual(store.getApprovalRow(row.id), done)
  assert.equal(getFinding(store, 'f1').status, 'confirmed')

  await assert.rejects(
    () => decideApproval(store, 'approval_missing', 'allowed'),
    (error) => error instanceof ApprovalError && error.code === 'unknown_approval',
  )
  await assert.rejects(
    () => decideApproval(store, row.id, 'approved'),
    (error) => error instanceof ApprovalError && error.code === 'invalid_decision',
  )
  await assert.rejects(
    () => decideApproval(store, '', 'allowed'),
    (error) => error instanceof ApprovalError && error.code === 'invalid_approval',
  )
  const pending = await createApproval(store, { findingId: 'f1' })
  await assert.rejects(
    () => decideApproval(store, pending.id, 'allowed', 42),
    (error) => error instanceof ApprovalError && error.code === 'invalid_approval',
  )
  assert.equal(store.getApprovalRow(pending.id).status, 'pending')
})

test('timeoutApproval：finding 保持 pending、执行态不变、不覆盖已决', async () => {
  const store = createMemoryStore()
  await putFinding(store, { id: 'f1', taskId: 't1', severity: 'high' })
  const row = await createApproval(store, { findingId: 'f1' })

  const timed = await timeoutApproval(store, row.id, '审批超时')
  assert.equal(timed.status, 'timeout')
  // A missed deadline never releases a high-severity confirmation.
  assert.equal(getFinding(store, 'f1').status, 'pending')
  assert.equal(timed.executionStatus, 'not_started')
  assert.equal(timed.reason, '审批超时')
  assert.ok(Date.parse(timed.decidedAt))

  await assert.rejects(
    () => timeoutApproval(store, row.id, 'again'),
    (error) => error instanceof ApprovalError && error.code === 'already_decided',
  )
  assert.deepEqual(store.getApprovalRow(row.id), timed)

  // A decided row is never overwritten by a late timer either.
  const second = await createApproval(store, { findingId: 'f1' })
  const allowed = await decideApproval(store, second.id, 'allowed', 'ok')
  await assert.rejects(
    () => timeoutApproval(store, second.id),
    (error) => error instanceof ApprovalError && error.code === 'already_decided',
  )
  assert.deepEqual(store.getApprovalRow(second.id), allowed)
  assert.equal(getFinding(store, 'f1').status, 'confirmed')
})

test('过期决策不翻状态：allow A 后同 finding 其他 pending 置 timeout；晚到 denied 返回 stale_approval', async () => {
  const store = createMemoryStore()
  await putFinding(store, { id: 'f1', taskId: 't1', severity: 'high' })

  let first = null
  await assert.rejects(
    () => setFindingStatus(store, 'f1', 'confirmed'),
    (error) => { first = error; return error.code === 'approval_required' },
  )
  // A second request for the same finding can exist (another tab, a replayed
  // gate call before serialization). Both are pending now.
  const sibling = await createApproval(store, { findingId: 'f1' })
  assert.equal(store.listApprovalRows(null, 'f1').filter((row) => row.status === 'pending').length, 2)

  const allowed = await decideApproval(store, first.approvalId, 'allowed', '确认')
  assert.equal(allowed.status, 'allowed')
  assert.equal(allowed.executionStatus, 'succeeded')
  assert.equal(getFinding(store, 'f1').status, 'confirmed')

  // The losing request is terminal, so a late decision cannot fight with the
  // status the winning decision just wrote.
  const settled = store.getApprovalRow(sibling.id)
  assert.equal(settled.status, 'timeout')
  assert.match(settled.reason, new RegExp(first.approvalId))
  assert.equal(settled.executionStatus, 'not_started')
  await assert.rejects(
    () => decideApproval(store, sibling.id, 'denied'),
    (error) => error instanceof ApprovalError && error.code === 'already_decided',
  )
  await assert.rejects(
    () => timeoutApproval(store, sibling.id),
    (error) => error instanceof ApprovalError && error.code === 'already_decided',
  )
  assert.equal(getFinding(store, 'f1').status, 'confirmed')

  // A request recorded *after* the finding was confirmed is stale when denied:
  // 409 stale_approval, no flip back to false_positive, and the row stays
  // pending (a failed decision never consumes the request).
  const late = await createApproval(store, { findingId: 'f1' })
  await assert.rejects(
    () => decideApproval(store, late.id, 'denied', '晚到的拒绝'),
    (error) => error instanceof ApprovalError && error.code === 'stale_approval',
  )
  assert.equal(store.getApprovalRow(late.id).status, 'pending')
  assert.equal(getFinding(store, 'f1').status, 'confirmed')

  // Allowing the stale request is not an error, but it executes nothing: the
  // finding is already in the requested state, so the record says so.
  const lateAllowed = await decideApproval(store, late.id, 'allowed')
  assert.equal(lateAllowed.status, 'allowed')
  assert.equal(lateAllowed.executionStatus, 'not_executed')
  assert.equal(getFinding(store, 'f1').status, 'confirmed')
})

test('denied 决策同样结算同 finding 的其他 pending', async () => {
  const store = createMemoryStore()
  await putFinding(store, { id: 'f1', taskId: 't1', severity: 'high' })
  let first = null
  await assert.rejects(
    () => setFindingStatus(store, 'f1', 'confirmed'),
    (error) => { first = error; return error.code === 'approval_required' },
  )
  const sibling = await createApproval(store, { findingId: 'f1' })

  const denied = await decideApproval(store, first.approvalId, 'denied', '误报')
  assert.equal(denied.status, 'denied')
  assert.equal(denied.executionStatus, 'not_executed')
  assert.equal(getFinding(store, 'f1').status, 'false_positive')
  const settled = store.getApprovalRow(sibling.id)
  assert.equal(settled.status, 'timeout')
  assert.match(settled.reason, new RegExp(first.approvalId))
  // The sibling cannot be decided any more, and the finding is untouched.
  await assert.rejects(
    () => decideApproval(store, sibling.id, 'allowed'),
    (error) => error instanceof ApprovalError && error.code === 'already_decided',
  )
  assert.equal(getFinding(store, 'f1').status, 'false_positive')
})

test('审批创建串行化：并发 confirmed 只产生一条 pending（I1）', async () => {
  const store = createMemoryStore()
  await putFinding(store, { id: 'f1', taskId: 't1', severity: 'high' })
  const original = store.putApprovalRow
  let writes = 0
  // Async publish: without the per-finding queue every gate call reads "no
  // pending" before the first row lands and opens its own record.
  store.putApprovalRow = async (row) => {
    writes += 1
    await new Promise((resolve) => setTimeout(resolve, 10))
    return original(row)
  }
  try {
    const results = await Promise.allSettled([
      setFindingStatus(store, 'f1', 'confirmed', 'human'),
      setFindingStatus(store, 'f1', 'confirmed', 'human'),
      setFindingStatus(store, 'f1', 'confirmed', 'human'),
    ])
    assert.deepEqual(results.map((result) => result.status), ['rejected', 'rejected', 'rejected'])
    const ids = results.map((result) => result.reason?.approvalId)
    assert.ok(ids.every((id) => typeof id === 'string'))
    // One record, one id: the losers reused the winner's pending request.
    assert.equal(new Set(ids).size, 1)
    assert.equal(writes, 1)
    assert.equal(store.listApprovalRows(null, 'f1').length, 1)
    assert.equal(getFinding(store, 'f1').status, 'pending')
  } finally {
    store.putApprovalRow = original
  }

  // The serialized request is still the one a decision targets.
  const [row] = store.listApprovalRows(null, 'f1')
  const allowed = await decideApproval(store, row.id, 'allowed')
  assert.equal(allowed.executionStatus, 'succeeded')
  assert.equal(getFinding(store, 'f1').status, 'confirmed')
  assert.equal((await setFindingStatus(store, 'f1', 'confirmed')).status, 'confirmed')
})

test('allowed 与 fixed 并发：finding 写锁串行化，审批记录与实际一致', async () => {
  const store = createMemoryStore()
  await putFinding(store, { id: 'f1', taskId: 't1', severity: 'high', report: 'R0' })
  const request = await createApproval(store, { findingId: 'f1' })

  const originalPutApproval = store.putApprovalRow
  let releaseAllowed
  const awaitingPublish = new Promise((resolve) => { releaseAllowed = resolve })
  store.putApprovalRow = async (row) => {
    // Hold the decision inside its critical section, after `awaiting_result` is
    // recorded and before its finding write: exactly the window a writer without
    // the per-finding queue used to see the pre-decision row.
    if (row.status === 'allowed' && row.executionStatus === 'awaiting_result') {
      releaseAllowed()
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    return originalPutApproval(row)
  }

  try {
    const deciding = decideApproval(store, request.id, 'allowed')
    await awaitingPublish
    let observed = null
    const fixed = setFindingStatus(store, 'f1', 'fixed', 'retest', {
      beforeCommit: ({ current }) => { observed = current.status },
    })
    const [approval] = await Promise.all([deciding, fixed])

    // The retest write-back read the row *after* the decision committed, so its
    // write cannot resurrect the pre-decision state.
    assert.equal(observed, 'confirmed')
    assert.equal(approval.status, 'allowed')
    assert.equal(approval.executionStatus, 'succeeded')
    const final = getFinding(store, 'f1')
    assert.equal(final.status, 'fixed')
    assert.equal(final.statusChangedBy, 'retest')
    // The report body written before the race is intact: the merge is per field.
    assert.equal(final.report, 'R0')
  } finally {
    store.putApprovalRow = originalPutApproval
  }
})

test('false_positive → confirmed 需要新审批：离开 confirmed 会消费旧 allowed', async () => {
  const store = createMemoryStore()
  await putFinding(store, { id: 'f1', taskId: 't1', severity: 'high' })
  const request = await requestApproval(store, { findingId: 'f1' })
  const allowed = await decideApproval(store, request.id, 'allowed')
  assert.equal(allowed.executionStatus, 'succeeded')
  assert.equal(getFinding(store, 'f1').status, 'confirmed')

  // Leaving `confirmed` retires the allowance: the decision stays auditable but
  // it can no longer release a later confirmation.
  const moved = await setFindingStatus(store, 'f1', 'false_positive', 'human')
  assert.equal(moved.status, 'false_positive')
  const retired = store.getApprovalRow(request.id)
  assert.ok(retired.consumedAt)
  assert.match(retired.consumedReason, /left confirmed/)
  assert.equal(retired.status, 'allowed')

  let second = null
  await assert.rejects(
    () => setFindingStatus(store, 'f1', 'confirmed', 'human'),
    (error) => { second = error; return error.code === 'approval_required' },
  )
  assert.notEqual(second.approvalId, request.id)
  const rows = store.listApprovalRows(null, 'f1')
  assert.equal(rows.length, 2)
  const fresh = rows.find((row) => row.id === second.approvalId)
  assert.equal(fresh.status, 'pending')
  assert.equal(fresh.consumedAt, undefined)

  // The fresh request is the one a human decision can release.
  const reAllowed = await decideApproval(store, fresh.id, 'allowed')
  assert.equal(reAllowed.executionStatus, 'succeeded')
  assert.equal(getFinding(store, 'f1').status, 'confirmed')
})

test('无 taskId 的旧 finding：闸门按 findingId 查，confirm→pending→allowed→confirmed（I2）', async () => {
  const store = createMemoryStore()
  const node = buildNode({
    taskId: null,
    kind: 'finding',
    state: 'done',
    payload: { title: '旧高危 finding', severity: 'high', evidence: 'src/a.js:1' },
  })
  await store.putNode(node)
  assert.equal(getFinding(store, node.id).taskId, null)

  let first = null
  await assert.rejects(
    () => setFindingStatus(store, node.id, 'confirmed', 'human'),
    (error) => {
      first = error
      return error.code === 'approval_required' && typeof error.approvalId === 'string'
    },
  )
  const rows = store.listApprovalRows(null, node.id)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].id, first.approvalId)
  assert.equal(rows[0].taskId, null)
  assert.equal(rows[0].findingId, node.id)
  // The task-scoped index cannot see a null-task request, so a taskId-based
  // gate would mint a second request on the next attempt.
  assert.equal(store.listApprovalRows('t1').length, 0)
  await assert.rejects(
    () => setFindingStatus(store, node.id, 'confirmed', 'human'),
    (error) => error.code === 'approval_required' && error.approvalId === first.approvalId,
  )
  assert.equal(store.listApprovalRows(null, node.id).length, 1)

  const allowed = await decideApproval(store, first.approvalId, 'allowed', '确认')
  assert.equal(allowed.status, 'allowed')
  assert.equal(allowed.executionStatus, 'succeeded')
  assert.equal(getFinding(store, node.id).status, 'confirmed')
  assert.equal((await setFindingStatus(store, node.id, 'confirmed', 'human')).status, 'confirmed')
  assert.equal(store.listApprovalRows(null, node.id).length, 1)
})

test('finding 缺失时 allowed 记 unknown（不是 failed）', async () => {
  const store = createMemoryStore()
  // The finding was deleted between the request and the decision: the execution
  // layer cannot know whether the write ran, so it is `unknown`, not `failed`.
  const row = await createApproval(store, { findingId: 'finding_missing', severity: 'high' })
  assert.equal(row.taskId, null)

  const decided = await decideApproval(store, row.id, 'allowed', '目标已消失')
  assert.equal(decided.status, 'allowed')
  assert.equal(decided.executionStatus, 'unknown')
  assert.notEqual(decided.executionStatus, 'failed')
  assert.equal(getFinding(store, 'finding_missing'), undefined)
  assert.match(decided.reason, /目标已消失/)
})

test('listApprovalRows 的 findingId 过滤与 taskId 索引可以组合', async () => {
  const store = createMemoryStore()
  await putFinding(store, { id: 'f1', taskId: 't1', severity: 'high' })
  await putFinding(store, { id: 'f2', taskId: 't1', severity: 'high' })
  const first = await createApproval(store, { findingId: 'f1' })
  await createApproval(store, { findingId: 'f2' })

  assert.equal(store.listApprovalRows('t1').length, 2)
  assert.deepEqual(store.listApprovalRows(null, 'f1').map((row) => row.id), [first.id])
  assert.deepEqual(store.listApprovalRows('t1', 'f1').map((row) => row.id), [first.id])
  // A task that does not own the finding matches nothing, even with the same
  // finding id supplied: both indexes are constraints when both are present.
  assert.equal(store.listApprovalRows('t2', 'f1').length, 0)
  assert.equal(store.listApprovalRows(null, 'finding_missing').length, 0)
})

// ── module: high-severity confirmation gate ───────────────────────────────

test('闸门：high 转 confirmed 被拒（带 approvalId）、finding 不变、pending 复用', async () => {
  const store = createMemoryStore()
  await putFinding(store, { id: 'f1', taskId: 't1', name: '上传未鉴权', severity: 'high' })

  let first = null
  await assert.rejects(
    () => setFindingStatus(store, 'f1', 'confirmed', 'human'),
    (error) => {
      first = error
      return error instanceof ApprovalRequired
        && error.code === 'approval_required'
        && error.status === 409
        && typeof error.approvalId === 'string'
    },
  )
  assert.equal(getFinding(store, 'f1').status, 'pending')
  const rows = listApprovals(store, 't1')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].id, first.approvalId)
  assert.equal(rows[0].status, 'pending')
  assert.equal(rows[0].executionStatus, 'not_started')
  assert.equal(rows[0].findingId, 'f1')
  assert.equal(rows[0].severity, 'high')

  // A second attempt reuses the open request instead of stacking records.
  await assert.rejects(
    () => setFindingStatus(store, 'f1', 'confirmed', 'human'),
    (error) => error.code === 'approval_required' && error.approvalId === first.approvalId,
  )
  assert.equal(listApprovals(store, 't1').length, 1)

  // An allowed approval is the only way through; it is not consumed by the
  // transition, so a repeated confirmation still passes.
  await decideApproval(store, first.approvalId, 'allowed', '确认')
  assert.equal(getFinding(store, 'f1').status, 'confirmed')
  const again = await setFindingStatus(store, 'f1', 'confirmed', 'human')
  assert.equal(again.status, 'confirmed')
  assert.equal(listApprovals(store, 't1').length, 1)

  // A denied decision does not count as allowance: the next confirmation opens
  // a fresh request (the denial stays on record).
  const deniedStore = createMemoryStore()
  await putFinding(deniedStore, { id: 'f2', taskId: 't2', severity: 'critical' })
  await assert.rejects(() => setFindingStatus(deniedStore, 'f2', 'confirmed'), (error) => {
    first = error
    return error.code === 'approval_required'
  })
  await decideApproval(deniedStore, first.approvalId, 'denied', '误报')
  await assert.rejects(
    () => setFindingStatus(deniedStore, 'f2', 'confirmed'),
    (error) => error.code === 'approval_required' && error.approvalId !== first.approvalId,
  )
  assert.deepEqual(
    listApprovals(deniedStore, 't2').map((row) => row.status).sort(),
    ['denied', 'pending'],
  )
})

test('闸门：medium/low 直接 confirmed；旧 finding 节点按 severity 同样被拦', async () => {
  for (const severity of ['medium', 'low']) {
    const store = createMemoryStore()
    await putFinding(store, { id: 'f1', taskId: 't1', severity })
    const confirmed = await setFindingStatus(store, 'f1', 'confirmed', 'human')
    assert.equal(confirmed.status, 'confirmed')
    assert.equal(listApprovals(store, 't1').length, 0)
  }

  // A pre-business-layer finding has only a node; its payload severity is what
  // the gate reads, and the refusal must not materialize a business row.
  const store = createMemoryStore()
  const node = buildNode({
    taskId: 't1',
    kind: 'finding',
    state: 'confirmed',
    payload: { title: '旧高危 finding', severity: 'critical', evidence: 'src/a.js:1' },
  })
  await store.putNode(node)
  await assert.rejects(
    () => setFindingStatus(store, node.id, 'confirmed', 'human'),
    (error) => error.code === 'approval_required' && typeof error.approvalId === 'string',
  )
  assert.equal(store.getFindingRow(node.id), undefined)
  assert.equal(getFinding(store, node.id).status, 'pending')
  assert.equal(listApprovals(store, 't1').length, 1)
})

test('approvalView：join finding 名称/严重度/状态，缺失 finding 时降级', async () => {
  const store = createMemoryStore()
  await putFinding(store, { id: 'f1', taskId: 't1', name: '上传未鉴权', severity: 'high' })
  const row = await createApproval(store, { findingId: 'f1' })

  const view = approvalView(store, row)
  assert.equal(view.findingName, '上传未鉴权')
  assert.equal(view.findingSeverity, 'high')
  assert.equal(view.findingStatus, 'pending')

  const orphan = await createApproval(store, { taskId: 't1', findingId: 'f_missing', severity: 'high' })
  const orphanView = approvalView(store, orphan)
  assert.equal(orphanView.findingName, '')
  assert.equal(orphanView.findingSeverity, 'high')
  assert.equal(orphanView.findingStatus, null)
  assert.equal(approvalView(store, null), null)
})

// ── HTTP: list + decide ──────────────────────────────────────────────────

test('GET /approvals：200 列表（含 finding 名称/严重度、status 过滤）、400 参数、任务隔离', async () => {
  const { domain, routes, dispose } = setupPlugin()
  const task = insertTask(domain)
  const other = insertTask(domain, { sessionId: 's2' })
  const high = insertNode(domain, {
    taskId: task.id,
    kind: 'finding',
    state: 'confirmed',
    payload: { title: '上传未鉴权', severity: 'high', evidence: 'src/api/uploads.js:20' },
  })
  const low = insertNode(domain, {
    taskId: task.id,
    kind: 'finding',
    state: 'confirmed',
    payload: { title: '日志注入', severity: 'low' },
  })
  insertNode(domain, {
    taskId: other.id,
    kind: 'finding',
    state: 'confirmed',
    payload: { title: '别的任务', severity: 'critical' },
  })

  // Opening a request through the gate is how a pending row appears.
  const blocked = await patchFinding(routes, { id: high.id, status: 'confirmed' })
  assert.equal(blocked.status, 409)
  const pendingId = blocked.payload.approvalId

  const all = await getJson(routes, `${APPROVALS}?taskId=${task.id}`)
  assert.equal(all.status, 200)
  assert.equal(all.payload.total, 1)
  const [row] = all.payload.approvals
  assert.equal(row.id, pendingId)
  assert.equal(row.status, 'pending')
  assert.equal(row.decisionSource, 'human')
  assert.equal(row.executionStatus, 'not_started')
  assert.equal(row.findingName, '上传未鉴权')
  assert.equal(row.findingSeverity, 'high')
  assert.equal(row.findingStatus, 'pending')

  assert.equal((await getJson(routes, `${APPROVALS}?taskId=${task.id}&status=pending`)).payload.total, 1)
  assert.equal((await getJson(routes, `${APPROVALS}?taskId=${task.id}&status=allowed`)).payload.total, 0)
  assert.equal((await getJson(routes, `${APPROVALS}?taskId=${task.id}&decisionSource=human`)).payload.total, 1)
  assert.equal((await getJson(routes, `${APPROVALS}?taskId=${other.id}`)).payload.total, 0)
  // An unknown task is a 404, not a healthy empty list for a stale tab.
  assert.equal((await getJson(routes, `${APPROVALS}?taskId=task_missing`)).status, 404)
  assert.equal((await getJson(routes, APPROVALS)).status, 400)
  assert.equal((await getJson(routes, `${APPROVALS}?taskId=${task.id}&status=accepted`)).status, 400)
  assert.equal((await getJson(routes, `${APPROVALS}?taskId=${task.id}&decisionSource=oracle`)).status, 400)

  // The low finding never needed an approval.
  assert.equal((await patchFinding(routes, { id: low.id, status: 'confirmed' })).status, 200)
  assert.equal((await getJson(routes, `${APPROVALS}?taskId=${task.id}`)).payload.total, 1)

  dispose()
})

test('GET /approvals：total + page/size 分页（默认 20）、source 别名、冲突与非法参数 400', async () => {
  const { domain, routes, dispose } = setupPlugin()
  const task = insertTask(domain)
  const base = Date.parse('2026-01-01T00:00:00.000Z')
  for (let index = 0; index < 25; index += 1) {
    const id = `approval_seed_${String(index).padStart(2, '0')}`
    domain.table('approvals').put(id, {
      id,
      taskId: task.id,
      findingId: `finding_seed_${index}`,
      severity: 'high',
      status: index % 2 === 0 ? 'pending' : 'allowed',
      decisionSource: 'human',
      reason: '',
      executionStatus: index % 2 === 0 ? 'not_started' : 'succeeded',
      createdAt: new Date(base + index * 1000).toISOString(),
      decidedAt: null,
    })
  }

  const first = await getJson(routes, `${APPROVALS}?taskId=${task.id}`)
  assert.equal(first.status, 200)
  assert.equal(first.payload.total, 25)
  assert.equal(first.payload.page, 1)
  assert.equal(first.payload.size, 20)
  assert.equal(first.payload.approvals.length, 20)
  // Newest first, so page 1 starts at the last seeded row.
  assert.equal(first.payload.approvals[0].id, 'approval_seed_24')

  const second = await getJson(routes, `${APPROVALS}?taskId=${task.id}&page=2`)
  assert.equal(second.status, 200)
  assert.equal(second.payload.page, 2)
  assert.equal(second.payload.total, 25)
  assert.equal(second.payload.approvals.length, 5)
  assert.equal(second.payload.approvals.at(-1).id, 'approval_seed_00')
  // A page past the end is an empty page, never an error.
  const beyond = await getJson(routes, `${APPROVALS}?taskId=${task.id}&page=9`)
  assert.equal(beyond.status, 200)
  assert.equal(beyond.payload.approvals.length, 0)
  assert.equal(beyond.payload.total, 25)

  const custom = await getJson(routes, `${APPROVALS}?taskId=${task.id}&size=10&page=3`)
  assert.equal(custom.payload.size, 10)
  assert.equal(custom.payload.page, 3)
  assert.equal(custom.payload.approvals.length, 5)
  // `total` counts the filtered set, not the page.
  assert.equal(custom.payload.total, 25)
  const filtered = await getJson(routes, `${APPROVALS}?taskId=${task.id}&status=pending&size=5`)
  assert.equal(filtered.payload.total, 13)
  assert.equal(filtered.payload.approvals.length, 5)

  // `source` is accepted as the ARTEX spelling of `decisionSource`.
  assert.equal((await getJson(routes, `${APPROVALS}?taskId=${task.id}&source=human`)).payload.total, 25)
  assert.equal((await getJson(routes, `${APPROVALS}?taskId=${task.id}&source=rule`)).payload.total, 0)
  assert.equal(
    (await getJson(routes, `${APPROVALS}?taskId=${task.id}&source=human&decisionSource=human`)).payload.total,
    25,
  )
  assert.equal(
    (await getJson(routes, `${APPROVALS}?taskId=${task.id}&source=rule&decisionSource=human`)).status,
    400,
  )
  assert.equal((await getJson(routes, `${APPROVALS}?taskId=${task.id}&source=oracle`)).status, 400)
  assert.equal((await getJson(routes, `${APPROVALS}?taskId=${task.id}&page=x`)).status, 400)
  assert.equal((await getJson(routes, `${APPROVALS}?taskId=${task.id}&size=big`)).status, 400)
  // Out-of-range pagination is clamped by the shared query parser, so an
  // oversized page cannot be demanded.
  const capped = await getJson(routes, `${APPROVALS}?taskId=${task.id}&size=1000`)
  assert.equal(capped.payload.size, 200)
  assert.equal(capped.payload.approvals.length, 25)

  dispose()
})

test('POST /approvals/decide：200 决策联动 finding、400/404/409、403/405 门禁', async () => {
  const { domain, routes, dispose } = setupPlugin()
  const task = insertTask(domain)
  const node = insertNode(domain, {
    taskId: task.id,
    kind: 'finding',
    state: 'confirmed',
    payload: { title: '上传未鉴权', severity: 'critical', evidence: 'src/api/uploads.js:20' },
  })

  const blocked = await patchFinding(routes, { id: node.id, status: 'confirmed' })
  assert.equal(blocked.status, 409)
  const approvalId = blocked.payload.approvalId
  // The refused transition left the finding untouched (not even a business row).
  assert.equal(domain.table('findings').get(node.id), undefined)
  assert.equal((await getJson(routes, `${APPROVALS}?taskId=${task.id}`)).payload.total, 1)

  // Only `id`, `decision` and `note` are accepted.
  const extra = await callRoute(routes, DECIDE, {
    method: 'POST', headers: SAME_ORIGIN, body: { id: approvalId, decision: 'allowed', verdict: 'x' },
  })
  assert.equal(extra.status, 400)
  assert.match(extra.payload.error, /only id, decision and note/)
  const noId = await callRoute(routes, DECIDE, {
    method: 'POST', headers: SAME_ORIGIN, body: { decision: 'allowed' },
  })
  assert.equal(noId.status, 400)
  const badDecision = await callRoute(routes, DECIDE, {
    method: 'POST', headers: SAME_ORIGIN, body: { id: approvalId, decision: 'approve' },
  })
  assert.equal(badDecision.status, 400)
  assert.match(badDecision.payload.error, /decision must be one of/)
  const badNote = await callRoute(routes, DECIDE, {
    method: 'POST', headers: SAME_ORIGIN, body: { id: approvalId, decision: 'allowed', note: 7 },
  })
  assert.equal(badNote.status, 400)
  assert.equal((await callRoute(routes, DECIDE, {
    method: 'POST', headers: SAME_ORIGIN, body: { id: 'approval_missing', decision: 'allowed' },
  })).status, 404)
  assert.equal((await callRoute(routes, DECIDE, {
    method: 'POST', headers: SAME_ORIGIN, body: '{',
  })).status, 400)
  assert.equal((await callRoute(routes, DECIDE, {
    method: 'POST',
    headers: { ...SAME_ORIGIN, 'sec-fetch-site': 'cross-site' },
    body: { id: approvalId, decision: 'allowed' },
  })).status, 403)
  assert.equal((await callRoute(routes, DECIDE, {
    method: 'POST',
    headers: { ...SAME_ORIGIN, origin: 'http://evil.example' },
    body: { id: approvalId, decision: 'allowed' },
  })).status, 403)
  assert.equal((await callRoute(routes, DECIDE, {
    method: 'POST', headers: { ...SAME_ORIGIN, 'content-type': 'text/plain' }, body: {},
  })).status, 403)
  const wrongMethod = await callRoute(routes, DECIDE)
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.headers.allow, 'POST')
  // Failed decisions never consumed the request.
  assert.equal(domain.table('approvals').get(approvalId).status, 'pending')

  // A successful decision moves both layers.
  const decided = await callRoute(routes, DECIDE, {
    method: 'POST', headers: SAME_ORIGIN, body: { id: approvalId, decision: 'allowed', note: '确认' },
  })
  assert.equal(decided.status, 200)
  assert.equal(decided.payload.ok, true)
  assert.equal(decided.payload.approval.status, 'allowed')
  assert.equal(decided.payload.approval.executionStatus, 'succeeded')
  assert.equal(decided.payload.approval.reason, '确认')
  assert.equal(decided.payload.approval.findingName, '上传未鉴权')
  const detail = await callRoute(routes, FINDINGS, { query: `?id=${node.id}` })
  assert.equal(detail.payload.finding.status, 'confirmed')
  assert.equal(detail.payload.finding.statusChangedBy, 'approval')

  // The granted approval lets the same confirmation through; a replay is a 409.
  assert.equal((await patchFinding(routes, { id: node.id, status: 'confirmed' })).status, 200)
  const replay = await callRoute(routes, DECIDE, {
    method: 'POST', headers: SAME_ORIGIN, body: { id: approvalId, decision: 'denied' },
  })
  assert.equal(replay.status, 409)
  assert.equal((await getJson(routes, `${APPROVALS}?taskId=${task.id}&status=allowed`)).payload.total, 1)
  assert.equal(domain.table('approvals').get(approvalId).status, 'allowed')

  // A request that shows up after the finding was confirmed is stale when
  // denied: `409 {error:'stale_approval'}`, and the finding never flips back.
  const late = {
    id: 'approval_late',
    taskId: task.id,
    findingId: node.id,
    severity: 'critical',
    status: 'pending',
    decisionSource: 'human',
    reason: '',
    executionStatus: 'not_started',
    createdAt: '2026-01-01T00:00:00.000Z',
    decidedAt: null,
  }
  domain.table('approvals').put(late.id, late)
  const stale = await callRoute(routes, DECIDE, {
    method: 'POST', headers: SAME_ORIGIN, body: { id: late.id, decision: 'denied', note: '晚到的拒绝' },
  })
  assert.equal(stale.status, 409)
  assert.equal(stale.payload.error, 'stale_approval')
  assert.match(stale.payload.message, /already confirmed/)
  assert.equal(domain.table('findings').get(node.id).status, 'confirmed')
  assert.equal(domain.table('approvals').get(late.id).status, 'pending')

  dispose()
})

test('PATCH /findings 高危 confirmed：409 体只含 error/approvalId，重复尝试复用同一审批', async () => {
  const { domain, routes, dispose } = setupPlugin()
  const task = insertTask(domain)
  const node = insertNode(domain, {
    taskId: task.id,
    kind: 'finding',
    state: 'confirmed',
    payload: { title: '上传未鉴权', severity: 'high', evidence: 'src/api/uploads.js:20' },
  })

  const first = await patchFinding(routes, { id: node.id, status: 'confirmed' })
  assert.equal(first.status, 409)
  assert.deepEqual(Object.keys(first.payload).sort(), ['approvalId', 'error'])
  assert.equal(first.payload.error, 'approval_required')
  assert.match(first.payload.approvalId, /^approval_/)

  const second = await patchFinding(routes, { id: node.id, status: 'confirmed' })
  assert.equal(second.status, 409)
  assert.equal(second.payload.approvalId, first.payload.approvalId)
  assert.equal((await getJson(routes, `${APPROVALS}?taskId=${task.id}`)).payload.total, 1)
  assert.equal(getFindingOf(domain, node.id), undefined)

  dispose()
})

/**
 * Read the persisted business row directly from the fake domain (undefined when
 * the mutation never wrote one).
 * @param {object} domain - fake storage domain.
 * @param {string} id - finding id.
 * @returns {object|undefined} stored row.
 */
function getFindingOf(domain, id) {
  return domain.table('findings').get(id)
}
