/**
 * Dual-layer findings: the graph node records the observation, the business
 * row carries its handling status. The nine statuses and the field set are
 * fixed by spec §2.3.
 *
 * Reads are lazy. A finding node written before the business table existed has
 * no row, so {@link getFinding}/{@link listFindings} synthesize one from the
 * node payload without writing anything; a row is only persisted by an actual
 * mutation (`putFinding`/`setFindingStatus`). A synthesized record carries the
 * internal `synthesized` marker; like `report`, it is a detail-view field and
 * is stripped from the list response (see `readFindings` in `plugin.js`).
 */
import { newId, nowIso } from './model.js'
import { STATUS } from './status.js'

/**
 * The nine business statuses, derived from the shared status vocabulary so the
 * Host list and the Client badges cannot drift apart.
 */
export const FINDING_STATUSES = Object.freeze(Object.keys(STATUS.finding))

/**
 * Severity values the list filter accepts. `status.js` only tones four levels
 * because `info` renders as neutral, but profiles may declare a scale that
 * includes it (`code-audit` and `doc-research` both do), so it is accepted
 * here. Row values stay profile-driven and are not re-validated on write.
 */
export const FINDING_SEVERITIES = Object.freeze([...Object.keys(STATUS.severity), 'info'])

/** Fallback for a finding whose severity was never recorded. */
const DEFAULT_SEVERITY = 'info'

/**
 * Severities whose confirmation needs a human approval first (spec §2.5:
 * "高危（high/critical）finding 从 pending 进入 confirmed 前生成审批请求").
 * A profile may still declare `info`/`medium`/`low`; those confirm directly.
 */
const APPROVAL_SEVERITIES = new Set(['high', 'critical'])

const STATUS_SET = new Set(FINDING_STATUSES)
const SEVERITY_SET = new Set(FINDING_SEVERITIES)

/**
 * Typed finding error. `code` lets the HTTP layer choose 400 vs 404 without
 * parsing messages; this module stays HTTP-agnostic.
 */
export class FindingError extends Error {
  /**
   * @param {'invalid_finding'|'invalid_status'|'unknown_finding'} code - machine-readable reason.
   * @param {string} message - human-readable message.
   */
  constructor(code, message) {
    super(message)
    this.name = 'FindingError'
    this.code = code
  }
}

/**
 * Refusal of a high-severity confirmation. Carries the id of the pending
 * approval request the caller has to decide, so the route can answer
 * `409 {error:'approval_required', approvalId}` and the UI can jump to the
 * approval tab (spec §2.5).
 */
export class ApprovalRequired extends Error {
  /**
   * @param {string} approvalId - pending approval row the decision must target.
   */
  constructor(approvalId) {
    super(`confirmation requires approval ${approvalId}`)
    this.name = 'ApprovalRequired'
    this.code = 'approval_required'
    this.status = 409
    this.approvalId = approvalId
  }
}

/**
 * Whether a value is one of the nine business statuses.
 * @param {unknown} value - candidate status.
 * @returns {boolean} true for a canonical status.
 */
export function isFindingStatus(value) {
  return typeof value === 'string' && STATUS_SET.has(value)
}

/**
 * Whether a value is a severity the list filter understands.
 * @param {unknown} value - candidate severity.
 * @returns {boolean} true for a known severity.
 */
export function isFindingSeverity(value) {
  return typeof value === 'string' && SEVERITY_SET.has(value)
}

/**
 * Coerce an optional id list to strings.
 * @param {unknown} value - caller value.
 * @returns {string[]} asset ids.
 */
function asStringArray(value) {
  if (value == null) return []
  if (!Array.isArray(value)) throw new FindingError('invalid_finding', 'assetIds must be an array')
  return value.map((item) => String(item))
}

/**
 * Whether one node is a finding node.
 * @param {object|null|undefined} node - exploration node.
 * @returns {boolean} true for a finding node.
 */
function isFindingNode(node) {
  return Boolean(node) && node.kind === 'finding'
}

/**
 * Synthesize a business row from a finding node written before this layer
 * existed. The default `pending` status matches a freshly reported finding, and
 * `synthesized: true` marks the record as derived (it is never persisted with
 * that marker).
 *
 * A legacy node's `state: 'done'` is folded to `confirmed` by
 * `model.normalizeNode`, so the same node can also prove a goal.
 * @param {object} node - finding node.
 * @returns {object} read-only business row.
 */
