/**
 * Independent retests: one verifier session per finding review round.
 *
 * A retest is **not** an intent. It carries its own five-state row
 * (`pending|running|completed|failed|stopped`), its own three-value verdict
 * (`''|reproduced|fixed|inconclusive`, empty meaning "not saved yet") and its
 * own verifier session (`sessionRef`); it never consumes the task's worker
 * concurrency. The model and its single write-back rule are fixed by
 * docs/research/artex-backend-concepts.md §5 and spec §2.4:
 *
 * - at most one `pending`/`running` row per finding (unique-active);
 * - only a running retest may record a verdict, and a second **different**
 *   verdict is refused (the same one may be replayed);
 * - `completed` without a verdict is downgraded to `failed`;
 * - the one and only finding write-back is `completed && verdict === 'fixed'`
 *   → `findings.status = 'fixed'` (actor `retest`).
 *
 * Reads and writes stay HTTP-agnostic; {@link RetestError.code} lets the route
 * pick 400 vs 404.
 */
import { setFindingStatus } from './findings.js'
import { newId, nowIso } from './model.js'
import { STATUS } from './status.js'

/**
 * Five row states, derived from the shared status vocabulary so the Host list
 * and the Client badges cannot drift apart.
 */
export const RETEST_STATUSES = Object.freeze(Object.keys(STATUS.retest))

/** The three saved verdicts; the empty string is the "unsaved" sentinel. */
export const RETEST_VERDICTS = Object.freeze(Object.keys(STATUS.verdict).filter(Boolean))

/** States that block a second concurrent retest for the same finding. */
export const ACTIVE_RETEST_STATUSES = Object.freeze(['pending', 'running'])

/** States a retest may finish in; each one is terminal. */
export const FINAL_RETEST_STATUSES = Object.freeze(['completed', 'failed', 'stopped'])

const ACTIVE = new Set(ACTIVE_RETEST_STATUSES)
const FINAL = new Set(FINAL_RETEST_STATUSES)
const VERDICTS = new Set(RETEST_VERDICTS)

/** Maximum stored `notes` length (mirrors the ARTEX dialog limit). */
export const RETEST_NOTES_LIMIT = 4000

/**
 * Typed retest error. `code` lets the HTTP layer choose 400 vs 404 without
 * parsing messages.
 */
export class RetestError extends Error {
  /**
   * @param {'invalid_retest'|'unknown_finding'|'unknown_task'|'unknown_retest'|'invalid_status'|'invalid_verdict'|'retest_not_running'|'verdict_conflict'} code - machine-readable reason.
   * @param {string} message - human-readable message.
   */
  constructor(code, message) {
    super(message)
    this.name = 'RetestError'
    this.code = code
  }
}

/**
 * Accept the known verdict values and reject everything else (including the
 * empty `''` sentinel, which is a read-time state, never a recorded result).
 * @param {unknown} value - candidate verdict.
 * @returns {boolean} true for `reproduced`, `fixed` or `inconclusive`.
 */
export function isRetestVerdict(value) {
  return typeof value === 'string' && VERDICTS.has(value)
}

/**
 * Normalize the optional user note. Omitted means empty; a non-string is an
 * input error rather than a silent stringification, and the stored text is
 * trimmed and bounded.
 * @param {unknown} notes - caller notes.
 * @returns {string} normalized notes.
 */
function normalizeNotes(notes) {
  if (notes == null) return ''
  if (typeof notes !== 'string') throw new RetestError('invalid_retest', 'notes must be a string')
  return notes.trim().slice(0, RETEST_NOTES_LIMIT)
}

/**
 * Per-store, per-finding promise chains. The kernel domain has no transaction
 * primitive, so this guarantees only **single-process atomicity** for the
 * unique-active check and the verdict read-check-write. Cross-process writers
 * would still need a domain-layer transaction.
 * @type {WeakMap<object, Map<string, Promise<unknown>>>}
 */
const locks = new WeakMap()

/**
 * Run one job after every earlier job for the same store key has settled.
 * @param {object} store - kernel store.
 * @param {string} key - serialization key (a finding or retest id).
 * @param {Function} job - async job.
 * @returns {Promise<unknown>} job result.
 */
