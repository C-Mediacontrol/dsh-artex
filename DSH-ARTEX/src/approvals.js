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
 * - `allowed` on a finding that is already `confirmed` (another approval won)
 *   records `allowed` / `not_executed` and never rewrites the finding;
 * - `allowed` on a missing finding records `allowed` / `unknown`, because the
 *   execution layer cannot know whether the write ran (`unknown` ≠ `failed`);
 * - `denied` → finding `false_positive` and `executionStatus: 'not_executed'`;
 *   a denial against an already `confirmed` finding is `stale_approval` (409)
 *   and leaves the finding alone;
 * - `timeout` → only the record changes (`status: 'timeout'`), the finding
 *   stays `pending` and the execution layer keeps its value: a missed deadline
 *   must never silently confirm a high-severity finding;
 * - once any decision takes effect, the finding's other open requests settle to
 *   `timeout` so they cannot be decided later against the new status.
 */
import {
  getFinding,
  requestApproval,
  setFindingStatusUnlocked,
  withFindingLock,
} from './findings.js'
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
   * @param {'invalid_approval'|'invalid_decision'|'unknown_approval'|'already_decided'|'stale_approval'} code - machine-readable reason.
   * @param {string} message - human-readable message.
   */
  constructor(code, message) {
    super(message)
    this.name = 'ApprovalError'
    this.code = code
  }
}

/**
 * Serialize one approval mutation on its **finding**. The kernel domain has no
 * transaction primitive, so this guarantees only **single-process atomicity**:
 * a decision cannot interleave with another decision on a sibling request, nor
 * with the confirmation gate's request creation, because both use the same
 * per-finding queue (I1). Cross-process writers would still need a domain-layer
 * transaction.
 * @param {object} store - kernel store.
 * @param {string} approvalId - approval row id.
 * @param {(row: object|undefined) => Promise<unknown>} job - work inside the lock.
 * @returns {Promise<unknown>} job result; unknown ids resolve through the job.
 */
