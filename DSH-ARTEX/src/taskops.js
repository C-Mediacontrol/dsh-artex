/** Shared task creation and revival used by the command, routes and engine. */
import path from 'node:path'
import { buildEntity, buildNode, buildTask, newId, nowIso } from './model.js'
import { isTerminal } from './task-status.js'
import { SCOPE_LIMIT } from './profiles/scope.js'

/** Separator of the scope identity set (`kind<sep>key`). */
const SCOPE_SEPARATOR = '\u0000'

/**
 * Find a task's origin root fact, if the task was created with one.
 * Tasks written before the origin node existed simply have none; they are
 * never backfilled in bulk.
 * @param {object} store - kernel store.
 * @param {string} taskId - task id.
 * @returns {object|null} origin fact node or null.
 */
export function originOf(store, taskId) {
  return store
    .listNodes(taskId)
    .find((node) => node.kind === 'fact' && node.state === 'origin') ?? null
}

/**
 * Add one goal and, when the task has an origin root, link
 * `origin --spawns--> goal` so the broadcast board shows where it came from.
 * @param {object} store - kernel store.
 * @param {object} task - task record.
 * @param {string} text - goal statement.
 * @param {string} [source] - user or system.
 * @param {object|null} [origin] - known origin node; looked up when omitted.
 * @returns {Promise<object>} created goal node.
 */
export async function addGoalNode(store, task, text, source = 'user', origin) {
  const goal = buildNode({
    taskId: task.id,
    kind: 'goal',
    state: 'open',
    payload: { text, source },
  })
  await store.putNode(goal)
  const parent = origin === undefined ? originOf(store, task.id) : origin
  if (parent) {
    await store.putEdge({
      id: newId('edge'),
      taskId: task.id,
      from: parent.id,
      to: goal.id,
      relation: 'spawns',
      createdAt: nowIso(),
    })
  }
  return goal
}

/**
 * Normalize, deduplicate and cap the scope rows a task will be created with.
 *
 * Keys go through the profile's `normalizeKey`, exactly like
 * `explore_upsert_entity`, so the scope identity a task starts with and the
 * entity key a worker later reports for the same unit are the same string.
 * @param {object|null|undefined} profile - active profile.
 * @param {unknown} rows - raw scope rows.
 * @returns {Array<{kind: string, key: string}>} canonical scope rows.
 */
function normalizeScope(profile, rows) {
  const scope = []
  const seen = new Set()
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue
    if (typeof row.kind !== 'string' || typeof row.key !== 'string') continue
    const kind = row.kind.trim()
    const rawKey = row.key.trim()
    if (kind === '' || rawKey === '') continue
    const key = typeof profile?.normalizeKey === 'function'
      ? profile.normalizeKey(kind, rawKey)
      : rawKey
    if (typeof key !== 'string' || key === '') continue
    const identity = `${kind}${SCOPE_SEPARATOR}${key}`
    if (seen.has(identity)) continue
    seen.add(identity)
    scope.push({ kind, key })
    if (scope.length >= SCOPE_LIMIT) break
  }
  return scope
}

/**
 * Resolve a possibly-relative target against the task's working directory.
 *
 * The host process cwd is not the session's workspace, so resolving a relative
 * target against it would enumerate the wrong tree (or nothing). Workers read
 * paths relative to the session cwd, and the scope keys must describe the same
 * files.
 * @param {object} spec - creation spec with `target` and `cwd`.
 * @returns {string} target to enumerate; unchanged when absolute or empty.
 */
function targetForScope(spec) {
  const raw = String(spec?.target ?? '').trim()
  if (raw === '' || path.isAbsolute(raw)) return raw
  const cwd = String(spec?.cwd ?? '').trim()
  return cwd === '' ? raw : path.resolve(cwd, raw)
}

