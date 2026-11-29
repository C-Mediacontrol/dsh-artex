/**
 * Human decisions on high-severity finding confirmations (spec §2.5).
 *
 * One approval row carries two independent layers, exactly as ARTEX splits
 * `intercept_pending.status` from `audit.execution_status`:
 *
 * - **decision layer** `status`: `pending | allowed | denied | timeout`;
 * - **execution layer** `executionStatus`: `not_started | awaiting_result |
 *   not_executed | succeeded | failed | unknown`.
 *
 * The confirmation gate itself lives in `findings.js`, next to the status
 * transition it guards: it mints/refuses the request, and this module owns
 * everything that happens to a request after it exists. The dependency only
 * points one way (`approvals → findings`); `createApproval` reuses the same
 * request writer so the record shape has exactly one source.
 *
 * Semantics fixed by spec §2.5:
 * - a new request starts `pending` / `not_started`, `decisionSource: 'human'`;
 * - `allowed` → finding `confirmed` and `executionStatus: 'succeeded'`;
 * - `denied` → finding `false_positive` and `executionStatus: 'not_executed'`;
 * - `timeout` → only the record changes (`status: 'timeout'`), the finding
 *   stays `pending` and the execution layer keeps its value: a missed deadline
 *   must never silently confirm a high-severity finding.
 */
import { getFinding, requestApproval, setFindingStatus } from './findings.js'
import { nowIso } from './model.js'
import { STATUS } from './status.js'

/**
 * The four decision states, derived from the shared status vocabulary so the
 * Host and the Client badges cannot drift apart.
 */
export const APPROVAL_STATUSES = Object.freeze(Object.keys(STATUS.approval))

/**
 * Decisions a human may record. `timeout` is not a decision — it is the
 * deadline outcome and only `timeoutApproval` writes it.
 */
export const APPROVAL_DECISIONS = Object.freeze(['allowed', 'denied'])

/**
 * Decision sources accepted by the list filter. Only `human` is produced by
 * this pipeline (spec §2.5); `rule`/`model` are ARTEX's other two sources and
 * are accepted so the approval tab can filter on them without a 400 when a
 * future rule/model decision appears.
 */
export const DECISION_SOURCES = Object.freeze(['human', 'rule', 'model'])

/**
 * Typed approval error. `code` lets the HTTP layer choose 400 vs 404 vs 409
 * without parsing messages; this module stays HTTP-agnostic.
 */
export class ApprovalError extends Error {
  /**
   * @param {'invalid_approval'|'invalid_decision'|'unknown_approval'|'already_decided'} code - machine-readable reason.
   * @param {string} message - human-readable message.
   */
  constructor(code, message) {
    super(message)
    this.name = 'ApprovalError'
    this.code = code
  }
}

/**
 * Per-store, per-approval promise chains. The kernel domain has no transaction
 * primitive, so this guarantees only **single-process atomicity** for the
 * pending-check-then-decide pair; two clicks cannot both be accepted. Cross-
 * process writers would still need a domain-layer transaction.
 * @type {WeakMap<object, Map<string, Promise<unknown>>>}
 */
const locks = new WeakMap()

/**
 * Run one job after every earlier job for the same store key has settled.
 * @param {object} store - kernel store.
 * @param {string} key - serialization key (an approval id).
 * @param {Function} job - async job.
 * @returns {Promise<unknown>} job result.
 */
function withApprovalLock(store, key, job) {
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
  // does not accumulate one promise per approval forever.
  tail.finally(() => {
    if (byKey.get(key) === tail) byKey.delete(key)
  })
  return run
}

/**
 * Normalize the human note stored as `reason`.
 * @param {unknown} note - caller note.
 * @returns {string} trimmed note; empty when omitted.
 */
function normalizeNote(note) {
  if (note == null) return ''
  if (typeof note !== 'string') throw new ApprovalError('invalid_approval', 'note must be a string')
  return note.trim()
}

/**
 * Newest-first ordering. `createdAt` is the primary key and the id breaks ties,
 * so equal timestamps stay stable.
 * @param {object} left - approval row.
 * @param {object} right - approval row.
 * @returns {number} comparator result.
 */
function byNewest(left, right) {
  const order = String(right.createdAt ?? '').localeCompare(String(left.createdAt ?? ''))
  return order !== 0 ? order : String(right.id).localeCompare(String(left.id))
}

/**
 * Open one pending approval request for a finding (spec §2.5). Severity and
 * taskId default to the finding's own values, so a caller may supply just the
 * finding id. Repeated calls append records: deduplication belongs to the
 * confirmation gate, which reuses an open request instead of opening a second.
 * @param {object} store - kernel store.
 * @param {{taskId?: string|null, findingId: string, severity?: string}} input - request target.
 * @returns {Promise<object>} persisted `pending` / `not_started` row.
 */
export async function createApproval(store, { taskId, findingId, severity } = {}) {
  const id = typeof findingId === 'string' ? findingId.trim() : ''
  if (!id) throw new ApprovalError('invalid_approval', 'findingId is required')
  const finding = getFinding(store, id)
  const value = typeof severity === 'string' && severity.trim() !== ''
    ? severity.trim()
    : finding?.severity ?? 'info'
  return requestApproval(store, {
    taskId: taskId ?? finding?.taskId ?? null,
    findingId: id,
    severity: value,
  })
}

