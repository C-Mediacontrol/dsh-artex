import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createMemoryStore } from '../src/store.js'
import { buildEntity, buildNode, buildTask, newId } from '../src/model.js'
import { assetCoverageIndex, coverageGraph, taskCoverage } from '../src/coverage.js'
import { snapshotOf } from '../src/snapshot.js'
import { createTask } from '../src/taskops.js'
import { registerTools } from '../src/tools.js'
import { apply } from '../src/plugin.js'
import { codeAuditProfile } from '../src/profiles/code-audit.js'
import { docResearchProfile } from '../src/profiles/doc-research.js'
import { SCOPE_LIMIT, enumerateScope } from '../src/profiles/scope.js'

const ASSETS = '/dsh-explore/api/assets'
const COVERAGE = '/dsh-explore/api/coverage'
const COVERAGE_GRAPH = '/dsh-explore/api/coverage-graph'
const SAME_ORIGIN = Object.freeze({
  host: '127.0.0.1:5572',
  origin: 'http://127.0.0.1:5572',
  'sec-fetch-site': 'same-origin',
  'content-type': 'application/json',
})

function makeTask(overrides = {}) {
  const task = buildTask({
    sessionId: 's1',
    profile: 'code-audit',
    target: 'fixtures/demo',
    budget: { maxRounds: 2, maxIntents: 5, maxWallclockMs: 60000, workers: 1 },
  })
  return { ...task, ...overrides }
}

async function seedEntity(store, taskId, kind, key, attrs = {}) {
  const entity = buildEntity({ taskId, kind, key, attrs })
  await store.putEntity(entity)
  return entity
}

async function seedNode(store, taskId, kind, state, payload = {}) {
  const node = buildNode({ taskId, kind, state, payload })
  await store.putNode(node)
  return node
}

async function seedAnchor(store, taskId, from, to) {
  await store.putEdge({
    id: newId('edge'),
    taskId,
    from,
    to,
    relation: 'anchors',
    createdAt: new Date().toISOString(),
  })
}

/** Minimal table-backed domain look-alike for `openStore`. */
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

/** Fake Cordis context covering exactly what `apply` touches. */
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
      callback({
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
      })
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

/**
 * Register the kernel tools against a fresh in-memory store so tool-level
 * cases can execute the model-facing definition directly.
 * @returns {{store: object, definitions: object[]}} store and captured tools.
 */
function setupTools() {
  const store = createMemoryStore()
  const definitions = []
  registerTools({
    ctx: { tools: { register(definition) { definitions.push(definition) } } },
    settings: {},
    storePromise: Promise.resolve(store),
    profiles: { 'code-audit': codeAuditProfile, 'doc-research': docResearchProfile },
    engine: { start: async () => false, running: () => false },
  })
  return { store, definitions }
}

/**
 * Create a throwaway target tree for scope enumeration: two source files, one
 * Markdown document, and one entry in each ignored directory (VCS, deps and
 * build output must never become coverage units).
 * @returns {Promise<string>} absolute fixture root.
 */
async function makeTargetFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-explore-scope-'))
  await mkdir(path.join(root, 'src'), { recursive: true })
  await writeFile(path.join(root, 'src', 'app.js'), 'export const app = 1\n')
  await writeFile(path.join(root, 'src', 'util.js'), 'export const util = 1\n')
  await writeFile(path.join(root, 'README.md'), '# fixture\n')
  for (const [dir, file] of [
    ['.git', 'config'],
    ['node_modules/pkg', 'index.js'],
    ['dist', 'bundle.js'],
    ['build', 'out.js'],
  ]) {
    await mkdir(path.join(root, dir), { recursive: true })
    await writeFile(path.join(root, dir, file), 'ignored\n')
  }
  return root
}

/**
 * Execute one registered model-facing tool and parse its JSON text output.
 * @param {object[]} definitions - captured definitions.
 * @param {string} name - tool name.
 * @param {object} args - tool arguments.
 * @param {string} [agentId] - calling agent id.
 * @returns {Promise<object>} parsed tool output.
 */
async function callTool(definitions, name, args, agentId = 'worker-1') {
  const definition = definitions.find((candidate) => candidate.name === name)
  assert.ok(definition, `missing tool ${name}`)
  return JSON.parse(await definition.execute(args, { agent: { id: agentId, session: {} } }))
}

function insertTask(domain, overrides = {}) {
  const task = makeTask(overrides)
  domain.table('tasks').put(task.id, task)
  return task
}

function insertEntity(domain, taskId, kind, key, attrs = {}) {
  const entity = buildEntity({ taskId, kind, key, attrs })
  domain.table('entities').put(entity.id, entity)
  return entity
}

function insertNode(domain, taskId, kind, state, payload = {}) {
  const node = buildNode({ taskId, kind, state, payload })
  domain.table('nodes').put(node.id, node)
  return node
}

function insertAnchor(domain, taskId, from, to) {
  const edge = {
    id: newId('edge'),
    taskId,
    from,
    to,
    relation: 'anchors',
    createdAt: new Date().toISOString(),
  }
  domain.table('edges').put(edge.id, edge)
  return edge
}

/**
 * Invoke one registered route through either the Response API (`resource`) or
 * a real event-shaped request (`handler`).
 * @param {object[]} routes - routes captured during apply.
 * @param {string} path - exact route path.
 * @param {object} [options] - method, body and header overrides.
 * @returns {Promise<{status: number, payload: object|null, body: string, headers: object}>} response.
 */
async function call(routes, path, options = {}) {
  const routePath = path.split('?')[0]
  const route = routes.find((item) => item.path === routePath)
  assert.ok(route, `missing route ${routePath}`)
  const method = options.method ?? 'GET'
  const url = `http://127.0.0.1:5572${path}`

  if (typeof route.resource === 'function') {
    const response = await route.resource({ url, method })
    return { status: response.status, payload: await response.json(), body: '', headers: {} }
  }

  const request = new EventEmitter()
  request.method = method
  request.url = url
  request.headers = { ...SAME_ORIGIN, ...(options.headers ?? {}) }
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
  if (options.body !== undefined) {
    request.emit('data', Buffer.from(
      typeof options.body === 'string' ? options.body : JSON.stringify(options.body),
    ))
  }
  request.emit('end')
  await pending

  let payload = null
  try {
    payload = response.body === '' ? null : JSON.parse(response.body)
  } catch {
    payload = null
  }
  return { status: response.statusCode, payload, body: response.body, headers: response.headers }
}

// ── taskCoverage: ARTEX denominator/numerator semantics ─────────────────────

