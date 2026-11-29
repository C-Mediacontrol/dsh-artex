/**
 * Session ledger, transcript normalization and single-intent control.
 *
 * The engine dispatches every planner/worker activation as a host child
 * session. This module turns the durable evidence of those activations
 * (`activity.sessionRef`, `intent.payload.workerSessionRef`, the task's own
 * `sessionId`) into the four ledger groups the sessions tab renders, adapts
 * whatever the host session log returns into one bounded row shape, and owns
 * the state machine behind the pause/resume/cancel/rerun buttons.
 *
 * It is deliberately host-service free: the routes in `plugin.js` pass the
 * live `sessionQuery`/`subagents` handles and the engine's abort hook, so the
 * ledger and every control action stay unit-testable against the memory store.
 */
import { nowIso } from './model.js'
import { resolveTaskStatus } from './task-status.js'

/** Ledger groups, in display order (spec §2.6). */
export const SESSION_ROLES = Object.freeze(['main', 'planner', 'worker', 'system'])

/** Kinds `normalizeEvents` folds host/legacy records into. */
export const EVENT_KINDS = Object.freeze([
  'text', 'tool_use', 'tool_result', 'result', 'round', 'user', 'system',
])

/** Intent-control actions accepted by `canControlIntent`. */
export const INTENT_CONTROL_ACTIONS = Object.freeze(['pause', 'resume', 'cancel', 'rerun'])

/** Cancel modes: `soft` keeps the node, `hard` removes it and its incident edges. */
export const INTENT_CONTROL_MODES = Object.freeze(['soft', 'hard'])

/** Upper bound for one events page. */
export const SESSION_EVENTS_DEFAULT_LIMIT = 50
/** Largest page the route will serve. */
export const SESSION_EVENTS_MAX_LIMIT = 200

/**
 * Which intent states each control action may start from. `pause` only
 * interrupts a live claim, `resume` only reopens a paused one, `cancel`
 * accepts every non-terminal claim, and `rerun` only reopens a settled claim
 * (a rerun of a live claim would race the running worker).
 */
const CONTROL_ALLOWED = Object.freeze({
  pause: Object.freeze(['running']),
  resume: Object.freeze(['paused']),
  cancel: Object.freeze(['open', 'running', 'paused']),
  rerun: Object.freeze(['blocked', 'exhausted', 'stopped']),
})

const WORKER_SETTLED_STATES = Object.freeze(new Set([
  'done', 'blocked', 'exhausted', 'stopped', 'deleted',
]))

const TERMINAL_TASK_STATUSES = Object.freeze(new Set(['done', 'failed', 'timeout']))

/** Event type aliases: brief/legacy spellings plus the shipped DSH session log. */
const EVENT_KIND_BY_TYPE = Object.freeze(Object.assign(Object.create(null), {
  text: 'text',
  assistant: 'text',
  'assistant/message': 'text',
  'assistant/attempt': 'text',
  result: 'result',
  round: 'round',
  user: 'user',
  'user/message': 'user',
  system: 'system',
  'system/message': 'system',
  'developer/message': 'system',
  tool_use: 'tool_use',
  'tool/call': 'tool_use',
  tool_result: 'tool_result',
  'tool/result': 'tool_result',
}))

/**
 * Typed error mapped onto an HTTP status by the route layer.
 */
export class SessionError extends Error {
  /**
   * @param {string} code - stable machine code such as `unknown_intent`.
   * @param {string} message - client-facing message.
   * @param {number} [status] - HTTP status (400 invalid, 404 unknown, 409 conflict).
   */
  constructor(code, message, status = 400) {
    super(message)
    this.name = 'SessionError'
    this.code = code
    this.status = status
  }
}

/**
 * Whether one action may start from one intent state.
 * @param {string} state - canonical intent state.
 * @param {string} action - control action.
 * @returns {boolean} true when the transition is allowed.
 */
export function canControlIntent(state, action) {
  if (typeof state !== 'string' || typeof action !== 'string') return false
  if (!Object.hasOwn(CONTROL_ALLOWED, action)) return false
  return CONTROL_ALLOWED[action].includes(state)
}

