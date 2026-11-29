/** Shared task creation used by the `/explore` command and the model-facing tool. */
import { buildNode, buildTask } from './model.js'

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