/**
 * List one task's approvals, newest first. Filters are exact matches and empty
 * values are ignored, mirroring {@link listFindings}.
 * @param {object} store - kernel store.
 * @param {string} taskId - task id.
 * @param {{status?: string, decisionSource?: string}} [filters] - exact-match filters.
 * @returns {object[]} approval rows.
 */
export function listApprovals(store, taskId, { status, decisionSource } = {}) {
  if (typeof taskId !== 'string' || taskId.trim() === '') {
    throw new ApprovalError('invalid_approval', 'taskId is required')
  }
  return store.listApprovalRows(taskId)
    .filter((row) => (status ? row.status === status : true))
    .filter((row) => (decisionSource ? row.decisionSource === decisionSource : true))
    .sort(byNewest)
}

/**
 * Record a human decision on a pending approval and apply it to its finding.
 *
 * Only a `pending` row may be decided: a replay is a conflict, never a second
 * write. Order matters — the decision layer is persisted **before** the finding
 * write so the confirmation gate sees the `allowed` row and admits its own
 * decision, and the execution layer then reports what the write actually did:
 * `succeeded` when the finding moved, `failed` when it did not (spec §2.5).
 * A denied decision marks the finding `false_positive` and stays `not_executed`.
 * @param {object} store - kernel store.
 * @param {string} id - approval id.
 * @param {'allowed'|'denied'} decision - human decision.
 * @param {string} [note] - reason text.
 * @returns {Promise<object>} settled approval row.
 */
export async function decideApproval(store, id, decision, note = '') {
  const approvalId = typeof id === 'string' ? id.trim() : ''
  if (!approvalId) throw new ApprovalError('invalid_approval', 'approval id is required')
  const value = typeof decision === 'string' ? decision.trim() : ''
  if (!APPROVAL_DECISIONS.includes(value)) {
    throw new ApprovalError('invalid_decision', `decision must be one of ${APPROVAL_DECISIONS.join(', ')}`)
  }
  const reason = normalizeNote(note)
  return withApprovalLock(store, approvalId, async () => {
    const row = store.getApprovalRow(approvalId)
    if (!row) throw new ApprovalError('unknown_approval', `unknown approval: ${approvalId}`)
    if (row.status !== 'pending') {
      throw new ApprovalError('already_decided', `approval ${approvalId} is ${row.status}`)
    }
    const decided = {
      ...row,
      status: value,
      reason,
      decidedAt: nowIso(),
      // `awaiting_result` is the honest intermediate state of an approval that
      // was granted before its finding write is attempted.
      executionStatus: value === 'allowed' ? 'awaiting_result' : 'not_executed',
    }
    await store.putApprovalRow(decided)

    const findingStatus = value === 'allowed' ? 'confirmed' : 'false_positive'
    try {
      await setFindingStatus(store, row.findingId, findingStatus, 'approval')
    } catch (error) {
      if (value !== 'allowed') {
        // The decision itself is recorded and the finding can be retried later;
        // `not_executed` stays truthful about the intercepted action.
        return decided
      }
      // The approval was granted but the finding write did not land: keep the
      // decision and report the execution layer as failed (spec §2.5).
      const failed = { ...decided, executionStatus: 'failed' }
      await store.putApprovalRow(failed)
      return failed
    }

    if (value === 'allowed') {
      const succeeded = { ...decided, executionStatus: 'succeeded' }
      await store.putApprovalRow(succeeded)
      return succeeded
    }
    return decided
  })
}

/**
 * Record the deadline outcome of a pending approval. Only the record moves —
 * the finding stays `pending` and the execution layer keeps its value, so a
 * timed-out high-severity confirmation is never silently released.
 * @param {object} store - kernel store.
 * @param {string} id - approval id.
 * @param {string} [note] - reason text.
 * @returns {Promise<object>} settled approval row.
 */
export async function timeoutApproval(store, id, note = '') {
  const approvalId = typeof id === 'string' ? id.trim() : ''
  if (!approvalId) throw new ApprovalError('invalid_approval', 'approval id is required')
  const reason = normalizeNote(note)
  return withApprovalLock(store, approvalId, async () => {
    const row = store.getApprovalRow(approvalId)
    if (!row) throw new ApprovalError('unknown_approval', `unknown approval: ${approvalId}`)
    // A late timer must never overwrite an allowed/denied/timeout decision.
    if (row.status !== 'pending') {
      throw new ApprovalError('already_decided', `approval ${approvalId} is ${row.status}`)
    }
    const next = { ...row, status: 'timeout', reason, decidedAt: nowIso() }
    await store.putApprovalRow(next)
    return next
  })
}

/**
 * Wire view of one approval: the stored row plus the joined finding's name,
 * severity and status. The list/detail responses need the finding title, and a
 * deleted finding must degrade explicitly instead of throwing.
 * @param {object} store - kernel store.
 * @param {object|null|undefined} row - stored approval row.
 * @returns {object|null} approval with `findingName`/`findingSeverity`/`findingStatus`.
 */
export function approvalView(store, row) {
  if (!row) return null
  const finding = getFinding(store, row.findingId)
  return {
    ...row,
    findingName: finding?.name ?? '',
    findingSeverity: finding?.severity ?? row.severity ?? 'info',
    findingStatus: finding?.status ?? null,
  }
}