// ── transcript normalization ──────────────────────────────────────────────

/**
 * First argument that is not `undefined` (null is kept: it is an observed value).
 * @param {...unknown} values - candidates in priority order.
 * @returns {unknown} first defined value.
 */
function firstDefined(...values) {
  for (const value of values) {
    if (value !== undefined) return value
  }
  return undefined
}

/**
 * Serialize one arbitrary event field into bounded display text.
 * @param {unknown} value - field value.
 * @param {number} max - character budget.
 * @returns {string|null} bounded text, or null when the value is absent.
 */
function clipText(value, max) {
  if (value === null || value === undefined) return null
  let text
  if (typeof value === 'string') {
    text = value
  } else if (typeof value === 'number' || typeof value === 'boolean') {
    text = String(value)
  } else {
    try {
      text = JSON.stringify(value)
    } catch {
      text = String(value)
    }
  }
  if (typeof text !== 'string') return null
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/**
 * Convert an epoch-millisecond value into ISO text; pass through ISO strings.
 * @param {unknown} value - `time`/`at` field.
 * @returns {string|null} timestamp text.
 */
function normalizeTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    try {
      return new Date(value).toISOString()
    } catch {
      return null
    }
  }
  if (typeof value === 'string' && value !== '') return value
  return null
}

/**
 * Fold one host or legacy transcript record into the ledger row shape.
 *
 * Accepted inputs are the synthetic `{type:'tool_use', toolName, toolUseId,
 * input}` records used by the client contract and the shipped DSH log events
 * (`tool/call`, `tool/result`, `assistant/message`, …) whose payload lives
 * under `data`. Unknown types are preserved as their own `kind`, so a future
 * host event type degrades to an unrecognized row instead of being dropped.
 * @param {object} event - raw transcript record.
 * @returns {{kind: string, tool: string|null, toolUseId: string|null, summary: string, detail: string|null, isError: boolean, at: string|null}} row.
 */
function normalizeEvent(event) {
  const type = typeof event.type === 'string' ? event.type : 'text'
  const data = event.data && typeof event.data === 'object' ? event.data : null
  const message = data?.message && typeof data.message === 'object' ? data.message : null
  const kind = EVENT_KIND_BY_TYPE[type] ?? type
  const tool = firstDefined(event.toolName, event.tool, data?.name, message?.name)
  const toolUseId = firstDefined(
    event.toolUseId,
    event.callId,
    data?.callId,
    message?.toolCallId,
    message?.tool_use_id,
  )
  const summarySource = firstDefined(
    event.summary,
    event.input,
    event.content,
    data?.arguments,
    message?.content,
    '',
  )
  const detailSource = firstDefined(
    event.content,
    event.output,
    data?.message,
    data?.content,
    data?.error,
    message?.content,
    null,
  )
  const isError = Boolean(firstDefined(
    event.isError,
    message?.isError,
    data?.error,
    event.error,
    false,
  ))
  return {
    kind,
    tool: typeof tool === 'string' && tool !== '' ? tool : null,
    toolUseId: typeof toolUseId === 'string' && toolUseId !== '' ? toolUseId : null,
    summary: clipText(summarySource, 400) ?? '',
    detail: clipText(detailSource, 4000),
    isError,
    at: normalizeTimestamp(firstDefined(event.timestamp, event.at, event.time)),
  }
}

/**
 * Normalize a complete transcript into display rows.
 *
 * The output shape is stable `{kind, tool, toolUseId, summary, detail,
 * isError, at}`; `kind` is one of {@link EVENT_KINDS} for known event types
 * and the raw host type otherwise. Non-array input and non-object members are
 * ignored rather than throwing, so one malformed host log cannot break the tab.
 * @param {unknown} events - raw transcript records.
 * @returns {object[]} normalized rows.
 */
export function normalizeEvents(events) {
  if (!Array.isArray(events)) return []
  return events
    .filter((event) => event && typeof event === 'object')
    .map(normalizeEvent)
}

/**
 * Whether every record carries a monotonic numeric `seq`, the cursor the
 * shipped session log provides.
 * @param {object[]} events - raw records.
 * @returns {boolean} true when seq pagination is usable.
 */
