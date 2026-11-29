/**
 * Findings-only report and export renderers.
 *
 * Two products share this module so the on-screen report, the on-disk report
 * written by the engine and the four export formats cannot drift:
 *
 * - the **task report** is a Markdown snapshot: only `finding` nodes enter the
 *   `## 发现` section, sorted by severity (critical first); a finding node is
 *   included when its graph state is `confirmed` (or its legacy `done` alias),
 *   and `includeAll` opens the section to every finding node;
 * - the **findings export** renders the business layer (`listFindings`) so a
 *   row carries its nine-state handling status and full `report` body.
 *
 * Everything here is a pure projection: no writes, no network, no dependency.
 */
import { isObservationFact, normalizeObservationState } from './model.js'
import { listFindings } from './findings.js'
import { statusLabel } from './status.js'

/** Canonical severity order: `critical` is 0, `info` is 4. */
export const SEVERITY_RANK = Object.freeze({ critical: 0, high: 1, medium: 2, low: 3, info: 4 })

/** Rank used for an unrecognized severity so it sorts after `info`. */
const UNKNOWN_SEVERITY_RANK = 5

/** Fallback severity of a finding without a recorded value. */
const DEFAULT_SEVERITY = 'info'

/** CSV column order of `format=csv` (ten columns, no long bodies beyond evidence). */
export const CSV_COLUMNS = Object.freeze([
  'id',
  'severity',
  'status',
  'name',
  'taskId',
  'vulnclass',
  'summary',
  'evidence',
  'assets',
  'createdAt',
])

/**
 * Numeric severity rank.
 * @param {unknown} severity - severity value.
 * @returns {number} 0 for critical … 4 for info, 5 for unknown.
 */
export function severityRank(severity) {
  return Object.hasOwn(SEVERITY_RANK, severity) ? SEVERITY_RANK[severity] : UNKNOWN_SEVERITY_RANK
}

/**
 * Whether one graph node is a confirmed finding. Legacy `done` nodes are
 * folded to `confirmed` at read time, but a direct snapshot may still hold the
 * legacy spelling, so both are accepted.
 * @param {object|null|undefined} node - exploration node.
 * @returns {boolean} true for a confirmed finding node.
 */
export function isConfirmedFinding(node) {
  return Boolean(node)
    && node.kind === 'finding'
    && normalizeObservationState(node.state) === 'confirmed'
}

/**
 * Deterministic severity ordering for finding nodes: rank ascending, then
 * newest first, then id.
 * @param {object[]} nodes - finding nodes.
 * @returns {object[]} sorted copy.
 */
export function sortFindingNodes(nodes) {
  return (Array.isArray(nodes) ? nodes : []).slice().sort((left, right) => {
    const bySeverity = severityRank(left?.payload?.severity) - severityRank(right?.payload?.severity)
    if (bySeverity !== 0) return bySeverity
    const byTime = String(right?.createdAt ?? '').localeCompare(String(left?.createdAt ?? ''))
    if (byTime !== 0) return byTime
    return String(left?.id ?? '').localeCompare(String(right?.id ?? ''))
  })
}

/**
 * Order finding views by the same rule as the graph nodes.
 * @param {object[]} views - finding views.
 * @returns {object[]} sorted copy.
 */
function sortFindingViews(views) {
  return (Array.isArray(views) ? views : []).slice().sort((left, right) => {
    const bySeverity = severityRank(left?.severity) - severityRank(right?.severity)
    if (bySeverity !== 0) return bySeverity
    const byTime = String(right?.createdAt ?? '').localeCompare(String(left?.createdAt ?? ''))
    if (byTime !== 0) return byTime
    return String(left?.id ?? '').localeCompare(String(right?.id ?? ''))
  })
}

/**
 * Resolve one id list to asset descriptors.
 * @param {string[]} ids - entity ids.
 * @param {Map<string, object>} entities - entity index.
 * @returns {object[]} asset descriptors.
 */
function resolveAssets(ids, entities) {
  const assets = []
  for (const id of Array.isArray(ids) ? ids : []) {
    const entity = entities.get(String(id))
    if (!entity) continue
    const key = String(entity.key ?? entity.id)
    assets.push({ id: entity.id, kind: String(entity.kind ?? ''), key, label: key })
  }
  return assets
}