function withApprovalLock(store, approvalId, job) {
  const preview = store.getApprovalRow(approvalId)
  // The finding id is the lock key — not the approval id — so all requests of
  // one finding (and the gate that mints/reuses them) share one queue.
  const key = preview?.findingId ?? approvalId
  return withFindingLock(store, key, () => job(store.getApprovalRow(approvalId)))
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
 * Open one pending approval request for a finding (spec §2.5). Severity
 * defaults to the finding's own value, so a caller may supply just the finding
 * id; `taskId` is always derived from the finding (a legacy/unowned finding
 * yields `null`), never from the caller.
 *
 * This is the explicit recording path: repeated calls append records (the
 * confirmation gate is what reuses an open request instead). Keeping the two
 * apart means `createApproval` stays a truthful "record another request now"
 * primitive while the gate's automatic path is deduplicated under the
 * per-finding queue.
 * @param {object} store - kernel store.
 * @param {{findingId: string, severity?: string}} input - request target.
 * @returns {Promise<object>} persisted `pending` / `not_started` row.
 */
export async function createApproval(store, { findingId, severity } = {}) {
  const id = typeof findingId === 'string' ? findingId.trim() : ''
  if (!id) throw new ApprovalError('invalid_approval', 'findingId is required')
  const finding = getFinding(store, id)
  const value = typeof severity === 'string' && severity.trim() !== ''
    ? severity.trim()
    : finding?.severity ?? 'info'
  return requestApproval(store, { findingId: id, severity: value }, { append: true })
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
 * Close every other open request of the finding once one decision took effect.
 *
 * A finding carries at most one meaningful decision: leaving sibling `pending`
 * rows open would let the approval tab (or a stale UI) offer a second decision
 * that must be refused anyway, and a later deny would fight with the finding
 * status this decision just settled. They are recorded as `timeout` — the
 * deadline outcome the vocabulary already has for "this request died without a
 * decision" — with a reason naming the decision that superseded them. Only the
 * record layer moves; the finding and the execution layer are untouched.
 * @param {object} store - kernel store.
 * @param {string} findingId - finding whose requests are being settled.
 * @param {string} decidedId - the approval that just took effect.
 * @returns {Promise<void>} resolves after every sibling write.
 */
async function settlePendingSiblings(store, findingId, decidedId) {
  const siblings = store.listApprovalRows(null, findingId)
    .filter((row) => row.id !== decidedId && row.status === 'pending')
  if (siblings.length === 0) return
  const decidedAt = nowIso()
  for (const sibling of siblings) {
    await store.putApprovalRow({
      ...sibling,
      status: 'timeout',
      reason: `superseded by approval ${decidedId}`,
      decidedAt,
    })
  }
}

/**
 * Record a human decision on a pending approval and apply it to its finding.
 *
 * Only a `pending` row may be decided: a replay is a conflict, never a second
 * write. The decision layer is persisted **before** the finding write so the
 * confirmation gate sees the `allowed` row and admits its own decision; the
 * execution layer then reports what this decision actually did.
 *
 * A decision may be **stale**: another approval of the same finding already
 * settled it. Nothing is ever flipped back —
 * - when the finding is already `confirmed`, an `allowed` decision records
 *   `allowed` / `not_executed` and leaves the finding untouched;
 * - when the finding is already `confirmed`, a `denied` decision is refused
 *   with `stale_approval` (HTTP 409) and the finding keeps `confirmed`;
 * - a missing finding still records the `allowed` decision, but its execution
 *   is `unknown` (the row cannot say whether the write ran or the finding
 *   vanished), never `failed` (spec: `unknown` and `failed` are not the same).
 *
 * Whatever the decision, the finding's other open requests are settled to
 * `timeout` so they cannot be misused afterwards.
 * @param {object} store - kernel store.
 * @param {string} id - approval id.
 * @param {'allowed'|'denied'} decision - human decision.
 * @param {string} [note] - reason text.
 * @returns {Promise<object>} settled approval row.
 * @throws {ApprovalError} `stale_approval` when a denial targets a confirmed finding.
 */
export async function decideApproval(store, id, decision, note = '') {
  const approvalId = typeof id === 'string' ? id.trim() : ''
  if (!approvalId) throw new ApprovalError('invalid_approval', 'approval id is required')
  const value = typeof decision === 'string' ? decision.trim() : ''
  if (!APPROVAL_DECISIONS.includes(value)) {
    throw new ApprovalError('invalid_decision', `decision must be one of ${APPROVAL_DECISIONS.join(', ')}`)
  }
  const reason = normalizeNote(note)
  return withApprovalLock(store, approvalId, async (row) => {
    if (!row) throw new ApprovalError('unknown_approval', `unknown approval: ${approvalId}`)
    if (row.status !== 'pending') {
      throw new ApprovalError('already_decided', `approval ${approvalId} is ${row.status}`)
    }
    const finding = getFinding(store, row.findingId)
    const decidedAt = nowIso()

    if (value === 'denied') {
      // The finding was confirmed by another approval (or by a human) after
      // this request was opened: a denial is stale and must not flip it back.
      if (finding?.status === 'confirmed') {
        throw new ApprovalError(
          'stale_approval',
          `finding ${row.findingId} is already confirmed; approval ${approvalId} cannot deny it`,
        )
      }
      const decided = {
        ...row,
        status: 'denied',
        reason,
        decidedAt,
        executionStatus: 'not_executed',
      }
      await store.putApprovalRow(decided)
      try {
        // This job already holds the per-finding queue, so the unlocked
        // variant is used to avoid re-entering it (a self-deadlock).
        await setFindingStatusUnlocked(store, row.findingId, 'false_positive', 'approval')
      } catch {
        // The decision itself is recorded and the finding can be retried later;
        // `not_executed` stays truthful about the intercepted action.
      }
      await settlePendingSiblings(store, row.findingId, approvalId)
      return decided
    }

    // A deleted finding is not evidence that the write failed: the execution
    // layer cannot know whether it ran, so it reports `unknown`.
    if (!finding) {
      const unknown = {
        ...row,
        status: 'allowed',
        reason,
        decidedAt,
        executionStatus: 'unknown',
      }
      await store.putApprovalRow(unknown)
      await settlePendingSiblings(store, row.findingId, approvalId)
      return unknown
    }

    // Another approval already produced the requested end state: keep the
    // decision, skip the write, and say so honestly (`not_executed`).
    if (finding.status === 'confirmed') {
      const skipped = {
        ...row,
        status: 'allowed',
        reason,
        decidedAt,
        executionStatus: 'not_executed',
      }
      await store.putApprovalRow(skipped)
      await settlePendingSiblings(store, row.findingId, approvalId)
      return skipped
    }

    // `awaiting_result` is the honest intermediate state of an approval that
    // was granted before its finding write is attempted.
    const awaiting = {
      ...row,
      status: 'allowed',
      reason,
      decidedAt,
      executionStatus: 'awaiting_result',
    }
    await store.putApprovalRow(awaiting)
    try {
      // Already inside the per-finding queue: use the unlocked variant.
      await setFindingStatusUnlocked(store, row.findingId, 'confirmed', 'approval')
    } catch (error) {
      // The approval was granted but the finding write did not land: keep the
      // decision and report the execution layer truthfully. A finding that
      // disappeared mid-flight is `unknown`, every other failure is `failed`.
      const failed = {
        ...awaiting,
        executionStatus: error?.code === 'unknown_finding' ? 'unknown' : 'failed',
      }
      await store.putApprovalRow(failed)
      await settlePendingSiblings(store, row.findingId, approvalId)
      return failed
    }
    const succeeded = { ...awaiting, executionStatus: 'succeeded' }
    await store.putApprovalRow(succeeded)
    await settlePendingSiblings(store, row.findingId, approvalId)
    return succeeded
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
  return withApprovalLock(store, approvalId, async (row) => {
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
