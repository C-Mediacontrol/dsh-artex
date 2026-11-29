/**
 * Durable dual-graph store over the DSH domain KV facility.
 *
 * The domain layer expects zod record schemas; the kernel owns validation at
 * write time, so tables use a permissive schema object with the two methods
 * the facility calls (`parse` when loading, `safeParse` for a global guard).
 * No shipped package is imported: a linked plugin resolves only its own files,
 * so the spec and tool definitions are hand-built to the documented shapes.
 */
import { INTENT_STATES, normalizeIntentState, normalizeNode, nowIso } from './model.js'
import { normalizeTask } from './task-status.js'

/** Identity fields a CAS patch may never change; they are checked per write. */
const RESERVED_PATCH_KEYS = Object.freeze(['id', 'kind', 'taskId'])

/**
 * Serialize one store's mutations behind a promise chain. The kernel domain has
 * no transaction primitive, so this guarantees only **single-process
 * atomicity**: read-check-write jobs cannot interleave inside this process.
 * Cross-process writers need a domain-layer transaction.
 * @returns {(job: Function) => Promise<unknown>} enqueue function.
 */
function createSerialQueue() {
  let tail = Promise.resolve()
  return (job) => {
    const run = tail.then(job)
    // Keep the chain alive after a rejected job; callers still see the rejection.
    tail = run.catch(() => {})
    return run
  }
}

/**
 * Whether a CAS patch tries to rewrite node identity.
 * @param {object} patch - caller patch.
 * @returns {boolean} true when a reserved key is present.
 */
function rewritesIdentity(patch) {
  if (patch === null || typeof patch !== 'object') return true
  return RESERVED_PATCH_KEYS.some((key) => Object.hasOwn(patch, key))
}

/**
 * Per-key promise chains: every job for one key runs after the previous job for
 * the same key settled, while different keys stay concurrent. The kernel domain
 * has no transaction primitive, so this guarantees only **single-process
 * atomicity**; cross-process writers need a domain-layer transaction.
 * @returns {(key: string, job: Function) => Promise<unknown>} enqueue function.
 */
function createKeyedQueue() {
  const tails = new Map()
  return (key, job) => {
    const previous = tails.get(key) ?? Promise.resolve()
    const run = previous.then(job)
    // Keep the chain alive after a rejected job; callers still see the rejection.
    const tail = run.catch(() => {})
    tails.set(key, tail)
    // Drop the entry once this is still the newest job, so a long-lived store
    // does not accumulate one promise per task forever.
    tail.finally(() => {
      if (tails.get(key) === tail) tails.delete(key)
    })
    return run
  }
}

/**
 * Build the `mutateTask` primitive for one store.
 *
 * A task row is the most contended record in the plugin: routes rewrite
 * `scope`/`constraints`, the engine rewrites `rounds`/`status`, and revive
 * rewrites the whole run window. Each of them used to write a row it had read
 * earlier, so a slow write (an entity put, a report file) could resurrect a
 * terminal status or an old round count. This wraps every mutation in a
 * per-task serial queue, re-reads the latest row *inside* the queue, and merges
 * only the fields the mutator returned.
 *
 * `mutate` receives the latest task and returns a partial row (or `null`/
 * `undefined` to decline because the task moved underneath it). Only the
 * returned keys are written; `id` is identity and can never change, and
 * `updatedAt` is stamped unless the mutator set it. A declined mutation returns
 * `undefined` so a caller can tell "someone else owns it" from a real result.
 * @param {(taskId: string) => object|undefined} readTask - normalized read.
 * @param {(row: object) => Promise<unknown>|unknown} writeTask - row write.
 * @returns {(taskId: string, mutate: (current: object) => object|null|undefined|Promise<object|null|undefined>) => Promise<object|undefined>} mutator.
 */
function createTaskMutator(readTask, writeTask) {
  const enqueue = createKeyedQueue()
  return (taskId, mutate) => {
    if (typeof taskId !== 'string' || taskId.trim() === '') return Promise.resolve(undefined)
    if (typeof mutate !== 'function') return Promise.resolve(undefined)
    return enqueue(taskId, async () => {
      const current = readTask(taskId)
      if (!current) return undefined
      const patch = await mutate(current)
      if (patch === null || patch === undefined) return undefined
      if (typeof patch !== 'object' || Array.isArray(patch)) {
        throw new TypeError('mutateTask mutator must return a partial task object, null or undefined')
      }
      const next = { ...current, ...patch, id: current.id }
      if (!Object.hasOwn(patch, 'updatedAt')) next.updatedAt = nowIso()
      await writeTask(next)
      return next
    })
  }
}

const looseJson = {
  parse(value) {
    return value
  },
  safeParse(value) {
    return { success: true, data: value }
  },
}

/**
 * Declared domain: the mount/version marker plus the task, node, entity, edge,
 * activity, finding, retest and approval tables.
 */
