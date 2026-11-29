/** Domain-neutral records and small helpers shared by the kernel. */

/** Node kinds of the exploration graph; every profile uses the same set. */
export const NODE_KINDS = ['goal', 'intent', 'fact', 'finding', 'hint', 'digest']

/** Edge relations between exploration nodes. */
export const RELATIONS = ['spawns', 'derived_from', 'yields', 'proves', 'anchors', 'covers']

/**
 * Mint a stable record id.
 * @param {string} prefix - short kind prefix such as `task` or `node`.
 * @returns {string} unique id.
 */
export function newId(prefix) {
  return `${prefix}_${crypto.randomUUID()}`
}

/** Current time as an ISO-8601 string. */
export function nowIso() {
  return new Date().toISOString()
}

/**
 * Clamp an optional integer into a bounded range.
 * @param {unknown} value - candidate.
 * @param {number} fallback - value used when the candidate is not finite.
 * @param {number} min - inclusive lower bound.
 * @param {number} max - inclusive upper bound.
 * @returns {number} bounded integer.
 */
export function clampInt(value, fallback, min, max) {
  const candidate = Number.isFinite(value) ? Math.trunc(Number(value)) : fallback
  return Math.min(max, Math.max(min, candidate))
}

/**
 * Build one task record.
 *
 * `status` is the persisted coarse lifecycle; `paused` and `queued` are
 * independent bits, and `running` is derived from the live engine run. `state`
 * is kept only as a compatibility mirror for serializers written before the
 * derived-status model.
 * @param {object} input - creation input.
 * @returns {object} task record.
 */
export function buildTask(input) {
  const createdAt = nowIso()
  return {
    id: newId('task'),
    sessionId: input.sessionId,
    cwd: input.cwd ?? null,
    profile: input.profile,
    target: input.target,
    description: input.description ?? '',
    constraints: input.constraints ?? [],
    scope: input.scope ?? [],
    status: 'created',
    paused: false,
    queued: false,
    // Compatibility mirror only; engine transitions keep it aligned with the
    // derived display status for old snapshot/report readers.
    state: 'created',
    budget: input.budget,
    rounds: 0,
    todo: [],
    createdAt,
    // Wallclock budget runs from `startedAt`; revival resets it while
    // `createdAt` keeps the original creation time for history/ordering.
    startedAt: createdAt,
    finishedAt: null,
    updatedAt: createdAt,
    stoppedReason: null,
    reportPath: null,
  }
}

/**
 * Build one exploration node.
 * @param {object} input - kind, taskId, payload, and optional owner.
 * @returns {object} node record.
 */
export function buildNode(input) {
  const createdAt = nowIso()
  return {
    id: newId('node'),
    taskId: input.taskId,
    kind: input.kind,
    state: input.state ?? 'open',
    payload: input.payload ?? {},
    ownerIntentId: input.ownerIntentId ?? null,
    createdAt,
    updatedAt: createdAt,
  }
}

/**
 * Build one entity-graph record.
 * @param {object} input - kind, taskId, key and attributes.
 * @returns {object} entity record.
 */
export function buildEntity(input) {
  const createdAt = nowIso()
  return {
    id: newId('ent'),
    taskId: input.taskId,
    kind: input.kind,
    key: input.key,
    attrs: input.attrs ?? {},
    parentId: input.parentId ?? null,
    createdAt,
    updatedAt: createdAt,
  }
}
