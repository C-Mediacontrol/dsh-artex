/** Planner loop for one exploration task. Workers are planner-owned children. */
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { isObservationFact, newId, nowIso } from './model.js'
import { snapshotOf } from './snapshot.js'
import { plannerPrompt, verifierPrompt, workerPrompt } from './prompts.js'
import { compactTask } from './digest.js'
import { getFinding } from './findings.js'
import { findingViews } from './report.js'
import { RetestError, finishRetest, startRetest as startRetestRecord } from './retests.js'
import { isTerminal } from './task-status.js'

const STEP_TIMEOUT_MS = 30 * 60 * 1000
const WORKER_TIMEOUT_MS = 15 * 60 * 1000
// A verifier is a minimal review round, not a full exploration pass; it gets the
// same ceiling as one worker.
const RETEST_TIMEOUT_MS = 15 * 60 * 1000
const HEARTBEAT_MS = 30 * 1000
// Explicit depth so a task started inside a delegated session can still spawn
// planner (n+1) and worker (n+2); the host's configured default applies only
// to callers that omit their own depth.
const ACTIVATION_MAX_DEPTH = 4

/**
 * Create the per-task engine. Each run owns an AbortController and is removed
 * from the registry when its loop settles.
 * @param {object} state - plugin state (ctx, settings, profiles, storePromise).
 * @returns {{start: Function, stop: Function, running: Function, pause: Function, finalize: Function, startRetest: Function, abortWorker: Function, shutdown: Function}} engine API.
 */
export function createEngine(state) {
  const runs = new Map()
  // Independent verifier sessions never enter `runs`/`run.workers`, so a retest
  // does not consume worker concurrency. There is no separate verifier
  // registry: the retest row's `pending → running` transition (serialized per
  // finding inside retests.js) is the duplicate-dispatch guard, and the
  // lifecycle controller cancels every live verifier when the plugin unloads.
  const lifecycle = new AbortController()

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
      const run = {
        taskId,
        agent,
        controller,
        workers: new Set(),
        // One intent-level controller per in-flight worker so the sessions tab
        // can pause exactly one intent without aborting the whole task run.
        workerControllers: new Map(),
      }
      runs.set(taskId, run)
      let reserved
      try {
        // The reservation is a targeted merge, not a whole-row rewrite: a
        // concurrent scope/constraint edit or a settle may land between the
        // read above and this write, and must survive it. The terminal/paused
        // check runs again inside the per-task queue for the same reason.
        reserved = await store.mutateTask(taskId, (current) => (
          isTerminal(current) || current.paused
            ? null
            : { status: current.status ?? 'created', state: 'running', queued: false }
        ))
      } catch (error) {
        // Only drop this reservation: a failed write must not delete a
        // replacement run that took over after this one was aborted.
        if (runs.get(taskId) === run) runs.delete(taskId)
        throw error
      }
      if (!reserved) {
        if (runs.get(taskId) === run) runs.delete(taskId)
        return false
      }
      // Resume reopens the claims an explicit pause parked. Best effort: a
      // storage hiccup must not strand an otherwise valid run.
      await reopenPausedIntents(store, taskId).catch(() => {})
      // Engine-level audit row: the sessions tab's `system` group has no host
      // child session, so it is identified by its role and labelled `unknown`.
      await recordActivity(store, taskId, 'system', 'engine run started')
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
      const updated = await store.mutateTask(taskId, (current) => ({
        paused: true,
        queued: false,
        state: isTerminal(current) ? current.state : 'paused',
      }))
      if (!updated) return null
      await recordActivity(store, taskId, 'system', 'task paused')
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

  /**
   * Abort the live worker of one intent, when this run owns one.
   *
   * This is the engine side of the sessions tab's per-intent pause/cancel: the
   * route performs the intent state change, and this call releases the child
   * execution. An intent without a live controller (already settled, legacy
   * claim, or a different run) is a no-op.
   * @param {string} taskId - owning task id.
   * @param {string} intentId - intent node id.
   * @returns {boolean} true when a live controller was aborted.
   */
  function abortWorker(taskId, intentId) {
    const run = runs.get(taskId)
    const controller = run?.workerControllers?.get(intentId)
    if (!controller) return false
    controller.abort()
    return true
  }

  /**
   * Dispatch the independent verifier session for one pending retest.
   *
   * Dispatch and settlement are deliberately separate: this resolves as soon as
   * the retest row is `running` and the verifier activation has been started, so
   * the HTTP route can answer 202 without waiting for the whole review round.
   * The activation result is awaited by a background job that owns the terminal
   * transition (with a catch that always settles the row through
   * `finishRetest`). `shutdown` aborts the lifecycle signal, which cancels the
   * live child and lets that background job record `stopped`.
   * @param {string} taskId - owning task id (source of the constraints snapshot).
   * @param {string} retestId - pending retest row id.
   * @returns {Promise<{started: boolean, retest: object|null}>} dispatch outcome.
   */
  function startRetest(taskId, retestId) {
    return runVerifier(state, lifecycle.signal, taskId, retestId)
  }

  function shutdown() {
    for (const run of runs.values()) run.controller.abort()
    runs.clear()
    // Live verifier children observe this signal and settle their own retest row
    // in the background; no registry has to be drained here.
    lifecycle.abort()
  }

  return { start, stop, running, pause, finalize, startRetest, abortWorker, shutdown }
}