export const exploreDomain = {
  // Domain names double as backend unit names: UNIT_NAME_RE is /^[a-z][a-z0-9_]*$/,
  // so no hyphen is allowed here.
  name: 'dsh_explore',
  version: 1,
  tables: {
    meta: { valueSchema: looseJson },
    tasks: { valueSchema: looseJson },
    nodes: { valueSchema: looseJson },
    entities: { valueSchema: looseJson },
    edges: { valueSchema: looseJson },
    activities: { valueSchema: looseJson },
    findings: { valueSchema: looseJson },
    retests: { valueSchema: looseJson },
    approvals: { valueSchema: looseJson },
  },
}

/**
 * Open the declared domain and wrap its tables in the kernel-facing store.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @returns {Promise<object>} store handle.
 */
export async function openStore(ctx) {
  const domain = await ctx.storageDomain.open(exploreDomain)
  const store = createStore(domain)
  await store.putMeta({
    id: 'meta',
    schemaVersion: 1,
    plugin: '@local/dsh-explore',
    mountedAt: new Date().toISOString(),
  })
  return store
}

/**
 * Wrap one open domain.
 * @param {object} domain - opened domain handle.
 * @returns {object} store API used by tools and commands.
 */
function createStore(domain) {
  const meta = domain.table('meta')
  const tasks = domain.table('tasks')
  const nodes = domain.table('nodes')
  const entities = domain.table('entities')
  const edges = domain.table('edges')
  const activities = domain.table('activities')
  const findings = domain.table('findings')
  const retests = domain.table('retests')
  const approvals = domain.table('approvals')
  // One queue per store: every compareAndSetIntent (any intent id) is serialized,
  // so a read-check-write pair never interleaves with another CAS in this process.
  const enqueueIntentCas = createSerialQueue()

  const store = {
    domain,

    close() {
      return domain.close()
    },

    // ── meta ────────────────────────────────────────────────────────────
    putMeta(record) {
      return meta.put('meta', record)
    },
    getMeta() {
      return meta.get('meta')
    },
    listMeta() {
      const row = meta.get('meta')
      return row == null ? [] : [row]
    },

    // ── tasks ────────────────────────────────────────────────────────────
    putTask(task) {
      return tasks.put(task.id, task)
    },
    getTask(id) {
      return normalizeTask(tasks.get(id))
    },
    listTasks() {
      return [...tasks.entries()].map(([, value]) => normalizeTask(value))
    },
    taskForSession(sessionId) {
      if (!sessionId) return undefined
      return store.listTasks().find((task) => task.sessionId === sessionId)
    },
    /**
     * Read-modify-write one task on its own serial queue.
     *
     * The mutator receives the **latest** stored row, not the caller's snapshot,
     * and returns only the fields it owns; untouched fields (a terminal status,
     * the current round count, a concurrently edited scope) are preserved. The
     * read-check-write is atomic **within this process** — the kernel domain has
     * no transaction primitive, so cross-process writers still need a
     * domain-layer transaction.
     * @param {string} taskId - task id.
     * @param {(current: object) => object|null|undefined|Promise<object|null|undefined>} mutate - partial row, or null/undefined to decline.
     * @returns {Promise<object|undefined>} the written row, or undefined when the task is missing or the mutator declined.
     */
    mutateTask: createTaskMutator((id) => store.getTask(id), (row) => store.putTask(row)),

    // ── exploration nodes ───────────────────────────────────────────────
    putNode(node) {
      return nodes.put(node.id, node)
    },
    getNode(id) {
      return normalizeNode(nodes.get(id))
    },
    listNodes(taskId) {
      return [...nodes.entries()]
        .map(([, value]) => normalizeNode(value))
        .filter((node) => node.taskId === taskId)
    },
    /**
     * Physically remove one node. Only the hard intent cancel uses this; every
     * other lifecycle transition is a state write.
     * @param {string} id - node id.
     * @returns {Promise<boolean>} true when the node existed and was removed.
     */
    deleteNode(id) {
      return nodes.delete(id)
    },
    /**
     * Compare-and-set one intent's state. The read-check-write runs on the
     * store's serial queue, so it is atomic **within one process**; the kernel
     * domain has no transaction primitive and cross-process writers still need
     * a domain-layer transaction. Both states must belong to the canonical
     * eight-value vocabulary, only an `intent` node in the expected state
     * advances, a patch may not rewrite `id`/`kind`/`taskId`, and a legacy
     * `queued`/`failed` row matches `open`/`blocked` because reads normalize
     * those aliases.
     * @param {string} id - intent node id.
     * @param {string} expectedState - canonical state the caller observed.
     * @param {string} nextState - canonical state to write.
     * @param {object} [patch] - extra fields; `payload` is merged shallowly.
     * @returns {Promise<boolean>} true when this caller won the comparison.
     */
    compareAndSetIntent(id, expectedState, nextState, patch = {}) {
      return enqueueIntentCas(async () => {
        if (!INTENT_STATES.includes(expectedState) || !INTENT_STATES.includes(nextState)) return false
        if (rewritesIdentity(patch)) return false
        const node = nodes.get(id)
        if (!node || node.kind !== 'intent') return false
        if (normalizeIntentState(node.state) !== expectedState) return false
        await nodes.put(id, {
          ...node,
          ...patch,
          state: nextState,
          payload: { ...(node.payload ?? {}), ...(patch.payload ?? {}) },
          updatedAt: new Date().toISOString(),
        })
        return true
      })
    },

    // ── entities ────────────────────────────────────────────────────────
    putEntity(entity) {
      return entities.put(entity.id, entity)
    },
    getEntity(id) {
      return entities.get(id)
    },
    listEntities(taskId) {
      return [...entities.entries()]
        .map(([, value]) => value)
        .filter((entity) => entity.taskId === taskId)
    },
    findEntity(taskId, kind, key) {
      return store.listEntities(taskId).find((entity) => entity.kind === kind && entity.key === key)
    },

    // ── edges ───────────────────────────────────────────────────────────
    putEdge(edge) {
      return edges.put(edge.id, edge)
    },
    listEdges(taskId) {
      return [...edges.entries()]
        .map(([, value]) => value)
        .filter((edge) => edge.taskId === taskId)
    },
    /**
     * Physically remove one edge. Only the hard intent cancel uses this: the
     * soft cancel keeps the node and its lineage.
     * @param {string} id - edge id.
     * @returns {Promise<boolean>} true when the edge existed and was removed.
     */
    deleteEdge(id) {
      return edges.delete(id)
    },

    // ── activities ──────────────────────────────────────────────────────
    putActivity(activity) {
      return activities.put(activity.id, activity)
    },
    listActivities(taskId, intentId) {
      return [...activities.entries()]
        .map(([, value]) => value)
        .filter((activity) => activity.taskId === taskId)
        .filter((activity) => (intentId ? activity.intentId === intentId : true))
    },

    // ── findings (business layer) ───────────────────────────────────────
    // The graph keeps the `finding` node; this table carries the 9-state
    // business row keyed by the same id (`findingId === node.id`). Neither
    // read path writes: a node without a row is synthesized by findings.js.
    putFindingRow(row) {
      return findings.put(row.id, row)
    },
    getFindingRow(id) {
      return findings.get(id)
    },
    listFindingRows(taskId) {
      return [...findings.entries()]
        .map(([, value]) => value)
        .filter((row) => row.taskId === taskId)
    },

    // ── retests (independent verifier sessions) ──────────────────────────
    // One row per finding verdict round, keyed by its own id. The active
    // uniqueness (at most one pending/running per finding) is enforced by
    // retests.js, not by the table.
    putRetestRow(row) {
      return retests.put(row.id, row)
    },
    getRetestRow(id) {
      return retests.get(id)
    },
    /**
     * List retest rows, optionally narrowed to one finding. Omitting the
     * finding is the same contract as the memory store: the verifier tool and
     * the active-route lookup resolve a row by sessionRef/taskId, which no
     * single finding id can answer.
     * @param {string} [findingId] - owning finding; omitted means every row.
     * @returns {object[]} stored rows in table order.
     */
    listRetestRows(findingId) {
      return [...retests.entries()]
        .map(([, value]) => value)
        .filter((row) => (findingId == null ? true : row.findingId === findingId))
    },

    // ── approvals (human decisions on high-severity confirmations) ──────
    // One row per request, keyed by its own id; a request is found either by
    // its task (the approval tab's list) or by its finding (the confirmation
    // gate and the decision lifecycle).
    putApprovalRow(row) {
      return approvals.put(row.id, row)
    },
    getApprovalRow(id) {
      return approvals.get(id)
    },
    /**
     * List approval rows through one of two indexes:
     * - `taskId` (default): the task-scoped list the approval tab reads;
     * - `findingId`: the finding-scoped list the confirmation gate and the
     *   decision lifecycle read. A `taskId` may be supplied as an extra
     *   constraint, but the gate passes `null` for it because a legacy finding
     *   may carry no task at all — its request must still be found by finding.
     * @param {string|null} taskId - owning task; only applied when `findingId` is omitted or null.
     * @param {string} [findingId] - owning finding; omitted means the task index.
     * @returns {object[]} stored rows in table order.
     */
    listApprovalRows(taskId, findingId) {
      return [...approvals.entries()]
        .map(([, value]) => value)
        .filter((row) => (findingId == null
          ? row.taskId === taskId
          : row.findingId === findingId && (taskId == null || row.taskId === taskId)))
    },
  }

  return store
}