test('taskCoverage：分母=scope 命中实体，分子=fact 锚定', async () => {
  const store = await createMemoryStore()
  const task = { id: 't1', scope: [{ kind: 'file', key: 'a.js' }, { kind: 'file', key: 'b.js' }] }
  await seedEntity(store, 't1', 'file', 'a.js')
  await seedEntity(store, 't1', 'file', 'b.js')

  const cov = taskCoverage(store, task, { coverageUnit: 'file' })
  assert.equal(cov.scopeRows, 2)
  assert.equal(cov.denominator, 2)
  assert.equal(cov.tested, 0)
  assert.equal(cov.pct, 0)
  assert.equal(cov.implicit, 0)
  assert.equal(cov.unit, 'file')
  assert.deepEqual(cov.byKind.map((row) => row.kind), ['file'])
})

test('taskCoverage：只有 confirmed fact 计入分子，origin/open fact 与 finding 不算', async () => {
  const store = await createMemoryStore()
  const task = makeTask({ scope: [
    { kind: 'file', key: 'a.js' },
    { kind: 'file', key: 'b.js' },
    { kind: 'file', key: 'c.js' },
  ] })
  const a = await seedEntity(store, task.id, 'file', 'a.js')
  const b = await seedEntity(store, task.id, 'file', 'b.js')
  const c = await seedEntity(store, task.id, 'file', 'c.js')

  const fact = await seedNode(store, task.id, 'fact', 'confirmed')
  const origin = await seedNode(store, task.id, 'fact', 'origin')
  const openFact = await seedNode(store, task.id, 'fact', 'open')
  const finding = await seedNode(store, task.id, 'finding', 'confirmed')
  await seedAnchor(store, task.id, fact.id, a.id)
  await seedAnchor(store, task.id, origin.id, b.id)
  await seedAnchor(store, task.id, openFact.id, b.id)
  await seedAnchor(store, task.id, finding.id, c.id)

  const cov = taskCoverage(store, task, codeAuditProfile)
  assert.equal(cov.denominator, 3)
  assert.equal(cov.tested, 1)
  assert.equal(cov.pct, 0.333)

  const index = assetCoverageIndex(store, task)
  assert.deepEqual([...index.tested], [a.id])
  assert.equal(index.anchors.get(a.id), 1)
  assert.equal(index.anchors.get(b.id), 2)
  assert.equal(index.anchors.get(c.id), 1)
})

test('taskCoverage：legacy done fact 经读归一计为 confirmed，同一实体多锚点只计一次', async () => {
  const store = await createMemoryStore()
  const task = makeTask({ scope: [{ kind: 'file', key: 'a.js' }] })
  const a = await seedEntity(store, task.id, 'file', 'a.js')
  const legacy = await seedNode(store, task.id, 'fact', 'done')
  const confirmed = await seedNode(store, task.id, 'fact', 'confirmed')
  await seedAnchor(store, task.id, legacy.id, a.id)
  await seedAnchor(store, task.id, confirmed.id, a.id)

  const cov = taskCoverage(store, task, codeAuditProfile)
  assert.equal(cov.denominator, 1)
  assert.equal(cov.tested, 1)
  assert.equal(cov.pct, 1)
  assert.equal(assetCoverageIndex(store, task).anchors.get(a.id), 2)
})

test('taskCoverage：scopeRows=0 不 fallback 全量，denominator=0、pct=null', async () => {
  const store = await createMemoryStore()
  const task = makeTask({ scope: [] })
  const a = await seedEntity(store, task.id, 'file', 'a.js')
  await seedEntity(store, task.id, 'file', 'b.js')
  const fact = await seedNode(store, task.id, 'fact', 'confirmed')
  await seedAnchor(store, task.id, fact.id, a.id)

  const cov = taskCoverage(store, task, codeAuditProfile)
  assert.equal(cov.scopeRows, 0)
  assert.equal(cov.denominator, 0)
  assert.equal(cov.tested, 0)
  assert.equal(cov.pct, null)
  assert.equal(cov.implicit, 2)
  assert.deepEqual(cov.byKind, [])
})

test('taskCoverage：scope 行没有对应实体时不计入分母，pct 仍为 null', async () => {
  const store = await createMemoryStore()
  const task = makeTask({ scope: [{ kind: 'file', key: 'a.js' }, { kind: 'file', key: 'missing.js' }] })
  const a = await seedEntity(store, task.id, 'file', 'a.js')
  const fact = await seedNode(store, task.id, 'fact', 'confirmed')
  await seedAnchor(store, task.id, fact.id, a.id)

  const cov = taskCoverage(store, task, codeAuditProfile)
  assert.equal(cov.scopeRows, 2)
  assert.equal(cov.denominator, 1)
  assert.equal(cov.tested, 1)
  assert.equal(cov.pct, 1)

  const empty = taskCoverage(store, makeTask({ scope: [{ kind: 'file', key: 'missing.js' }] }), codeAuditProfile)
  assert.equal(empty.scopeRows, 1)
  assert.equal(empty.denominator, 0)
  assert.equal(empty.pct, null)
})

test('taskCoverage：scopeRows 按 kind+key 去重，与 scopeIndex 口径一致', async () => {
  const store = await createMemoryStore()
  // Legacy data can repeat an identity (an older writer skipped the dedupe).
  const task = makeTask({ scope: [
    { kind: 'file', key: 'a.js' },
    { kind: 'file', key: 'a.js' },
    { kind: 'file', key: 'a.js' },
    { kind: 'file', key: 'b.js' },
  ] })
  await seedEntity(store, task.id, 'file', 'a.js')
  await seedEntity(store, task.id, 'file', 'b.js')

  const cov = taskCoverage(store, task, codeAuditProfile)
  assert.equal(cov.scopeRows, 2)
  assert.equal(cov.denominator, 2)
  assert.equal(cov.byKind[0].total, 2)

  // The same kind under another spelling is a different identity; normalization
  // is the writer's job (applyScopeAction), not the coverage reader's.
  const spelledTask = makeTask({ scope: [
    { kind: 'file', key: 'a.js' },
    { kind: 'file', key: './a.js' },
  ] })
  await seedEntity(store, spelledTask.id, 'file', 'a.js')
  const spelled = taskCoverage(store, spelledTask, codeAuditProfile)
  assert.equal(spelled.scopeRows, 2)
  assert.equal(spelled.denominator, 1)
})