function hasSequence(events) {
  return events.length > 0 && events.every((event) => Number.isFinite(event.seq))
}

/**
 * Page one transcript newest-first.
 *
 * When the host log carries `seq` (the shipped `sessionQuery.listEvents`
 * shape), `before` is an exclusive sequence cursor and the returned
 * `nextBefore` is the oldest sequence of this page. Legacy/synthetic records
 * without sequences treat `before` as "skip the newest N events" instead, so
 * an append-only log still pages deterministically.
 * @param {unknown} events - raw transcript records.
 * @param {{before?: number, limit?: number}} [options] - cursor and page size.
 * @returns {{events: object[], total: number, nextBefore: number|null, hasMore: boolean, unavailable: boolean}} page.
 */
export function pageSessionEvents(events, options = {}) {
  const list = Array.isArray(events)
    ? events.filter((event) => event && typeof event === 'object')
    : []
  const limit = clampPageNumber(options.limit, SESSION_EVENTS_DEFAULT_LIMIT, 1, SESSION_EVENTS_MAX_LIMIT)
  const before = Number.isFinite(options.before) ? Math.max(0, Math.trunc(options.before)) : 0
  const sequenced = hasSequence(list)
  const ascending = sequenced
    ? list.slice().sort((left, right) => left.seq - right.seq)
    : list.slice()
  const newestFirst = ascending.reverse()
  const window = sequenced && before > 0
    ? newestFirst.filter((event) => event.seq < before)
    : sequenced ? newestFirst : newestFirst.slice(before)
  const page = window.slice(0, limit)
  const oldest = page.at(-1)
  return {
    events: normalizeEvents(page),
    total: window.length,
    nextBefore: sequenced
      ? (oldest && Number.isFinite(oldest.seq) ? oldest.seq : null)
      : before + page.length,
    hasMore: window.length > page.length,
    unavailable: false,
  }
}

/**
 * Clamp a route-supplied page number.
 * @param {unknown} value - candidate.
 * @param {number} fallback - value used when absent/invalid.
 * @param {number} min - inclusive lower bound.
 * @param {number} max - inclusive upper bound.
 * @returns {number} bounded integer.
 */
function clampPageNumber(value, fallback, min, max) {
  const number = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback
  return Math.min(max, Math.max(min, number))
}

// ── ledger ────────────────────────────────────────────────────────────────

/**
 * Read one trimmed, non-empty string.
 * @param {unknown} value - candidate.
 * @returns {string|null} the string, or null.
 */
function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

/**
 * Parse an ISO/epoch timestamp into epoch milliseconds.
 * @param {unknown} value - timestamp.
 * @returns {number|null} epoch milliseconds.
 */