/**
 * Project the business layer plus its graph node into one export record.
 * @param {object} row - `listFindings` row.
 * @param {object|null} node - matching graph node.
 * @param {Map<string, object>} entities - entity index for asset labels.
 * @param {string} taskId - fallback owner.
 * @returns {object} finding view.
 */
function toFindingView(row, node, entities, taskId) {
  const payload = node?.payload ?? {}
  const assetIds = Array.isArray(row.assetIds) && row.assetIds.length > 0
    ? row.assetIds.map(String)
    : (Array.isArray(payload.entityIds) ? payload.entityIds.map(String) : [])
  const title = String(row.name || payload.title || payload.name || row.id)
  return {
    id: row.id,
    nodeId: row.nodeId ?? node?.id ?? null,
    taskId: row.taskId ?? taskId,
    title,
    name: title,
    severity: row.severity ?? payload.severity ?? DEFAULT_SEVERITY,
    status: row.status ?? 'pending',
    vulnclass: row.vulnclass ?? payload.vulnclass ?? null,
    summary: row.summary ?? payload.summary ?? '',
    evidence: row.evidence ?? payload.evidence ?? '',
    report: row.report ?? '',
    assetIds,
    assets: resolveAssets(assetIds, entities),
    nodeState: node?.state ?? null,
    worker: row.worker ?? payload.worker ?? null,
    reportStale: row.reportStale === true,
    createdAt: row.createdAt ?? node?.createdAt ?? null,
    updatedAt: row.updatedAt ?? node?.updatedAt ?? null,
  }
}

/**
 * List one task's findings as export records (business row + node projection).
 * Standalone business rows (no finding node) are included; that is the point of
 * an export. `report` is retained here even though the list API strips it.
 * @param {object} store - kernel store.
 * @param {string} taskId - task id.
 * @returns {object[]} sorted finding views.
 */
export function findingViews(store, taskId) {
  const nodes = typeof store.listNodes === 'function' ? store.listNodes(taskId) : []
  const nodeById = new Map(nodes.map((node) => [node.id, node]))
  const entities = new Map(
    (typeof store.listEntities === 'function' ? store.listEntities(taskId) : [])
      .map((entity) => [entity.id, entity]),
  )
  const rows = listFindings(store, taskId)
  return sortFindingViews(rows.map((row) => toFindingView(row, nodeById.get(row.id) ?? null, entities, taskId)))
}

/**
 * Findings that belong in the task report: confirmed graph nodes only, unless
 * `includeAll` opens it to every finding node.
 * @param {object[]} views - finding views from {@link findingViews}.
 * @param {boolean} includeAll - whether unconfirmed nodes are included.
 * @returns {object[]} filtered views.
 */
export function reportFindingViews(views, includeAll = false) {
  if (includeAll) return Array.isArray(views) ? views.slice() : []
  return (Array.isArray(views) ? views : []).filter((view) => (
    normalizeObservationState(view.nodeState) === 'confirmed'
  ))
}

/**
 * Count task entities per kind, ordered by the profile's kind order.
 * @param {object[]} entities - task entities.
 * @param {object|null} profile - active profile.
 * @returns {Array<{kind: string, label: string, count: number}>} counts.
 */
export function assetCounts(entities, profile) {
  const counts = new Map()
  for (const entity of Array.isArray(entities) ? entities : []) {
    if (!entity || typeof entity.kind !== 'string') continue
    counts.set(entity.kind, (counts.get(entity.kind) ?? 0) + 1)
  }
  const orderOf = (kind) => {
    const order = Number(profile?.entityKinds?.[kind]?.order)
    return Number.isFinite(order) ? order : Number.MAX_SAFE_INTEGER
  }
  const labelOf = (kind) => {
    const label = profile?.entityKinds?.[kind]?.label
    return typeof label === 'string' && label !== '' ? label : kind
  }
  return [...counts.keys()]
    .sort((left, right) => orderOf(left) - orderOf(right) || left.localeCompare(right))
    .map((kind) => ({ kind, label: labelOf(kind), count: counts.get(kind) }))
}

/**
 * Render the asset count sentence of a report summary.
 * @param {Array<{label: string, count: number}>} counts - output of {@link assetCounts}.
 * @returns {string} e.g. `文件 2、模块 1`, or `无`.
 */