/**
 * Resolve the scope a new task starts with.
 *
 * An explicit `spec.scope` wins (a caller that already knows its units), then
 * the profile enumerates the target. Any enumeration failure — a missing
 * target, an unreadable tree — must never block task creation: the task is
 * created with no scope instead, and coverage reports N/A until units are
 * registered.
 * @param {object|null|undefined} profile - active profile.
 * @param {object} spec - creation spec.
 * @returns {Promise<Array<{kind: string, key: string}>>} scope rows.
 */
async function resolveScope(profile, spec) {
  if (Array.isArray(spec?.scope) && spec.scope.length > 0) {
    return normalizeScope(profile, spec.scope)
  }
  if (typeof profile?.scopeFor !== 'function') return []
  try {
    return normalizeScope(profile, await profile.scopeFor(targetForScope(spec)))
  } catch {
    return []
  }
}

/**
 * Register one entity per scope unit, so the task's coverage denominator is
 * usable from the first snapshot instead of waiting for a worker to report the
 * same key. Existing entities are kept (a re-created task never duplicates one).
 * @param {object} store - kernel store.
 * @param {object} task - task record.
 * @param {Array<{kind: string, key: string}>} scope - canonical scope rows.
 * @returns {Promise<void>} completion.
 */
async function registerScopeEntities(store, task, scope) {
  // One listEntities read instead of a findEntity scan per row: a 2000-file
  // scope would otherwise rescan the whole entity table 2000 times.
  const known = new Set(
    store.listEntities(task.id).map((entity) => `${entity.kind}${SCOPE_SEPARATOR}${entity.key}`),
  )
  for (const row of scope) {
    const identity = `${row.kind}${SCOPE_SEPARATOR}${row.key}`
    if (known.has(identity)) continue
    known.add(identity)
    await store.putEntity(buildEntity({ taskId: task.id, kind: row.kind, key: row.key }))
  }
}

/**
 * Materialize scope entities gradually, after the task exists and the caller
 * has returned. Task creation must not wait on hundreds of durable writes;
 * coverage already reads `task.scope`, and the asset list fills in as batches
 * land. Batches yield to the event loop so the planner and UI stay responsive.
 * @param {object} store - kernel store.
 * @param {object} task - created task.
 * @param {Array<{kind: string, key: string}>} scope - canonical scope rows.
 * @returns {void}
 */
