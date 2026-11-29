/** Planner loop for one exploration task. Workers are planner-owned children. */
import { mkdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { isObservationFact, newId, nowIso } from './model.js'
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
      // Resume reopens the claims an explicit pause parked. Best effort: a
      // storage hiccup must not strand an otherwise valid run.
      await reopenPausedIntents(store, taskId).catch(() => {})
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
        if (node.kind !== 'intent' || node.state !== 'running') continue
        await store.compareAndSetIntent(node.id, 'running', 'paused', {
          payload: { note: 'task paused', pausedAt: nowIso() },
        })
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

/**
 * Reopen claims parked by an explicit pause. `running` claims are paused while
 * the task is paused (they may have been interrupted mid-flight); starting the
 * task again makes them claimable instead of leaving them stranded.
 * @param {object} store - kernel store.
 * @param {string} taskId - task id.
 * @returns {Promise<void>} completion.
 */
async function reopenPausedIntents(store, taskId) {
  for (const node of store.listNodes(taskId)) {
    if (node.kind !== 'intent' || node.state !== 'paused') continue
    await store.compareAndSetIntent(node.id, 'paused', 'open', {
      payload: { note: 'task resumed', resumedAt: nowIso() },
    })
  }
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

    // Only `open` claims are dispatchable. Reads normalize legacy `queued`
    // rows to `open`, so an old frontier still drains without a bulk rewrite.
    const frontier = store.listNodes(task.id)
      .filter((node) => node.kind === 'intent' && node.state === 'open')
      .sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt)))
    const limit = Math.max(1, Math.min(16, task.budget.workers || 1))
    while (run.workers.size < limit && frontier.length > 0) {
      const intent = frontier.shift()
      dispatchWorker(state, store, run, task, intent)
    }
    if (run.workers.size > 0) {
      await waitForWorkers(run.workers)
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
 * Spawn one worker for an open intent, as a direct child of the task session.
 * Claiming goes through the store's compare-and-set, so two dispatchers (or a
 * stale frontier snapshot) cannot both own the same intent.
 * @param {object} state - plugin state.
 * @param {object} store - kernel store.
 * @param {object} run - engine run.
 * @param {object} task - task record.
 * @param {object} intent - open intent.
 * @returns {void}
 */
function dispatchWorker(state, store, run, task, intent) {
  const profile = state.profiles[task.profile] ?? {}
  const job = (async () => {
    let claimed
    try {
      claimed = await store.compareAndSetIntent(intent.id, 'open', 'running', {
        payload: { claimedBy: run.taskId, heartbeatAt: nowIso() },
      })
    } catch {
      // A failed claim write leaves the intent open for the next round.
      return
    }
    // Another dispatcher won the race; it owns the intent and its outcome.
    if (!claimed) return
    const current = store.getNode(intent.id) ?? intent
    // The composed signal carries whichever deadline fired first, so a worker
    // timeout is still recognizable when the host surfaces it as an AbortError.
    const signal = AbortSignal.any([run.controller.signal, AbortSignal.timeout(WORKER_TIMEOUT_MS)])

    try {
      await recordActivity(store, task.id, 'worker', `dispatch ${intent.id}`, intent.id)
      const activation = await state.ctx.subagents.startActivation({
        provider: 'spawn',
        label: 'explore-worker',
        prompt: [{ type: 'text', text: workerPrompt(profile, task, current) }],
        parent: run.agent,
        signal,
        delivery: 'caller',
        maxDepth: ACTIVATION_MAX_DEPTH,
      })
      await activation.result
      await recordActivity(store, task.id, 'worker', `finished ${intent.id}`, intent.id)
      // A stop/pause/finish sweep owns the claim's state; do not turn a late
      // completion into a worker verdict after the task settled.
      if (run.controller.signal.aborted) return
      // A worker that settles without finish_work produced no usable result.
      await settleIntent(store, intent.id, 'blocked', 'worker finished without finish_work').catch(() => {})
    } catch (error) {
      await recordActivity(store, task.id, 'worker', `failed ${intent.id}: ${error?.message ?? error}`, intent.id)
      // Pause/stop/shutdown/task-finish own the state of an aborted run; this
      // job must not overwrite it with a worker verdict.
      if (run.controller.signal.aborted) return
      const timedOut = error?.name === 'TimeoutError' || signal.reason?.name === 'TimeoutError'
      await settleIntent(
        store,
        intent.id,
        timedOut ? 'exhausted' : 'blocked',
        timedOut ? 'worker timed out' : `worker error: ${error?.message ?? error}`,
      ).catch(() => {})
    }
  })()
  let tracked
  tracked = job.finally(() => run.workers.delete(tracked))
  run.workers.add(tracked)
}

/**
 * Settle a still-running claim with a CAS, so a worker that finished through
 * `explore_finish_work` (or an engine finish sweep) is never overwritten.
 * @param {object} store - kernel store.
 * @param {string} intentId - intent node id.
 * @param {string} next - canonical next state.
 * @param {string} note - short reason stored on the payload.
 * @returns {Promise<boolean>} true when this caller moved the claim.
 */
async function settleIntent(store, intentId, next, note) {
  return store.compareAndSetIntent(intentId, 'running', next, {
    payload: { note, settledAt: nowIso() },
  })
}

/**
 * Wait until one worker settles, waking at the heartbeat interval so task
 * state (pause/stop/terminal) is re-read even while a worker hangs. The timer
 * is cleared on settle so a finished run leaves no pending handle behind.
 * @param {Set<Promise<unknown>>} workers - tracked worker jobs.
 * @returns {Promise<void>} completion when a worker settles or the heartbeat fires.
 */
async function waitForWorkers(workers) {
  let timer
  const heartbeat = new Promise((resolve) => {
    timer = setTimeout(resolve, HEARTBEAT_MS)
  })
  try {
    await Promise.race([...workers, heartbeat])
  } finally {
    clearTimeout(timer)
  }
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
    facts: nodes.filter(isObservationFact).length,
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
      // The origin root is a fact node but not an observation conclusion.
      facts: nodes.filter(isObservationFact).length,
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
    recentFacts: nodes.filter((node) => isObservationFact(node) && !hidden.has(node.id))
      .slice(-8)
      .map((node) => ({ id: node.id, summary: node.payload?.summary })),
    recentFindings: visible('finding').slice(-8).map((node) => ({ id: node.id, title: node.payload?.title })),
    hints: pick('hint').map((node) => node.payload?.text),
  }
}

function progressOf(store, taskId) {
  const nodes = store.listNodes(taskId)
  return {
    facts: nodes.filter(isObservationFact).length,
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

  // Any unsettled claim stops with the task: dispatched, planned or parked by
  // a pause. The CAS keeps a worker that settled first (done/blocked/...).
  for (const node of store.listNodes(task.id)) {
    if (node.kind !== 'intent') continue
    if (node.state !== 'open' && node.state !== 'running' && node.state !== 'paused') continue
    const where = node.state === 'open' ? ' before dispatch' : ''
    await store.compareAndSetIntent(node.id, node.state, 'stopped', {
      payload: { note: `task ${status}${where}: ${reason}` },
    }).catch(() => {})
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
    const facts = nodes.filter(isObservationFact).length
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
