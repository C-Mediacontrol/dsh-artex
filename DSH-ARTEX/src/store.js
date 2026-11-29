/**
 * Durable dual-graph store over the DSH domain KV facility.
 *
 * The domain layer expects zod record schemas; the kernel owns validation at
 * write time, so tables use a permissive schema object with the two methods
 * the facility calls (`parse` when loading, `safeParse` for a global guard).
 * No shipped package is imported: a linked plugin resolves only its own files,
 * so the spec and tool definitions are hand-built to the documented shapes.
 */
const looseJson = {
  parse(value) {
    return value
  },
  safeParse(value) {
    return { success: true, data: value }
  },
}

/** Declared domain: five graph tables plus one mount/version marker. */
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

    // ── tasks ────────────────────────────────────────────────────────────
    putTask(task) {
      return tasks.put(task.id, task)
    },
    getTask(id) {
      return tasks.get(id)
    },
    listTasks() {
      return [...tasks.entries()].map(([, value]) => value)
    },
    taskForSession(sessionId) {
      if (!sessionId) return undefined
      return store.listTasks().find((task) => task.sessionId === sessionId)
    },

    // ── exploration nodes ───────────────────────────────────────────────
    putNode(node) {
      return nodes.put(node.id, node)
    },
    getNode(id) {
      return nodes.get(id)
    },
    listNodes(taskId) {
      return [...nodes.entries()]
        .map(([, value]) => value)
        .filter((node) => node.taskId === taskId)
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
  }

  return store
}