export function assetSummary(counts) {
  if (!Array.isArray(counts) || counts.length === 0) return '无'
  return counts.map((item) => `${item.label} ${item.count}`).join('、')
}

/**
 * Resolve the human headline of a task (description first, target second).
 * @param {object} task - task record.
 * @returns {string} headline.
 */
export function taskHeadline(task) {
  const description = typeof task?.description === 'string' ? task.description.trim() : ''
  if (description !== '') return description
  const target = typeof task?.target === 'string' ? task.target.trim() : ''
  return target !== '' ? target : '未命名任务'
}

/**
 * Read the asset labels of one finding view.
 * @param {object} view - finding view.
 * @returns {string[]} labels.
 */
function assetLabels(view) {
  return (Array.isArray(view?.assets) ? view.assets : []).map((asset) => String(asset.label ?? asset.key ?? asset.id))
}

/**
 * Render the field rows and bodies of one finding (no heading).
 * @param {object} view - finding view or graph-node projection.
 * @param {object} task - task record.
 * @param {object} [options] - rendering options.
 * @param {boolean} [options.includeTask] - include the owning task line.
 * @param {boolean} [options.includeReport] - include the detailed report body.
 * @returns {string[]} Markdown lines.
 */
function findingBodyLines(view, task, options = {}) {
  const severity = view.severity ?? DEFAULT_SEVERITY
  const status = view.status ?? 'pending'
  const lines = [`- 状态：${statusLabel('finding', status)}（${status}）`]
  lines.push(`- 严重度：${severity}`)
  if (options.includeTask !== false) lines.push(`- 任务：${view.taskId ?? task?.id ?? ''}`)
  if (view.vulnclass) lines.push(`- 类型：${view.vulnclass}`)
  const labels = assetLabels(view)
  if (labels.length > 0) lines.push(`- 资产：${labels.join('、')}`)
  if (view.createdAt) lines.push(`- 发现时间：${view.createdAt}`)
  const summary = String(view.summary ?? '').trim()
  if (summary !== '') lines.push('', summary)
  const evidence = String(view.evidence ?? '').trim()
  if (evidence !== '') lines.push('', '**PoC / 证据：**', '', '~~~', evidence, '~~~')
  const report = String(view.report ?? '').trim()
  if (options.includeReport !== false && report !== '') {
    lines.push('', '**详细报告：**', '', '~~~markdown', report, '~~~')
  }
  return lines
}

/**
 * Render one numbered finding block used by the task report and `md-single`.
 * @param {object} view - finding view or graph-node projection.
 * @param {object} task - task record.
 * @param {number} index - 1-based position.
 * @param {number} headingLevel - Markdown heading level.
 * @param {object} [options] - rendering options.
 * @returns {string[]} Markdown lines.
 */
function findingLines(view, task, index, headingLevel, options = {}) {
  return [
    `${'#'.repeat(headingLevel)} ${index}. [${view.severity ?? DEFAULT_SEVERITY}] ${view.title ?? view.name ?? view.id}`,
    '',
    ...findingBodyLines(view, task, options),
    '',
  ]
}

/**
 * Render the task-level Markdown report.
 *
 * Only `finding` nodes feed the `## 发现` section. The fact counter and the
 * bounded fact summary are kept because earlier snapshots and tests rely on
 * them; facts are never listed as findings.
 * @param {object} options - render inputs.
 * @param {string} options.title - product label, e.g. `审计报告`.
 * @param {object|null} options.profile - active profile.
 * @param {object} options.task - task record.
 * @param {object} options.snapshot - snapshot with `nodes` (and optionally
 *   `entities`/`findingViews`).
 * @param {boolean} [options.includeAll] - include unconfirmed finding nodes.
 * @returns {string} Markdown.
 */