test('snapshotOf：coverage 与 taskCoverage 同源，并保留 UI 旧字段', async () => {
  const store = await createMemoryStore()
  const task = makeTask({ scope: [
    { kind: 'file', key: 'a.js' },
    { kind: 'file', key: 'b.js' },
  ] })
  const a = await seedEntity(store, task.id, 'file', 'a.js')
  await seedEntity(store, task.id, 'file', 'b.js')
  const fact = await seedNode(store, task.id, 'fact', 'confirmed')
  await seedAnchor(store, task.id, fact.id, a.id)

  const cov = taskCoverage(store, task, codeAuditProfile)
  const snap = snapshotOf(store, task, codeAuditProfile)
  assert.equal(snap.coverage.covered, cov.tested)
  assert.equal(snap.coverage.total, cov.denominator)
  assert.equal(snap.coverage.unit, 'file')
  assert.equal(snap.coverage.pct, 0.5)
  // `ratio` stays for the current panel; it is the same source value.
  assert.equal(snap.coverage.ratio, cov.pct)
  assert.equal(snap.coverage.scopeRows, 2)
  assert.deepEqual(snap.coverage.byKind, cov.byKind)
  // The panel reads covered/total/unit directly.
  assert.equal(`${snap.coverage.covered} / ${snap.coverage.total} ${snap.coverage.unit}`, '1 / 2 file')

  // Empty scope: both projections report N/A (pct null) instead of 0% or 100%.
  const emptyTask = makeTask({ scope: [] })
  await seedEntity(store, emptyTask.id, 'file', 'a.js')
  const emptyCov = taskCoverage(store, emptyTask, codeAuditProfile)
  const emptySnap = snapshotOf(store, emptyTask, codeAuditProfile)
  assert.equal(emptyCov.pct, null)
  assert.equal(emptySnap.coverage.pct, null)
  assert.equal(emptySnap.coverage.ratio, null)
  assert.equal(emptySnap.coverage.covered, 0)
  assert.equal(emptySnap.coverage.total, 0)
})

test('taskCoverage：byKind 按 profile order 排序并带 label/icon/总数/已测', async () => {
  const store = await createMemoryStore()
  const task = makeTask({ scope: [
    { kind: 'dir', key: 'src' },
    { kind: 'file', key: 'src/a.js' },
    { kind: 'file', key: 'src/b.js' },
    { kind: 'dependency', key: 'left-pad' },
  ] })
  const src = await seedEntity(store, task.id, 'dir', 'src')
  const a = await seedEntity(store, task.id, 'file', 'src/a.js')
  await seedEntity(store, task.id, 'file', 'src/b.js')
  const dep = await seedEntity(store, task.id, 'dependency', 'left-pad')
  const fact = await seedNode(store, task.id, 'fact', 'confirmed')
  await seedAnchor(store, task.id, fact.id, a.id)
  await seedAnchor(store, task.id, fact.id, src.id)
  await seedAnchor(store, task.id, fact.id, dep.id)

  const cov = taskCoverage(store, task, codeAuditProfile)
  assert.equal(cov.denominator, 4)
  assert.equal(cov.tested, 3)
  assert.equal(cov.pct, 0.75)
  assert.deepEqual(cov.byKind.map((row) => row.kind), ['dir', 'file', 'dependency'])
  assert.deepEqual(cov.byKind.map((row) => row.label), ['目录', '文件', '依赖'])
  const file = cov.byKind.find((row) => row.kind === 'file')
  assert.equal(file.total, 2)
  assert.equal(file.tested, 1)
  assert.equal(file.pct, 0.5)
  assert.equal(file.icon, 'file')
  assert.equal(file.order, 2)
})

test('taskCoverage：implicit 只计 scope 外的已发现实体', async () => {
  const store = await createMemoryStore()
  const task = makeTask({ scope: [{ kind: 'file', key: 'a.js' }] })
  await seedEntity(store, task.id, 'file', 'a.js')
  await seedEntity(store, task.id, 'file', 'b.js')
  await seedEntity(store, task.id, 'dir', 'src')

  const cov = taskCoverage(store, task, codeAuditProfile)
  assert.equal(cov.denominator, 1)
  assert.equal(cov.implicit, 2)
})

test('taskCoverage / coverageGraph：无任务时返回空口径而不抛错', async () => {
  const store = await createMemoryStore()
  const cov = taskCoverage(store, null, codeAuditProfile)
  assert.deepEqual(cov, {
    scopeRows: 0,
    implicit: 0,
    denominator: 0,
    tested: 0,
    pct: null,
    byKind: [],
    unit: 'file',
  })
  assert.deepEqual(coverageGraph(store, null, codeAuditProfile), { nodes: [], edges: [], groups: [] })
})

// ── profile.scopeFor + createTask 自动登记 scope/实体 ───────────────────────