/**
 * Resolve the agent that owns the verifier child for one retest.
 *
 * A retest used to require a **live** task-session agent, so a retest requested
 * after the task finished ("no live task session") could never run — even
 * though the task session is fully persisted. The resolution order is:
 *
 * 1. the live agent of the task session (`agents.get`), which keeps a running
 *    task's verifier parented to the session the user is watching;
 * 2. the host's persisted-identity resume (`agents.resume({ resumeSessionId })`,
 *    per the shipped `ResumeAgentOptions` contract) when the session is closed —
 *    this is what makes a `done` task retestable;
 * 3. a temporary verifier agent (`agents.createAgent`) when the host cannot
 *    resume the session, so the review can still run under its own root;
 * 4. any other live agent the host lists (`agents.list()`), borrowed as the
 *    verifier's parent. A `done` task whose session cannot be resumed/created is
 *    still retestable while the host has at least one live agent — the user does
 *    not have to reopen the task session. A root (non-subagent) wins over a
 *    subagent so the review is not nested under another task's worker;
 * 5. an explicit error ("没有可用 Agent") only when no agent is available.
 *
 * A resumed/created handle is owned by this plugin context and released after
 * the round settles (the documented `AgentHandle.dispose()` unloads the live
 * agent and closes its write handle; the persisted session log is untouched).
 * @param {object} state - plugin state.
 * @param {object} task - task record.
 * @returns {Promise<{agent: object, dispose: Function|null, source: 'live'|'resumed'|'temporary'|'borrowed'}>} resolved owner.
 */
async function resolveVerifierOwner(state, task) {
  const agents = state.ctx?.agents
  const sessionId = typeof task?.sessionId === 'string' ? task.sessionId.trim() : ''
  if (sessionId === '') throw new Error('the task has no session id')
  const failures = []

  if (typeof agents?.get === 'function') {
    try {
      const live = agents.get(sessionId)
      if (live) return { agent: live, dispose: null, source: 'live' }
    } catch (error) {
      failures.push(`get: ${error?.message ?? error}`)
    }
  }

  if (typeof agents?.resume === 'function') {
    try {
      // Shipped service contract: `resume(options)`, owned by the caller's context.
      const handle = await agents.resume({ resumeSessionId: sessionId })
      const agent = handle?.agent ?? handle ?? null
      if (agent) {
        return {
          agent,
          dispose: typeof handle?.dispose === 'function' ? () => handle.dispose() : null,
          source: 'resumed',
        }
      }
      failures.push('resume returned no agent')
    } catch (error) {
      failures.push(`resume: ${error?.message ?? error}`)
    }
  }

  if (typeof agents?.createAgent === 'function') {
    try {
      const handle = await agents.createAgent(state.ctx, { sessionId: randomUUID() })
      const agent = handle?.agent ?? handle ?? null
      if (agent) {
        return {
          agent,
          dispose: typeof handle?.dispose === 'function' ? () => handle.dispose() : null,
          source: 'temporary',
        }
      }
      failures.push('createAgent returned no agent')
    } catch (error) {
      failures.push(`createAgent: ${error?.message ?? error}`)
    }
  }

  // Last resort: borrow any live agent the host knows about. This is what keeps
  // a `done` task retestable when its own session cannot be resumed or created
  // (the host reported "cannot get property resumeSessionId without inject").
  // The borrowed agent is not ours: it is neither released nor disposed.
  if (typeof agents?.list === 'function') {
    let listed
    try {
      listed = agents.list() ?? []
    } catch (error) {
      listed = []
      failures.push(`list: ${error?.message ?? error}`)
    }
    const borrowed = pickBorrowedAgent(state, listed)
    if (borrowed) return { agent: borrowed, dispose: null, source: 'borrowed' }
    failures.push('agents.list() returned no live agent')
  }

  throw new Error(
    failures.length > 0
      ? `没有可用 Agent（${failures.join('; ')}）`
      : 'the host exposes no agent service and 没有可用 Agent',
  )
}

