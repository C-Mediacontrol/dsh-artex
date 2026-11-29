/** Shared task creation and revival used by the command, routes and engine. */
import { buildNode, buildTask, newId, nowIso } from './model.js'
import { isTerminal } from './task-status.js'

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
 * Create one task with its origin root, initial goals, hints and spawns edges.
 * @param {object} store - kernel store.
 * @param {object} spec - sessionId, cwd, target, description, profileId, goals, hints, budget.
 * @returns {Promise<{task: object, goals: Array<{id: string, text: string}>, hints: string[], origin: object}>} creation result.
 */
export async function createTask(store, spec) {
  const task = buildTask({
    sessionId: spec.sessionId,
    cwd: spec.cwd ?? null,
    profile: spec.profileId,
    target: spec.target,
    description: spec.description,
    constraints: spec.constraints,
    scope: spec.scope,
    budget: spec.budget,
  })
  await store.putTask(task)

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
