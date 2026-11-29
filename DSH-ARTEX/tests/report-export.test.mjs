/**
 * Task 8: findings-only task report and the four-formats export.
 *
 * These tests drive the real HTTP resource routes mounted by `apply`, so they
 * cover the route contract as well as the renderers:
 * - the report feeds `## 发现` from confirmed finding nodes whose business status
 *   is not a retraction, so a fresh `pending` finding is reported, and sorts by
 *   severity; facts never appear anywhere in it;
 * - `includeAll` opens the report to every finding (including `false_positive`);
 * - `/api/nodes` paginates, validates and clamps its query;
 * - `/api/findings/export` answers `md-single`, `md-zip`, `csv` and `json`;
 * - an empty task still produces a readable empty state and a valid ZIP;
 * - missing/unknown task ids and unsupported formats map to 400/404.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../src/plugin.js'
import { buildEntity, buildNode, buildTask } from '../src/model.js'
import { createMemoryStore } from '../src/store.js'
import { createTask } from '../src/taskops.js'
import { registerTools } from '../src/tools.js'
import { codeAuditProfile } from '../src/profiles/code-audit.js'
import {
  CSV_COLUMNS,
  findingViews,
  renderTaskReport,
  reportFindingViews,
} from '../src/report.js'

const REPORT = '/dsh-explore/api/report'
const EXPORT = '/dsh-explore/api/findings/export'
const NODES = '/dsh-explore/api/nodes'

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

function setup() {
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
      description: '审计上传链路',
      budget: { maxRounds: 2, maxIntents: 5, maxWallclockMs: 60000, workers: 1 },
    }),
    ...overrides,
  }
  domain.table('tasks').put(task.id, task)
  return task
}

function insertNode(domain, overrides) {
  const node = buildNode({
    taskId: overrides.taskId,
    kind: overrides.kind,
    state: overrides.state ?? 'confirmed',
    payload: overrides.payload ?? {},
  })
  const row = {
    ...node,
    ...overrides,
    id: overrides.id ?? node.id,
    createdAt: overrides.createdAt ?? node.createdAt,
    updatedAt: overrides.updatedAt ?? overrides.createdAt ?? node.updatedAt,
  }
  domain.table('nodes').put(row.id, row)
  return row
}

function insertEntity(domain, taskId, kind, key) {
  const entity = buildEntity({ taskId, kind, key })
  domain.table('entities').put(entity.id, entity)
  return entity
}

function insertFindingRow(domain, node, overrides = {}) {
  const row = {
    id: node.id,
    taskId: node.taskId,
    nodeId: node.id,
    name: node.payload.title,
    vulnclass: node.payload.vulnclass ?? 'sqli',
    severity: node.payload.severity,
    summary: node.payload.summary ?? '',
    evidence: node.payload.evidence ?? '',
    report: '',
    assetIds: node.payload.entityIds ?? [],
    worker: null,
    reportStale: false,
    status: 'pending',
    statusChangedBy: null,
    createdAt: node.createdAt,
    updatedAt: node.createdAt,
    ...overrides,
  }
  domain.table('findings').put(row.id, row)
  return row
}

/**
 * Invoke one registered `resource` route.
 * @param {object[]} routes - routes captured during apply.
 * @param {string} pathAndQuery - path plus query string.
 * @returns {Promise<{status: number, headers: Headers, text: string, buffer: Buffer}>} response.
 */
async function get(routes, pathAndQuery) {
  const path = pathAndQuery.split('?')[0]
  const route = routes.find((item) => item.path === path)
  assert.ok(route?.resource, `missing resource route ${path}`)
  const response = await route.resource({ url: `http://127.0.0.1:5572${pathAndQuery}` })
  const buffer = Buffer.from(await response.arrayBuffer())
  return { status: response.status, headers: response.headers, text: buffer.toString('utf8'), buffer }
}