/**
 * Choose one live agent to parent a verifier when the task session is gone.
 *
 * Roots win over subagents: a borrowed worker would nest the review under some
 * other task's agent tree. `subagents.rootOf(agent)` is the exact live-root
 * probe (it returns the agent itself for a root); the session origin header is
 * the fallback when the host does not mount that service or the agent is not a
 * managed local child. A list with only subagents still yields the first one,
 * because a retest must not fail for lack of a task session.
 * @param {object} state - plugin state.
 * @param {unknown} listed - value returned by `agents.list()`.
 * @returns {object|null} selected live agent.
 */
function pickBorrowedAgent(state, listed) {
  const candidates = (Array.isArray(listed) ? listed : []).filter(
    (agent) => agent && typeof agent === 'object',
  )
  if (candidates.length === 0) return null
  const subagents = state.ctx?.subagents
  const isRoot = (agent) => {
    if (typeof subagents?.rootOf === 'function') {
      try {
        // Authoritative for managed local agents: it returns the agent itself
        // only for a live tree root.
        return subagents.rootOf(agent) === agent
      } catch {
        // Not a managed local agent: fall through to the persisted origin.
      }
    }
    return agent?.session?.header?.origin !== 'subagent'
  }
  return candidates.find(isRoot) ?? candidates[0]
}

/**
 * Release a resolved verifier owner once and swallow teardown failures: the
 * retest row, not the agent lifetime, is the authoritative outcome.
 * @param {{dispose: Function|null, released?: boolean}|null} owner - resolved owner.
 * @returns {Promise<void>} completion.
 */
async function releaseVerifierOwner(owner) {
  if (!owner || owner.released === true) return
  owner.released = true
  if (typeof owner.dispose !== 'function') return
  await owner.dispose().catch(() => {})
}

/**
 * Dispatch one independent verifier child for a pending retest.
 *
 * The retest row is read for its finding id, the finding and task provide the
 * start-time snapshot (finding + original allow/deny constraints), and the
 * child session is registered as `explore-verifier` under the task agent. The
 * reserved child id is persisted as `sessionRef` before `startActivation`, so
 * the tool context the child reads is already bound; the activation's own
 * `childId` is reconciled in case a backend allocates its own identity.
 *
 * The return happens after dispatch, not after the review round: the caller
 * gets the `running` row and the activation result is awaited by a background
 * job below. That job always settles the row (success, failure or shutdown),
 * so a route that answered 202 never leaves a silently pending retest.
 * @param {object} state - plugin state.
 * @param {AbortSignal} lifecycleSignal - aborted when the plugin shuts down.
 * @param {string} taskId - owning task id.
 * @param {string} retestId - retest row id.
 * @returns {Promise<{started: boolean, retest: object|null}>} dispatch outcome.
 */
