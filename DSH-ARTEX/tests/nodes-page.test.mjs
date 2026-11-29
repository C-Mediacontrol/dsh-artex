/**
 * Task 8: broadcast-board node paging.
 *
 * Locks the read model `nodesPage(store, taskId, options)`:
 * `createdAt` ordering, kind/state/q filtering, bounded paging, the edges that
 * touch the page, far-end node summaries in `refs`, and anchor targets resolved
 * to asset labels — with a broken anchor lookup degrading to an empty list
 * instead of failing the page.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildEntity, buildNode } from '../src/model.js'
import { createMemoryStore } from '../src/store.js'
import { nodesPage } from '../src/nodes-page.js'

function node(overrides) {
  const base = buildNode({
    taskId: 't1',
    kind: overrides.kind ?? 'fact',
    state: overrides.state,
    payload: overrides.payload ?? {},
  })
  return { ...base, ...overrides }
}

async function seed() {
  const store = createMemoryStore()
  const goal = node({ kind: 'goal', state: 'open', payload: { text: '审计上传链路' }, createdAt: '2026-01-01T00:00:00.000Z' })
  const intent = node({ kind: 'intent', state: 'done', payload: { summary: '检查上传入口' }, createdAt: '2026-01-02T00:00:00.000Z' })
  const fact = node({ kind: 'fact', state: 'confirmed', payload: { summary: '发现未校验后缀' }, createdAt: '2026-01-03T00:00:00.000Z' })
  const finding = node({ kind: 'finding', state: 'confirmed', payload: { title: '任意文件上传', severity: 'high' }, createdAt: '2026-01-04T00:00:00.000Z' })
  const entity = buildEntity({ taskId: 't1', kind: 'file', key: 'src/upload.js' })
  const other = buildEntity({ taskId: 't1', kind: 'module', key: 'src/upload#save' })
  for (const row of [goal, intent, fact, finding]) await store.putNode(row)
  await store.putEntity(entity)
  await store.putEntity(other)
  await store.putEdge({ id: 'e1', taskId: 't1', from: goal.id, to: intent.id, relation: 'spawns', createdAt: '2026-01-05T00:00:00.000Z' })
  await store.putEdge({ id: 'e2', taskId: 't1', from: intent.id, to: fact.id, relation: 'yields', createdAt: '2026-01-05T00:00:01.000Z' })
  await store.putEdge({ id: 'e3', taskId: 't1', from: fact.id, to: finding.id, relation: 'derived_from', createdAt: '2026-01-05T00:00:02.000Z' })
  await store.putEdge({ id: 'e4', taskId: 't1', from: finding.id, to: entity.id, relation: 'anchors', createdAt: '2026-01-05T00:00:03.000Z' })
  await store.putEdge({ id: 'e5', taskId: 't1', from: fact.id, to: other.id, relation: 'anchors', createdAt: '2026-01-05T00:00:04.000Z' })
  return { store, goal, intent, fact, finding, entity, other }
}

test('分页返回触及边与邻接节点', async () => {
  const store = createMemoryStore()
  await store.putNode(node({ id: 'n1', kind: 'goal', state: 'open', payload: { text: 'g' }, createdAt: '2026-01-01', updatedAt: '2026-01-01' }))
  await store.putNode(node({ id: 'n2', kind: 'intent', state: 'open', payload: {}, createdAt: '2026-01-02', updatedAt: '2026-01-02' }))
  await store.putEdge({ id: 'e1', taskId: 't1', from: 'n1', to: 'n2', relation: 'spawns' })

  const page = nodesPage(store, 't1', { page: 1, size: 10 })
  assert.equal(page.total, 2)
  assert.equal(page.page, 1)
  assert.equal(page.size, 10)
  assert.equal(page.edges.length, 1)
  assert.equal(page.edges[0].direction, 'self')
  // Both endpoints of a touching edge resolve into refs so a row can label
  // the edge without a second request.
  assert.equal(page.refs.n1.kind, 'goal')
  assert.equal(page.refs.n2.kind, 'intent')
  assert.deepEqual(page.items.map((item) => item.id).sort(), ['n1', 'n2'])
})

test('默认按 createdAt 倒序；order=asc 翻转为正序', async () => {
  const { store, goal, intent, fact, finding } = await seed()
  const newest = nodesPage(store, 't1', { size: 2 })
  assert.deepEqual(newest.items.map((item) => item.id), [finding.id, fact.id])
  assert.equal(newest.total, 4)

  const oldest = nodesPage(store, 't1', { size: 2, order: 'asc' })
  assert.deepEqual(oldest.items.map((item) => item.id), [goal.id, intent.id])
})

test('第二页带回跨页边、refs 与 anchors 解析出的资产标签', async () => {
  const { store, goal, intent, fact, finding, entity } = await seed()
  // Page 1 (desc) is [finding, fact]; page 2 is [intent, goal].
  const page = nodesPage(store, 't1', { page: 2, size: 2 })
  assert.equal(page.total, 4)
  assert.equal(page.items.length, 2)
  // e2 (intent -> fact) crosses the page boundary, so its far end is a ref.
  const crossing = page.edges.find((edge) => edge.id === 'e2')
  assert.ok(crossing)
  assert.equal(crossing.direction, 'out')
  assert.equal(page.refs[fact.id].kind, 'fact')
  assert.equal(page.refs[fact.id].state, 'confirmed')
  assert.equal(page.refs[fact.id].label, '发现未校验后缀')
  // e1 (goal -> intent) is internal to this page; both endpoints are refs too.
  assert.equal(page.refs[goal.id].kind, 'goal')
  assert.equal(page.refs[intent.id].kind, 'intent')
  // No anchor edge touches this page, so assets stays empty.
  assert.deepEqual(page.assets, [])

  const first = nodesPage(store, 't1', { page: 1, size: 2 })
  assert.equal(first.assets.length, 2)
  assert.deepEqual(first.assets[0], {
    nodeId: finding.id,
    id: entity.id,
    kind: 'file',
    key: 'src/upload.js',
    label: 'src/upload.js',
  })
  assert.equal(first.assets[1].kind, 'module')
})

test('kind/state/q 过滤在分页之前生效，total 为过滤后数量', async () => {
  const { store } = await seed()
  const findingsOnly = nodesPage(store, 't1', { kind: 'finding' })
  assert.equal(findingsOnly.total, 1)
  assert.equal(findingsOnly.items[0].kind, 'finding')

  const confirmed = nodesPage(store, 't1', { state: 'confirmed' })
  assert.equal(confirmed.total, 2) // fact + finding
  assert.ok(confirmed.items.every((item) => item.state === 'confirmed'))

  const byText = nodesPage(store, 't1', { q: '上传入口' })
  assert.equal(byText.total, 1)
  assert.equal(byText.items[0].kind, 'intent')

  // A query that matches nothing is an empty page, not an error.
  const none = nodesPage(store, 't1', { q: '不存在的摘要' })
  assert.equal(none.total, 0)
  assert.deepEqual(none.items, [])
  assert.deepEqual(none.edges, [])
  assert.equal(Object.keys(none.refs).length, 0)
  assert.deepEqual(none.assets, [])
})

test('refs 是无原型对象，__proto__ 这类节点 id 不污染原型', async () => {
  const store = createMemoryStore()
  await store.putNode(node({ id: '__proto__', kind: 'goal', state: 'open', payload: { text: 'g' }, createdAt: '2026-01-01', updatedAt: '2026-01-01' }))
  await store.putNode(node({ id: 'n2', kind: 'intent', state: 'open', payload: {}, createdAt: '2026-01-02', updatedAt: '2026-01-02' }))
  await store.putEdge({ id: 'e1', taskId: 't1', from: '__proto__', to: 'n2', relation: 'spawns' })

  const page = nodesPage(store, 't1', { size: 10 })
  assert.equal(Object.getPrototypeOf(page.refs), null)
  assert.equal(Object.hasOwn(page.refs, '__proto__'), true)
  assert.equal(page.refs.__proto__.kind, 'goal')
  assert.equal(Object.hasOwn(page.refs, 'toString'), false)
})

test('page/size 越界收敛到合法范围，越页返回空 items', async () => {
  const { store } = await seed()
  const clamped = nodesPage(store, 't1', { page: 0, size: 1000 })
  assert.equal(clamped.page, 1)
  assert.equal(clamped.size, 100)
  assert.equal(clamped.items.length, 4)

  const tiny = nodesPage(store, 't1', { size: -5 })
  assert.equal(tiny.size, 1)

  const beyond = nodesPage(store, 't1', { page: 9, size: 2 })
  assert.equal(beyond.total, 4)
  assert.deepEqual(beyond.items, [])
})

test('origin 节点保留在播报页（它是任务起点）', async () => {
  const store = createMemoryStore()
  await store.putNode(node({ id: 'origin', kind: 'fact', state: 'origin', payload: { summary: '起点' }, createdAt: '2026-01-01' }))
  const page = nodesPage(store, 't1')
  assert.equal(page.total, 1)
  assert.equal(page.items[0].state, 'origin')
  assert.equal(page.items[0].label, '起点')
})

test('anchor 解析失败退化为空 assets，页面其它部分仍返回', async () => {
  const { store, finding } = await seed()
  // Sabotage only the entity lookup: edges/nodes must still be projected.
  const broken = {
    ...store,
    getEntity() {
      throw new Error('entity backend unavailable')
    },
  }
  const page = nodesPage(broken, 't1', { kind: 'finding' })
  assert.equal(page.total, 1)
  assert.equal(page.items[0].id, finding.id)
  assert.equal(page.edges.some((edge) => edge.relation === 'anchors'), true)
  assert.deepEqual(page.assets, [])
})
