import test from 'node:test'
import assert from 'node:assert/strict'
import { createMemoryStore, exploreDomain } from '../src/store.js'

test('taskForSession 按 sessionId 命中任务', () => {
  const store = createMemoryStore()
  store.putTask({ id: 't1', sessionId: 's1', title: '任务一' })
  store.putTask({ id: 't2', sessionId: 's2', title: '任务二' })

  assert.equal(store.taskForSession('s2').id, 't2')
  assert.equal(store.taskForSession('s1').title, '任务一')
})

test('taskForSession 未命中或空 sessionId 返回 undefined', () => {
  const store = createMemoryStore()
  store.putTask({ id: 't1', sessionId: 's1' })

  assert.equal(store.taskForSession('nope'), undefined)
  assert.equal(store.taskForSession(''), undefined)
  assert.equal(store.taskForSession(undefined), undefined)
  assert.equal(store.taskForSession(null), undefined)
  assert.equal(createMemoryStore().taskForSession('s1'), undefined)
})

test('meta 为固定单键：忽略 row.id，可写、可读、可列举', () => {
  const store = createMemoryStore()
  assert.equal(store.getMeta(), undefined)
  assert.deepEqual(store.listMeta(), [])

  const row = { id: 'meta', schemaVersion: 1, plugin: '@local/dsh-explore' }
  assert.deepEqual(store.putMeta(row), row)
  assert.deepEqual(store.getMeta(), row)
  assert.deepEqual(store.listMeta(), [row])

  // 缺 id 的行同样落到固定键 'meta'。
  assert.deepEqual(store.putMeta({ schemaVersion: 2 }), { schemaVersion: 2 })
  assert.deepEqual(store.getMeta(), { schemaVersion: 2 })

  // 与持久 store 对齐：putMeta 忽略 row.id，getMeta() 无参且只读 'meta'。
  const other = { id: 'other', schemaVersion: 3 }
  store.putMeta(other)
  assert.deepEqual(store.getMeta(), other)
  assert.deepEqual(store.listMeta(), [other])
  // 参数被忽略，仍然读固定键（旧的多键实现这里会读不到）。
  assert.deepEqual(store.getMeta('meta'), other)
})

test('exploreDomain 声明 findings/retests/approvals 表', () => {
  assert.deepEqual(Object.keys(exploreDomain.tables).sort(), [
    'activities',
    'approvals',
    'edges',
    'entities',
    'findings',
    'meta',
    'nodes',
    'retests',
    'tasks',
  ])
  for (const name of ['findings', 'retests', 'approvals']) {
    assert.equal(exploreDomain.tables[name].valueSchema, exploreDomain.tables.meta.valueSchema)
  }
})

test('listActivities 支持按 intentId 过滤', () => {
  const store = createMemoryStore()
  store.putActivity({ id: 'a1', taskId: 't1', intentId: 'i1', kind: 'note' })
  store.putActivity({ id: 'a2', taskId: 't1', intentId: 'i2', kind: 'note' })
  store.putActivity({ id: 'a3', taskId: 't2', intentId: 'i1', kind: 'note' })

  // 第二参数可选：省略时返回整个 task 的活动。
  assert.equal(store.listActivities('t1').length, 2)
  assert.deepEqual(store.listActivities('t1', 'i1').map((row) => row.id), ['a1'])
  assert.deepEqual(store.listActivities('t1', 'i2').map((row) => row.id), ['a2'])
  assert.deepEqual(store.listActivities('t2', 'i1').map((row) => row.id), ['a3'])
  assert.deepEqual(store.listActivities('t1', 'nope'), [])
  assert.deepEqual(store.listActivities('nope'), [])
})

test('domain 暴露与持久域一致的名称和版本', () => {
  const store = createMemoryStore()
  assert.deepEqual(store.domain, { name: 'dsh_explore', version: 1 })
  assert.equal(store.domain.name, exploreDomain.name)
  assert.equal(store.domain.version, exploreDomain.version)
  // 内存 store 没有真实表，不暴露 tables。
  assert.equal(store.domain.tables, undefined)
})

test('close 是异步空实现，不抛错也不清空表', async () => {
  const store = createMemoryStore()
  store.putTask({ id: 't1', sessionId: 's1' })

  const pending = store.close()
  assert.ok(pending instanceof Promise)
  assert.equal(await pending, undefined)
  assert.equal(store.getTask('t1').id, 't1')
})

test('内存 store 补齐的方法均为函数且可重复调用', () => {
  const store = createMemoryStore()
  for (const name of ['putMeta', 'getMeta', 'listMeta', 'taskForSession', 'listActivities', 'close']) {
    assert.equal(typeof store[name], 'function', `${name} 缺失`)
  }
  assert.deepEqual(store.listMeta(), [])
  assert.deepEqual(store.listActivities('t1', 'i1'), [])
})
