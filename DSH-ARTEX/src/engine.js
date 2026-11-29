/** Planner loop for one exploration task. Workers are planner-owned children. */
import { mkdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { newId, nowIso } from './model.js'
import { snapshotOf } from './snapshot.js'
import { plannerPrompt, workerPrompt } from './prompts.js'
import { compactTask } from './digest.js'
import { isTerminal } from './task-status.js'

const STEP_TIMEOUT_MS = 30 * 60 * 1000
const WORKER_TIMEOUT_MS = 15 * 60 * 1000
const HEARTBEAT_MS = 30 * 1000
// Explicit depth so a task started inside a delegated session can still spawn
// planner (n+1) and worker (n+2); the host's configured default applies only
// to callers that omit their own depth.
const ACTIVATION_MAX_DEPTH = 4

/**
 * Create the per-task engine. Each run owns an AbortController and is removed
 * from the registry when its loop settles.
 * @param {object} state - plugin state (ctx, settings, profiles, storePromise).
 * @returns {{start: Function, stop: Function, running: Function, shutdown: Function}} engine API.
 */
export function createEngine(state) {
  const runs = new Map()

  /**
   * Start the planner loop for one task.
   *
   * The coarse `status` is guarded here: a terminal or paused task never gets
   * a run. The legacy `state` mirror is moved to `running` in the same write
   * that reserves the run, so old serializers keep showing live progress.
   * @param {string} taskId - task id.
   * @param {object} agent - task session agent.
   * @returns {Promise<boolean>} true when a run was started.
   */
  async function start(taskId, agent) {
    if (!agent) return false
    // A pause aborts the run first and its loop may not have settled yet (a
    // subagent can ignore the signal). Such a run is a zombie: replace it so
    // resume can actually run instead of being rejected by a stale entry.
    const existing = runs.get(taskId)
    if (existing && !existing.controller.signal.aborted) return false
    try {
      const store = await state.storePromise
      const task = store.getTask(taskId)
      if (!task || isTerminal(task) || task.paused) return false
      const pending = runs.get(taskId)
      if (pending && !pending.controller.signal.aborted) return false
      if (pending) runs.delete(taskId)
      const controller = new AbortController()
      const run = { taskId, agent, controller, workers: new Set() }
      runs.set(taskId, run)
      try {
        await store.putTask({
          ...task,
          status: task.status ?? 'created',
          state: 'running',
          queued: false,
          updatedAt: nowIso(),
        })
      } catch (error) {
        // Only drop this reservation: a failed write must not delete a
        // replacement run that took over after this one was aborted.
        if (runs.get(taskId) === run) runs.delete(taskId)
        throw error
      }
      loop(state, run)
        .catch((error) => fail(state, run, error))
        // Only remove this exact run: a zombie's late settle must not delete
        // the replacement registered by resume.
        .finally(() => {
          if (runs.get(taskId) === run) runs.delete(taskId)
        })
      return true
    } catch {
      // A failed read/write must not leave a half-reserved run behind.
      return false
    }
  }

  function stop(taskId) {
    const run = runs.get(taskId)
    if (run) run.controller.abort()
  }

  /**
   * Pause one task: abort its run, hand running claims back to the queue, and
   * persist the paused bit. The coarse status stays non-terminal so
   * `/explore resume` can restart it.
   * @param {string} taskId - task id.
   * @returns {Promise<object|null>} updated task, or null when unknown.
   */
  async function pause(taskId) {
    const run = runs.get(taskId)
    if (run) run.controller.abort()
    try {
      const store = await state.storePromise
      const task = store.getTask(taskId)
      if (!task) return null
      for (const node of store.listNodes(taskId)) {
        if (node.kind === 'intent' && node.state === 'running') {
          await store.putNode({ ...node, state: 'queued', updatedAt: nowIso() })
        }
      }
      const updated = {
        ...task,
        paused: true,
        queued: false,
        state: isTerminal(task) ? task.state : 'paused',
        updatedAt: nowIso(),
      }
      await store.putTask(updated)
      return updated
    } catch {
      return null
    }
  }

  async function finalize(taskId, nextState, reason) {
    const store = await state.storePromise
    const task = store.getTask(taskId)
    if (!task) return null
    if (isTerminal(task)) return task.reportPath ?? null
    // An explicit stop/abort wins over a paused bit, unlike an engine settle.
    await finish(state, store, task, nextState, reason, null, { force: true })
    return store.getTask(taskId)?.reportPath ?? null
  }

  function running(taskId) {
    return runs.has(taskId)
  }

  function shutdown() {
    for (const run of runs.values()) run.controller.abort()
    runs.clear()
  }

  return { start, stop, running, pause, finalize, shutdown }
}

async function loop(state, run) {
  const store = await state.storePromise
  const initial = store.getTask(run.taskId)
  if (!initial) return
  // Wallclock budget runs from the current run window. Revival resets
  // startedAt, so a task revived after a timeout gets a fresh deadline; legacy
  // rows without startedAt fall back to createdAt.
  const anchor = Date.parse(initial.startedAt ?? initial.createdAt)
  const maxWallclockMs = Number(initial.budget?.maxWallclockMs)
  const deadline = maxWallclockMs > 0 && Number.isFinite(anchor)
    ? anchor + maxWallclockMs
    : Number.POSITIVE_INFINITY
  const noProgressLimit = Number.isFinite(state.settings?.noProgressRounds)
    ? state.settings.noProgressRounds
    : 3
  let noProgress = 0

  for (;;) {
    const task = store.getTask(run.taskId)
    if (!task || isTerminal(task) || task.paused || run.controller.signal.aborted) return
    if (Date.now() > deadline) {
      await finish(state, store, task, 'timeout', 'wallclock', run.agent)
      return
    }

    const queued = store.listNodes(task.id)
      .filter((node) => node.kind === 'intent' && node.state === 'queued')
      .sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt)))
    const limit = Math.max(1, Math.min(16, task.budget.workers || 1))
    while (run.workers.size < limit && queued.length > 0) {
      const intent = queued.shift()
      dispatchWorker(state, store, run, task, intent)
    }
    if (run.workers.size > 0) {
      await Promise.race([...run.workers, delay(HEARTBEAT_MS)])
      continue
    }

    // Frontier is empty: wake the planner for the next wave.
    if (task.rounds >= task.budget.maxRounds) {
      await finish(state, store, task, 'done', 'max_rounds', run.agent)
      return
    }
    const intentCount = store.listNodes(task.id).filter((node) => node.kind === 'intent').length
    if (intentCount >= task.budget.maxIntents) {
      await finish(state, store, task, 'done', 'max_intents', run.agent)
      return
    }

    const profile = state.profiles[task.profile] ?? {}
    const before = progressSignature(state, store, task, profile)
    await store.putTask({ ...task, rounds: task.rounds + 1, updatedAt: nowIso() })
    await recordActivity(store, task.id, 'planner', `round ${task.rounds + 1} start`)
    await activatePlan(state, run, task, profile, store)
    await recordActivity(store, task.id, 'planner', `round ${task.rounds + 1} end`)
    const current = store.getTask(run.taskId)
    if (!current || isTerminal(current) || current.paused || run.controller.signal.aborted) return
    if (state.settings?.digest !== false) {
      await compactTask(store, current, { threshold: state.settings?.digestThreshold }).catch(() => {})
    }
    if (goalsProven(store, task.id)) {
      await finish(state, store, current, 'done', 'goals_proven', run.agent)
      return
    }

    const after = progressSignature(state, store, current, profile)
    if (after === before) {
      noProgress += 1
      if (noProgress >= noProgressLimit) {
        await finish(state, store, current, 'done', 'no_progress', run.agent)
        return
      }
    } else {
      noProgress = 0
    }
  }
}