function seedScopeInBackground(store, task, scope) {
  const BATCH = 10
  // Start only after the caller has had a chance to answer: the first durable
  // write must not sit between task creation and the HTTP/command response.
  setTimeout(() => {
    void (async () => {
      const known = new Set(
        store.listEntities(task.id).map((entity) => `${entity.kind}${SCOPE_SEPARATOR}${entity.key}`),
      )
      for (let index = 0; index < scope.length; index += BATCH) {
        for (const row of scope.slice(index, index + BATCH)) {
          const identity = `${row.kind}${SCOPE_SEPARATOR}${row.key}`
          if (known.has(identity)) continue
          known.add(identity)
          await store.putEntity(buildEntity({ taskId: task.id, kind: row.kind, key: row.key }))
        }
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
    })().catch(() => {})
  }, 5000)
}

/**
 * Create one task with its origin root, initial goals, hints and spawns edges.
 *
 * The scope is resolved first (`profile.scopeFor(target)` unless the caller
 * supplied one), then written on the task row and registered as entities. Scope
 * enumeration is best-effort: a failure yields an empty scope and the task is
 * still created (coverage then reports `denominator: 0`/`pct: null`).
 * @param {object} store - kernel store.
 * @param {object} spec - sessionId, cwd, target, description, profileId, profile, goals, hints, budget.
 *   `profile` is the active profile object (the same one `scopeFor` lives on);
 *   without it no automatic scope is enumerated.
 * @returns {Promise<{task: object, goals: Array<{id: string, text: string}>, hints: string[], origin: object}>} creation result.
 */
export async function createTask(store, spec) {
  const scope = await resolveScope(spec?.profile, spec)
  const task = buildTask({
    sessionId: spec.sessionId,
    cwd: spec.cwd ?? null,
    profile: spec.profileId,
    target: spec.target,
    description: spec.description,
    constraints: spec.constraints,
    scope,
    budget: spec.budget,
  })
  await store.putTask(task)

  // Eager entities are a UI convenience, not a requirement (coverage reads the
  // declared scope). Only tiny scopes are seeded; a large task must not pay
  // hundreds of durable writes before its planner starts.
  if (scope.length <= 5) {
    try {
      await registerScopeEntities(store, task, scope)
    } catch {
      // The task still starts; workers materialize entities later.
    }
  } else {
    seedScopeInBackground(store, task, scope)
  }

  // Every task gets exactly one root fact (spec §2.2/D10). The summary falls
  // back to the target when no description was supplied.
  const origin = buildNode({
    taskId: task.id,
    kind: 'fact',
    state: 'origin',
    payload: { summary: task.description || task.target },
  })
  await store.putNode(origin)

  const goals = []
  for (const text of spec.goals ?? []) {
    const goal = await addGoalNode(store, task, text, spec.source ?? 'user', origin)
    goals.push({ id: goal.id, text })
  }

  const hints = Array.isArray(spec.hints) ? spec.hints.filter(Boolean) : []
  for (const text of hints) {
    await store.putNode(buildNode({
      taskId: task.id,
      kind: 'hint',
      state: 'open',
      payload: { text, source: spec.source ?? 'user' },
    }))
  }

  return { task, goals, hints, origin }
}

/**
 * Resurrect one terminal task so a new goal, a resume or a route write can run
 * it again.
 *
 * Revival opens a fresh run window: `rounds` restarts at 0, `startedAt` is
 * reset so the wallclock deadline is recomputed from now, and every terminal
 * marker is cleared. When the task settled because a round or intent budget was
 * exhausted, that budget is extended (`rounds + oldMaxRounds`,
 * `intentCount + oldMaxIntents`) so the revived task cannot hit the same cap
 * immediately. Non-terminal tasks are returned unchanged.
 *
 * The write goes through `store.mutateTask`, so the run window is rebuilt from
 * the latest row inside the per-task queue: a concurrent settle, round bump or
 * route edit cannot be clobbered by a stale revive snapshot, and a task that
 * another writer already revived is returned as it now stands.
 * @param {object} store - kernel store.
 * @param {object} task - task record, possibly legacy.
 * @returns {Promise<object>} current or revived task.
 */
export async function reviveTask(store, task) {
  const current = store.getTask(task?.id) ?? task
  if (!current) return current
  if (!isTerminal(current)) return current

  const now = nowIso()
  const revived = await store.mutateTask(current.id, (latest) => {
    if (!isTerminal(latest)) return null
    const oldBudget = latest.budget ?? {}
    const budget = { ...oldBudget }
    const rounds = Number(latest.rounds) || 0
    const maxRounds = Number(oldBudget.maxRounds)
    const maxIntents = Number(oldBudget.maxIntents)
    const intentCount = store.listNodes(latest.id)
      .filter((node) => node.kind === 'intent').length

    // A terminal `done` at the cap means the budget, not the work, stopped the
    // run. `timeout` is handled by the startedAt reset instead.
    const roundsExhausted = latest.stoppedReason === 'max_rounds'
      || (latest.status === 'done' && Number.isFinite(maxRounds) && rounds >= maxRounds)
    const intentsExhausted = latest.stoppedReason === 'max_intents'
      || (latest.status === 'done' && Number.isFinite(maxIntents) && intentCount >= maxIntents)
    if (roundsExhausted && Number.isFinite(maxRounds)) budget.maxRounds = rounds + maxRounds
    if (intentsExhausted && Number.isFinite(maxIntents)) budget.maxIntents = intentCount + maxIntents

    return {
      status: 'created',
      paused: false,
      queued: false,
      // Compatibility mirror for pre-derived-status readers.
      state: 'created',
      rounds: 0,
      startedAt: now,
      finishedAt: null,
      stoppedReason: null,
      reportPath: null,
      budget,
      updatedAt: now,
    }
  })
  return revived ?? store.getTask(current.id) ?? current
}
