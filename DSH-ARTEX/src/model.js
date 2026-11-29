/** Domain-neutral records and small helpers shared by the kernel. */

/** Node kinds of the exploration graph; every profile uses the same set. */
export const NODE_KINDS = ['goal', 'intent', 'fact', 'finding', 'hint', 'digest']

/** Edge relations between exploration nodes. */
export const RELATIONS = ['spawns', 'derived_from', 'yields', 'proves', 'anchors', 'covers']

/**
 * Canonical intent lifecycle, fixed by spec §2.2 (D9). Every write path uses
 * these values; there is no `queued` or `failed` intent state.
 */
export const INTENT_STATES = Object.freeze([
  'open', 'running', 'paused', 'done', 'blocked', 'exhausted', 'stopped', 'deleted',
])

/**
 * Legacy intent spellings folded onto the canonical vocabulary at read time.
 * `queued` predates the eight-state model; `failed` was the old worker-error
 * state before `blocked` existed. Nothing is rewritten in bulk.
 *
 * The table is null-prototype on purpose: a normal object literal inherits
 * `constructor`, `toString`, `__proto__` and would report those names as
 * aliases. Lookups also go through `Object.hasOwn`.
 */
const LEGACY_INTENT_STATES = Object.freeze(Object.assign(Object.create(null), {
  queued: 'open',
  failed: 'blocked',
}))

/**
 * Map one stored intent state onto the canonical vocabulary.
 * @param {unknown} state - state read from storage.
 * @returns {unknown} canonical state, or the input when it is not a legacy alias.
 */
export function normalizeIntentState(state) {
  return Object.hasOwn(LEGACY_INTENT_STATES, state) ? LEGACY_INTENT_STATES[state] : state
}

/**
 * Legacy observation spellings. The old writer reused the intent word `done`
 * for a confirmed `fact`/`finding` node. This table is intentionally separate
 * from {@link LEGACY_INTENT_STATES}: `failed` only ever meant a blocked intent
 * and must never be folded onto an observation node.
 */
const LEGACY_OBSERVATION_STATES = Object.freeze(Object.assign(Object.create(null), {
  done: 'confirmed',
}))

/**
 * Map one stored observation state (`fact`/`finding`) onto the canonical
 * vocabulary.
 * @param {unknown} state - state read from storage.
 * @returns {unknown} canonical state, or the input when it is not a legacy alias.
 */
export function normalizeObservationState(state) {
  return Object.hasOwn(LEGACY_OBSERVATION_STATES, state) ? LEGACY_OBSERVATION_STATES[state] : state
}

/**
 * Whether one node is a counted observation fact. The task root is stored as a
 * fact with `state: 'origin'`; it is context, not a conclusion, so snapshot,
 * overview, digest and report fact counts must exclude it.
 * @param {object|null|undefined} node - exploration node.
 * @returns {boolean} true for a non-origin fact.
 */
export function isObservationFact(node) {
  return Boolean(node) && node.kind === 'fact' && node.state !== 'origin'
}

/**
 * Read-time adapter for exploration nodes, mirroring `normalizeTask`: legacy
 * intent spellings (`queued`/`failed`) and the legacy observation `done` are
 * folded onto the canonical vocabulary, and nothing is written back. `failed`
 * stays intent-only, so an observation carrying it is returned unchanged.
 *
 * Folding `done → confirmed` is what lets a finding node written before the
 * business layer existed act as confirmed evidence for `explore_prove_goal`.
 * Rows that already use a canonical state are returned unchanged (same object).
 * @param {object|null|undefined} node - stored node record.
 * @returns {object|null|undefined} normalized node, or the input when absent.
 */
export function normalizeNode(node) {
  if (!node || typeof node !== 'object') return node
  if (node.kind === 'intent') {
    const state = normalizeIntentState(node.state)
    return state === node.state ? node : { ...node, state }
  }
  if (node.kind !== 'fact' && node.kind !== 'finding') return node
  const state = normalizeObservationState(node.state)
  return state === node.state ? node : { ...node, state }
}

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
  // Command-line flags arrive as strings (`--workers 3`), so a strict
  // Number.isFinite(value) would silently fall back to the setting default for
  // every explicit flag. Coerce numeric strings first, then clamp.
  const numeric = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  const candidate = Number.isFinite(numeric) ? Math.trunc(numeric) : fallback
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
