/** Shared task creation and revival used by the command, routes and engine. */
import { buildNode, buildTask, nowIso } from './model.js'
import { isTerminal } from './task-status.js'

/**
 * Create one task with its initial goals and hints.
 * @param {object} store - kernel store.
 * @param {object} spec - sessionId, cwd, target, profileId, goals, hints, budget.
 * @returns {Promise<{task: object, goals: Array<{id: string, text: string}>, hints: string[]}>} creation result.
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

  const goals = []
  for (const text of spec.goals ?? []) {
    const goal = buildNode({
      taskId: task.id,
      kind: 'goal',
      state: 'open',
      payload: { text, source: spec.source ?? 'user' },
    })
    await store.putNode(goal)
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

  return { task, goals, hints }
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
 * @param {object} store - kernel store.
 * @param {object} task - task record, possibly legacy.
 * @returns {Promise<object>} current or revived task.
 */
export async function reviveTask(store, task) {
  const current = store.getTask(task.id) ?? task
  if (!isTerminal(current)) return current

  const now = nowIso()
  const oldBudget = current.budget ?? {}
  const budget = { ...oldBudget }
  const rounds = Number(current.rounds) || 0
  const maxRounds = Number(oldBudget.maxRounds)
  const maxIntents = Number(oldBudget.maxIntents)
  const intentCount = store.listNodes(current.id)
    .filter((node) => node.kind === 'intent').length

  // A terminal `done` at the cap means the budget, not the work, stopped the
  // run. `timeout` is handled by the startedAt reset instead.
  const roundsExhausted = current.stoppedReason === 'max_rounds'
    || (current.status === 'done' && Number.isFinite(maxRounds) && rounds >= maxRounds)
  const intentsExhausted = current.stoppedReason === 'max_intents'
    || (current.status === 'done' && Number.isFinite(maxIntents) && intentCount >= maxIntents)
  if (roundsExhausted && Number.isFinite(maxRounds)) budget.maxRounds = rounds + maxRounds
  if (intentsExhausted && Number.isFinite(maxIntents)) budget.maxIntents = intentCount + maxIntents

  const revived = {
    ...current,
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
  await store.putTask(revived)
  return revived
}