function readZip(buffer) {
  const eocd = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  assert.notEqual(eocd, -1, 'missing EOCD')
  const count = buffer.readUInt16LE(eocd + 10)
  const centralOffset = buffer.readUInt32LE(eocd + 16)
  const entries = []
  let cursor = centralOffset
  for (let index = 0; index < count; index += 1) {
    assert.equal(buffer.readUInt32LE(cursor), 0x02014b50)
    const size = buffer.readUInt32LE(cursor + 24)
    const nameLength = buffer.readUInt16LE(cursor + 28)
    const extraLength = buffer.readUInt16LE(cursor + 30)
    const commentLength = buffer.readUInt16LE(cursor + 32)
    const localOffset = buffer.readUInt32LE(cursor + 42)
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8')
    assert.equal(buffer.readUInt32LE(localOffset), 0x04034b50)
    const localNameLength = buffer.readUInt16LE(localOffset + 26)
    const localExtraLength = buffer.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    entries.push({ name, data: buffer.subarray(dataStart, dataStart + size).toString('utf8') })
    cursor += 46 + nameLength + extraLength + commentLength
  }
  return entries
}

function csvRows(text) {
  return text.replace(/^\ufeff/, '').split('\r\n').filter((line) => line !== '')
}

function seedAudit(domain) {
  const task = insertTask(domain, { description: '审计上传链路' })
  const file = insertEntity(domain, task.id, 'file', 'src/upload.js')
  const moduleEntity = insertEntity(domain, task.id, 'module', 'src/upload#save')
  insertNode(domain, {
    taskId: task.id,
    kind: 'fact',
    state: 'confirmed',
    payload: { summary: '普通观察：入口未做后缀校验' },
    createdAt: '2026-01-01T00:00:00.000Z',
  })
  const high = insertNode(domain, {
    taskId: task.id,
    kind: 'finding',
    state: 'confirmed',
    payload: {
      title: '上传接口缺少后缀校验',
      severity: 'high',
      vulnclass: 'upload',
      summary: '后端接受任意后缀',
      evidence: 'src/upload.js:20',
      entityIds: [file.id],
    },
    createdAt: '2026-01-02T00:00:00.000Z',
  })
  const critical = insertNode(domain, {
    taskId: task.id,
    kind: 'finding',
    state: 'confirmed',
    payload: {
      title: '路径穿越写入',
      severity: 'critical',
      vulnclass: 'path-traversal',
      summary: '文件名可带 ../',
      evidence: 'src/upload.js:41',
      entityIds: [moduleEntity.id],
    },
    createdAt: '2026-01-03T00:00:00.000Z',
  })
  const low = insertNode(domain, {
    taskId: task.id,
    kind: 'finding',
    state: 'dismissed',
    payload: {
      title: '历史遗留的低危提示',
      severity: 'low',
      vulnclass: 'legacy',
      summary: '未确认',
      evidence: 'src/upload.js:99',
    },
    createdAt: '2026-01-04T00:00:00.000Z',
  })
  insertFindingRow(domain, high, { status: 'pending', report: '详细报告：后缀白名单缺失。', nodeId: null })
  insertFindingRow(domain, critical, { status: 'confirmed', report: '详细报告：路径穿越 PoC。' })
  insertFindingRow(domain, low, { status: 'false_positive', report: '详细报告：历史遗留。' })
  return { task, file, moduleEntity, high, critical, low }
}