/**
 * In-memory store for tests. This is a deliberately minimal contract, not a
 * full look-alike of {@link createStore}: it covers only the domain
 * name/version pair, single-key meta storage (`putMeta` ignores `row.id` and
 * always writes the fixed key `'meta'`, `listMeta` returns `[meta]` or `[]`),
 * event filtering, the retest table, the per-task `mutateTask` merge rule, and
 * the `compareAndSetIntent` CAS rule (only an `intent`
 * node in the expected state may advance; legacy `queued`/`failed` rows match
 * `open`/`blocked`). Rows are stored at their `id` and reads return the stored
 * objects, except that a legacy intent row is copied with its state
 * normalized; `domain` is the name/version pair without live tables.
 * @returns {object} store handle.
 */
export function createMemoryStore() {
  const tables = new Map()
  // Same single-process serialization as the durable store: a CAS job may not
  // interleave with another CAS in this process; cross-process atomicity still
  // needs a domain-layer transaction.
  const enqueueIntentCas = createSerialQueue()
  const table = (name) => {
    if (!tables.has(name)) tables.set(name, new Map())
    return tables.get(name)
  }
  const list = (name, filter) => [...table(name).values()].filter(filter ?? (() => true))
  const api = {
    domain: Object.freeze({ name: exploreDomain.name, version: exploreDomain.version }),
    async close() {},
    putMeta: (row) => (table('meta').set('meta', row), row),
    getMeta: () => table('meta').get('meta'),
    listMeta: () => {
      const row = table('meta').get('meta')
      return row == null ? [] : [row]
    },
    putTask: (row) => (table('tasks').set(row.id, row), row),
    getTask: (id) => normalizeTask(table('tasks').get(id)),
    listTasks: () => list('tasks').map(normalizeTask),
    taskForSession: (sessionId) => (sessionId
      ? normalizeTask(list('tasks', (row) => row.sessionId === sessionId)[0])
      : undefined),
    // Same per-task serialized read-merge-write contract as the durable store.
    mutateTask: createTaskMutator((id) => api.getTask(id), (row) => api.putTask(row)),
    putNode: (row) => (table('nodes').set(row.id, row), row),
    getNode: (id) => normalizeNode(table('nodes').get(id)),
    listNodes: (taskId) => list('nodes', (row) => row.taskId === taskId).map(normalizeNode),
    // Same physical-removal contract as the durable store (hard intent cancel).
    deleteNode: (id) => table('nodes').delete(id),
    putEntity: (row) => (table('entities').set(row.id, row), row),
    getEntity: (id) => table('entities').get(id),
    listEntities: (taskId) => list('entities', (row) => row.taskId === taskId),
    findEntity: (taskId, kind, key) => list('entities', (row) => row.taskId === taskId && row.kind === kind && row.key === key)[0],
    putEdge: (row) => (table('edges').set(row.id, row), row),
    listEdges: (taskId) => list('edges', (row) => row.taskId === taskId),
    deleteEdge: (id) => table('edges').delete(id),
    putActivity: (row) => (table('activities').set(row.id, row), row),
    listActivities: (taskId, intentId) =>
      list('activities', (row) => row.taskId === taskId && (intentId ? row.intentId === intentId : true)),
    putFindingRow: (row) => (table('findings').set(row.id, row), row),
    getFindingRow: (id) => table('findings').get(id),
    listFindingRows: (taskId) => list('findings', (row) => row.taskId === taskId),
    putRetestRow: (row) => (table('retests').set(row.id, row), row),
    getRetestRow: (id) => table('retests').get(id),
    // Same optional-filter contract as the durable store.
    listRetestRows: (findingId) => list('retests', (row) => (findingId == null ? true : row.findingId === findingId)),
    putApprovalRow: (row) => (table('approvals').set(row.id, row), row),
    getApprovalRow: (id) => table('approvals').get(id),
    // Same two-index contract as the durable store (task list / finding lookup).
    listApprovalRows: (taskId, findingId) => (findingId == null
      ? list('approvals', (row) => row.taskId === taskId)
      : list('approvals', (row) => row.findingId === findingId
        && (taskId == null || row.taskId === taskId))),
    compareAndSetIntent(id, expected, next, patch = {}) {
      return enqueueIntentCas(async () => {
        if (!INTENT_STATES.includes(expected) || !INTENT_STATES.includes(next)) return false
        if (rewritesIdentity(patch)) return false
        const node = table('nodes').get(id)
        if (!node || node.kind !== 'intent' || normalizeIntentState(node.state) !== expected) return false
        table('nodes').set(id, {
          ...node,
          ...patch,
          state: next,
          payload: { ...(node.payload ?? {}), ...(patch.payload ?? {}) },
          updatedAt: new Date().toISOString(),
        })
        return true
      })
    },
  }
  return api
}
