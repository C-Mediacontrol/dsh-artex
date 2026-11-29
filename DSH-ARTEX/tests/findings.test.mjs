/**
 * Task 3: dual-layer findings. The graph keeps a `finding` node; the business
 * row carries the nine-state handling status. These tests lock the module API,
 * the legacy read-time synthesis, the report tool's double write and the
 * HTTP routes.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { apply } from '../src/plugin.js'
import { buildNode, buildTask } from '../src/model.js'
import { createMemoryStore } from '../src/store.js'
import { createTask } from '../src/taskops.js'
import { registerTools } from '../src/tools.js'
import { STATUS } from '../src/status.js'
import {
  FINDING_SEVERITIES,
  FINDING_STATUSES,
  FindingError,
  getFinding,
  isFindingSeverity,
  isFindingStatus,
  listFindings,
  putFinding,
  requestApproval,
  setFindingStatus,
} from '../src/findings.js'

const FINDINGS = '/dsh-explore/api/findings'

const PROFILE = {
  id: 'code-audit',
  coverageUnit: 'file',
  normalizeKey: (_kind, value) => value,
  findingSeverity: ['critical', 'high', 'medium', 'low', 'info'],
  prompts: {},
}

// ── tool harness (mirrors tests/intent-tools.test.mjs) ─────────────────────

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

async function makeTask(store, goals = ['审计上传链路']) {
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

async function makeRunningIntent(store, taskId, summary) {
  const node = buildNode({ taskId, kind: 'intent', state: 'open', payload: { summary } })
  await store.putNode(node)
  assert.equal(await store.compareAndSetIntent(node.id, 'open', 'running'), true)
  return node.id
}

async function callTool(definitions, name, args, agentId = 'worker-1') {
  const definition = definitions.find((candidate) => candidate.name === name)
  assert.ok(definition, `missing tool ${name}`)
  const text = await definition.execute(args, { agent: { id: agentId, session: {} } })
  return JSON.parse(text)
}

// ── plugin/route harness (mirrors tests/task-routes.test.mjs) ──────────────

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
 * Invoke the findings route handler.
 * @param {object[]} routes - routes captured during apply.
 * @param {object} [options] - method, query string, headers and body.
 * @returns {Promise<{status: number, payload: object|null, headers: object}>} response.
 */