test('任务报告严格 findings-only、默认收 confirmed 节点（含 pending）、排除误报、按 severity 排序、标题用 description', async () => {
  const { domain, routes } = setup()
  const { task } = seedAudit(domain)

  const response = await get(routes, `${REPORT}?sessionId=s1&format=md`)
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /text\/markdown/)
  assert.match(response.text, /^# 审计报告 — 审计上传链路$/m)
  assert.match(response.text, /## 摘要/)
  assert.match(response.text, /## 发现/)
  // Findings-only: no fact count, no fact section, no fact text anywhere.
  assert.equal(response.text.includes('事实：'), false)
  assert.equal(response.text.includes('## 事实摘要'), false)
  assert.equal(response.text.includes('普通观察：入口未做后缀校验'), false)
  assert.equal(response.text.includes('### 1. [普通观察'), false)
  // Default selection: the high finding is `pending` but its node is confirmed,
  // so a fresh task's report is never empty; `false_positive` still stays out.
  assert.equal(response.text.includes('[high]'), true)
  assert.equal(response.text.includes('[low]'), false)
  assert.match(response.text, /- 发现：2/)
  // status / PoC / detailed report ride along; pending is shown as 待处理.
  assert.match(response.text, /- 状态：已确认（confirmed）/)
  assert.match(response.text, /- 状态：待处理（pending）/)
  assert.match(response.text, /\*\*PoC \/ 证据：\*\*/)
  assert.match(response.text, /src\/upload\.js:41/)
  assert.match(response.text, /详细报告：路径穿越 PoC。/)
  // asset counts by kind use the profile labels.
  assert.match(response.text, /- 资产：文件 1、模块 1/)

  const all = await get(routes, `${REPORT}?sessionId=s1&format=md&includeAll=1`)
  assert.equal(all.text.includes('[high]'), true)
  assert.equal(all.text.includes('[low]'), true)
  assert.match(all.text, /- 发现：3/)
  const criticalAt = all.text.indexOf('[critical]')
  const highAt = all.text.indexOf('[high]')
  const lowAt = all.text.indexOf('[low]')
  assert.ok(criticalAt > 0)
  assert.ok(highAt > criticalAt, 'critical must sort before high')
  assert.ok(lowAt > highAt, 'high must sort before low')

  // `taskId` is accepted as well as `sessionId`.
  const byTask = await get(routes, `${REPORT}?taskId=${task.id}&format=md`)
  assert.equal(byTask.status, 200)
})

test('worker 经工具上报的 finding 默认 pending，仍进入默认报告（产品回归链路）', async () => {
  const store = createMemoryStore()
  const created = await createTask(store, {
    sessionId: 's-worker',
    target: 'fixtures/chain-demo',
    description: 'worker 报告链路',
    profileId: 'code-audit',
    goals: ['审计上传'],
    hints: [],
    budget: { maxRounds: 2, maxIntents: 5, maxWallclockMs: 60000, workers: 1 },
  })
  const task = created.task
  const intent = buildNode({ taskId: task.id, kind: 'intent', state: 'open', payload: { summary: '查上传' } })
  await store.putNode(intent)
  assert.equal(await store.compareAndSetIntent(intent.id, 'open', 'running'), true)

  const definitions = []
  registerTools({
    ctx: { tools: { register(definition) { definitions.push(definition) } } },
    settings: {},
    storePromise: Promise.resolve(store),
    profiles: { 'code-audit': codeAuditProfile },
    engine: { start: async () => false, running: () => false },
  })
  const record = definitions.find((definition) => definition.name === 'explore_record_finding')
  const recorded = JSON.parse(await record.execute({
    taskId: task.id,
    intentId: intent.id,
    title: '上传接口缺少鉴权',
    severity: 'high',
    evidence: 'src/api/uploads.js:20',
  }, { agent: { id: 'worker-1', session: {} } }))
  assert.equal(recorded.recorded, true)

  // The worker path writes a confirmed node plus a `pending` business row.
  const views = findingViews(store, task.id)
  assert.equal(views.length, 1)
  assert.equal(views[0].status, 'pending')
  assert.equal(views[0].nodeState, 'confirmed')
  assert.equal(reportFindingViews(views).length, 1)

  const report = renderTaskReport({
    profile: codeAuditProfile,
    task: store.getTask(task.id),
    snapshot: {
      nodes: store.listNodes(task.id),
      entities: store.listEntities(task.id),
      findingViews: views,
    },
  })
  assert.match(report, /上传接口缺少鉴权/)
  assert.match(report, /- 状态：待处理（pending）/)
  assert.equal(report.includes('_本次未确认发现。_'), false)
})

test('业务状态过滤：pending 默认进入报告，false_positive 默认不进，includeAll 全量', async () => {
  const { domain, routes } = setup()
  const { high, low } = seedAudit(domain)

  const md = await get(routes, `${REPORT}?sessionId=s1&format=md`)
  assert.equal(md.text.includes(high.payload.title), true)
  assert.equal(md.text.includes(low.payload.title), false)
  const allMd = await get(routes, `${REPORT}?sessionId=s1&format=md&includeAll=1`)
  assert.equal(allMd.text.includes(high.payload.title), true)
  assert.equal(allMd.text.includes(low.payload.title), true)

  const csv = await get(routes, `${REPORT}?sessionId=s1&format=csv`)
  assert.equal(csv.text.includes(high.payload.title), true)
  assert.equal(csv.text.includes(low.payload.title), false)
  const allCsv = await get(routes, `${REPORT}?sessionId=s1&format=csv&includeAll=1`)
  assert.equal(allCsv.text.includes(low.payload.title), true)
  assert.equal(csvRows(csv.text).length, 3) // header + critical + pending high

  const json = await get(routes, `${REPORT}?sessionId=s1&format=json`)
  const defaultIds = JSON.parse(json.text).findings.map((finding) => finding.id)
  assert.equal(defaultIds.includes(high.id), true)
  assert.equal(defaultIds.includes(low.id), false)
  const allJson = await get(routes, `${REPORT}?sessionId=s1&format=json&includeAll=1`)
  assert.equal(JSON.parse(allJson.text).findings.length, 3)
})

test('报告标题在 description 为空时回退 target', async () => {
  const { domain, routes } = setup()
  insertTask(domain, { sessionId: 's2', description: '' })
  const response = await get(routes, `${REPORT}?sessionId=s2&format=md`)
  assert.match(response.text, /^# 审计报告 — fixtures\/chain-demo$/m)
})

test('report?format=csv/json 与 Markdown 同口径：confirmed 节点 + 非撤回状态，includeAll 全量', async () => {
  const { domain, routes } = setup()
  const { critical } = seedAudit(domain)

  const csv = await get(routes, `${REPORT}?sessionId=s1&format=csv`)
  assert.equal(csv.status, 200)
  assert.match(csv.headers.get('content-type'), /text\/csv/)
  assert.ok(csv.text.startsWith('\ufeff'), 'CSV must start with a UTF-8 BOM')
  const rows = csvRows(csv.text)
  assert.equal(rows.length, 3) // header + critical(confirmed) + high(pending)
  assert.equal(rows[0], CSV_COLUMNS.map((column) => `"${column}"`).join(','))
  assert.equal(rows[1].includes('[critical]'), false)
  assert.ok(rows[1].startsWith(`"${critical.id}"`))
  assert.equal(rows[2].includes('"pending"'), true)

  const allCsv = await get(routes, `${REPORT}?sessionId=s1&format=csv&includeAll=1`)
  assert.equal(csvRows(allCsv.text).length, 4)

  const json = await get(routes, `${REPORT}?sessionId=s1&format=json`)
  assert.equal(json.status, 200)
  const payload = JSON.parse(json.text)
  assert.equal(payload.task.id, seedTaskId(domain))
  assert.equal(payload.findings.length, 2)
  assert.equal(payload.findings[0].severity, 'critical')
  assert.equal(payload.findings[0].report, '详细报告：路径穿越 PoC。')
  assert.equal(payload.findings[1].status, 'pending')
  assert.equal(payload.findings.some((finding) => finding.severity === 'low'), false)

  const allJson = await get(routes, `${REPORT}?sessionId=s1&format=json&includeAll=1`)
  assert.equal(JSON.parse(allJson.text).findings.length, 3)

  assert.equal((await get(routes, `${REPORT}?sessionId=s1&format=xml`)).status, 400)
  assert.equal((await get(routes, `${REPORT}?sessionId=missing&format=md`)).status, 404)
})

test('默认报告收“图节点 confirmed 且业务状态非 false_positive/ignored/duplicate”的 finding', async () => {
  const { domain, routes } = setup()
  const task = insertTask(domain)
  const statuses = [
    'confirmed',
    'fixed',
    'triaged',
    'pending',
    'in_progress',
    'false_positive',
    'ignored',
    'duplicate',
    'risk_accepted',
  ]
  statuses.forEach((status, index) => {
    const node = insertNode(domain, {
      taskId: task.id,
      kind: 'finding',
      state: 'confirmed',
      payload: { title: `状态 ${status}`, severity: 'medium' },
      createdAt: `2026-03-0${index + 1}T00:00:00.000Z`,
    })
    insertFindingRow(domain, node, { status })
  })
  // A business row that still says `confirmed` cannot resurrect a dismissed
  // graph node: the observation was retracted, so it stays out by default.
  const dismissed = insertNode(domain, {
    taskId: task.id,
    kind: 'finding',
    state: 'dismissed',
    payload: { title: '已撤回的结论', severity: 'high' },
    createdAt: '2026-03-10T00:00:00.000Z',
  })
  insertFindingRow(domain, dismissed, { status: 'confirmed' })

  const json = JSON.parse((await get(routes, `${REPORT}?taskId=${task.id}&format=json`)).text)
  assert.deepEqual(json.findings.map((finding) => finding.status).sort(), [
    'confirmed',
    'fixed',
    'in_progress',
    'pending',
    'risk_accepted',
    'triaged',
  ], 'every status except false_positive/ignored/duplicate is reportable')
  assert.equal(json.findings.some((finding) => finding.title === '已撤回的结论'), false)

  const all = JSON.parse((await get(routes, `${REPORT}?taskId=${task.id}&format=json&includeAll=1`)).text)
  assert.equal(all.findings.length, 10)
  assert.equal(all.findings.some((finding) => finding.title === '已撤回的结论'), true)
})

function seedTaskId(domain) {
  return [...domain.table('tasks').entries()][0][1].id
}

test('findingViews 按 row.nodeId 关联图节点（允许 id != nodeId）', async () => {
  const { domain, routes } = setup()
  const task = insertTask(domain)
  const asset = insertEntity(domain, task.id, 'file', 'src/link.js')
  const node = insertNode(domain, {
    taskId: task.id,
    kind: 'finding',
    state: 'confirmed',
    payload: {
      title: '节点标题',
      severity: 'medium',
      summary: '节点摘要',
      evidence: 'src/link.js:7',
      entityIds: [asset.id],
    },
    createdAt: '2026-02-01T00:00:00.000Z',
  })
  // The business row id differs from the graph node id on purpose; only
  // `nodeId` links them.
  const row = insertFindingRow(domain, node, {
    id: 'finding_business_link',
    nodeId: node.id,
    name: '业务标题',
    status: 'confirmed',
    assetIds: [],
  })

  const response = await get(routes, `${REPORT}?taskId=${task.id}&format=json`)
  assert.equal(response.status, 200)
  const findings = JSON.parse(response.text).findings
  // The persisted row claims the node, so the read-time synthesized placeholder
  // is deduped instead of showing the same finding twice (once as `pending`).
  assert.equal(findings.length, 1)
  const view = findings[0]
  assert.equal(view.id, row.id)
  assert.equal(view.nodeId, node.id)
  assert.equal(view.nodeState, 'confirmed')
  assert.equal(view.title, '业务标题')
  assert.equal(view.severity, 'medium')
  assert.equal(view.assets[0].key, 'src/link.js')
})

test('CSV 公式注入：= + - @ 开头的单元格加单引号前缀', async () => {
  const { domain, routes } = setup()
  const task = insertTask(domain)
  const node = insertNode(domain, {
    taskId: task.id,
    kind: 'finding',
    state: 'confirmed',
    payload: { title: '=1+1', severity: 'medium' },
    createdAt: '2026-02-02T00:00:00.000Z',
  })
  insertFindingRow(domain, node, {
    status: 'confirmed',
    name: '=1+1',
    summary: '@SUM(A1:A2)',
    evidence: '-2+3',
    vulnclass: '+cmd',
  })

  const response = await get(routes, `${EXPORT}?taskId=${task.id}&format=csv`)
  assert.equal(response.status, 200)
  assert.equal(response.text.includes('"=1+1"'), false)
  assert.equal(response.text.includes(`"'=1+1"`), true)
  assert.equal(response.text.includes(`"'@SUM(A1:A2)"`), true)
  assert.equal(response.text.includes(`"'-2+3"`), true)
  assert.equal(response.text.includes(`"'+cmd"`), true)
})

test('CSV 公式注入：TAB/CR 前缀同样中和', async () => {
  const { domain, routes } = setup()
  const task = insertTask(domain)
  const node = insertNode(domain, {
    taskId: task.id,
    kind: 'finding',
    state: 'confirmed',
    payload: { title: '\t=1+1', severity: 'medium' },
    createdAt: '2026-02-02T00:00:00.000Z',
  })
  insertFindingRow(domain, node, {
    status: 'confirmed',
    name: '\t=1+1',
    summary: '\r@SUM(A1:A2)',
  })

  const response = await get(routes, `${EXPORT}?taskId=${task.id}&format=csv`)
  assert.equal(response.status, 200)
  // Some importers strip leading whitespace before evaluating the cell, so the
  // TAB/CR form is a formula trigger too and must be neutralized.
  assert.equal(response.text.includes(`"'\t=1+1"`), true)
  assert.equal(response.text.includes(`"'\r@SUM(A1:A2)"`), true)
})

test('旧 finding 节点已 confirmed 且无业务行：默认报告视为已确认', async () => {
  const { domain, routes } = setup()
  const task = insertTask(domain)
  // A finding written before the business table existed: node only, old `done`
  // spelling. `listFindings` synthesizes a `pending` placeholder, but the node
  // itself is the evidence that it was confirmed.
  insertNode(domain, {
    taskId: task.id,
    kind: 'finding',
    state: 'done',
    payload: { title: '旧结论：上传未鉴权', severity: 'high', evidence: 'src/api/uploads.js:20' },
    createdAt: '2026-02-04T00:00:00.000Z',
  })

  const markdown = await get(routes, `${REPORT}?taskId=${task.id}&format=md`)
  assert.equal(markdown.status, 200)
  assert.match(markdown.text, /旧结论：上传未鉴权/)
  assert.equal(markdown.text.includes('_本次未确认发现。_'), false)

  const json = JSON.parse((await get(routes, `${REPORT}?taskId=${task.id}&format=json`)).text)
  assert.deepEqual(json.findings.map((finding) => finding.title), ['旧结论：上传未鉴权'])
  assert.equal(json.findings[0].status, 'confirmed')
  assert.equal(json.findings[0].nodeState, 'confirmed')

  // A persisted `pending` row is a fresh worker finding: it is reported by
  // default now (an empty first report was the product bug).
  const pendingNode = insertNode(domain, {
    taskId: task.id,
    kind: 'finding',
    state: 'confirmed',
    payload: { title: '待确认结论', severity: 'low' },
    createdAt: '2026-02-05T00:00:00.000Z',
  })
  insertFindingRow(domain, pendingNode, { status: 'pending', name: '待确认结论' })
  const after = JSON.parse((await get(routes, `${REPORT}?taskId=${task.id}&format=json`)).text)
  assert.deepEqual(after.findings.map((finding) => finding.title), ['旧结论：上传未鉴权', '待确认结论'])
})

test('Markdown 围栏：证据/报告中单独一行的 ~~~ 不提前闭合，标题换行转义', async () => {
  const { domain, routes } = setup()
  const task = insertTask(domain)
  const evidence = '第一行\n~~~\n```\n最后一行'
  const reportBody = '报告正文\n~~~\n结束'
  const node = insertNode(domain, {
    taskId: task.id,
    kind: 'finding',
    state: 'confirmed',
    payload: { title: '标题第一行\n第二行', severity: 'medium' },
    createdAt: '2026-02-03T00:00:00.000Z',
  })
  insertFindingRow(domain, node, {
    status: 'confirmed',
    name: '标题第一行\n第二行',
    evidence,
    report: reportBody,
  })

  const response = await get(routes, `${REPORT}?taskId=${task.id}&format=md`)
  assert.equal(response.status, 200)
  // The newline in the title cannot split the heading into a new block.
  assert.match(response.text, /^### 1\. \[medium\] 标题第一行 第二行$/m)
  // Evidence is verbatim, wrapped by a fence longer than its own `~~~` line.
  assert.equal(response.text.includes(evidence), true)
  assert.equal(response.text.includes('\n~~~~\n第一行'), true)
  assert.equal(response.text.includes('最后一行\n~~~~\n'), true)
  // The detailed report body is fenced longer than its own `~~~` line too.
  assert.equal(response.text.includes('~~~~markdown\n报告正文\n~~~\n结束\n~~~~'), true)
})

test('/api/nodes 路由：缺参 400、未知任务 404、sessionId 回退、非法分页 400、size 收敛、order 透传', async () => {
  const { domain, routes } = setup()
  const task = insertTask(domain)
  const older = insertNode(domain, {
    taskId: task.id,
    kind: 'fact',
    state: 'confirmed',
    payload: { summary: '旧节点' },
    createdAt: '2026-01-01T00:00:00.000Z',
  })
  const newer = insertNode(domain, {
    taskId: task.id,
    kind: 'fact',
    state: 'confirmed',
    payload: { summary: '新节点' },
    createdAt: '2026-01-02T00:00:00.000Z',
  })

  assert.equal((await get(routes, NODES)).status, 400)
  assert.equal((await get(routes, `${NODES}?taskId=task_missing`)).status, 404)

  const bySession = await get(routes, `${NODES}?sessionId=s1`)
  assert.equal(bySession.status, 200)
  const page = JSON.parse(bySession.text)
  assert.equal(page.total, 2)
  assert.deepEqual(page.items.map((item) => item.id), [newer.id, older.id])

  assert.equal((await get(routes, `${NODES}?sessionId=s1&page=abc`)).status, 400)
  const clamped = JSON.parse((await get(routes, `${NODES}?sessionId=s1&size=9999`)).text)
  assert.equal(clamped.size, 100)
  assert.equal(clamped.page, 1)
  const tiny = JSON.parse((await get(routes, `${NODES}?sessionId=s1&size=-3`)).text)
  assert.equal(tiny.size, 1)

  const asc = JSON.parse((await get(routes, `${NODES}?sessionId=s1&order=asc`)).text)
  assert.deepEqual(asc.items.map((item) => item.id), [older.id, newer.id])
})

test('findings/export md-single：摘要表 + 明细（状态/任务/证据/report）', async () => {
  const { domain, routes } = setup()
  const { task } = seedAudit(domain)

  const response = await get(routes, `${EXPORT}?taskId=${task.id}&format=md-single`)
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /text\/markdown/)
  assert.match(response.headers.get('content-disposition'), /\.md/)
  assert.match(response.text, /^# 发现导出 — 审计上传链路$/m)
  assert.match(response.text, /## 摘要/)
  assert.match(response.text, /\| # \| 严重度 \| 状态 \| 标题 \| 资产 \|/)
  assert.match(response.text, /## 明细/)
  // every finding exports, including the unconfirmed low one.
  assert.equal(response.text.includes('[low]'), true)
  assert.match(response.text, /- 状态：待处理（pending）/)
  assert.match(response.text, /- 任务：/)
  assert.match(response.text, /\*\*PoC \/ 证据：\*\*/)
  assert.match(response.text, /\*\*详细报告：\*\*/)
  assert.match(response.text, /详细报告：后缀白名单缺失。/)
})

test('findings/export csv：UTF-8 BOM + 10 列', async () => {
  const { domain, routes } = setup()
  const { task } = seedAudit(domain)
  const response = await get(routes, `${EXPORT}?taskId=${task.id}&format=csv`)
  assert.equal(response.status, 200)
  assert.ok(response.text.startsWith('\ufeff'))
  const rows = csvRows(response.text)
  assert.equal(rows.length, 4) // header + 3 findings
  assert.equal(rows[0].split(',').length, 10)
  assert.equal(rows[0], CSV_COLUMNS.map((column) => `"${column}"`).join(','))
  assert.ok(rows[1].startsWith('"') && rows[1].includes('"critical"'))
})

test('findings/export json：finding 列表且保留 report', async () => {
  const { domain, routes } = setup()
  const { task, high, critical, low } = seedAudit(domain)
  const response = await get(routes, `${EXPORT}?taskId=${task.id}&format=json`)
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /application\/json/)
  const payload = JSON.parse(response.text)
  assert.equal(Array.isArray(payload), true)
  assert.deepEqual(payload.map((finding) => finding.id), [critical.id, high.id, low.id])
  assert.equal(payload[0].report, '详细报告：路径穿越 PoC。')
  assert.equal(payload[0].nodeState, 'confirmed')
  assert.equal(payload[2].nodeState, 'dismissed')
  assert.equal('synthesized' in payload[0], false)
})

test('findings/export md-zip：每 finding 一个 md + manifest.json', async () => {
  const { domain, routes } = setup()
  const { task, critical, high, low } = seedAudit(domain)
  const response = await get(routes, `${EXPORT}?taskId=${task.id}&format=md-zip`)
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /application\/zip/)
  assert.equal(response.buffer.subarray(0, 4).toString('binary'), 'PK\u0003\u0004')

  const entries = readZip(response.buffer)
  assert.equal(entries.length, 4) // manifest + 3 findings
  const names = entries.map((entry) => entry.name)
  assert.equal(names[0], 'manifest.json')
  assert.ok(names.some((name) => name.startsWith('critical_')))
  assert.ok(names.some((name) => name.startsWith('high_')))
  assert.ok(names.some((name) => name.startsWith('low_')))

  const manifest = JSON.parse(entries[0].data)
  assert.equal(manifest.count, 3)
  assert.equal(manifest.task.id, task.id)
  assert.deepEqual(manifest.findings.map((finding) => finding.id), [critical.id, high.id, low.id])
  assert.ok(manifest.findings.every((finding) => names.includes(finding.file)))

  const criticalFile = entries.find((entry) => entry.name.startsWith('critical_'))
  assert.match(criticalFile.data, /^# \[critical\] 路径穿越写入/m)
  assert.match(criticalFile.data, /详细报告：路径穿越 PoC。/)
})

test('空任务：报告空态、CSV 仅表头、JSON []、ZIP 仅 manifest', async () => {
  const { domain, routes } = setup()
  const empty = insertTask(domain, { sessionId: 's-empty', description: '空任务' })

  const report = await get(routes, `${REPORT}?sessionId=s-empty&format=md`)
  assert.match(report.text, /_本次未确认发现。_/)

  const md = await get(routes, `${EXPORT}?taskId=${empty.id}&format=md-single`)
  assert.match(md.text, /_本次未记录发现。_/)

  const csv = await get(routes, `${EXPORT}?taskId=${empty.id}&format=csv`)
  assert.equal(csvRows(csv.text).length, 1)
  assert.equal(csvRows(csv.text)[0].split(',').length, 10)

  const json = await get(routes, `${EXPORT}?taskId=${empty.id}&format=json`)
  assert.deepEqual(JSON.parse(json.text), [])

  const zip = await get(routes, `${EXPORT}?taskId=${empty.id}&format=md-zip`)
  const entries = readZip(zip.buffer)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].name, 'manifest.json')
  assert.equal(JSON.parse(entries[0].data).count, 0)
})

test('findings/export 的 400/404：缺 taskId、未知任务、未知格式', async () => {
  const { domain, routes } = setup()
  const task = insertTask(domain)
  assert.equal((await get(routes, `${EXPORT}?format=md-single`)).status, 400)
  assert.equal((await get(routes, `${EXPORT}?taskId=task_missing&format=md-single`)).status, 404)
  assert.equal((await get(routes, `${EXPORT}?taskId=${task.id}&format=tar`)).status, 400)
})