function withLock(store, key, job) {
  let byKey = locks.get(store)
  if (!byKey) {
    byKey = new Map()
    locks.set(store, byKey)
  }
  const previous = byKey.get(key) ?? Promise.resolve()
  const run = previous.then(job)
  // Keep the chain alive after a rejected job; callers still see the rejection.
  const tail = run.catch(() => {})
  byKey.set(key, tail)
  // Drop the entry once this is still the newest job, so a long-lived store
  // does not accumulate one promise per finding forever.
  tail.finally(() => {
    if (byKey.get(key) === tail) byKey.delete(key)
  })
  return run
}

/**
 * Serialize one retest mutation on its finding. The finding id is read before
 * the lock (that read is a plain lookup, not part of the checked transition)
 * and the row is re-read inside the lock, so the caller's snapshot never
 * decides the outcome.
 * @param {object} store - kernel store.
 * @param {string} retestId - retest row id.
 * @param {(row: object|undefined) => Promise<unknown>} job - work inside the lock.
 * @returns {Promise<unknown>} job result; unknown ids resolve through the job.
 */
function withRetestLock(store, retestId, job) {
  const preview = store.getRetestRow(retestId)
  const key = preview?.findingId ?? retestId
  return withLock(store, key, () => job(store.getRetestRow(retestId)))
}

/**
 * Build one fresh `pending` row.
 * @param {object} input - findingId, notes and optional sessionRef.
 * @returns {object} retest row.
 */
function buildRetest({ findingId, notes, sessionRef }) {
  return {
    id: newId('retest'),
    findingId,
    sessionRef: sessionRef ?? null,
    status: 'pending',
    verdict: '',
    notes,
    // Set when the verifier is dispatched, so the context tool reads the
    // evidence exactly as it stood when the retest was started.
    snapshot: null,
    summary: '',
    evidence: '',
    error: '',
    createdAt: nowIso(),
    startedAt: null,
    finishedAt: null,
  }
}

/**
 * Create a retest unless the finding already has an active one. Also reports
 * whether **this** call created the row, which is what separates HTTP 202
 * (created) from 200 (the existing active record was returned).
 *
 * The finding itself is not resolved here: the HTTP layer owns the 404 for an
 * unknown finding, and the engine refuses to dispatch a verifier without one.
 * Keeping the row write independent means a retest record can still be
 * inspected after its finding data changed shape.
 * @param {object} store - kernel store.
 * @param {{findingId: string, notes?: string, sessionRef?: string}} input - creation input.
 * @returns {Promise<{retest: object, created: boolean}>} row plus creation flag.
 */
export async function createRetestRecord(store, { findingId, notes, sessionRef } = {}) {
  const id = typeof findingId === 'string' ? findingId.trim() : ''
  if (!id) throw new RetestError('invalid_retest', 'findingId is required')
  const note = normalizeNotes(notes)
  return withLock(store, id, async () => {
    const active = store.listRetestRows(id).find((row) => ACTIVE.has(row.status))
    if (active) return { retest: active, created: false }
    const retest = buildRetest({ findingId: id, notes: note, sessionRef })
    await store.putRetestRow(retest)
    return { retest, created: true }
  })
}

/**
 * Create a retest unless the finding already has an active one.
 * @param {object} store - kernel store.
 * @param {{findingId: string, notes?: string, sessionRef?: string}} input - creation input.
 * @returns {Promise<object>} the new or existing active row.
 */
export async function createRetest(store, input) {
  return (await createRetestRecord(store, input)).retest
}

/**
 * Move a pending retest to `running` and stamp `startedAt`. The verifier
 * dispatch uses this **before** the child session starts, so the context tool
 * already resolves its row.
 * @param {object} store - kernel store.
 * @param {string} id - retest id.
 * @param {{sessionRef?: string|null, snapshot?: object|null}} [extra] - verifier identity and start-time snapshot.
 * @returns {Promise<object|null>} updated row, or null when the id is unknown
 *   or the row is no longer pending (another dispatcher owns it).
 */
export async function startRetest(store, id, extra = {}) {
  if (typeof id !== 'string' || id === '') return null
  return withRetestLock(store, id, async (row) => {
    if (!row || row.status !== 'pending') return null
    const next = { ...row, status: 'running', startedAt: nowIso() }
    if (extra && Object.hasOwn(extra, 'sessionRef')) next.sessionRef = extra.sessionRef ?? null
    if (extra && Object.hasOwn(extra, 'snapshot')) next.snapshot = extra.snapshot ?? null
    await store.putRetestRow(next)
    return next
  })
}