async function callFindings(routes, options = {}) {
  const { method = 'GET', query = '', headers = {}, body } = options
  const route = routes.find((item) => item.path === FINDINGS)
  assert.ok(route?.handler, `missing handler route ${FINDINGS}`)
  const request = new EventEmitter()
  request.method = method
  request.url = `${FINDINGS}${query}`
  request.headers = { host: '127.0.0.1:5572', ...headers }
  const response = createResponse()
  const pending = route.handler(request, response)
  if (method === 'PATCH' || method === 'POST') {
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

const SAME_ORIGIN = Object.freeze({
  host: '127.0.0.1:5572',
  origin: 'http://127.0.0.1:5572',
  'sec-fetch-site': 'same-origin',
  'content-type': 'application/json',
})

// ── module: business row, filters, status whitelist ───────────────────────

test('finding 业务行与状态：默认 pending、9 状态白名单、过滤', async () => {
  const store = createMemoryStore()
  // `medium` on purpose: the vocabulary/whitelist is what this case locks down,
  // and `high`/`critical` confirmations are gated by the approval request
  // (tests/approvals.test.mjs) rather than by the status table.
  const created = await putFinding(store, {
    id: 'f1',
    taskId: 't1',
    name: 'SQLi',
    vulnclass: 'sqli',
    severity: 'medium',
    summary: 's',
    evidence: 'e',
    assetIds: ['ent_1'],
  })
  assert.equal(created.status, 'pending')
  assert.equal(created.nodeId, null)
  assert.equal(created.report, '')
  assert.equal(created.assetIds.length, 1)
  assert.ok(Date.parse(created.updatedAt) >= Date.parse(created.createdAt))

  const raw = getFinding(store, 'f1')
  assert.equal(raw.status, 'pending')
  assert.equal(raw.name, 'SQLi')

  // Every one of the nine business statuses is accepted.
  assert.deepEqual([...FINDING_STATUSES].sort(), Object.keys(STATUS.finding).sort())
  assert.equal(FINDING_STATUSES.length, 9)
  for (const status of FINDING_STATUSES) {
    const next = await setFindingStatus(store, 'f1', status, 'user')
    assert.equal(next.status, status)
    assert.equal(next.statusChangedBy, 'user')
    assert.equal(getFinding(store, 'f1').status, status)
  }

  await setFindingStatus(store, 'f1', 'confirmed', 'user')
  assert.equal(listFindings(store, 't1', { status: 'confirmed' }).length, 1)
  assert.equal(listFindings(store, 't1', { status: 'pending' }).length, 0)
  assert.equal(listFindings(store, 't1', { severity: 'medium' }).length, 1)
  assert.equal(listFindings(store, 't1', { severity: 'low' }).length, 0)
  assert.equal(listFindings(store, 't2').length, 0)
  assert.deepEqual(listFindings(store, 't1').map((row) => row.id), ['f1'])
})

test('状态白名单与错误码：非法状态 / 未知 finding / 非法 severity 查询值', async () => {
  const store = createMemoryStore()
  await putFinding(store, { id: 'f1', taskId: 't1', severity: 'high' })

  await assert.rejects(
    () => setFindingStatus(store, 'f1', 'resolved', 'user'),
    (error) => error instanceof FindingError && error.code === 'invalid_status' && /invalid finding status/.test(error.message),
  )
  assert.equal(getFinding(store, 'f1').status, 'pending')

  await assert.rejects(
    () => setFindingStatus(store, 'missing', 'confirmed', 'user'),
    (error) => error instanceof FindingError && error.code === 'unknown_finding' && /unknown finding/.test(error.message),
  )
  await assert.rejects(
    () => putFinding(store, { id: 'f2', taskId: 't1', status: 'bogus' }),
    (error) => error instanceof FindingError && error.code === 'invalid_status',
  )
  await assert.rejects(
    () => putFinding(store, { taskId: 't1' }),
    (error) => error instanceof FindingError && error.code === 'invalid_finding' && /id is required/.test(error.message),
  )

  assert.equal(isFindingStatus('confirmed'), true)
  assert.equal(isFindingStatus('resolved'), false)
  assert.equal(isFindingStatus(null), false)
  // Profiles may declare `info`, so the filter vocabulary accepts it.
  assert.deepEqual([...FINDING_SEVERITIES].sort(), ['critical', 'high', 'info', 'low', 'medium'])
  assert.equal(isFindingSeverity('info'), true)
  assert.equal(isFindingSeverity('urgent'), false)
})

test('putFinding 更新不清空状态与 createdAt', async () => {
  const store = createMemoryStore()
  const first = await putFinding(store, {
    id: 'f1',
    taskId: 't1',
    name: '旧名',
    severity: 'high',
    assetIds: ['ent_1'],
  })
  await setFindingStatus(store, 'f1', 'fixed', 'user')
  const updated = await putFinding(store, { id: 'f1', taskId: 't1', name: '新名' })

  assert.equal(updated.name, '新名')
  // Omitting `status` keeps the current one; an update must not reset it.
  assert.equal(updated.status, 'fixed')
  assert.equal(updated.createdAt, first.createdAt)
  assert.deepEqual(updated.assetIds, ['ent_1'])
  assert.equal(getFinding(store, 'f1').name, '新名')
})

test('putFinding 合并收敛：undefined 不覆盖/不清空、taskId 不可改、只覆盖已定义键', async () => {
  const store = createMemoryStore()
  await putFinding(store, {
    id: 'f1',
    taskId: 't1',
    nodeId: 'node_1',
    name: '原名',
    vulnclass: 'sqli',
    severity: 'high',
    summary: '原摘要',
    evidence: 'src/a.js:1',
    assetIds: ['ent_1'],
    worker: 'worker-1',
  })

  // Explicit `undefined` means "not supplied": it neither clears a stored field
  // nor overwrites a default.
  const kept = await putFinding(store, {
    id: 'f1',
    taskId: 't1',
    name: undefined,
    vulnclass: undefined,
    severity: undefined,
    summary: undefined,
    evidence: undefined,
    assetIds: undefined,
    worker: undefined,
    nodeId: undefined,
    report: undefined,
    status: undefined,
  })
  assert.equal(kept.name, '原名')
  assert.equal(kept.vulnclass, 'sqli')
  assert.equal(kept.severity, 'high')
  assert.equal(kept.summary, '原摘要')
  assert.equal(kept.evidence, 'src/a.js:1')
  assert.deepEqual(kept.assetIds, ['ent_1'])
  assert.equal(kept.worker, 'worker-1')
  assert.equal(kept.nodeId, 'node_1')
  assert.equal(kept.report, '')

  // A fresh row still gets its defaults when the supplied value is undefined.
  const fresh = await putFinding(store, { id: 'f2', taskId: 't1', name: undefined, severity: undefined, assetIds: undefined })
  assert.equal(fresh.name, '')
  assert.equal(fresh.severity, 'info')
  assert.deepEqual(fresh.assetIds, [])
  assert.equal(fresh.nodeId, null)
  assert.equal(fresh.status, 'pending')

  // `taskId` is identity: a row may be claimed once, never moved to another task.
  await assert.rejects(
    () => putFinding(store, { id: 'f1', taskId: 't2', name: '换任务' }),
    (error) => error instanceof FindingError
      && error.code === 'invalid_finding'
      && /taskId cannot be changed/.test(error.message),
  )
  assert.equal(getFinding(store, 'f1').taskId, 't1')
  assert.equal(getFinding(store, 'f1').name, '原名')

  const unowned = await putFinding(store, { id: 'f3' })
  assert.equal(unowned.taskId, null)
  assert.equal((await putFinding(store, { id: 'f3', taskId: 't1' })).taskId, 't1')
  assert.equal((await putFinding(store, { id: 'f3', taskId: 't1', name: '补名' })).name, '补名')
})

test('setFindingStatus 的 beforeCommit 钩子：抛错则状态不变（Task 5 审批插入点）', async () => {
  const store = createMemoryStore()
  // `low` keeps the confirmation ungated so this case isolates the hook; the
  // gate itself is covered by tests/approvals.test.mjs.
  await putFinding(store, { id: 'f1', taskId: 't1', severity: 'low', name: '低危' })

  await assert.rejects(
    () => setFindingStatus(store, 'f1', 'confirmed', 'user', {
      beforeCommit() {
        const error = new Error('approval required')
        error.status = 409
        throw error
      },
    }),
    /approval required/,
  )
  assert.equal(getFinding(store, 'f1').status, 'pending')

  let seen = null
  const written = await setFindingStatus(store, 'f1', 'confirmed', 'user', {
    beforeCommit({ current, next }) {
      seen = { from: current.status, to: next.status }
    },
  })
  assert.deepEqual(seen, { from: 'pending', to: 'confirmed' })
  assert.equal(written.status, 'confirmed')
  assert.equal(getFinding(store, 'f1').status, 'confirmed')
})

// ── module: approval request writer (taskId derived, pending reuse) ───────

test('requestApproval：taskId 从 finding 派生（缺失为 null）、复用 pending、append 另开一条', async () => {
  const store = createMemoryStore()
  await putFinding(store, { id: 'f1', taskId: 't1', severity: 'high' })
  await putFinding(store, { id: 'f2', severity: 'critical' })

  const first = await requestApproval(store, { findingId: 'f1' })
  assert.equal(first.taskId, 't1')
  assert.equal(first.severity, 'high')
  assert.equal(first.status, 'pending')
  assert.equal(first.executionStatus, 'not_started')
  // The confirmation gate's lookup is serialized and reuses the open request.
  assert.equal((await requestApproval(store, { findingId: 'f1' })).id, first.id)
  assert.equal(store.listApprovalRows(null, 'f1').length, 1)

  // `append` is the explicit recorder (`createApproval`): a second row is real.
  const appended = await requestApproval(store, { findingId: 'f1' }, { append: true })
  assert.notEqual(appended.id, first.id)
  assert.equal(store.listApprovalRows(null, 'f1').length, 2)

  // A finding without a task files its request under `null`, never under a
  // caller-supplied task id: the finding is the only owner.
  const unowned = await requestApproval(store, { findingId: 'f2', taskId: 't9' })
  assert.equal(unowned.taskId, null)
  assert.equal(unowned.severity, 'critical')
  // A deleted/never-written finding still produces a truthful `null` task.
  const orphan = await requestApproval(store, { findingId: 'finding_missing', severity: 'high' })
  assert.equal(orphan.taskId, null)
  assert.equal(orphan.findingId, 'finding_missing')

  await assert.rejects(
    () => requestApproval(store, {}),
    (error) => error instanceof FindingError && error.code === 'invalid_finding',
  )
})


test('旧 finding 节点读时合成业务行：默认 pending、不写库、业务行优先', async () => {
  const store = createMemoryStore()
  // A pre-business-layer row: node only, and the old writer used state 'done'.
  const node = buildNode({
    taskId: 't1',
    kind: 'finding',
    state: 'done',
    payload: {
      title: '上传未鉴权',
      severity: 'high',
      evidence: 'src/api/uploads.js:20',
      entityIds: ['ent_1', 'ent_2'],
    },
  })
  await store.putNode(node)

  const synthesized = getFinding(store, node.id)
  assert.equal(synthesized.id, node.id)
  assert.equal(synthesized.nodeId, node.id)
  assert.equal(synthesized.taskId, 't1')
  assert.equal(synthesized.name, '上传未鉴权')
  assert.equal(synthesized.severity, 'high')
  assert.equal(synthesized.evidence, 'src/api/uploads.js:20')
  assert.deepEqual(synthesized.assetIds, ['ent_1', 'ent_2'])
  assert.equal(synthesized.status, 'pending')
  assert.equal(synthesized.report, '')
  assert.equal(synthesized.createdAt, node.createdAt)
  assert.equal(synthesized.synthesized, true)

  assert.deepEqual(listFindings(store, 't1').map((row) => row.id), [node.id])
  assert.equal(listFindings(store, 't1', { status: 'pending' }).length, 1)
  // Reading never persists the synthesized row.
  assert.equal(store.getFindingRow(node.id), undefined)

  // A fact node is not a finding and must not be synthesized.
  const fact = buildNode({ taskId: 't1', kind: 'fact', state: 'confirmed', payload: { summary: '观察' } })
  await store.putNode(fact)
  assert.equal(getFinding(store, fact.id), undefined)
  assert.equal(listFindings(store, 't1').length, 1)

  // A real business row wins over the node, and the node is not listed twice.
  await putFinding(store, {
    id: node.id,
    nodeId: node.id,
    taskId: 't1',
    name: '行内名称',
    severity: 'low',
    status: 'fixed',
  })
  const fromRow = getFinding(store, node.id)
  assert.equal(fromRow.name, '行内名称')
  assert.equal(fromRow.status, 'fixed')
  assert.equal(fromRow.synthesized, undefined)
  assert.equal(listFindings(store, 't1').length, 1)
  assert.equal(listFindings(store, 't1', { status: 'pending' }).length, 0)
})

test('旧节点改状态时落业务行（惰性迁移，不是批量写）', async () => {
  const store = createMemoryStore()
  const node = buildNode({ taskId: 't1', kind: 'finding', state: 'done', payload: { title: '旧 finding', severity: 'medium' } })
  await store.putNode(node)
  assert.equal(store.getFindingRow(node.id), undefined)

  const row = await setFindingStatus(store, node.id, 'triaged', 'user')
  assert.equal(row.status, 'triaged')
  assert.equal(row.nodeId, node.id)
  assert.equal(row.name, '旧 finding')
  assert.ok(store.getFindingRow(node.id))
  // Reads fold the legacy `done` spelling to `confirmed` (model.normalizeNode),
  // but the stored node is not rewritten: the memory store keeps the same
  // object, so the local reference still holds the original state.
  assert.equal(store.getNode(node.id).state, 'confirmed')
  assert.equal(node.state, 'done')
})

test('旧 fact/finding 的 done 读时折叠为 confirmed：不写回，failed 只归一到 intent', async () => {
  const store = createMemoryStore()
  const legacyFinding = buildNode({
    taskId: 't1', kind: 'finding', state: 'done', payload: { title: '旧 finding', severity: 'high' },
  })
  const legacyFact = buildNode({ taskId: 't1', kind: 'fact', state: 'done', payload: { summary: '旧事实' } })
  const canonical = buildNode({ taskId: 't1', kind: 'finding', state: 'confirmed', payload: { title: '正常' } })
  const legacyIntent = buildNode({ taskId: 't1', kind: 'intent', state: 'failed', payload: { summary: '旧意图' } })
  // `failed` never meant a finding state; folding it would invent a domain value.
  const failedFinding = buildNode({ taskId: 't1', kind: 'finding', state: 'failed', payload: { title: '不该归一' } })
  for (const node of [legacyFinding, legacyFact, canonical, legacyIntent, failedFinding]) await store.putNode(node)

  assert.equal(store.getNode(legacyFinding.id).state, 'confirmed')
  assert.equal(store.getNode(legacyFact.id).state, 'confirmed')
  // A canonical node is returned unchanged (same object, no copy).
  assert.equal(store.getNode(canonical.id), canonical)
  assert.equal(store.getNode(legacyIntent.id).state, 'blocked')
  assert.equal(store.getNode(failedFinding.id).state, 'failed')

  // listNodes goes through the same adapter.
  const listed = store.listNodes('t1')
  assert.equal(listed.find((node) => node.id === legacyFinding.id).state, 'confirmed')
  assert.equal(listed.find((node) => node.id === failedFinding.id).state, 'failed')

  // Read-time only: neither the stored records nor the business table change.
  assert.equal(legacyFinding.state, 'done')
  assert.equal(legacyFact.state, 'done')
  assert.equal(legacyIntent.state, 'failed')
  assert.equal(failedFinding.state, 'failed')
  assert.equal(store.getFindingRow(legacyFinding.id), undefined)
})

test('旧 finding（state done、无业务行）可作 explore_prove_goal 的证据', async () => {
  const { store, definitions } = setupTools()
  const task = await makeTask(store)
  const goal = store.listNodes(task.id).find((node) => node.kind === 'goal')
  assert.ok(goal)
  const legacy = buildNode({
    taskId: task.id,
    kind: 'finding',
    state: 'done',
    payload: { title: '上传未鉴权', severity: 'high', evidence: 'src/api/uploads.js:20' },
  })
  await store.putNode(legacy)
  assert.equal(store.getFindingRow(legacy.id), undefined)

  // A planner (not the commander) proves with the legacy finding id.
  const out = await callTool(
    definitions,
    'explore_prove_goal',
    { goalId: goal.id, evidenceId: legacy.id, evidence: '旧发现' },
    'planner-1',
  )
  assert.equal(out.proven, true)
  assert.deepEqual(out.provesEdge, { from: legacy.id, to: goal.id })
  assert.equal(store.getNode(goal.id).state, 'proven')
  assert.ok(store.listEdges(task.id).some((edge) => edge.relation === 'proves'
    && edge.from === legacy.id
    && edge.to === goal.id))

  // The proof did not rewrite the legacy node nor materialize a business row.
  assert.equal(legacy.state, 'done')
  assert.equal(store.getFindingRow(legacy.id), undefined)
  const synthesized = getFinding(store, legacy.id)
  assert.equal(synthesized.status, 'pending')
  assert.equal(synthesized.synthesized, true)
})

// ── tool: record_finding double write ─────────────────────────────────────

test('explore_record_finding 写 confirmed 节点 + pending 业务行（severity/evidence/assetIds/summary）', async () => {
  const { store, definitions } = setupTools()
  const task = await makeTask(store)
  const intentId = await makeRunningIntent(store, task.id, '检查上传接口')

  const out = await callTool(definitions, 'explore_record_finding', {
    taskId: task.id,
    intentId,
    title: '上传未鉴权',
    severity: 'critical',
    evidence: 'src/api/uploads.js:20',
    summary: '上传接口缺少会话校验',
    entities: JSON.stringify([{ kind: 'file', key: 'src/api/uploads.js' }]),
  })
  assert.equal(out.recorded, true)
  assert.equal(out.entities.length, 1)

  // Graph layer: a confirmed finding node that points at its business row.
  const node = store.getNode(out.findingId)
  assert.equal(node.kind, 'finding')
  assert.equal(node.state, 'confirmed')
  assert.equal(node.ownerIntentId, intentId)
  assert.equal(node.payload.severity, 'critical')
  assert.equal(node.payload.summary, '上传接口缺少会话校验')
  // A title without ASCII alphanumerics keeps itself as the class.
  assert.equal(node.payload.vulnclass, '上传未鉴权')
  assert.equal(node.payload.evidence, 'src/api/uploads.js:20')
  assert.equal(node.payload.findingId, out.findingId)
  assert.deepEqual(node.payload.entityIds, out.entities)
  assert.ok(store.listEdges(task.id).some((edge) => edge.relation === 'yields'
    && edge.from === intentId
    && edge.to === out.findingId))

  // Business layer: same id, default pending, fields off the report.
  const row = store.getFindingRow(out.findingId)
  assert.ok(row)
  assert.equal(row.id, out.findingId)
  assert.equal(row.nodeId, out.findingId)
  assert.equal(row.taskId, task.id)
  assert.equal(row.status, 'pending')
  assert.equal(row.name, '上传未鉴权')
  assert.equal(row.severity, 'critical')
  assert.equal(row.summary, '上传接口缺少会话校验')
  assert.equal(row.vulnclass, '上传未鉴权')
  assert.equal(row.evidence, 'src/api/uploads.js:20')
  assert.deepEqual(row.assetIds, out.entities)
  assert.equal(row.worker, 'worker-1')
  assert.equal(row.report, '')

  const listed = listFindings(store, task.id)
  assert.equal(listed.length, 1)
  assert.equal(listed[0].id, out.findingId)
  assert.equal(listed[0].synthesized, undefined)

  // Recording a finding does not settle the intent; the worker still finishes it.
  assert.equal(store.getNode(intentId).state, 'running')
  const finished = await callTool(definitions, 'explore_finish_work', { intentId, outcome: 'done' })
  assert.equal(finished.state, 'done')
  assert.equal(store.getNode(intentId).state, 'done')
})

test('explore_record_finding 的 summary 默认空、vulnclass 由 title 派生', async () => {
  const { store, definitions } = setupTools()
  const task = await makeTask(store)
  const intentId = await makeRunningIntent(store, task.id, '检查上传接口')

  // An ASCII title derives a slug.
  const slugged = await callTool(definitions, 'explore_record_finding', {
    taskId: task.id,
    intentId,
    title: 'SQL Injection in Uploads',
    severity: 'high',
    evidence: 'src/a.js:1',
  })
  const slugNode = store.getNode(slugged.findingId)
  assert.equal(slugNode.payload.summary, '')
  assert.equal(slugNode.payload.vulnclass, 'sql-injection-in-uploads')
  const slugRow = store.getFindingRow(slugged.findingId)
  assert.equal(slugRow.summary, '')
  assert.equal(slugRow.vulnclass, 'sql-injection-in-uploads')

  // A CJK title has no ASCII slug, so the class falls back to the title itself;
  // neither field is left as an empty placeholder.
  const cjk = await callTool(definitions, 'explore_record_finding', {
    taskId: task.id,
    intentId,
    title: '上传未鉴权',
    severity: 'critical',
    evidence: 'src/b.js:2',
    summary: '未校验会话',
  })
  const cjkNode = store.getNode(cjk.findingId)
  assert.equal(cjkNode.payload.summary, '未校验会话')
  assert.equal(cjkNode.payload.vulnclass, '上传未鉴权')
  assert.equal(store.getFindingRow(cjk.findingId).summary, '未校验会话')
  assert.equal(store.getFindingRow(cjk.findingId).vulnclass, '上传未鉴权')

  // The synthesized row (no business row) reads both fields from the payload.
  assert.equal(listFindings(store, task.id).length, 2)
})

test('explore_record_finding 业务行写失败：节点/边/锚点已在，可合成 pending', async () => {
  const { store, definitions } = setupTools()
  const task = await makeTask(store)
  const intentId = await makeRunningIntent(store, task.id, '检查上传接口')
  const original = store.putFindingRow
  store.putFindingRow = async () => {
    throw new Error('findings table unavailable')
  }

  await assert.rejects(
    () => callTool(definitions, 'explore_record_finding', {
      taskId: task.id,
      intentId,
      title: '上传未鉴权',
      severity: 'high',
      evidence: 'src/api/uploads.js:20',
      entities: JSON.stringify([{ kind: 'file', key: 'src/api/uploads.js' }]),
    }),
    /findings table unavailable/,
  )
  store.putFindingRow = original

  // Ownership landed before the row, so the failure leaves a valid legacy
  // finding rather than an unowned node.
  const findingNode = store.listNodes(task.id).find((node) => node.kind === 'finding')
  assert.ok(findingNode)
  assert.equal(findingNode.state, 'confirmed')
  assert.equal(findingNode.ownerIntentId, intentId)
  assert.ok(store.listEdges(task.id).some((edge) => edge.relation === 'yields'
    && edge.from === intentId
    && edge.to === findingNode.id))
  const entityIds = new Set(store.listEntities(task.id).map((entity) => entity.id))
  const anchored = store.listEdges(task.id).filter((edge) => edge.relation === 'anchors'
    && (edge.from === findingNode.id || edge.from === intentId)
    && entityIds.has(edge.to))
  assert.equal(anchored.length, 2)

  // The business row is absent, and the read path synthesizes a pending one.
  assert.equal(store.getFindingRow(findingNode.id), undefined)
  const synthesized = listFindings(store, task.id)
  assert.equal(synthesized.length, 1)
  assert.equal(synthesized[0].id, findingNode.id)
  assert.equal(synthesized[0].status, 'pending')
  assert.equal(synthesized[0].name, '上传未鉴权')
  assert.equal(synthesized[0].synthesized, true)
})

test('explore_record_finding 拒绝非 running intent，且不写业务行', async () => {
  const { store, definitions } = setupTools()
  const task = await makeTask(store)
  const node = buildNode({ taskId: task.id, kind: 'intent', state: 'open', payload: { summary: '未领取' } })
  await store.putNode(node)

  const rejected = await callTool(definitions, 'explore_record_finding', {
    taskId: task.id,
    intentId: node.id,
    title: '不该写入',
    severity: 'high',
    evidence: 'e',
  })
  assert.equal(rejected.recorded, false)
  assert.match(rejected.error, /not running/)
  assert.equal(listFindings(store, task.id).length, 0)
  assert.equal(store.listNodes(task.id).some((candidate) => candidate.kind === 'finding'), false)
})

// ── HTTP: GET list/detail, PATCH status ───────────────────────────────────

test('GET /findings：列表 200（query 过滤）、缺 taskId/非法过滤 400、未知 id 404', async () => {
  const { domain, routes, dispose } = setupPlugin()
  const task = insertTask(domain)
  const node = insertNode(domain, {
    taskId: task.id,
    kind: 'finding',
    state: 'confirmed',
    payload: { title: '旧 finding', severity: 'high', evidence: 'src/a.js:1', entityIds: ['ent_1'] },
  })

  const list = await callFindings(routes, { query: `?taskId=${task.id}` })
  assert.equal(list.status, 200)
  assert.equal(list.payload.findings.length, 1)
  assert.equal(list.payload.findings[0].id, node.id)
  assert.equal(list.payload.findings[0].status, 'pending')
  // `report` and the internal `synthesized` marker are detail-only.
  assert.equal(list.payload.findings[0].report, undefined)
  assert.equal(list.payload.findings[0].synthesized, undefined)

  const filtered = await callFindings(routes, { query: `?taskId=${task.id}&severity=high` })
  assert.equal(filtered.status, 200)
  assert.equal(filtered.payload.findings.length, 1)
  const empty = await callFindings(routes, { query: `?taskId=${task.id}&severity=low` })
  assert.equal(empty.status, 200)
  assert.equal(empty.payload.findings.length, 0)

  assert.equal((await callFindings(routes)).status, 400)
  assert.equal((await callFindings(routes, { query: `?taskId=${task.id}&status=resolved` })).status, 400)
  assert.equal((await callFindings(routes, { query: `?taskId=${task.id}&severity=urgent` })).status, 400)

  const detail = await callFindings(routes, { query: `?id=${node.id}` })
  assert.equal(detail.status, 200)
  assert.equal(detail.payload.finding.id, node.id)
  assert.equal(detail.payload.finding.report, '')
  assert.equal(detail.payload.finding.status, 'pending')
  // Detail keeps the read-time marker: this row was derived from the node.
  assert.equal(detail.payload.finding.synthesized, true)
  assert.equal((await callFindings(routes, { query: '?id=finding_missing' })).status, 404)

  dispose()
})

test('PATCH /findings：200 改状态；400 非法状态/缺 id/多余字段；404 未知 id；403/405 门禁', async () => {
  const { domain, routes, dispose } = setupPlugin()
  const task = insertTask(domain)
  const node = insertNode(domain, {
    taskId: task.id,
    kind: 'finding',
    state: 'confirmed',
    payload: { title: '旧 finding', severity: 'critical', evidence: 'src/a.js:1' },
  })

  const patched = await callFindings(routes, {
    method: 'PATCH',
    headers: SAME_ORIGIN,
    body: { id: node.id, status: 'fixed' },
  })
  assert.equal(patched.status, 200)
  assert.equal(patched.payload.ok, true)
  assert.equal(patched.payload.finding.status, 'fixed')
  assert.equal(patched.payload.finding.statusChangedBy, 'human')
  // The mutation lazily materialized the business row.
  const row = domain.table('findings').get(node.id)
  assert.ok(row)
  assert.equal(row.status, 'fixed')
  assert.equal(row.name, '旧 finding')

  const detail = await callFindings(routes, { query: `?id=${node.id}` })
  assert.equal(detail.payload.finding.status, 'fixed')
  // The row is now persisted, so the read-time marker is gone.
  assert.equal(detail.payload.finding.synthesized, undefined)

  // The materialized row is what the list filters on now.
  const fixed = await callFindings(routes, { query: `?taskId=${task.id}&status=fixed` })
  assert.equal(fixed.status, 200)
  assert.equal(fixed.payload.findings.length, 1)
  const pending = await callFindings(routes, { query: `?taskId=${task.id}&status=pending` })
  assert.equal(pending.payload.findings.length, 0)

  // Status vocabulary and body shape.
  const invalid = await callFindings(routes, {
    method: 'PATCH', headers: SAME_ORIGIN, body: { id: node.id, status: 'resolved' },
  })
  assert.equal(invalid.status, 400)
  assert.match(invalid.payload.error, /invalid finding status/)
  assert.equal(domain.table('findings').get(node.id).status, 'fixed')

  const noId = await callFindings(routes, { method: 'PATCH', headers: SAME_ORIGIN, body: { status: 'fixed' } })
  assert.equal(noId.status, 400)
  assert.match(noId.payload.error, /id is required/)
  const noStatus = await callFindings(routes, { method: 'PATCH', headers: SAME_ORIGIN, body: { id: node.id } })
  assert.equal(noStatus.status, 400)
  assert.match(noStatus.payload.error, /status is required/)

  // Only `status` is mutable in this task; other fields are refused, not ignored.
  const extra = await callFindings(routes, {
    method: 'PATCH', headers: SAME_ORIGIN, body: { id: node.id, status: 'fixed', severity: 'low' },
  })
  assert.equal(extra.status, 400)
  assert.match(extra.payload.error, /only id and status/)

  const missing = await callFindings(routes, {
    method: 'PATCH', headers: SAME_ORIGIN, body: { id: 'finding_missing', status: 'fixed' },
  })
  assert.equal(missing.status, 404)
  assert.match(missing.payload.error, /unknown finding/)

  // Same anti-CSRF gate as the Task 1 write routes.
  const crossSite = await callFindings(routes, {
    method: 'PATCH',
    headers: { ...SAME_ORIGIN, 'sec-fetch-site': 'cross-site' },
    body: { id: node.id, status: 'ignored' },
  })
  assert.equal(crossSite.status, 403)
  const foreignOrigin = await callFindings(routes, {
    method: 'PATCH',
    headers: { ...SAME_ORIGIN, origin: 'http://evil.example' },
    body: { id: node.id, status: 'ignored' },
  })
  assert.equal(foreignOrigin.status, 403)
  const textPlain = await callFindings(routes, {
    method: 'PATCH',
    headers: { ...SAME_ORIGIN, 'content-type': 'text/plain' },
    body: { id: node.id, status: 'ignored' },
  })
  assert.equal(textPlain.status, 403)
  assert.equal(domain.table('findings').get(node.id).status, 'fixed')

  const badJson = await callFindings(routes, { method: 'PATCH', headers: SAME_ORIGIN, body: '{' })
  assert.equal(badJson.status, 400)

  const wrongMethod = await callFindings(routes, { method: 'POST', headers: SAME_ORIGIN, body: { id: node.id } })
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.headers.allow, 'GET, HEAD, PATCH')

  dispose()
})