async function runVerifier(state, lifecycleSignal, taskId, retestId) {
  const store = await state.storePromise
  const retest = store.getRetestRow(retestId)
  if (!retest) throw new RetestError('unknown_retest', `unknown retest: ${retestId}`)
  const task = store.getTask(taskId)
  if (!task) throw new RetestError('unknown_task', `unknown task: ${taskId}`)
  const finding = getFinding(store, retest.findingId)
  if (!finding) throw new RetestError('unknown_finding', `unknown finding: ${retest.findingId}`)
  if (finding.taskId && finding.taskId !== task.id) {
    throw new RetestError('invalid_retest', `finding ${finding.id} does not belong to task ${task.id}`)
  }
  // The unique-active rule lives in retests.js; a row that is already running
  // (or settled) is reported, never dispatched twice. The row transition is the
  // duplicate guard too: concurrent dispatchers re-read it under the per-finding
  // lock and only one wins `pending → running`.
  if (retest.status !== 'pending') return { started: false, retest }
  // The task session may have been closed since the task settled: a done task is
  // still retestable because the host can resume its persisted session, create a
  // temporary verifier agent, or lend any other live agent (see
  // `resolveVerifierOwner`). Only a host with no usable agent fails closed.
  let owner
  try {
    owner = await resolveVerifierOwner(state, task)
  } catch (error) {
    const reason = `no live task session for this retest (${error?.message ?? error}); open the task session first`
    const failed = await finishRetest(store, retestId, 'failed', reason).catch(() => null)
    return { started: false, retest: failed ?? store.getRetestRow(retestId) ?? retest }
  }
  const subagents = state.ctx?.subagents
  if (!subagents?.startActivation) {
    await releaseVerifierOwner(owner)
    const failed = await finishRetest(store, retestId, 'failed', 'subagents service is unavailable')
      .catch(() => null)
    return { started: false, retest: failed ?? store.getRetestRow(retestId) ?? retest }
  }

  // The verifier reads the finding as it stood when the retest started, plus
  // the original task constraints; it never gets a live write path to either.
  const { synthesized: _synthesized, ...findingSnapshot } = finding
  const snapshot = {
    finding: findingSnapshot,
    constraints: Array.isArray(task.constraints) ? [...task.constraints] : [],
    capturedAt: nowIso(),
  }

  const signal = AbortSignal.any([lifecycleSignal, AbortSignal.timeout(RETEST_TIMEOUT_MS)])
  // Reserved identity: local children honor `childId`, and persisting it before
  // publication closes the race between the child's first tool call and the
  // sessionRef write.
  const childId = randomUUID()
  let running = retest
  try {
    // Claiming `running` before the activation makes a duplicate dispatch lose
    // here (the row is no longer pending), so only one caller can own the
    // retest's lifecycle.
    running = await startRetestRecord(store, retestId, { sessionRef: childId, snapshot })
    if (!running) {
      // Another dispatcher owns the row: this owner is not needed.
      await releaseVerifierOwner(owner)
      return { started: false, retest: store.getRetestRow(retestId) ?? retest }
    }
    if (signal.aborted) {
      // Shutdown raced the claim: do not publish a child into a closing plugin.
      const settled = await finishRetest(store, retestId, 'stopped', 'verifier cancelled').catch(() => null)
      await releaseVerifierOwner(owner)
      return { started: false, retest: settled ?? store.getRetestRow(retestId) ?? running }
    }
    const profile = state.profiles?.[task.profile] ?? {}
    await recordActivity(
      store,
      task.id,
      'verifier',
      owner.source === 'live' ? `dispatch ${retestId}` : `dispatch ${retestId} (${owner.source} session)`,
    ).catch(() => {})
    const activation = await subagents.startActivation({
      provider: 'spawn',
      label: 'explore-verifier',
      prompt: [{ type: 'text', text: verifierPrompt(profile, task, finding, running) }],
      parent: owner.agent,
      signal,
      delivery: 'caller',
      maxDepth: ACTIVATION_MAX_DEPTH,
      childId,
    })
    if (!activation) throw new Error('subagents.startActivation returned no activation')
    if (activation.childId && activation.childId !== running.sessionRef) {
      const latest = store.getRetestRow(retestId)
      if (latest) await store.putRetestRow({ ...latest, sessionRef: activation.childId })
    }
    const dispatched = store.getRetestRow(retestId) ?? running
    // Settlement runs off the dispatch path. The job catches its own errors and
    // always finishes the row, so `startRetest` never leaks a rejection. It also
    // releases a resumed/temporary owner: the retest row, not the agent
    // lifetime, is the authoritative outcome.
    void (async () => {
      try {
        const result = await activation.result
        await settleVerifier(store, retestId, result, signal)
        await recordActivity(store, task.id, 'verifier', `finished ${retestId}`).catch(() => {})
      } catch (error) {
        const failure = verifierFailure(error, signal, lifecycleSignal)
        const settled = await finishRetest(store, retestId, failure.status, failure.reason).catch(() => null)
        await recordActivity(
          store,
          task.id,
          'verifier',
          `failed ${retestId}: ${failure.reason}`,
        ).catch(() => {})
        return settled
      } finally {
        await releaseVerifierOwner(owner)
      }
    })()
    return { started: true, retest: dispatched }
  } catch (error) {
    // Dispatch itself failed (claim or activation): no verifier exists that
    // could later write a verdict, so the row settles now.
    const failure = verifierFailure(error, signal, lifecycleSignal)
    const settled = await finishRetest(store, retestId, failure.status, failure.reason).catch(() => null)
    await recordActivity(store, task.id, 'verifier', `failed ${retestId}: ${failure.reason}`).catch(() => {})
    await releaseVerifierOwner(owner)
    return { started: false, retest: settled ?? store.getRetestRow(retestId) ?? running }
  }
}