function synthesizeFinding(node) {
  const payload = node.payload ?? {}
  return {
    id: node.id,
    taskId: node.taskId,
    nodeId: node.id,
    name: payload.title ?? node.id,
    vulnclass: payload.vulnclass ?? null,
    severity: payload.severity ?? DEFAULT_SEVERITY,
    summary: payload.summary ?? '',
    evidence: payload.evidence ?? '',
    report: '',
    assetIds: Array.isArray(payload.entityIds) ? payload.entityIds.map((id) => String(id)) : [],
    worker: payload.worker ?? null,
    reportStale: false,
    status: 'pending',
    statusChangedBy: null,
    createdAt: node.createdAt,
    updatedAt: node.updatedAt ?? node.createdAt,
    synthesized: true,
  }
}

/**
 * Read one finding: the business row when it exists, otherwise a row
 * synthesized from the finding node (legacy data), otherwise `undefined`.
 * @param {object} store - kernel store.
 * @param {string} id - finding id (also the node id).
 * @returns {object|undefined} finding record.
 */
export function getFinding(store, id) {
  const row = store.getFindingRow(id)
  if (row) return row
  const node = store.getNode(id)
  return isFindingNode(node) ? synthesizeFinding(node) : undefined
}

/**
 * List one task's findings, folding legacy nodes that have no business row.
 * Business rows come first in store order, synthesized rows after them; no
 * ordering is claimed beyond that.
 * @param {object} store - kernel store.
 * @param {string} taskId - task id.
 * @param {{status?: string, severity?: string}} [filters] - exact-match filters; empty values are ignored.
 * @returns {object[]} finding records.
 */
export function listFindings(store, taskId, filters = {}) {
  const rows = store.listFindingRows(taskId)
  const known = new Set(rows.map((row) => row.id))
  const findings = [...rows]
  for (const node of store.listNodes(taskId)) {
    if (!isFindingNode(node) || known.has(node.id)) continue
    findings.push(synthesizeFinding(node))
  }
  return findings.filter((finding) => (
    (!filters.status || finding.status === filters.status)
    && (!filters.severity || finding.severity === filters.severity)
  ))
}

/**
 * Insert or update one business row. Defaults fill a fresh report; on update
 * the stored row is the base, so omitting `status` keeps the current one and
 * `createdAt` never moves. `id` is the finding id and normally the node id.
 *
 * The merge is deliberately narrow: only **defined** values are applied, so an
 * explicit `undefined` means "not supplied" and neither clears a stored field
 * nor overwrites a default. `id`/`taskId` are identity — `taskId` may be
 * filled once on a row that has none, but never moved to another task.
 * @param {object} store - kernel store.
 * @param {object} finding - business fields (spec §2.3) plus `id`/`taskId`.
 * @returns {Promise<object>} persisted row.
 */
export async function putFinding(store, finding) {
  if (!finding || typeof finding !== 'object' || Array.isArray(finding)) {
    throw new FindingError('invalid_finding', 'finding must be an object')
  }
  const id = typeof finding.id === 'string' ? finding.id.trim() : ''
  if (!id) throw new FindingError('invalid_finding', 'finding id is required')
  if (finding.status !== undefined && !isFindingStatus(finding.status)) {
    throw new FindingError('invalid_status', `invalid finding status: ${finding.status}`)
  }
  const existing = store.getFindingRow(id) ?? null
  // `Object.entries` reports a key even when its value is `undefined`, so an
  // explicit `undefined` is dropped here instead of being spread over a stored
  // value or a default.
  const supplied = {}
  for (const [key, value] of Object.entries(finding)) {
    if (value !== undefined) supplied[key] = value
  }
  if (existing?.taskId != null && supplied.taskId != null && supplied.taskId !== existing.taskId) {
    throw new FindingError(
      'invalid_finding',
      `finding ${id} belongs to task ${existing.taskId}; taskId cannot be changed`,
    )
  }
  const row = {
    taskId: null,
    nodeId: null,
    name: '',
    vulnclass: null,
    severity: DEFAULT_SEVERITY,
    summary: '',
    evidence: '',
    report: '',
    assetIds: [],
    worker: null,
    reportStale: false,
    status: 'pending',
    statusChangedBy: null,
    ...(existing ?? {}),
    ...supplied,
    id,
    // Identity: the stored owner wins, and a row with no task may be claimed once.
    taskId: existing?.taskId ?? supplied.taskId ?? null,
    nodeId: supplied.nodeId ?? existing?.nodeId ?? null,
    assetIds: asStringArray(supplied.assetIds ?? existing?.assetIds),
    // Creation time is stable across updates: a caller may not rewrite it.
    createdAt: existing?.createdAt ?? supplied.createdAt ?? nowIso(),
    updatedAt: nowIso(),
  }
  // The marker only exists on read-time records and must never be stored.
  delete row.synthesized
  await store.putFindingRow(row)
  return row
}