test('profile.scopeFor：递归列文件、忽略 .git/node_modules/dist/build、相对 key 用 /、上限 2000', async () => {
  const root = await makeTargetFixture()
  try {
    assert.equal(SCOPE_LIMIT, 2000)
    const scope = await codeAuditProfile.scopeFor(root)
    assert.deepEqual(scope, [
      { kind: 'file', key: 'README.md' },
      { kind: 'file', key: 'src/app.js' },
      { kind: 'file', key: 'src/util.js' },
    ])
    assert.ok(scope.every((row) => !row.key.includes('\\')), 'keys must use /')
    // The cap is enforced while walking; a caller may tighten it.
    assert.equal((await enumerateScope(root, { kind: 'file', limit: 2 })).length, 2)
    // A single-file target is its own coverage unit.
    assert.deepEqual(await codeAuditProfile.scopeFor(path.join(root, 'README.md')), [
      { kind: 'file', key: 'README.md' },
    ])
    // doc-research keeps its own coverageUnit (`doc`) and only takes md/txt.
    assert.deepEqual(await docResearchProfile.scopeFor(root), [{ kind: 'doc', key: 'README.md' }])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('创建任务自动登记 scope 与实体：denominator=枚举文件数、未锚定时 tested=0/pct=0', async () => {
  const root = await makeTargetFixture()
  try {
    const store = createMemoryStore()
    const created = await createTask(store, {
      sessionId: 's-scope',
      // Relative target resolved against the session cwd, exactly like the
      // command/tool path does (`target` + `cwd`).
      cwd: path.dirname(root),
      target: path.basename(root),
      description: '自动登记覆盖单元',
      profileId: 'code-audit',
      profile: codeAuditProfile,
      goals: ['审计 src'],
      budget: { maxRounds: 1, maxIntents: 5, maxWallclockMs: 60000, workers: 1 },
    })
    const task = created.task
    assert.deepEqual(task.scope, [
      { kind: 'file', key: 'README.md' },
      { kind: 'file', key: 'src/app.js' },
      { kind: 'file', key: 'src/util.js' },
    ])
    // Every scope row resolves to an entity from the first snapshot, otherwise
    // the denominator would stay 0 until a worker happened to report it.
    assert.equal(store.listEntities(task.id).length, 3)
    const cov = taskCoverage(store, task, codeAuditProfile)
    assert.equal(cov.scopeRows, 3)
    assert.equal(cov.denominator, 3)
    assert.equal(cov.tested, 0)
    assert.equal(cov.pct, 0)
    assert.equal(cov.unit, 'file')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('scope 与 worker 实体 key 对齐：同 key 合并不重复建实体，confirmed fact 锚定后 tested>0', async () => {
  const root = await makeTargetFixture()
  try {
    const { store, definitions } = setupTools()
    const created = await createTask(store, {
      sessionId: 's-align',
      target: root,
      description: 'key 对齐',
      profileId: 'code-audit',
      profile: codeAuditProfile,
      budget: { maxRounds: 1, maxIntents: 5, maxWallclockMs: 60000, workers: 1 },
    })
    // The worker writes a relative file key (prompt spelling); profile
    // normalization folds `./src/app.js` onto the scope row `src/app.js`.
    const upserted = await callTool(definitions, 'explore_upsert_entity', {
      taskId: created.task.id,
      kind: 'file',
      key: './src/app.js',
    }, 'worker-1')
    assert.equal(upserted.entity.key, 'src/app.js')
    assert.equal(store.listEntities(created.task.id).length, 3)
    const app = store.findEntity(created.task.id, 'file', 'src/app.js')
    assert.equal(upserted.entity.id, app.id)

    // A confirmed fact anchored to that entity is the coverage numerator.
    const fact = await seedNode(store, created.task.id, 'fact', 'confirmed', { summary: '读了 src/app.js' })
    await seedAnchor(store, created.task.id, fact.id, app.id)
    const cov = taskCoverage(store, created.task, codeAuditProfile)
    assert.equal(cov.denominator, 3)
    assert.equal(cov.tested, 1)
    assert.equal(cov.pct, 0.333)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('doc-research 创建任务：按 coverageUnit 登记 doc scope，分母=文档数、单位=doc', async () => {
  const root = await makeTargetFixture()
  try {
    await mkdir(path.join(root, 'docs'), { recursive: true })
    await writeFile(path.join(root, 'docs', 'guide.md'), '# guide\n')
    await writeFile(path.join(root, 'notes.txt'), 'notes\n')
    const store = createMemoryStore()
    const created = await createTask(store, {
      sessionId: 's-doc',
      target: root,
      description: '文档调研',
      profileId: 'doc-research',
      profile: docResearchProfile,
      budget: { maxRounds: 1, maxIntents: 5, maxWallclockMs: 60000, workers: 1 },
    })
    assert.deepEqual(created.task.scope, [
      { kind: 'doc', key: 'README.md' },
      { kind: 'doc', key: 'docs/guide.md' },
      { kind: 'doc', key: 'notes.txt' },
    ])
    const cov = taskCoverage(store, created.task, docResearchProfile)
    assert.equal(cov.denominator, 3)
    assert.equal(cov.unit, 'doc')
    assert.equal(cov.tested, 0)
    assert.equal(cov.pct, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('scope 枚举失败不阻塞任务：目标不存在时 scope=[]、coverage 仍为 N/A', async () => {
  const store = createMemoryStore()
  const missing = path.join(os.tmpdir(), `dsh-explore-missing-${process.pid}-${Date.now()}`)
  const created = await createTask(store, {
    sessionId: 's-missing',
    target: missing,
    description: '目标不存在',
    profileId: 'code-audit',
    profile: codeAuditProfile,
    budget: { maxRounds: 1, maxIntents: 5, maxWallclockMs: 60000, workers: 1 },
  })
  assert.equal(typeof created.task.id, 'string')
  assert.deepEqual(created.task.scope, [])
  assert.equal(store.listNodes(created.task.id).filter((node) => node.state === 'origin').length, 1)
  const cov = taskCoverage(store, created.task, codeAuditProfile)
  assert.equal(cov.denominator, 0)
  assert.equal(cov.pct, null)
})

test('无 scope 的旧任务：denominator=0、pct=null（自动登记只作用于新建任务）', async () => {
  const store = createMemoryStore()
  const legacy = buildTask({
    sessionId: 's-legacy',
    profile: 'code-audit',
    target: 'fixtures/chain-demo',
    budget: { maxRounds: 1, maxIntents: 5, maxWallclockMs: 60000, workers: 1 },
  })
  await store.putTask(legacy)
  await seedEntity(store, legacy.id, 'file', 'a.js')
  const cov = taskCoverage(store, legacy, codeAuditProfile)
  assert.equal(cov.scopeRows, 0)
  assert.equal(cov.denominator, 0)
  assert.equal(cov.tested, 0)
  assert.equal(cov.pct, null)
})

// ── explore_coverage tool: must read taskCoverage scope semantics ────────────

test('explore_coverage：total=scope 命中、covered=confirmed fact 锚定、uncovered 只列 scope 内', async () => {
  const { store, definitions } = setupTools()
  // Declared out of order so the reported uncovered list proves its own sort.
  const task = makeTask({ scope: [
    { kind: 'file', key: 'c.js' },
    { kind: 'file', key: 'a.js' },
    { kind: 'file', key: 'b.js' },
  ] })
  await store.putTask(task)
  const a = await seedEntity(store, task.id, 'file', 'a.js')
  await seedEntity(store, task.id, 'file', 'b.js')
  await seedEntity(store, task.id, 'file', 'c.js')
  // Discovered but never declared: outside the scope, so it must not appear.
  const outside = await seedEntity(store, task.id, 'file', 'z-outside.js')
  const fact = await seedNode(store, task.id, 'fact', 'confirmed')
  await seedAnchor(store, task.id, fact.id, a.id)
  await seedAnchor(store, task.id, fact.id, outside.id)

  const out = await callTool(definitions, 'explore_coverage', { taskId: task.id })
  assert.equal(out.unit, 'file')
  assert.equal(out.total, 3)
  assert.equal(out.covered, 1)
  assert.equal(out.ratio, 0.333)
  assert.deepEqual(out.uncovered, ['b.js', 'c.js'])
  assert.equal(out.uncoveredTruncated, false)

  // The tool is a read of taskCoverage, not a parallel implementation.
  const cov = taskCoverage(store, task, codeAuditProfile)
  assert.equal(out.total, cov.denominator)
  assert.equal(out.covered, cov.tested)
  assert.equal(out.ratio, cov.pct)

  const truncated = await callTool(definitions, 'explore_coverage', { taskId: task.id, limit: 1 })
  assert.equal(truncated.total, 3)
  assert.deepEqual(truncated.uncovered, ['b.js'])
  assert.equal(truncated.uncoveredTruncated, true)
})

test('explore_coverage：无 scope 时 total=0、ratio=null，不回退全量', async () => {
  const { store, definitions } = setupTools()
  const task = makeTask({ scope: [] })
  await store.putTask(task)
  const a = await seedEntity(store, task.id, 'file', 'a.js')
  await seedEntity(store, task.id, 'file', 'b.js')
  const fact = await seedNode(store, task.id, 'fact', 'confirmed')
  await seedAnchor(store, task.id, fact.id, a.id)

  const out = await callTool(definitions, 'explore_coverage', { taskId: task.id })
  assert.equal(out.total, 0)
  assert.equal(out.covered, 0)
  assert.equal(out.ratio, null)
  assert.deepEqual(out.uncovered, [])
  assert.equal(out.uncoveredTruncated, false)
})

test('explore_coverage：跨 kind 只统计 scope 内实体；无任务时 coverage=null', async () => {
  const { store, definitions } = setupTools()

  const missing = await callTool(definitions, 'explore_coverage', { taskId: 'task_missing' })
  assert.equal(missing.task, null)
  assert.equal(missing.coverage, null)

  const task = makeTask({ scope: [{ kind: 'dir', key: 'src' }] })
  await store.putTask(task)
  const src = await seedEntity(store, task.id, 'dir', 'src')
  await seedEntity(store, task.id, 'file', 'src/a.js')
  await seedEntity(store, task.id, 'dependency', 'left-pad')
  const fact = await seedNode(store, task.id, 'fact', 'confirmed')
  await seedAnchor(store, task.id, fact.id, src.id)

  const out = await callTool(definitions, 'explore_coverage', { taskId: task.id })
  assert.equal(out.total, 1)
  assert.equal(out.covered, 1)
  assert.equal(out.ratio, 1)
  assert.deepEqual(out.uncovered, [])
  // The out-of-scope file and dependency are absent from every field.
  assert.ok(!JSON.stringify(out).includes('src/a.js'))
  assert.ok(!JSON.stringify(out).includes('left-pad'))
})

// ── coverageGraph: grouping, containment edges, folds ───────────────────────

test('coverageGraph：按 kind 分组，parentOf 生成 contains 边并标记 inScope/tested', async () => {
  const store = await createMemoryStore()
  const task = makeTask({ scope: [
    { kind: 'dir', key: 'src' },
    { kind: 'file', key: 'src/a.js' },
  ] })
  const root = await seedEntity(store, task.id, 'dir', '.')
  const src = await seedEntity(store, task.id, 'dir', 'src')
  const a = await seedEntity(store, task.id, 'file', 'src/a.js')
  const b = await seedEntity(store, task.id, 'file', 'src/b.js')
  const rootFile = await seedEntity(store, task.id, 'file', 'root.js')
  const fact = await seedNode(store, task.id, 'fact', 'confirmed')
  await seedAnchor(store, task.id, fact.id, a.id)
  await seedAnchor(store, task.id, fact.id, b.id)

  const graph = coverageGraph(store, task, codeAuditProfile)
  assert.deepEqual(graph.groups.map((group) => group.kind), ['dir', 'file'])
  const dirGroup = graph.groups.find((group) => group.kind === 'dir')
  assert.equal(dirGroup.count, 2)
  assert.equal(dirGroup.inScopeCount, 1)
  const fileGroup = graph.groups.find((group) => group.kind === 'file')
  assert.equal(fileGroup.count, 3)
  assert.equal(fileGroup.inScopeCount, 1)
  assert.equal(fileGroup.testedCount, 2)
  assert.equal(fileGroup.folded, 0)
  assert.equal(graph.nodes.length, 5)

  const byId = new Map(graph.nodes.map((node) => [node.id, node]))
  assert.equal(byId.get(src.id).inScope, true)
  assert.equal(byId.get(root.id).inScope, false)
  assert.equal(byId.get(a.id).tested, true)
  assert.equal(byId.get(b.id).inScope, false)
  assert.equal(byId.get(b.id).tested, true)
  assert.equal(byId.get(a.id).parentId, src.id)
  assert.equal(byId.get(rootFile.id).parentId, root.id)
  assert.equal(byId.get(root.id).parentId, null)

  const edges = graph.edges.map((edge) => `${byId.get(edge.from).key}>${byId.get(edge.to).key}`).sort()
  assert.deepEqual(edges, [
    '.>root.js',
    '.>src',
    'src>src/a.js',
    'src>src/b.js',
  ])
  assert.ok(graph.edges.every((edge) => edge.relation === 'contains'))
})

test('coverageGraph：同 kind 超过 20 个生成 fold 节点，边改指向 fold', async () => {
  const store = await createMemoryStore()
  const task = makeTask({ scope: [{ kind: 'dir', key: 'src' }] })
  const src = await seedEntity(store, task.id, 'dir', 'src')
  const files = []
  for (let index = 0; index < 25; index += 1) {
    files.push(await seedEntity(store, task.id, 'file', `src/f${String(index).padStart(2, '0')}.js`))
  }
  const fact = await seedNode(store, task.id, 'fact', 'confirmed')
  await seedAnchor(store, task.id, fact.id, files[24].id)
  await seedAnchor(store, task.id, fact.id, files[0].id)

  const graph = coverageGraph(store, task, codeAuditProfile)
  const fold = graph.nodes.find((node) => node.kind === 'fold')
  assert.ok(fold, 'missing fold node')
  assert.equal(fold.id, 'fold:file')
  // Fold contract: kind marker + original kind + memberCount + label.
  assert.equal(fold.kind, 'fold')
  assert.equal(fold.originalKind, 'file')
  assert.equal(fold.memberCount, 5)
  assert.equal(fold.label, '还有 5 个文件')
  assert.equal(fold.count, 5)
  assert.equal(fold.members.length, 5)
  assert.equal(fold.memberCount, fold.members.length)
  assert.equal(fold.inScope, false)
  assert.equal(fold.tested, true)
  assert.equal(fold.anchorCount, 1)

  const fileNodes = graph.nodes.filter((node) => node.kind === 'file')
  assert.equal(fileNodes.length, 20)
  assert.ok(!fileNodes.some((node) => node.id === files[24].id))
  assert.ok(!graph.nodes.some((node) => node.id === files[24].id))
  assert.ok(fold.members.includes(files[24].id))

  const fileGroup = graph.groups.find((group) => group.kind === 'file')
  assert.equal(fileGroup.count, 25)
  assert.equal(fileGroup.folded, 5)
  assert.equal(fileGroup.testedCount, 2)

  const toFold = graph.edges.filter((edge) => edge.to === 'fold:file')
  assert.equal(toFold.length, 1)
  assert.equal(toFold[0].from, src.id)
  assert.equal(graph.edges.length, 21)
  assert.ok(graph.edges.every((edge) => edge.from === src.id))

  // No parentId may point at a folded (invisible) entity.
  assert.ok(!graph.nodes.some((node) => fold.members.includes(node.parentId)))
})

test('coverageGraph：可见节点的父被折叠时 parentId 重写为 fold id，无悬空父引用', async () => {
  const store = await createMemoryStore()
  const task = makeTask()
  // 21 dirs: d00..d19 stay visible, d20 folds. Its child file stays visible
  // (only one file), so the child's parentId must be rewritten.
  const dirs = []
  for (let index = 0; index < 21; index += 1) {
    dirs.push(await seedEntity(store, task.id, 'dir', `d${String(index).padStart(2, '0')}`))
  }
  const child = await seedEntity(store, task.id, 'file', 'd20/a.js')

  const graph = coverageGraph(store, task, codeAuditProfile)
  const byId = new Map(graph.nodes.map((node) => [node.id, node]))
  const fold = byId.get('fold:dir')
  assert.ok(fold, 'missing dir fold node')
  assert.equal(fold.originalKind, 'dir')
  assert.equal(fold.memberCount, 1)
  assert.ok(fold.members.includes(dirs[20].id))

  // The visible child points at the fold node, never at the hidden dir.
  assert.equal(byId.get(child.id).parentId, 'fold:dir')
  // Every parentId resolves to a node in `nodes`.
  for (const node of graph.nodes) {
    if (node.parentId === null) continue
    assert.ok(byId.has(node.parentId), `${node.id} points at missing parent ${node.parentId}`)
    assert.ok(!fold.members.includes(node.parentId), `${node.id} still points at a folded entity`)
  }
  const contains = graph.edges.map((edge) => `${edge.from}>${edge.to}`)
  assert.deepEqual(contains, ['fold:dir>' + child.id])
})

test('coverageGraph：恰好 20 个同 kind 不折叠', async () => {
  const store = await createMemoryStore()
  const task = makeTask({ scope: [{ kind: 'dir', key: 'src' }] })
  await seedEntity(store, task.id, 'dir', 'src')
  for (let index = 0; index < 20; index += 1) {
    await seedEntity(store, task.id, 'file', `src/f${String(index).padStart(2, '0')}.js`)
  }

  const graph = coverageGraph(store, task, codeAuditProfile)
  assert.equal(graph.nodes.filter((node) => node.kind === 'fold').length, 0)
  assert.equal(graph.nodes.filter((node) => node.kind === 'file').length, 20)
  assert.equal(graph.edges.length, 20)
  assert.equal(graph.groups.find((group) => group.kind === 'file').folded, 0)
})

test('coverageGraph：profile 无 parentOf 时按 key 路径兜底（dir / doc 章节）', async () => {
  const store = await createMemoryStore()
  const task = makeTask({ scope: [] })
  await seedEntity(store, task.id, 'dir', 'src')
  await seedEntity(store, task.id, 'file', 'src/a.js')

  const bare = {
    coverageUnit: 'file',
    entityKinds: {
      dir: { label: '目录', order: 0 },
      file: { label: '文件', order: 1, parent: 'dir' },
    },
  }
  const graph = coverageGraph(store, task, bare)
  assert.equal(graph.edges.length, 1)
  assert.equal(graph.edges[0].relation, 'contains')

  const docStore = await createMemoryStore()
  const docTask = makeTask({ profile: 'doc-research', scope: [] })
  await seedEntity(docStore, docTask.id, 'doc', 'guide.md')
  await seedEntity(docStore, docTask.id, 'section', 'guide.md#1')
  await seedEntity(docStore, docTask.id, 'section', 'guide.md#1/2')
  const docGraph = coverageGraph(docStore, docTask, docResearchProfile)
  assert.equal(docGraph.edges.length, 2)
  const labels = docGraph.edges.map((edge) => {
    const byId = new Map(docGraph.nodes.map((node) => [node.id, node]))
    return `${byId.get(edge.from).key}>${byId.get(edge.to).key}`
  }).sort()
  assert.deepEqual(labels, ['guide.md#1>guide.md#1/2', 'guide.md>guide.md#1'])
})

test('profiles：entityKinds 带 label/icon/order，parentOf 返回容器描述', () => {
  for (const profile of [codeAuditProfile, docResearchProfile]) {
    for (const [kind, meta] of Object.entries(profile.entityKinds)) {
      assert.equal(typeof meta.label, 'string', `${profile.id}/${kind} label`)
      assert.equal(typeof meta.icon, 'string', `${profile.id}/${kind} icon`)
      assert.equal(typeof meta.order, 'number', `${profile.id}/${kind} order`)
    }
  }
  assert.deepEqual(codeAuditProfile.parentOf({ kind: 'file', key: 'src/a.js' }), { kind: 'dir', key: 'src' })
  assert.deepEqual(codeAuditProfile.parentOf({ kind: 'file', key: 'a.js' }), { kind: 'dir', key: '.' })
  assert.deepEqual(codeAuditProfile.parentOf({ kind: 'dir', key: 'src/lib' }), { kind: 'dir', key: 'src' })
  assert.equal(codeAuditProfile.parentOf({ kind: 'dir', key: '.' }), null)
  assert.deepEqual(
    codeAuditProfile.parentOf({ kind: 'symbol', key: 'src/a.js#run' }),
    { kind: 'file', key: 'src/a.js' },
  )
  assert.deepEqual(
    docResearchProfile.parentOf({ kind: 'section', key: 'guide.md#1/2' }),
    { kind: 'section', key: 'guide.md#1' },
  )
  assert.deepEqual(
    docResearchProfile.parentOf({ kind: 'section', key: 'guide.md#2' }),
    { kind: 'doc', key: 'guide.md' },
  )
  assert.deepEqual(
    docResearchProfile.parentOf({ kind: 'doc', key: 'guide.md', attrs: { corpus: 'docs' } }),
    { kind: 'corpus', key: 'docs' },
  )
})

// ── routes: GET/POST assets, GET coverage, GET coverage-graph ───────────────

test('GET /assets：200 列表带 anchors/inScope/updatedAt，kind/coverage 过滤与 400/404', async () => {
  const { domain, routes } = setup()
  const task = insertTask(domain, { scope: [
    { kind: 'dir', key: 'src' },
    { kind: 'file', key: 'a.js' },
    { kind: 'file', key: 'b.js' },
  ] })
  const a = insertEntity(domain, task.id, 'file', 'a.js')
  const b = insertEntity(domain, task.id, 'file', 'b.js')
  insertEntity(domain, task.id, 'file', 'c.js')
  insertEntity(domain, task.id, 'dir', 'src')
  const fact = insertNode(domain, task.id, 'fact', 'confirmed')
  insertAnchor(domain, task.id, fact.id, a.id)
  insertAnchor(domain, task.id, fact.id, a.id)

  const ok = await call(routes, `${ASSETS}?taskId=${task.id}`)
  assert.equal(ok.status, 200)
  assert.equal(ok.payload.total, 4)
  const byKey = new Map(ok.payload.assets.map((asset) => [asset.key, asset]))
  assert.equal(byKey.get('a.js').inScope, true)
  assert.equal(byKey.get('a.js').tested, true)
  assert.equal(byKey.get('a.js').coverage, 'covered')
  assert.equal(byKey.get('a.js').anchors, 2)
  assert.equal(byKey.get('b.js').coverage, 'uncovered')
  assert.equal(byKey.get('c.js').coverage, 'out-of-scope')
  assert.equal(byKey.get('src').coverage, 'uncovered')
  assert.equal(typeof byKey.get('a.js').updatedAt, 'string')
  assert.deepEqual(byKey.get('a.js').attrs, {})
  // Profile order: dir(1) before file(2).
  assert.equal(ok.payload.assets[0].kind, 'dir')

  const filesOnly = await call(routes, `${ASSETS}?taskId=${task.id}&kind=file`)
  assert.equal(filesOnly.status, 200)
  assert.equal(filesOnly.payload.total, 3)
  assert.ok(filesOnly.payload.assets.every((asset) => asset.kind === 'file'))

  const covered = await call(routes, `${ASSETS}?taskId=${task.id}&coverage=covered`)
  assert.equal(covered.payload.total, 1)
  assert.equal(covered.payload.assets[0].key, 'a.js')

  const uncovered = await call(routes, `${ASSETS}?taskId=${task.id}&coverage=uncovered`)
  assert.equal(uncovered.payload.total, 2)
  assert.deepEqual(uncovered.payload.assets.map((asset) => asset.key).sort(), ['b.js', 'src'])

  const outside = await call(routes, `${ASSETS}?taskId=${task.id}&coverage=out-of-scope`)
  assert.equal(outside.payload.total, 1)
  assert.equal(outside.payload.assets[0].key, 'c.js')

  assert.equal((await call(routes, ASSETS)).status, 400)
  assert.equal((await call(routes, `${ASSETS}?taskId=task_missing`)).status, 404)
  assert.equal((await call(routes, `${ASSETS}?taskId=${task.id}&kind=bogus`)).status, 400)
  assert.equal((await call(routes, `${ASSETS}?taskId=${task.id}&coverage=bogus`)).status, 400)
})

test('POST /assets：add 登记 scope 并建实体，remove 只移出 scope 保留实体', async () => {
  const { domain, routes } = setup()
  const task = insertTask(domain)

  const added = await call(routes, ASSETS, {
    method: 'POST',
    body: { taskId: task.id, action: 'add', kind: 'file', key: './src/x.js' },
  })
  assert.equal(added.status, 200)
  assert.equal(added.payload.ok, true)
  assert.equal(added.payload.action, 'add')
  assert.deepEqual(added.payload.scope, [{ kind: 'file', key: 'src/x.js' }])
  assert.ok(added.payload.entityId)
  const entity = domain.table('entities').get(added.payload.entityId)
  assert.equal(entity.key, 'src/x.js')

  // Adding the same range twice is idempotent.
  const again = await call(routes, ASSETS, {
    method: 'POST',
    body: { taskId: task.id, action: 'add', kind: 'file', key: 'src/x.js' },
  })
  assert.equal(again.status, 200)
  assert.equal(again.payload.scope.length, 1)
  assert.equal(again.payload.entityId, added.payload.entityId)

  const listed = await call(routes, `${ASSETS}?taskId=${task.id}`)
  assert.equal(listed.payload.assets[0].inScope, true)

  const removed = await call(routes, ASSETS, {
    method: 'POST',
    body: { taskId: task.id, action: 'remove', kind: 'file', key: 'src/x.js' },
  })
  assert.equal(removed.status, 200)
  assert.equal(removed.payload.action, 'remove')
  assert.deepEqual(removed.payload.scope, [])
  // Removing a range entry keeps the entity and its history.
  assert.ok(domain.table('entities').get(added.payload.entityId))
  const afterRemove = await call(routes, `${ASSETS}?taskId=${task.id}`)
  assert.equal(afterRemove.payload.assets[0].inScope, false)
  assert.equal(afterRemove.payload.assets[0].coverage, 'out-of-scope')

  assert.equal((await call(routes, ASSETS, {
    method: 'POST',
    body: { taskId: task.id, action: 'remove', kind: 'file', key: 'src/x.js' },
  })).status, 404)

  // `delete` is the Task 1 scope spelling of the same removal.
  assert.equal((await call(routes, ASSETS, {
    method: 'POST',
    body: { taskId: task.id, action: 'add', kind: 'file', key: 'src/x.js' },
  })).status, 200)
  const deleted = await call(routes, ASSETS, {
    method: 'POST',
    body: { taskId: task.id, action: 'delete', kind: 'file', key: 'src/x.js' },
  })
  assert.equal(deleted.status, 200)
  assert.equal(deleted.payload.action, 'delete')
  assert.deepEqual(deleted.payload.scope, [])
  assert.equal(deleted.payload.entityId, added.payload.entityId)
  assert.ok(domain.table('entities').get(added.payload.entityId))
  assert.equal((await call(routes, ASSETS, {
    method: 'POST',
    body: { taskId: task.id, action: 'delete', kind: 'file', key: 'src/x.js' },
  })).status, 404)

  // Invalid kind in the body is a 400, symmetric with the GET filter.
  assert.equal((await call(routes, ASSETS, {
    method: 'POST',
    body: { taskId: task.id, action: 'add', kind: 'bogus', key: 'x.js' },
  })).status, 400)
  assert.equal((await call(routes, ASSETS, {
    method: 'POST',
    body: { taskId: task.id, action: 'delete', kind: 'bogus', key: 'x.js' },
  })).status, 400)
  assert.equal((await call(routes, ASSETS, {
    method: 'POST',
    body: { taskId: task.id, action: 'add', key: 'x.js' },
  })).status, 400)
  assert.equal((await call(routes, ASSETS, {
    method: 'POST',
    body: { taskId: task.id, action: 'add', kind: 'file' },
  })).status, 400)
  assert.equal((await call(routes, ASSETS, {
    method: 'POST',
    body: { taskId: 'task_missing', action: 'add', kind: 'file', key: 'x.js' },
  })).status, 404)
  assert.equal((await call(routes, ASSETS, {
    method: 'POST',
    body: '{',
  })).status, 400)
  assert.equal((await call(routes, ASSETS, {
    method: 'POST',
    body: { taskId: task.id, action: 'add', kind: 'file', key: 'x.js' },
    headers: { 'sec-fetch-site': 'cross-site' },
  })).status, 403)
  assert.equal((await call(routes, ASSETS, {
    method: 'POST',
    body: { taskId: task.id, action: 'add', kind: 'file', key: 'x.js' },
    headers: { origin: 'http://evil.example' },
  })).status, 403)

  const notAllowed = await call(routes, ASSETS, { method: 'PUT' })
  assert.equal(notAllowed.status, 405)
  assert.equal(notAllowed.headers.allow, 'GET, HEAD, POST, DELETE')
})

test('DELETE /assets：按实体 id 移出 scope、保留实体，200/400/404/405', async () => {
  const { domain, routes } = setup()
  const task = insertTask(domain, { scope: [
    { kind: 'file', key: 'a.js' },
    { kind: 'file', key: 'b.js' },
  ] })
  const a = insertEntity(domain, task.id, 'file', 'a.js')
  const b = insertEntity(domain, task.id, 'file', 'b.js')
  const c = insertEntity(domain, task.id, 'file', 'c.js')

  const removed = await call(routes, `${ASSETS}?id=${a.id}`, { method: 'DELETE' })
  assert.equal(removed.status, 200)
  assert.equal(removed.payload.ok, true)
  assert.equal(removed.payload.action, 'delete')
  assert.equal(removed.payload.entityId, a.id)
  assert.deepEqual(removed.payload.scope, [{ kind: 'file', key: 'b.js' }])
  // Only the scope mapping is gone; the entity and its history stay.
  assert.ok(domain.table('entities').get(a.id))
  const listed = await call(routes, `${ASSETS}?taskId=${task.id}`)
  assert.equal(listed.payload.total, 3)
  const row = listed.payload.assets.find((asset) => asset.id === a.id)
  assert.equal(row.inScope, false)
  assert.equal(row.coverage, 'out-of-scope')

  // A second DELETE no longer matches a scope row.
  assert.equal((await call(routes, `${ASSETS}?id=${a.id}`, { method: 'DELETE' })).status, 404)
  // Missing id / unknown entity / other task / out-of-scope entity.
  assert.equal((await call(routes, ASSETS, { method: 'DELETE' })).status, 400)
  assert.equal((await call(routes, `${ASSETS}?id=asset_missing`, { method: 'DELETE' })).status, 404)
  const otherTask = insertTask(domain)
  assert.equal((await call(routes, `${ASSETS}?id=${b.id}&taskId=${otherTask.id}`, { method: 'DELETE' })).status, 404)
  assert.equal((await call(routes, `${ASSETS}?id=${c.id}`, { method: 'DELETE' })).status, 404)
  // Cross-site DELETE is still rejected by the origin gate (no JSON body needed).
  assert.equal((await call(routes, `${ASSETS}?id=${b.id}`, {
    method: 'DELETE',
    headers: { 'sec-fetch-site': 'cross-site' },
  })).status, 403)

  // Supplying the owning taskId is accepted, and the task is derived otherwise.
  const viaTask = await call(routes, `${ASSETS}?id=${b.id}&taskId=${task.id}`, { method: 'DELETE' })
  assert.equal(viaTask.status, 200)
  assert.deepEqual(viaTask.payload.scope, [])

  // DELETE has no JSON body, so a browser's non-JSON content-type still passes
  // the origin gate (only the cross-site/origin checks apply).
  await call(routes, ASSETS, {
    method: 'POST',
    body: { taskId: task.id, action: 'add', kind: 'file', key: 'b.js' },
  })
  const plainContentType = await call(routes, `${ASSETS}?id=${b.id}`, {
    method: 'DELETE',
    headers: { 'content-type': 'text/plain' },
  })
  assert.equal(plainContentType.status, 200)
  assert.deepEqual(plainContentType.payload.scope, [])

  const notAllowed = await call(routes, ASSETS, { method: 'PATCH' })
  assert.equal(notAllowed.status, 405)
  assert.equal(notAllowed.headers.allow, 'GET, HEAD, POST, DELETE')
})

test('GET /coverage 与 /coverage-graph：200 口径、400 缺参、404 未知任务', async () => {
  const { domain, routes } = setup()
  const task = insertTask(domain, { scope: [
    { kind: 'file', key: 'a.js' },
    { kind: 'file', key: 'b.js' },
  ] })
  const a = insertEntity(domain, task.id, 'file', 'a.js')
  insertEntity(domain, task.id, 'file', 'b.js')
  const fact = insertNode(domain, task.id, 'fact', 'confirmed')
  insertAnchor(domain, task.id, fact.id, a.id)

  const coverage = await call(routes, `${COVERAGE}?taskId=${task.id}`)
  assert.equal(coverage.status, 200)
  assert.deepEqual(coverage.payload, {
    scopeRows: 2,
    implicit: 0,
    denominator: 2,
    tested: 1,
    pct: 0.5,
    byKind: [{
      kind: 'file',
      label: '文件',
      icon: 'file',
      order: 2,
      total: 2,
      tested: 1,
      pct: 0.5,
    }],
    unit: 'file',
  })

  const graph = await call(routes, `${COVERAGE_GRAPH}?taskId=${task.id}`)
  assert.equal(graph.status, 200)
  assert.equal(graph.payload.nodes.length, 2)
  assert.deepEqual(graph.payload.edges, [])
  assert.deepEqual(graph.payload.groups, [{
    kind: 'file',
    label: '文件',
    icon: 'file',
    order: 2,
    count: 2,
    inScopeCount: 2,
    testedCount: 1,
    folded: 0,
  }])

  assert.equal((await call(routes, COVERAGE)).status, 400)
  assert.equal((await call(routes, COVERAGE_GRAPH)).status, 400)
  assert.equal((await call(routes, `${COVERAGE}?taskId=task_missing`)).status, 404)
  assert.equal((await call(routes, `${COVERAGE_GRAPH}?taskId=task_missing`)).status, 404)
})