function toMillis(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value !== '') {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/**
 * Build one normalized ledger row: identity, status, span, duration and the
 * most recent activity for that session.
 * @param {object} input - row fields.
 * @returns {object} ledger row.
 */
function buildSessionRow(input) {
  const requestedRef = nonEmpty(input.ref)
  const refKnown = requestedRef !== null && requestedRef !== 'unknown'
  const ref = refKnown ? requestedRef : 'unknown'
  const startedAt = typeof input.startedAt === 'string' && input.startedAt !== '' ? input.startedAt : null
  const endedAt = typeof input.endedAt === 'string' && input.endedAt !== '' ? input.endedAt : null
  const startMs = toMillis(startedAt)
  const endMs = toMillis(endedAt)
  const live = endMs === null && (input.status === 'running' || input.status === 'paused')
  const now = Number.isFinite(input.now) ? input.now : Date.now()
  let durationMs = null
  if (startMs !== null) {
    if (endMs !== null) durationMs = Math.max(0, endMs - startMs)
    else if (live) durationMs = Math.max(0, now - startMs)
  }
  return {
    id: `${input.role}:${input.intentId ?? ref}`,
    role: input.role,
    ref,
    refKnown,
    intentId: input.intentId ?? null,
    label: typeof input.label === 'string' && input.label !== '' ? input.label : '',
    status: input.status,
    startedAt,
    endedAt,
    durationMs,
    lastActivityAt: typeof input.lastActivityAt === 'string' && input.lastActivityAt !== ''
      ? input.lastActivityAt
      : null,
    lastActivity: typeof input.lastActivity === 'string' ? input.lastActivity : null,
    activityCount: Number.isFinite(input.activityCount) ? input.activityCount : 0,
  }
}

/**
 * Empty ledger payload.
 * @param {string|null} taskId - owning task, when known.
 * @returns {object} ledger.
 */
function emptyLedger(taskId) {
  return {
    taskId,
    sessions: [],
    groups: { main: [], planner: [], worker: [], system: [] },
    counts: { main: 0, planner: 0, worker: 0, system: 0, total: 0 },
  }
}

/**
 * Fold activities into per-ref planner/system buckets.
 *
 * A bucket without a `sessionRef` is the legacy/unknown bucket required by the
 * ledger contract: old rows carried no child id, so the UI must label them
 * `unknown` instead of inventing an identity.
 * @param {object[]} activities - task activities in read order.
 * @param {string} kind - activity kind (`planner` or `system`).
 * @returns {Map<string, object>} ref key (`unknown` when absent) → bucket.
 */
function bucketBySessionRef(activities, kind) {
  const buckets = new Map()
  for (const activity of activities) {
    if (activity.kind !== kind) continue
    const ref = nonEmpty(activity.sessionRef)
    const key = ref ?? 'unknown'
    let bucket = buckets.get(key)
    if (!bucket) {
      bucket = {
        ref,
        refKnown: ref !== null,
        startedAt: null,
        endedAt: null,
        lastActivityAt: null,
        lastActivity: null,
        activityCount: 0,
        hasEnd: false,
      }
      buckets.set(key, bucket)
    }
    bucket.activityCount += 1
    const at = nonEmpty(activity.createdAt)
    if (at !== null && (bucket.startedAt === null || at < bucket.startedAt)) bucket.startedAt = at
    if (at !== null && (bucket.lastActivityAt === null || at > bucket.lastActivityAt)) {
      bucket.lastActivityAt = at
      bucket.lastActivity = typeof activity.text === 'string' ? activity.text : null
    }
    if (activity.phase === 'end') {
      bucket.hasEnd = true
      if (at !== null && (bucket.endedAt === null || at > bucket.endedAt)) bucket.endedAt = at
    }
  }
  return buckets
}

/**
 * Resolve the display status of a planner bucket.
 * @param {object} bucket - planner bucket.
 * @param {string} taskStatus - derived task status.
 * @returns {string} status.
 */
function plannerStatus(bucket, taskStatus) {
  if (bucket.hasEnd) return 'done'
  if (TERMINAL_TASK_STATUSES.has(taskStatus)) return taskStatus
  if (taskStatus === 'paused') return 'paused'
  if (taskStatus === 'running') return 'running'
  return 'unknown'
}

/**
 * Aggregate the session ledger of one task.
 *
 * Groups (spec §2.6):
 * - `main`: the task session (`task.sessionId`) with the derived task status;
 * - `planner`: one row per planner child id recorded on an activity, with
 *   `start`/`end` phases for its span (legacy rows collapse to `unknown`);
 * - `worker`: one row per dispatched intent via `payload.workerSessionRef`,
 *   plus orphan worker activities whose intent was hard-deleted;
 * - `system`: engine audit activities (`kind: 'system'`).
 *
 * Old data without a ref is labeled `unknown` and `refKnown: false`; routes
 * reject steering/killing such a row because it names no host session.
 * @param {object} store - kernel store.
 * @param {object|string} taskOrId - task record or task id.
 * @param {{running?: boolean, now?: number}} [options] - live-run bit and clock override.
 * @returns {object} `{taskId, sessions, groups, counts}`.
 */
export function listSessions(store, taskOrId, options = {}) {
  const task = typeof taskOrId === 'string' ? store.getTask(taskOrId) : taskOrId
  const taskId = task?.id ?? (typeof taskOrId === 'string' ? taskOrId : null)
  if (!taskId) return emptyLedger(null)
  if (!task) return emptyLedger(taskId)

  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const activities = store.listActivities(taskId)
    .slice()
    .sort((left, right) => {
      const order = String(left.createdAt ?? '').localeCompare(String(right.createdAt ?? ''))
      return order !== 0 ? order : String(left.id ?? '').localeCompare(String(right.id ?? ''))
    })
  const nodes = store.listNodes(taskId)
  const intents = nodes.filter((node) => node.kind === 'intent')
  const taskStatus = resolveTaskStatus(task, options.running === true)
  const lastActivity = activities.at(-1) ?? null

  const main = buildSessionRow({
    role: 'main',
    ref: nonEmpty(task.sessionId),
    label: nonEmpty(task.description) ?? nonEmpty(task.target) ?? '主 Agent',
    status: taskStatus,
    startedAt: nonEmpty(task.startedAt) ?? nonEmpty(task.createdAt),
    endedAt: nonEmpty(task.finishedAt)
      ?? (TERMINAL_TASK_STATUSES.has(taskStatus) ? nonEmpty(lastActivity?.createdAt) : null),
    lastActivityAt: nonEmpty(lastActivity?.createdAt),
    lastActivity: typeof lastActivity?.text === 'string' ? lastActivity.text : null,
    activityCount: activities.length,
    now,
  })

  const planners = []
  for (const bucket of bucketBySessionRef(activities, 'planner').values()) {
    const status = plannerStatus(bucket, taskStatus)
    planners.push(buildSessionRow({
      role: 'planner',
      ref: bucket.ref,
      label: 'Planner',
      status,
      startedAt: bucket.startedAt,
      endedAt: bucket.endedAt
        ?? (TERMINAL_TASK_STATUSES.has(taskStatus) ? nonEmpty(task.finishedAt) ?? bucket.lastActivityAt : null),
      lastActivityAt: bucket.lastActivityAt,
      lastActivity: bucket.lastActivity,
      activityCount: bucket.activityCount,
      now,
    }))
  }

  const workerActivities = new Map()
  for (const activity of activities) {
    if (activity.kind !== 'worker' || typeof activity.intentId !== 'string') continue
    if (!workerActivities.has(activity.intentId)) workerActivities.set(activity.intentId, [])
    workerActivities.get(activity.intentId).push(activity)
  }

  const workers = []
  for (const intent of intents) {
    const ref = nonEmpty(intent.payload?.workerSessionRef)
    // An `open` intent with no recorded session has not been dispatched yet;
    // it is queue state, not a session row.
    if (ref === null && intent.state === 'open') continue
    const related = workerActivities.get(intent.id) ?? []
    const relatedLast = related.at(-1) ?? null
    const settled = WORKER_SETTLED_STATES.has(intent.state)
    const summary = nonEmpty(intent.payload?.summary)
    workers.push(buildSessionRow({
      role: 'worker',
      ref,
      intentId: intent.id,
      label: summary ? clipText(summary, 80) : `意图 ${String(intent.id).slice(-8)}`,
      status: intent.state,
      startedAt: nonEmpty(related[0]?.createdAt) ?? nonEmpty(intent.createdAt),
      endedAt: settled
        ? nonEmpty(intent.payload?.finishedAt)
          ?? nonEmpty(intent.payload?.settledAt)
          ?? nonEmpty(intent.updatedAt)
          ?? nonEmpty(relatedLast?.createdAt)
        : null,
      lastActivityAt: nonEmpty(relatedLast?.createdAt) ?? nonEmpty(intent.updatedAt),
      lastActivity: typeof relatedLast?.text === 'string' ? relatedLast.text : null,
      activityCount: related.length,
      now,
    }))
  }

  // A hard cancel physically removes the intent node; its worker activities
  // survive, so the session stays visible with an unknowable state.
  const orphanIntents = new Map()
  for (const [intentId, related] of workerActivities) {
    if (intents.some((intent) => intent.id === intentId)) continue
    const last = related.at(-1) ?? null
    orphanIntents.set(intentId, {
      ref: nonEmpty(related.find((activity) => nonEmpty(activity.sessionRef))?.sessionRef),
      startedAt: nonEmpty(related[0]?.createdAt),
      lastActivityAt: nonEmpty(last?.createdAt),
      lastActivity: typeof last?.text === 'string' ? last.text : null,
      activityCount: related.length,
    })
  }
  for (const [intentId, orphan] of orphanIntents) {
    workers.push(buildSessionRow({
      role: 'worker',
      ref: orphan.ref,
      intentId,
      label: `意图 ${String(intentId).slice(-8)}`,
      status: 'unknown',
      startedAt: orphan.startedAt,
      endedAt: null,
      lastActivityAt: orphan.lastActivityAt,
      lastActivity: orphan.lastActivity,
      activityCount: orphan.activityCount,
      now,
    }))
  }

  const system = []
  for (const bucket of bucketBySessionRef(activities, 'system').values()) {
    system.push(buildSessionRow({
      role: 'system',
      ref: bucket.ref,
      label: '系统审计',
      // Audit rows are append-only engine notes, not a host session with a
      // lifecycle; their span runs from the first to the last recorded note.
      status: 'unknown',
      startedAt: bucket.startedAt,
      endedAt: bucket.endedAt ?? bucket.lastActivityAt,
      lastActivityAt: bucket.lastActivityAt,
      lastActivity: bucket.lastActivity,
      activityCount: bucket.activityCount,
      now,
    }))
  }

  const groups = { main: [main], planner: planners, worker: workers, system }
  return {
    taskId,
    sessions: [...groups.main, ...groups.planner, ...groups.worker, ...groups.system],
    groups,
    counts: {
      main: groups.main.length,
      planner: groups.planner.length,
      worker: groups.worker.length,
      system: groups.system.length,
      total: groups.main.length + groups.planner.length + groups.worker.length + groups.system.length,
    },
  }
}

/**
 * Public projection of one intent node.
 * @param {object|null|undefined} node - intent node.
 * @returns {object|null} wire view.
 */
export function intentView(node) {
  if (!node || node.kind !== 'intent') return null
  return {
    id: node.id,
    state: node.state,
    summary: typeof node.payload?.summary === 'string' ? node.payload.summary : '',
    workerSessionRef: nonEmpty(node.payload?.workerSessionRef),
    note: typeof node.payload?.note === 'string' ? node.payload.note : null,
  }
}

/**
 * Remove one intent node and every edge incident to it.
 *
 * "Exclusive" here means incident: an edge has exactly two endpoints, so once
 * the intent disappears the edge can never be followed again. Edges between
 * other surviving nodes are untouched.
 * @param {object} store - kernel store.
 * @param {object} node - intent node.
 * @returns {Promise<number>} number of removed edges.
 */
async function removeIntentNode(store, node) {
  const incident = store.listEdges(node.taskId)
    .filter((edge) => edge.from === node.id || edge.to === node.id)
  for (const edge of incident) {
    await store.deleteEdge(edge.id)
  }
  await store.deleteNode(node.id)
  return incident.length
}

/**
 * Apply one intent-control body against the store.
 *
 * The state transition is always a compare-and-set from the state the caller
 * observed, so a concurrent worker settle turns the request into a 409 instead
 * of overwriting the outcome. Aborting the live worker controller is injected
 * (`hooks.abortWorker`) because only the engine owns the run map.
 * @param {object} store - kernel store.
 * @param {object} input - `{intentId, action, mode?, reason?}`.
 * @param {{abortWorker?: (taskId: string, intentId: string) => boolean}} [hooks] - engine abort hook.
 * @returns {Promise<object>} `{ok, action, mode?, intent?, intentId?, removedEdges?, aborted}`.
 */
export async function controlIntent(store, input, hooks = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new SessionError('invalid_body', 'body must be a JSON object', 400)
  }
  const unexpected = Object.keys(input)
    .filter((key) => !['intentId', 'action', 'mode', 'reason'].includes(key))
  if (unexpected.length > 0) {
    throw new SessionError(
      'invalid_body',
      `only intentId, action, mode and reason may be supplied; unexpected: ${unexpected.join(', ')}`,
      400,
    )
  }
  const intentId = nonEmpty(input.intentId)
  if (intentId === null) throw new SessionError('invalid_intent_id', 'intentId is required', 400)
  const action = typeof input.action === 'string' ? input.action : ''
  if (!INTENT_CONTROL_ACTIONS.includes(action)) {
    throw new SessionError(
      'invalid_action',
      `action must be one of ${INTENT_CONTROL_ACTIONS.join(', ')}`,
      400,
    )
  }
  if (input.reason !== undefined && typeof input.reason !== 'string') {
    throw new SessionError('invalid_reason', 'reason must be a string', 400)
  }
  const mode = input.mode === undefined ? null : input.mode
  if (mode !== null && !INTENT_CONTROL_MODES.includes(mode)) {
    throw new SessionError('invalid_mode', `mode must be one of ${INTENT_CONTROL_MODES.join(', ')}`, 400)
  }
  if (mode !== null && action !== 'cancel') {
    throw new SessionError('invalid_mode', 'mode is only valid for cancel', 400)
  }
  const reason = typeof input.reason === 'string' ? input.reason.trim() : ''

  const node = store.getNode(intentId)
  if (!node || node.kind !== 'intent') {
    throw new SessionError('unknown_intent', `unknown intent ${intentId}`, 404)
  }
  const state = node.state
  if (!canControlIntent(state, action)) {
    throw new SessionError(
      'intent_conflict',
      `intent ${intentId} cannot ${action} from state ${state}`,
      409,
    )
  }

  const abortWorker = typeof hooks.abortWorker === 'function' ? hooks.abortWorker : null
  const abort = () => (abortWorker ? abortWorker(node.taskId, intentId) === true : false)

  if (action === 'pause') {
    const won = await store.compareAndSetIntent(intentId, 'running', 'paused', {
      payload: {
        note: reason || 'paused by user',
        pausedAt: nowIso(),
        pausedBy: 'user',
      },
    })
    if (!won) {
      throw new SessionError('intent_conflict', `intent ${intentId} is no longer running`, 409)
    }
    // Abort after the CAS: a worker that observes its own signal in the catch
    // returns without settling, so the paused state is never overwritten.
    const aborted = abort()
    return { ok: true, action, intent: intentView(store.getNode(intentId)), aborted }
  }

  if (action === 'resume') {
    const won = await store.compareAndSetIntent(intentId, 'paused', 'open', {
      payload: {
        note: reason || 'resumed by user',
        resumedAt: nowIso(),
        resumedBy: 'user',
      },
    })
    if (!won) {
      throw new SessionError('intent_conflict', `intent ${intentId} is no longer paused`, 409)
    }
    return { ok: true, action, intent: intentView(store.getNode(intentId)), aborted: false }
  }

  if (action === 'rerun') {
    const won = await store.compareAndSetIntent(intentId, state, 'open', {
      payload: {
        // A rerun starts a fresh worker session; the old child id must not be
        // shown as the identity of the next execution.
        workerSessionRef: null,
        note: reason || 'rerun by user',
        rerunAt: nowIso(),
        rerunBy: 'user',
      },
    })
    if (!won) {
      throw new SessionError('intent_conflict', `intent ${intentId} can no longer be rerun`, 409)
    }
    return { ok: true, action, intent: intentView(store.getNode(intentId)), aborted: false }
  }

  // cancel
  const cancelMode = mode ?? 'soft'
  const aborted = state === 'running' ? abort() : false
  if (cancelMode === 'hard') {
    const removedEdges = await removeIntentNode(store, node)
    return {
      ok: true,
      action,
      mode: 'hard',
      intentId,
      removedEdges,
      aborted,
    }
  }
  const won = await store.compareAndSetIntent(intentId, state, 'deleted', {
    payload: {
      // `delete_reason` is the documented soft-cancel field: the node (and its
      // lineage/output) is kept, so the reason must live on the record.
      delete_reason: reason || 'deleted by user',
      deletedAt: nowIso(),
      deletedBy: 'user',
      note: reason || 'deleted by user',
    },
  })
  if (!won) {
    throw new SessionError('intent_conflict', `intent ${intentId} can no longer be deleted`, 409)
  }
  return {
    ok: true,
    action,
    mode: 'soft',
    intent: intentView(store.getNode(intentId)),
    aborted,
  }
}
