import test from 'node:test'
import assert from 'node:assert/strict'
import { createMemoryStore, openStore } from '../src/store.js'
import { normalizeIntentState } from '../src/model.js'

function intentRow(overrides = {}) {
  const now = new Date().toISOString()
  return {
    id: 'i1',
    taskId: 't1',
    kind: 'intent',
    state: 'open',
    payload: {},
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

/**
 * Table-backed domain look-alike so the persistent `createStore` CAS is
 * exercised, not only the memory store. Tables keep their rows reachable so a
 * test can prove that read normalization never rewrites storage.
 * @param {object} [options] - `asyncPut` publishes rows after a tick, exposing
 *   any read-check-write interleaving between concurrent CAS calls.
 * @returns {object} fake domain.
 */
function createFakeDomain({ asyncPut = false } = {}) {
  const tables = new Map()
  const table = (name) => {
    if (!tables.has(name)) tables.set(name, new Map())
    const rows = tables.get(name)
    return {
      put(key, value) {
        if (!asyncPut) {
          rows.set(key, value)
          return value
        }
        // Publish asynchronously so two readers can observe the old row.
        return new Promise((resolve) => {
          setTimeout(() => {
            rows.set(key, value)
            resolve(value)
          }, 1)
        })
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

async function openPersistentStore(options) {
  const domain = createFakeDomain(options)
  const store = await openStore({ storageDomain: { open: async () => domain } })
  return { store, domain, raw: (table, key) => domain.table(table).get(key) }
}

test('CAS 只有第一个写者成功', async () => {
  const store = await createMemoryStore()
  const intent = {
    id: 'i1',
    taskId: 't1',
    kind: 'intent',
    state: 'open',
    payload: {},
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  await store.putNode(intent)
  assert.equal(await store.compareAndSetIntent('i1', 'open', 'running', { payload: { owner: 'w1' } }), true)
  assert.equal(await store.compareAndSetIntent('i1', 'open', 'running', { payload: { owner: 'w2' } }), false)
  assert.equal(store.getNode('i1').payload.owner, 'w1')
})

test('持久 store 的 CAS 同样只有一个写者成功', async () => {
  const { store } = await openPersistentStore()
  await store.putNode(intentRow())

  assert.equal(
    await store.compareAndSetIntent('i1', 'open', 'running', { payload: { owner: 'w1' } }),
    true,
  )
  assert.equal(
    await store.compareAndSetIntent('i1', 'open', 'running', { payload: { owner: 'w2' } }),
    false,
  )
  const settled = store.getNode('i1')
  assert.equal(settled.state, 'running')
  assert.equal(settled.payload.owner, 'w1')
})

test('并发 CAS：恰好一个调用者返回 true', async () => {
  for (const store of [await createMemoryStore(), (await openPersistentStore()).store]) {
    await store.putNode(intentRow({ id: 'race' }))
    const results = await Promise.all([
      store.compareAndSetIntent('race', 'open', 'running', { payload: { owner: 'a' } }),
      store.compareAndSetIntent('race', 'open', 'running', { payload: { owner: 'b' } }),
    ])
    assert.equal(results.filter(Boolean).length, 1)
    assert.equal(store.getNode('race').payload.owner, results[0] ? 'a' : 'b')
  }
})

test('持久 CAS 串行化：异步发布 put 时并发仍只有一个 true', async () => {
  // Without the store-level queue, every caller reads `open` before the first
  // asynchronous put lands, so all of them would report success.
  const { store } = await openPersistentStore({ asyncPut: true })
  await store.putNode(intentRow({ id: 'slow_race' }))

  const results = await Promise.all(
    Array.from({ length: 5 }, (_, index) => store.compareAndSetIntent(
      'slow_race',
      'open',
      'running',
      { payload: { owner: `w${index}` } },
    )),
  )
  assert.equal(results.filter(Boolean).length, 1)
  const winner = results.findIndex(Boolean)
  assert.equal(store.getNode('slow_race').payload.owner, `w${winner}`)
  assert.equal(store.getNode('slow_race').state, 'running')
})

test('CAS patch 拒绝 id/kind/taskId 身份字段，且不落盘', async () => {
  const stores = [await createMemoryStore(), (await openPersistentStore()).store]
  for (const store of stores) {
    await store.putNode(intentRow({ id: 'guard', taskId: 't1', kind: 'intent' }))
    for (const patch of [{ id: 'hijacked' }, { kind: 'goal' }, { taskId: 't2' }]) {
      assert.equal(await store.compareAndSetIntent('guard', 'open', 'running', patch), false)
    }
    const row = store.getNode('guard')
    assert.equal(row.id, 'guard')
    assert.equal(row.kind, 'intent')
    assert.equal(row.taskId, 't1')
    assert.equal(row.state, 'open')

    // A non-identity patch still advances the claim.
    assert.equal(await store.compareAndSetIntent('guard', 'open', 'running', {
      payload: { claimedBy: 'engine' },
    }), true)
    assert.equal(store.getNode('guard').state, 'running')
  }
})

test('CAS 只接受 intent，且不覆盖状态之外的身份条件', async () => {
  const store = await createMemoryStore()
  await store.putNode(intentRow({ id: 'live', payload: { summary: '保留' } }))
  await store.putNode({ ...intentRow({ id: 'fact1' }), kind: 'fact' })

  // Unknown id / non-intent / wrong expected state all lose.
  assert.equal(await store.compareAndSetIntent('missing', 'open', 'running'), false)
  assert.equal(await store.compareAndSetIntent('fact1', 'open', 'running'), false)
  assert.equal(await store.compareAndSetIntent('live', 'done', 'running'), false)
  // Non-canonical spellings are rejected, so no caller can recreate `queued`/`failed`.
  assert.equal(await store.compareAndSetIntent('live', 'queued', 'running'), false)
  assert.equal(await store.compareAndSetIntent('live', 'open', 'failed'), false)
  assert.equal(store.getNode('live').state, 'open')

  // The patch cannot smuggle a different state, and payload keys merge.
  assert.equal(await store.compareAndSetIntent('live', 'open', 'running', {
    state: 'done',
    ownerIntentId: 'node_owner',
    payload: { claimedBy: 'w1' },
  }), true)
  const claimed = store.getNode('live')
  assert.equal(claimed.state, 'running')
  assert.equal(claimed.ownerIntentId, 'node_owner')
  assert.deepEqual(claimed.payload, { summary: '保留', claimedBy: 'w1' })
  assert.notEqual(claimed.updatedAt, undefined)
})

test('旧 queued 读时为 open；读取不批量改写存储（持久 store）', async () => {
  const { store, raw } = await openPersistentStore()
  await store.putNode(intentRow({ id: 'i_old', state: 'queued' }))

  assert.equal(store.getNode('i_old').state, 'open')
  assert.equal(store.listNodes('t1').find((node) => node.id === 'i_old').state, 'open')
  // The stored row is untouched: normalization happens on read only.
  assert.equal(raw('nodes', 'i_old').state, 'queued')

  // A legacy frontier row can still be claimed as `open`, and the claim writes
  // the canonical state.
  assert.equal(
    await store.compareAndSetIntent('i_old', 'open', 'running', { payload: { claimedBy: 'engine' } }),
    true,
  )
  assert.equal(raw('nodes', 'i_old').state, 'running')
})

test('旧 queued/failed 读时为 open/blocked（内存 store）', async () => {
  const store = await createMemoryStore()
  await store.putNode(intentRow({ id: 'q', state: 'queued' }))
  await store.putNode(intentRow({ id: 'f', state: 'failed' }))

  assert.equal(store.getNode('q').state, 'open')
  assert.equal(store.getNode('f').state, 'blocked')
  assert.equal(store.listNodes('t1').find((node) => node.id === 'f').state, 'blocked')
  assert.equal(normalizeIntentState('queued'), 'open')
  assert.equal(normalizeIntentState('exhausted'), 'exhausted')
  // Prototype names are not aliases: the legacy table has a null prototype and
  // lookups use `Object.hasOwn`.
  for (const key of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
    assert.equal(normalizeIntentState(key), key)
  }
  // A canonical state is returned unchanged.
  await store.putNode(intentRow({ id: 'c', state: 'running' }))
  assert.equal(store.getNode('c').state, 'running')
  // CAS can advance a legacy `failed` row through its normalized `blocked` state.
  assert.equal(await store.compareAndSetIntent('f', 'blocked', 'done'), true)
  assert.equal(store.getNode('f').state, 'done')
})