/**
 * Classify a verifier failure. Plugin shutdown is a stop, a retest deadline is
 * a failure, and anything else is reported with its message.
 * @param {unknown} error - dispatch/result error.
 * @param {AbortSignal} signal - combined lifecycle + retest-deadline signal.
 * @param {AbortSignal} lifecycleSignal - plugin lifecycle signal.
 * @returns {{status: 'stopped'|'failed', reason: string}} row disposition.
 */
function verifierFailure(error, signal, lifecycleSignal) {
  const timedOut = error?.name === 'TimeoutError' || signal?.reason?.name === 'TimeoutError'
  // An aborted deadline is still a timeout, even though the lifecycle-aware
  // signal is what surfaced it.
  const cancelled = lifecycleSignal?.aborted && !timedOut
  if (cancelled) return { status: 'stopped', reason: 'verifier cancelled' }
  return {
    status: 'failed',
    reason: timedOut ? 'verifier timed out' : `verifier error: ${error?.message ?? error}`,
  }
}

/**
 * Turn one verifier activation result into the retest's terminal state. The row
 * is re-read because the verdict was written by the child through its tool
 * while the activation was running.
 *
 * `stopReason: 'aborted'` has two meanings: a plugin shutdown (a stop) and the
 * retest deadline firing (a failure). The combined signal carries which one
 * happened, so a timed-out round is never downgraded to a user stop.
 * @param {object} store - kernel store.
 * @param {string} retestId - retest row id.
 * @param {object|null} result - `SubagentResult` from the activation.
 * @param {AbortSignal} [signal] - combined lifecycle + retest-deadline signal.
 * @returns {Promise<object|null>} settled row.
 */