/**
 * Mint one `pending` approval request (spec §2.5).
 *
 * This is the only place the approval record shape is written, so a request
 * looks identical whether the confirmation gate opened it or `approvals.js`'s
 * `createApproval` did. The row lives next to the transition it guards; the
 * decision lifecycle (`approvals.js`) is layered on top and the dependency
 * only points one way, `approvals → findings`.
 * @param {object} store - kernel store.
 * @param {{taskId?: string|null, findingId: string, severity?: string}} input - request target.
 * @returns {Promise<object>} persisted approval row.
 */
export async function requestApproval(store, { taskId, findingId, severity }) {
  const row = {
    id: newId('approval'),
    taskId: taskId ?? null,
    findingId,
    severity: severity ?? DEFAULT_SEVERITY,
    status: 'pending',
    decisionSource: 'human',
    reason: '',
    executionStatus: 'not_started',
    createdAt: nowIso(),
    decidedAt: null,
  }
  await store.putApprovalRow(row)
  return row
}

/**
 * The approval rows of one finding. A finding accumulates a handful of
 * requests at most, so scanning the task's rows is cheaper than another index.
 * @param {object} store - kernel store.
 * @param {string|null} taskId - owning task (approval rows carry it).
 * @param {string} findingId - finding id.
 * @returns {object[]} rows in store order.
 */
function approvalsForFinding(store, taskId, findingId) {
  return store.listApprovalRows(taskId).filter((row) => row.findingId === findingId)
}

/**
 * Enforce the high-severity confirmation gate (spec §2.5, D4).
 *
 * A `high`/`critical` finding may only reach `confirmed` with an `allowed`
 * approval. Without one the transition is refused and the refusal carries a
 * `pending` request: an already open request is reused so repeated attempts
 * point at the same record, and a fresh one is opened when the last decision
 * was `denied`/`timeout` (neither counts as allowance). `medium`/`low`/`info`
 * confirm directly.
 * @param {object} store - kernel store.
 * @param {object} finding - the record that is about to be confirmed.
 * @returns {Promise<void>} resolves when the transition may proceed.
 * @throws {ApprovalRequired} always, when the confirmation is not yet allowed.
 */
async function assertConfirmationAllowed(store, finding) {
  if (!APPROVAL_SEVERITIES.has(finding.severity)) return
  const rows = approvalsForFinding(store, finding.taskId, finding.id)
  if (rows.some((row) => row.status === 'allowed')) return
  const pending = rows.find((row) => row.status === 'pending')
  const request = pending ?? await requestApproval(store, {
    taskId: finding.taskId,
    findingId: finding.id,
    severity: finding.severity,
  })
  throw new ApprovalRequired(request.id)
}

/**
 * Change one finding's business status. The nine statuses have no transition
 * rules (spec §2.3), so the vocabulary is the only gate here — except for
 * `confirmed`, which the severity gate above may refuse.
 *
 * A legacy finding (node only) gets its business row written on this mutation,
 * which is the lazy migration of old data.
 * @param {object} store - kernel store.
 * @param {string} id - finding id.
 * @param {string} status - canonical business status.
 * @param {string} [actor] - who changed it; defaults to `human`.
 * @param {{beforeCommit?: (context: {current: object, next: object}) => unknown}} [options]
 *   Awaited after the built-in confirmation gate and before the write, so a
 *   throwing hook aborts the transition with the stored status untouched.
 * @returns {Promise<object>} persisted row.
 */
export async function setFindingStatus(store, id, status, actor = 'human', options = {}) {
  if (!isFindingStatus(status)) {
    throw new FindingError('invalid_status', `invalid finding status: ${status}`)
  }
  const current = getFinding(store, id)
  if (!current) throw new FindingError('unknown_finding', `unknown finding: ${id}`)
  const next = {
    ...current,
    status,
    statusChangedBy: actor ?? 'human',
    updatedAt: nowIso(),
  }
  delete next.synthesized
  // The approval decision writes the request first, then this transition: by
  // the time `decideApproval` calls here an `allowed` row exists, so the gate
  // lets its own decision through instead of demanding approval for it.
  if (status === 'confirmed') await assertConfirmationAllowed(store, next)
  if (typeof options.beforeCommit === 'function') await options.beforeCommit({ current, next })
  await store.putFindingRow(next)
  return next
}