export function renderTaskReport({ title = '审计报告', profile = null, task = {}, snapshot = {}, includeAll = false }) {
  const nodes = Array.isArray(snapshot.nodes) ? snapshot.nodes : []
  const facts = nodes.filter(isObservationFact)
  const entityById = new Map(
    (Array.isArray(snapshot.entities) ? snapshot.entities : []).map((entity) => [entity.id, entity]),
  )
  const views = Array.isArray(snapshot.findingViews) ? snapshot.findingViews : []
  const selected = includeAll
    ? views.filter((view) => view.nodeState != null)
    : views.filter((view) => normalizeObservationState(view.nodeState) === 'confirmed')
  const byViewId = new Set(selected.map((view) => view.id))
  // A direct profile.report call may carry only nodes (no business layer), so
  // confirmed nodes without a view are rendered from their payload.
  const nodeOnly = sortFindingNodes(nodes.filter((node) => (
    node?.kind === 'finding' && !byViewId.has(node.id) && (includeAll || isConfirmedFinding(node))
  ))).map((node) => ({
    id: node.id,
    taskId: node.taskId,
    title: node.payload?.title ?? node.payload?.name ?? node.id,
    severity: node.payload?.severity ?? DEFAULT_SEVERITY,
    status: normalizeObservationState(node.state) === 'confirmed' ? 'confirmed' : 'pending',
    vulnclass: node.payload?.vulnclass ?? null,
    summary: node.payload?.summary ?? '',
    evidence: node.payload?.evidence ?? '',
    report: '',
    assets: resolveAssets(
      Array.isArray(node.payload?.entityIds) ? node.payload.entityIds : [],
      entityById,
    ),
    createdAt: node.createdAt ?? null,
  }))
  const findingViewsList = sortFindingViews([...selected, ...nodeOnly])
  const assets = assetCounts(snapshot.entities, profile)
  const covered = snapshot.coverage?.covered ?? 0
  const total = snapshot.coverage?.total ?? 0
  const unit = snapshot.coverage?.unit ?? profile?.coverageUnit ?? 'file'

  const lines = [
    `# ${title} — ${taskHeadline(task)}`,
    '',
    `- 任务：${task.id ?? ''}`,
    `- 目标：${task.target ?? ''}`,
    `- 状态：${task.state ?? ''}${task.stoppedReason ? `（${task.stoppedReason}）` : ''}`,
    `- 轮次：${task.rounds ?? 0}`,
    `- 生成时间：${new Date().toISOString()}`,
    `- 覆盖：${covered} / ${total} ${unit}`,
    `- 实体：${snapshot.counts?.entities ?? assets.reduce((sum, item) => sum + item.count, 0)}`,
    `- 事实：${facts.length}`,
    `- 发现：${findingViewsList.length}`,
    '',
    '## 摘要',
    '',
    `- 发现：${findingViewsList.length}`,
    `- 资产：${assetSummary(assets)}`,
    '',
    '## 发现',
    '',
  ]

  if (findingViewsList.length === 0) {
    lines.push(includeAll ? '_本次未记录发现。_' : '_本次未确认发现。_')
    lines.push('')
  } else {
    findingViewsList.forEach((view, index) => {
      lines.push(...findingLines(view, task, index + 1, 3))
    })
  }

  if (facts.length > 0) {
    lines.push('## 事实摘要', '')
    for (const fact of facts.slice(0, 15)) {
      lines.push(`- ${fact.payload?.summary ?? fact.id}`)
    }
    if (facts.length > 15) lines.push(`- …共 ${facts.length} 条`)
    lines.push('')
  }
  return `${lines.join('\n')}\n`
}

/**
 * Render the single-file Markdown export (`md-single`).
 * @param {object} task - task record.
 * @param {object[]} views - finding views.
 * @param {object} [options] - render options.
 * @param {string} [options.generatedAt] - ISO timestamp; defaults to now.
 * @returns {string} Markdown.
 */
export function renderFindingsMarkdown(task, views, options = {}) {
  const findings = sortFindingViews(views)
  const generatedAt = options.generatedAt ?? new Date().toISOString()
  const lines = [
    `# 发现导出 — ${taskHeadline(task)}`,
    '',
    `- 任务：${task?.id ?? ''}`,
    `- 目标：${task?.target ?? ''}`,
    `- 生成时间：${generatedAt}`,
    `- 发现：${findings.length}`,
    '',
    '## 摘要',
    '',
    '| # | 严重度 | 状态 | 标题 | 资产 |',
    '| --- | --- | --- | --- | --- |',
  ]
  findings.forEach((view, index) => {
    const labels = assetLabels(view)
    lines.push(`| ${index + 1} | ${view.severity} | ${view.status} | ${escapeTableCell(view.title)} | ${escapeTableCell(labels.join('、') || '—')} |`)
  })
  if (findings.length === 0) lines.push('| — | — | — | 本次未记录发现 | — |')
  lines.push('', '## 明细', '')
  if (findings.length === 0) {
    lines.push('_本次未记录发现。_', '')
  } else {
    findings.forEach((view, index) => {
      lines.push(...findingLines(view, task, index + 1, 3))
      lines.push('---', '')
    })
  }
  return `${lines.join('\n')}\n`
}

