/**
 * Task status derivation and legacy-task normalization.
 *
 * Persistence stores only a coarse lifecycle (`created|done|failed|timeout`);
 * `paused` and `queued` are independent boolean bits, and `running` is derived
 * from the engine's live run table. `normalizeTask` is the single read-time
 * adapter for tasks written before this model existed: it derives the coarse
 * status from the legacy `state` field and fills missing bits, without writing
 * anything back (files are never bulk-migrated).
 *
 * Values are fixed by docs/specs/2026-11-29-artex-parity-design.md §2.1.
 */

/** Coarse statuses that no engine transition may leave. */
const TERMINAL = Object.freeze(['done', 'failed', 'timeout'])

/** Statuses a task record may persist. */
const PERSISTED = new Set(['created', ...TERMINAL])

/**
 * Map a legacy lifecycle value onto the coarse status.
 * @param {unknown} value - legacy `state`, or a non-coarse `status` written by
 *   an interrupted migration.
 * @returns {'created'|'done'|'failed'|undefined} coarse status, or undefined
 *   for an unrecognized value.
 */
function statusFromLegacy(value) {
  if (value === 'done' || value === 'stopped') return 'done'
  if (value === 'failed') return 'failed'
  if (value === 'running' || value === 'paused' || value === 'interrupted') return 'created'
  return undefined
}

/**
 * Fill the task fields introduced by the derived-status model.
 *
 * A missing or non-coarse `status` is treated as a legacy row and derived from
 * `state`: `running|paused|interrupted` become `created`, `stopped|done` become
 * `done`, and `failed` stays `failed`. `paused` is set for rows that were
 * explicitly paused or interrupted; nothing is written back.
 * @param {object|null|undefined} task - stored task record.
 * @returns {object|null|undefined} normalized copy, or the input when absent.
 */
export function normalizeTask(task) {
  if (!task || typeof task !== 'object') return task
  let status = task.status
  let paused = task.paused
  let queued = task.queued
  if (!PERSISTED.has(status)) {
    // A non-coarse `status` (for example `stopped`) wins over `state`; when
    // neither is meaningful the task falls back to `created`.
    status = statusFromLegacy(task.status) ?? statusFromLegacy(task.state) ?? 'created'
    paused = paused ?? (
      task.status === 'paused'
      || task.status === 'interrupted'
      || task.state === 'paused'
      || task.state === 'interrupted'
    )
    queued = queued ?? false
  }
  return {
    ...task,
    status,
    paused: paused === true,
    queued: queued === true,
    description: typeof task.description === 'string' ? task.description : '',
    constraints: Array.isArray(task.constraints) ? task.constraints : [],
    scope: Array.isArray(task.scope) ? task.scope : [],
    // Rows written before the wallclock fix have no startedAt; the engine
    // falls back to createdAt, and this keeps the read shape uniform.
    startedAt: typeof task.startedAt === 'string'
      ? task.startedAt
      : (typeof task.createdAt === 'string' ? task.createdAt : null),
    finishedAt: typeof task.finishedAt === 'string' ? task.finishedAt : null,
  }
}

/**
 * Whether a task has reached a persisted terminal status.
 * @param {object|null|undefined} task - task record, possibly legacy.
 * @returns {boolean} true for `done`, `failed` or `timeout`.
 */
export function isTerminal(task) {
  return TERMINAL.includes(normalizeTask(task)?.status)
}

/**
 * Resolve the display status shown by the detail panel and `/explore status`.
 *
 * Priority: terminal status, then the paused bit, then the live engine run,
 * then the queued bit, then `created`.
 * @param {object|null|undefined} task - task record, possibly legacy.
 * @param {boolean} engineRunning - whether the engine currently holds a run.
 * @returns {'created'|'queued'|'running'|'paused'|'done'|'failed'|'timeout'} display status.
 */
export function resolveTaskStatus(task, engineRunning) {
  const current = normalizeTask(task)
  if (!current) return 'created'
  if (TERMINAL.includes(current.status)) return current.status
  if (current.paused) return 'paused'
  if (engineRunning) return 'running'
  if (current.queued) return 'queued'
  return 'created'
}