export async function settleVerifier(store, retestId, result, signal) {
  const stopReason = result?.stopReason ?? 'completed'
  if (stopReason === 'aborted') {
    const timedOut = signal?.reason?.name === 'TimeoutError'
    return timedOut
      ? finishRetest(store, retestId, 'failed', 'verifier timed out')
      : finishRetest(store, retestId, 'stopped', 'verifier stopped')
  }
  if (stopReason !== 'completed') {
    return finishRetest(store, retestId, 'failed', `verifier ended with ${stopReason}`)
  }
  const row = store.getRetestRow(retestId)
  if (!row?.verdict) {
    return finishRetest(store, retestId, 'failed', 'verifier finished without a verdict')
  }
  return finishRetest(store, retestId, 'completed')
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
    // Only the round counter is owned here: a concurrent settle or route edit
    // must not be rolled back by a stale row, and a task that settled or
    // paused while this round was being prepared owns its own next state.
    const advanced = await store.mutateTask(task.id, (current) => (
      isTerminal(current) || current.paused
        ? null
        : { rounds: (Number(current.rounds) || 0) + 1 }
    ))
    if (!advanced) return
    // The planner round's start/end activities are written by activatePlan,
    // which is where the child id is known: that keeps `activity.sessionRef`
    // the honest identity of the session the row belongs to.
    await activatePlan(state, run, advanced, profile, store)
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
    // One controller per intent, registered synchronously after the claim so a
    // pause request can never miss a live worker between claim and activation.
    // The composed signal carries whichever deadline fired first, so a worker
    // timeout is still recognizable when the host surfaces it as an AbortError.
    const workerController = new AbortController()
    run.workerControllers.set(intent.id, workerController)
    const signal = AbortSignal.any([
      run.controller.signal,
      workerController.signal,
      AbortSignal.timeout(WORKER_TIMEOUT_MS),
    ])

    try {
      const dispatchActivity = await recordActivity(
        store,
        task.id,
        'worker',
        `dispatch ${intent.id}`,
        intent.id,
      )
      const activation = await state.ctx.subagents.startActivation({
        provider: 'spawn',
        label: 'explore-worker',
        prompt: [{ type: 'text', text: workerPrompt(profile, task, current) }],
        parent: run.agent,
        signal,
        delivery: 'caller',
        maxDepth: ACTIVATION_MAX_DEPTH,
      })
      // Persist the child identity before waiting for the result: the sessions
      // tab must be able to steer a running worker, and the ledger must be able
      // to name it after the intent settles.
      const childId = typeof activation?.childId === 'string' && activation.childId !== ''
        ? activation.childId
        : null
      if (childId) {
        await attachWorkerSession(store, intent.id, childId)
        if (dispatchActivity) {
          // Activity is diagnostic: a failed ref write must not fail the worker.
          try {
            await store.putActivity({ ...dispatchActivity, sessionRef: childId })
          } catch {
            // Keep the dispatch row as-is; the intent payload is authoritative.
          }
        }
      }
      const result = await activation.result
      await recordActivity(store, task.id, 'worker', `finished ${intent.id}`, intent.id)
      // A stop/pause/finish sweep owns the claim's state; do not turn a late
      // completion into a worker verdict after the task settled.
      if (run.controller.signal.aborted) return
      // An interrupted turn is a stop, not a worker failure: the intent-level
      // pause/cancel (or a shutdown) aborted this child, so parking it as
      // `blocked` would report an error the worker never hit.
      if (result?.stopReason === 'aborted') {
        await settleIntent(store, intent.id, 'stopped', 'worker interrupted').catch(() => {})
        return
      }
      // A worker that settles without finish_work produced no usable result.
      await settleIntent(store, intent.id, 'blocked', 'worker finished without finish_work').catch(() => {})
    } catch (error) {
      const stopped = run.controller.signal.aborted || workerController.signal.aborted
      await recordActivity(
        store,
        task.id,
        'worker',
        stopped ? `aborted ${intent.id}` : `failed ${intent.id}: ${error?.message ?? error}`,
        intent.id,
      )
      // Pause/stop/shutdown/task-finish own the state of an aborted run, and an
      // intent-level pause owns the intent; this job must not overwrite it.
      if (stopped) return
      const timedOut = error?.name === 'TimeoutError' || signal.reason?.name === 'TimeoutError'
      await settleIntent(
        store,
        intent.id,
        timedOut ? 'exhausted' : 'blocked',
        timedOut ? 'worker timed out' : `worker error: ${error?.message ?? error}`,
      ).catch(() => {})
    } finally {
      // Only drop this job's own controller: a replacement dispatch (rerun)
      // may already have registered a newer one for the same intent.
      if (run.workerControllers.get(intent.id) === workerController) {
        run.workerControllers.delete(intent.id)
      }
    }
  })()
  let tracked
  tracked = job.finally(() => run.workers.delete(tracked))
  run.workers.add(tracked)
}

/**
 * Record the child session id of a live worker claim.
 *
 * A same-state compare-and-set keeps the update off a racing settle: if the
 * worker (or a pause) advanced the intent first, this call retries once
 * against the new state and then gives up rather than resurrecting an
 * overwritten payload. The ref is diagnostic, never a state transition.
 * @param {object} store - kernel store.
 * @param {string} intentId - intent node id.
 * @param {string} childId - host child session id.
 * @returns {Promise<void>} completion.
 */
async function attachWorkerSession(store, intentId, childId) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const latest = store.getNode(intentId)
    if (!latest || latest.kind !== 'intent') return
    const payload = { ...(latest.payload ?? {}), workerSessionRef: childId }
    if (await store.compareAndSetIntent(intentId, latest.state, latest.state, { payload })) return
  }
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
 *
 * `sessionRef` is the host child session id of the activation the row belongs
 * to; `phase` marks the planner start/end pair. A planner `end` also carries
 * the settle disposition (`outcome`) and the failure text (`error`), so the
 * session ledger can distinguish a successful round from a failed/stopped one
 * instead of treating every end as `done`. Older rows have neither, and the
 * session ledger reports those as `unknown`/task-derived rather than guessing.
 * @param {object} store - kernel store.
 * @param {string} taskId - task id.
 * @param {string} kind - planner/worker/engine.
 * @param {string} text - short description.
 * @param {string} [intentId] - related intent.
 * @param {{sessionRef?: string|null, phase?: 'start'|'end', outcome?: 'done'|'failed'|'stopped', error?: string|null}} [options] - session identity and settle disposition.
 * @returns {Promise<object|null>} the stored activity, or null when skipped.
 */