/**
 * Escape one Markdown table cell.
 * @param {unknown} value - cell value.
 * @returns {string} escaped cell.
 */
function escapeTableCell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

/**
 * Escape one CSV cell.
 * @param {unknown} value - cell value.
 * @returns {string} quoted cell.
 */
function csvCell(value) {
  return `"${String(value ?? '').replace(/"/g, '""')}"`
}

/**
 * Render the findings CSV export (`csv`): UTF-8 BOM + ten columns.
 * @param {object[]} views - finding views.
 * @returns {string} CSV text with a leading BOM.
 */
export function renderFindingsCsv(views) {
  const findings = sortFindingViews(views)
  const rows = [CSV_COLUMNS.map(csvCell).join(',')]
  for (const view of findings) {
    const values = {
      id: view.id,
      severity: view.severity,
      status: view.status,
      name: view.title ?? view.name,
      taskId: view.taskId,
      vulnclass: view.vulnclass,
      summary: view.summary,
      evidence: view.evidence,
      assets: assetLabels(view).join('; '),
      createdAt: view.createdAt,
    }
    rows.push(CSV_COLUMNS.map((column) => csvCell(values[column])).join(','))
  }
  return `\ufeff${rows.join('\r\n')}\r\n`
}

/**
 * Render the findings JSON export (`json`): the finding list only.
 * @param {object[]} views - finding views.
 * @returns {string} pretty JSON.
 */
export function renderFindingsJson(views) {
  return `${JSON.stringify(sortFindingViews(views), null, 2)}\n`
}

/**
 * Turn one finding view into a filesystem-safe ZIP entry name.
 * @param {object} view - finding view.
 * @param {number} index - 0-based position (fallback stem).
 * @returns {string} entry name.
 */
export function findingFileName(view, index) {
  const segment = (value, fallback) => {
    const text = String(value ?? '')
      .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')
      .replace(/\s+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 60)
    return text === '' ? fallback : text
  }
  const severity = segment(view?.severity, 'info')
  const title = segment(view?.title ?? view?.name, `finding-${index + 1}`)
  const id = segment(view?.id, `finding-${index + 1}`).slice(-40)
  return `${severity}_${title}_${id}.md`
}

/**
 * Render one finding as a standalone Markdown file for `md-zip`.
 * @param {object} view - finding view.
 * @param {object} task - task record.
 * @returns {string} Markdown.
 */
export function renderFindingMarkdown(view, task) {
  return `${[
    `# [${view.severity ?? DEFAULT_SEVERITY}] ${view.title ?? view.name ?? view.id}`,
    '',
    ...findingBodyLines(view, task),
    '',
  ].join('\n')}\n`
}

/**
 * Build the ZIP entries of `md-zip`: one Markdown file per finding plus
 * `manifest.json`.
 * @param {object} task - task record.
 * @param {object[]} views - finding views.
 * @param {object} [options] - bundle options.
 * @param {string} [options.generatedAt] - ISO timestamp.
 * @returns {{entries: Array<{name: string, data: string}>, manifest: object}} bundle.
 */
export function findingBundle(task, views, options = {}) {
  const findings = sortFindingViews(views)
  const generatedAt = options.generatedAt ?? new Date().toISOString()
  const entries = []
  const manifestFindings = []
  findings.forEach((view, index) => {
    const file = findingFileName(view, index)
    entries.push({ name: file, data: renderFindingMarkdown(view, task) })
    manifestFindings.push({
      file,
      id: view.id,
      title: view.title ?? view.name ?? view.id,
      severity: view.severity,
      status: view.status,
      taskId: view.taskId ?? task?.id ?? null,
      createdAt: view.createdAt ?? null,
    })
  })
  const manifest = {
    task: {
      id: task?.id ?? null,
      target: task?.target ?? '',
      description: task?.description ?? '',
    },
    generatedAt,
    count: findings.length,
    findings: manifestFindings,
  }
  return {
    entries: [{ name: 'manifest.json', data: `${JSON.stringify(manifest, null, 2)}\n` }, ...entries],
    manifest,
  }
}