/**
 * Record the verifier's verdict. Only a running retest accepts one; replaying
 * the **same** verdict is allowed (a non-empty `summary`/`evidence` refreshes
 * the saved body, an empty one keeps it), while a second different verdict is
 * refused so the first conclusion cannot be rewritten mid-flight.
 * @param {object} store - kernel store.
 * @param {string} id - retest id.
 * @param {string} verdict - `reproduced`, `fixed` or `inconclusive`.
 * @param {string} [summary] - conclusion text.
 * @param {string} [evidence] - evidence Markdown.
 * @returns {Promise<object>} updated row.
 */
export async function recordVerdict(store, id, verdict, summary, evidence) {
  const value = typeof verdict === 'string' ? verdict.trim() : ''
  if (!isRetestVerdict(value)) {
    throw new RetestError('invalid_verdict', `verdict must be one of ${RETEST_VERDICTS.join(', ')}`)
  }
  return withRetestLock(store, id, async (row) => {
    if (!row) throw new RetestError('unknown_retest', `unknown retest: ${id}`)
    if (row.status !== 'running') {
      throw new RetestError('retest_not_running', `retest is ${row.status}, not running`)
    }
    if (row.verdict !== '' && row.verdict !== value) {
      throw new RetestError('verdict_conflict', `retest ${id} already has verdict ${row.verdict}`)
    }
    // A replay without a body keeps the saved summary/evidence rather than
    // wiping the previous proof with an empty string.
    const next = {
      ...row,
      verdict: value,
      summary: typeof summary === 'string' && summary !== '' ? summary : row.summary,
      evidence: typeof evidence === 'string' && evidence !== '' ? evidence : row.evidence,
    }
    await store.putRetestRow(next)
    return next
  })
}

/**
 * Settle a retest. Only an active row transitions; an already terminal row is
 * returned unchanged so a late settle cannot overwrite a stop/finish.
 *
 * Two rules run inside this one call: `completed` without a verdict is
 * downgraded to `failed`, and `completed && verdict === 'fixed'` writes the
 * finding back to `fixed` (actor `retest`). If that write-back throws, the
 * retest settles as `failed` instead of claiming a completion it could not
 * apply.
 * @param {object} store - kernel store.
 * @param {string} id - retest id.
 * @param {'completed'|'failed'|'stopped'} status - terminal status.
 * @param {string} [error] - failure/cancellation reason.
 * @returns {Promise<object|null>} settled row, or null when the id is unknown.
 */
export async function finishRetest(store, id, status, error = '') {
  if (!FINAL.has(status)) {
    throw new RetestError('invalid_status', `status must be one of ${FINAL_RETEST_STATUSES.join(', ')}`)
  }
  if (typeof id !== 'string' || id === '') return null
  return withRetestLock(store, id, async (row) => {
    if (!row) return null
    // The first terminal write wins; a late engine settle must not rewrite it.
    if (!ACTIVE.has(row.status)) return row
    let nextStatus = status
    let reason = typeof error === 'string' ? error : String(error ?? '')
    if (nextStatus === 'completed' && row.verdict === '') {
      nextStatus = 'failed'
      reason = reason || 'retest completed without a verdict'
    }
    if (nextStatus === 'completed' && row.verdict === 'fixed') {
      try {
        await setFindingStatus(store, row.findingId, 'fixed', 'retest')
      } catch (writeback) {
        nextStatus = 'failed'
        reason = `finding writeback failed: ${writeback?.message ?? writeback}`
      }
    }
    const next = { ...row, status: nextStatus, error: reason, finishedAt: nowIso() }
    await store.putRetestRow(next)
    return next
  })
}

/**
 * Resolve the retest bound to one verifier session. Tools take no finding id:
 * the session is the context (ARTEX §5.4), so the caller cannot retest a
 * finding it does not own. An active row wins over an older settled one should
 * a sessionRef ever repeat.
 * @param {object} store - kernel store.
 * @param {string} sessionId - calling agent/session id.
 * @returns {object|undefined} matching retest row.
 */
export function retestForSession(store, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  const rows = store.listRetestRows().filter((row) => row.sessionRef === sessionId)
  return rows.find((row) => ACTIVE.has(row.status)) ?? rows[0]
}

/**
 * Strip the start-time snapshot for wire delivery. The snapshot belongs to the
 * verifier context tool and to storage; lists and POST responses stay small.
 * @param {object|null|undefined} row - stored retest row.
 * @returns {object|null} retest without `snapshot`.
 */
export function retestView(row) {
  if (!row) return null
  const { snapshot: _snapshot, ...rest } = row
  return rest
}