async function recordActivity(store, taskId, kind, text, intentId, options = {}) {
  try {
    if (store.listActivities(taskId).length >= 400) return null
    const activity = {
      id: newId('act'),
      taskId,
      intentId: intentId ?? null,
      kind,
      text,
      sessionRef: options.sessionRef ?? null,
      createdAt: nowIso(),
    }
    if (options.phase === 'start' || options.phase === 'end') activity.phase = options.phase
    if (options.outcome === 'done' || options.outcome === 'failed' || options.outcome === 'stopped') {
      activity.outcome = options.outcome
    }
    if (typeof options.error === 'string' && options.error !== '') activity.error = options.error
    await store.putActivity(activity)
    return activity
  } catch {
    // Activity is diagnostic; never block the exploration loop.
    return null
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

/**
 * Dispatch one planner activation for the current round.
 *
 * The child identity is recorded on two activities (a `start` and an `end`
 * phase sharing one `sessionRef`) so the sessions ledger can show a planner
 * row while the round is still running and close it when the activation
 * settles. The `end` row also records how the activation settled (`done`,
 * `failed`, `stopped`), because an abort or an error writes the same end row as
 * a successful round; the ledger needs that disposition to avoid reporting
 * every finished planner as `done`. A dispatch failure has no child id, so it
 * is recorded without a ref and the ledger labels the attempt `unknown`
 * instead of inventing one.
 * @param {object} state - plugin state.
 * @param {object} run - engine run.
 * @param {object} task - task record (already advanced to this round).
 * @param {object} profile - active profile.
 * @param {object} store - kernel store.
 * @returns {Promise<void>} resolves after the round settles.
 */
async function activatePlan(state, run, task, profile, store) {
  const subagents = state.ctx.subagents
  if (!subagents) throw new Error('subagents service is unavailable')
  // `task` is the row written by the round reservation, so its `rounds` already
  // counts this round.
  const round = Math.max(1, Number(task.rounds ?? 0) || 0)
  const signal = AbortSignal.any([run.controller.signal, AbortSignal.timeout(STEP_TIMEOUT_MS)])
  let activation
  try {
    activation = await subagents.startActivation({
      provider: 'spawn',
      label: 'explore-planner',
      prompt: [{ type: 'text', text: plannerPrompt(profile, task, overviewOf(store, task)) }],
      parent: run.agent,
      signal,
      delivery: 'caller',
      maxDepth: ACTIVATION_MAX_DEPTH,
    })
  } catch (error) {
    await recordActivity(store, task.id, 'planner', `round ${round} start failed`)
    throw error
  }
  // `startActivation` resolves with the child identity before the round's
  // result settles, so the planner row is observable while it is running.
  const childId = activation?.childId ?? null
  await recordActivity(store, task.id, 'planner', `round ${round} start`, null, {
    sessionRef: childId,
    phase: 'start',
  })
  // Settle disposition: a result resolves for every outcome, and an aborted or
  // failed one must not be shown as a successful round.
  let outcome = 'done'
  let failure = null
  try {
    const result = await activation.result
    const stopReason = result?.stopReason ?? 'completed'
    if (stopReason === 'aborted') {
      outcome = 'stopped'
      failure = `planner round ${round} stopped`
    } else if (stopReason !== 'completed') {
      outcome = 'failed'
      failure = `planner round ${round} ended with ${stopReason}`
    }
  } catch (error) {
    const timedOut = signal.reason?.name === 'TimeoutError'
    outcome = run.controller.signal.aborted ? 'stopped' : 'failed'
    failure = outcome === 'stopped'
      ? `planner round ${round} stopped`
      : timedOut
        ? `planner round ${round} timed out`
        : `planner round ${round} failed: ${error?.message ?? error}`
    throw error
  } finally {
    await recordActivity(store, task.id, 'planner', `round ${round} end`, null, {
      sessionRef: childId,
      phase: 'end',
      outcome,
      error: failure,
    })
  }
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

/**
 * Settle one task on its own serialized task queue.
 *
 * The whole settle runs through `store.mutateTask`: the terminal/paused guard,
 * the claim sweep and the report all read the **latest** row inside the queue,
 * and only the settlement fields are merged. A concurrent scope/constraint edit
 * therefore survives, and a second settle (or a pause that won the queue first)
 * makes this one a no-op instead of emitting a duplicate report.
 * @param {object} state - plugin state.
 * @param {object} store - kernel store.
 * @param {object} task - task record the caller observed (re-read inside the queue).
 * @param {string} nextState - `done`, `failed` or `timeout`.
 * @param {string} reason - stoppedReason recorded on the row.
 * @param {object|null} agent - task session agent for the closing injection.
 * @param {{force?: boolean}} [options] - an explicit finalize wins over `paused`.
 * @returns {Promise<void>} completion.
 */
async function finish(state, store, task, nextState, reason, agent, { force = false } = {}) {
  if (!task) return
  const status = nextState === 'failed' || nextState === 'timeout' ? nextState : 'done'

  const settled = await store.mutateTask(task.id, async (latest) => {
    // Re-read inside the queue: a concurrent pause/stop (or another settle
    // path) owns the task state, so a stale settle must not overwrite it or
    // emit a duplicate report. An explicit finalize (stop) passes `force`
    // because the human action wins.
    if (isTerminal(latest) || (!force && latest.paused)) return null

    // Any unsettled claim stops with the task: dispatched, planned or parked by
    // a pause. The CAS keeps a worker that settled first (done/blocked/...).
    for (const node of store.listNodes(latest.id)) {
      if (node.kind !== 'intent') continue
      if (node.state !== 'open' && node.state !== 'running' && node.state !== 'paused') continue
      const where = node.state === 'open' ? ' before dispatch' : ''
      await store.compareAndSetIntent(node.id, node.state, 'stopped', {
        payload: { note: `task ${status}${where}: ${reason}` },
      }).catch(() => {})
    }

    if (state.settings?.digest !== false) {
      await compactTask(store, latest, { threshold: state.settings?.digestThreshold }).catch(() => {})
    }

    const patch = {
      status,
      // Compatibility mirror for snapshot/report readers from before the
      // derived-status model; the coarse status above stays authoritative.
      state: status,
      paused: false,
      queued: false,
      stoppedReason: reason,
      finishedAt: nowIso(),
    }

    try {
      const profile = state.profiles?.[latest.profile]
      if (profile?.report) {
        const snapshot = {
          ...snapshotOf(store, latest, profile),
          nodes: store.listNodes(latest.id),
          // Findings-only report: the entity inventory feeds the per-kind asset
          // counts and the business views carry the nine-state status.
          entities: store.listEntities(latest.id),
          findingViews: findingViews(store, latest.id),
        }
        const markdown = profile.report(
          { ...latest, status, state: status, paused: false, queued: false, stoppedReason: reason },
          snapshot,
        )
        const dir = state.settings?.reportDir || defaultReportDir()
        await mkdir(dir, { recursive: true })
        const file = path.join(dir, `${latest.id}.md`)
        await writeFile(file, `${markdown}\n`, 'utf8')
        patch.reportPath = file
      }
    } catch {
      // The task still settles; a report failure is reported through nothing else.
    }

    return patch
  })

  // A settle that lost the queue (already terminal, or paused by the user) owns
  // nothing: no duplicate activity row and no second closing injection.
  if (!settled) return
  await recordActivity(store, settled.id, 'system', `task settled: ${status} (${reason})`)

  if (agent) {
    const nodes = store.listNodes(settled.id)
    const findings = nodes.filter((node) => node.kind === 'finding').length
    const facts = nodes.filter(isObservationFact).length
    try {
      agent.inject({
        content: [{
          type: 'text',
          text: `（探索引擎）任务 ${settled.id} 已结束：状态 ${status}，原因 ${reason}；`
            + `${facts} 条事实、${findings} 条发现。`
            + (settled.reportPath ? `报告：${settled.reportPath}` : '')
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