/**
 * Spawn one worker for a queued intent, as a direct child of the task session.
 * @param {object} state - plugin state.
 * @param {object} store - kernel store.
 * @param {object} run - engine run.
 * @param {object} task - task record.
 * @param {object} intent - queued intent.
 * @returns {void}
 */
function dispatchWorker(state, store, run, task, intent) {
  const profile = state.profiles[task.profile] ?? {}
  const claimed = {
    ...intent,
    state: 'running',
    payload: { ...intent.payload, claimedBy: run.taskId, heartbeatAt: nowIso() },
    updatedAt: nowIso(),
  }
  const job = (async () => {
    try {
      await store.putNode(claimed)
      await recordActivity(store, task.id, 'worker', `dispatch ${intent.id}`, intent.id)
      const signal = AbortSignal.any([run.controller.signal, AbortSignal.timeout(WORKER_TIMEOUT_MS)])
      const activation = await state.ctx.subagents.startActivation({
        provider: 'spawn',
        label: 'explore-worker',
        prompt: [{ type: 'text', text: workerPrompt(profile, task, claimed) }],
        parent: run.agent,
        signal,
        delivery: 'caller',
        maxDepth: ACTIVATION_MAX_DEPTH,
      })
      await activation.result
      await recordActivity(store, task.id, 'worker', `finished ${intent.id}`, intent.id)
      const settled = store.getNode(intent.id)
      if (settled && settled.state === 'running') {
        await store.putNode({
          ...settled,
          state: 'failed',
          payload: { ...settled.payload, note: 'worker finished without finish_work' },
          updatedAt: nowIso(),
        })
      }
    } catch (error) {
      await recordActivity(store, task.id, 'worker', `failed ${intent.id}: ${error?.message ?? error}`, intent.id)
      const failed = store.getNode(intent.id)
      if (failed && failed.state === 'running') {
        await store.putNode({
          ...failed,
          state: 'failed',
          payload: { ...failed.payload, note: `worker error: ${error?.message ?? error}` },
          updatedAt: nowIso(),
        })
      }
    }
  })()
  let tracked
  tracked = job.finally(() => run.workers.delete(tracked))
  run.workers.add(tracked)
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Append one bounded activity record for observability.
 * @param {object} store - kernel store.
 * @param {string} taskId - task id.
 * @param {string} kind - planner/worker/engine.
 * @param {string} text - short description.
 * @param {string} [intentId] - related intent.
 * @returns {Promise<void>} completion.
 */
async function recordActivity(store, taskId, kind, text, intentId) {
  try {
    if (store.listActivities(taskId).length >= 400) return
    await store.putActivity({
      id: newId('act'),
      taskId,
      intentId: intentId ?? null,
      kind,
      text,
      createdAt: nowIso(),
    })
  } catch {
    // Activity is diagnostic; never block the exploration loop.
  }
}

function progressSignature(state, store, task, profile) {
  const nodes = store.listNodes(task.id)
  const counts = {
    facts: nodes.filter((node) => node.kind === 'fact').length,
    findings: nodes.filter((node) => node.kind === 'finding').length,
    entities: store.listEntities(task.id).length,
    proven: nodes.filter((node) => node.kind === 'goal' && node.state === 'proven').length,
    digests: nodes.filter((node) => node.kind === 'digest').length,
    covered: snapshotOf(store, task, profile).coverage?.covered ?? 0,
  }
  return JSON.stringify(counts)
}

async function activatePlan(state, run, task, profile, store) {
  const subagents = state.ctx.subagents
  if (!subagents) throw new Error('subagents service is unavailable')
  const signal = AbortSignal.any([run.controller.signal, AbortSignal.timeout(STEP_TIMEOUT_MS)])
  const activation = await subagents.startActivation({
    provider: 'spawn',
    label: 'explore-planner',
    prompt: [{ type: 'text', text: plannerPrompt(profile, task, overviewOf(store, task)) }],
    parent: run.agent,
    signal,
    delivery: 'caller',
    maxDepth: ACTIVATION_MAX_DEPTH,
  })
  await activation.result
}

async function activate(state, run, role, prompt) {
  const subagents = state.ctx.subagents
  if (!subagents) throw new Error('subagents service is unavailable')
  const signal = AbortSignal.any([run.controller.signal, AbortSignal.timeout(STEP_TIMEOUT_MS)])
  const activation = await subagents.startActivation({
    provider: 'spawn',
    label: `explore-${role}`,
    prompt: [{ type: 'text', text: prompt }],
    parent: run.agent,
    signal,
    delivery: 'caller',
    maxDepth: ACTIVATION_MAX_DEPTH,
  })
  await activation.result
}

function overviewOf(store, task) {
  const nodes = store.listNodes(task.id)
  const pick = (kind) => nodes.filter((node) => node.kind === kind)
  const digests = pick('digest').filter((node) => node.state === 'active')
  const digestIds = new Set(digests.map((node) => node.id))
  const hidden = new Set()
  for (const edge of store.listEdges(task.id)) {
    if (edge.relation === 'covers' && digestIds.has(edge.from)) hidden.add(edge.to)
  }
  const visible = (kind) => pick(kind).filter((node) => !hidden.has(node.id))
  return {
    task: {
      id: task.id,
      target: task.target,
      profile: task.profile,
      state: task.state,
      rounds: task.rounds,
      budget: task.budget,
    },
    goals: pick('goal').map((node) => ({ id: node.id, state: node.state, text: node.payload?.text })),
    todo: task.todo,
    counts: {
      intents: pick('intent').length,
      facts: pick('fact').length,
      findings: pick('finding').length,
      hints: pick('hint').length,
      digests: digests.length,
      hidden: hidden.size,
      entities: store.listEntities(task.id).length,
    },
    digests: digests.map((node) => ({
      id: node.id,
      summary: node.payload?.summary,
      members: node.payload?.counts ?? null,
    })),
    recentFacts: visible('fact').slice(-8).map((node) => ({ id: node.id, summary: node.payload?.summary })),
    recentFindings: visible('finding').slice(-8).map((node) => ({ id: node.id, title: node.payload?.title })),
    hints: pick('hint').map((node) => node.payload?.text),
  }
}

function progressOf(store, taskId) {
  const nodes = store.listNodes(taskId)
  return {
    facts: nodes.filter((node) => node.kind === 'fact').length,
    findings: nodes.filter((node) => node.kind === 'finding').length,
    entities: store.listEntities(taskId).length,
  }
}

function goalsProven(store, taskId) {
  // A goal the user deleted is abandoned; it must not keep a task alive.
  const goals = store.listNodes(taskId).filter((node) => node.kind === 'goal' && node.state !== 'abandoned')
  return goals.length > 0 && goals.every((goal) => goal.state === 'proven')
}

async function finish(state, store, task, nextState, reason, agent, { force = false } = {}) {
  if (!task) return
  // Re-read: a concurrent pause/stop (or another settle path) owns the task
  // state, so a stale settle must not overwrite it or emit a duplicate report.
  // An explicit finalize (stop) passes `force` because the human action wins.
  const latest = store.getTask(task.id)
  if (!latest || isTerminal(latest) || (!force && latest.paused)) return
  task = latest
  const status = nextState === 'failed' || nextState === 'timeout' ? nextState : 'done'

  // Any claim still open when the task settles must not linger: running claims
  // fail/stop, and planned-but-never-dispatched intents stop with the task.
  const runningState = status === 'done' ? 'failed' : 'stopped'
  for (const node of store.listNodes(task.id)) {
    if (node.kind !== 'intent') continue
    if (node.state === 'running') {
      await store.putNode({
        ...node,
        state: runningState,
        payload: { ...node.payload, note: `task ${status}: ${reason}` },
        updatedAt: nowIso(),
      })
    } else if (node.state === 'queued') {
      await store.putNode({
        ...node,
        state: 'stopped',
        payload: { ...node.payload, note: `task ${status} before dispatch: ${reason}` },
        updatedAt: nowIso(),
      })
    }
  }

  let updated = {
    ...task,
    status,
    // Compatibility mirror for snapshot/report readers from before the
    // derived-status model; the coarse status above stays authoritative.
    state: status,
    paused: false,
    queued: false,
    stoppedReason: reason,
    finishedAt: nowIso(),
    updatedAt: nowIso(),
  }
  let reportPath = null

  if (state.settings?.digest !== false) {
    await compactTask(store, task, { threshold: state.settings?.digestThreshold }).catch(() => {})
  }

  try {
    const profile = state.profiles?.[task.profile]
    if (profile?.report) {
      const snapshot = { ...snapshotOf(store, task, profile), nodes: store.listNodes(task.id) }
      const markdown = profile.report(
        { ...task, status, state: status, paused: false, queued: false, stoppedReason: reason },
        snapshot,
      )
      const dir = state.settings?.reportDir || defaultReportDir()
      await mkdir(dir, { recursive: true })
      reportPath = path.join(dir, `${task.id}.md`)
      await writeFile(reportPath, `${markdown}\n`, 'utf8')
      updated.reportPath = reportPath
    }
  } catch {
    // The task still settles; a report failure is reported through nothing else.
  }

  await store.putTask(updated)

  if (agent) {
    const nodes = store.listNodes(task.id)
    const findings = nodes.filter((node) => node.kind === 'finding').length
    const facts = nodes.filter((node) => node.kind === 'fact').length
    try {
      agent.inject({
        content: [{
          type: 'text',
          text: `（探索引擎）任务 ${task.id} 已结束：状态 ${status}，原因 ${reason}；`
            + `${facts} 条事实、${findings} 条发现。`
            + (reportPath ? `报告：${reportPath}` : '')
            + '需要细节时用 explore_overview 或 /explore status。',
        }],
        source: { kind: 'explore', form: 'task-finished' },
      })
    } catch {
      // Context injection is best-effort; the task record is authoritative.
    }
  }
}

/**
 * Default report directory, outside the audited workspace.
 * @returns {string} absolute directory.
 */
function defaultReportDir() {
  return path.join(os.homedir(), '.dsh', 'storages', 'dsh_explore_reports')
}

async function fail(state, run, error) {
  try {
    // A pause/stop/shutdown abort is not an engine failure: those paths own the
    // task's next state, and marking them failed would break resume and stop.
    if (run.controller.signal.aborted) return
    const store = await state.storePromise
    const task = store.getTask(run.taskId)
    if (!task || isTerminal(task) || task.paused) return
    await finish(state, store, task, 'failed', `engine error: ${error?.message ?? error}`, null)
  } catch {
    // Storage itself failed; nothing left to record.
  }
}
