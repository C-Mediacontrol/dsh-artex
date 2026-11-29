/**
 * Broadcast-board page: one page of exploration nodes plus everything the
 * broadcast timeline needs to render a row without another request.
 *
 * The projection follows ARTEX's `NodesPage` read model: nodes are ordered by
 * `createdAt`, the edges touching the page are returned once, the node at the
 * far end of each edge is returned as a `refs[id]` summary, and `anchors`
 * targets are resolved to asset labels. This module is read-only and never
 * writes to the store.
 *
 * The origin node (`fact` with `state: 'origin'`) is deliberately kept: it is
 * the starting point of the broadcast, not hidden context.
 */
import { clampInt } from './model.js'

/** Default page size of `GET /api/nodes`. */
export const NODES_PAGE_DEFAULT_SIZE = 20
/** Maximum page size of `GET /api/nodes`. */
export const NODES_PAGE_MAX_SIZE = 100

/**
 * Split a comma/space separated filter value into its parts.
 * @param {unknown} value - raw filter.
 * @returns {string[]} non-empty parts.
 */
function filterParts(value) {
  if (typeof value !== 'string') return []
  return value.split(/[,|\s]+/).map((part) => part.trim()).filter(Boolean)
}

/**
 * Derive the short display label of one node.
 *
 * Mirrors the snapshot projection so a broadcast row and the panel label the
 * same node identically. Payload fields stay untouched; `label` is additive.
 * @param {object} node - exploration node.
 * @returns {string} display label.
 */
function nodeLabel(node) {
  const payload = node?.payload ?? {}
  if (node?.kind === 'goal' || node?.kind === 'hint') return String(payload.text ?? node.id)
  if (node?.kind === 'intent' || node?.kind === 'fact') return String(payload.summary ?? node.id)
  if (node?.kind === 'digest') return String(payload.summary ?? '压缩')
  return String(payload.title ?? payload.name ?? node?.id ?? '')
}

/**
 * Deterministic `createdAt` ordering; the id breaks ties so equal timestamps
 * never shuffle between pages.
 * @param {object} left - node.
 * @param {object} right - node.
 * @param {boolean} ascending - whether older nodes come first.
 * @returns {number} comparator result.
 */
function compareNodes(left, right, ascending) {
  const a = String(left?.createdAt ?? '')
  const b = String(right?.createdAt ?? '')
  if (a !== b) {
    const delta = a < b ? -1 : 1
    return ascending ? delta : -delta
  }
  const byId = String(left?.id ?? '').localeCompare(String(right?.id ?? ''))
  return ascending ? byId : -byId
}

/**
 * Whether one node matches the `q` substring filter.
 *
 * The filter searches the id and the serialized payload, which keeps it useful
 * for every kind without a per-kind field table.
 * @param {object} node - node.
 * @param {string} query - lower-cased query.
 * @returns {boolean} true when the node matches.
 */
function matchesQuery(node, query) {
  if (query === '') return true
  if (String(node?.id ?? '').toLowerCase().includes(query)) return true
  try {
    return JSON.stringify(node?.payload ?? {}).toLowerCase().includes(query)
  } catch {
    return false
  }
}

/**
 * Resolve one anchor target to an asset label.
 * @param {object} store - kernel store.
 * @param {string} entityId - entity id.
 * @param {object} edge - the anchors edge.
 * @returns {{nodeId: string, id: string, kind: string, key: string, label: string}|null} asset row.
 */
function resolveAsset(store, entityId, edge) {
  const entity = typeof store.getEntity === 'function' ? store.getEntity(entityId) : null
  if (!entity) return null
  const key = String(entity.key ?? entity.id)
  return {
    // `nodeId` is the page node the anchor starts from, so a row can group its
    // own assets without rebuilding the edge index.
    nodeId: edge.from,
    id: entity.id,
    kind: String(entity.kind ?? ''),
    key,
    label: key,
  }
}

/**
 * Build one broadcast page.
 *
 * Filtering happens before pagination, so `total` is the filtered count.
 * Filter values are tolerant: an unknown kind/state simply matches nothing
 * instead of failing the page.
 * `assets` degrades to an empty array when anchor resolution fails; the page
 * itself is still returned.
 * @param {object} store - kernel store.
 * @param {string} taskId - task id.
 * @param {object} [options] - paging/filter options.
 * @param {number} [options.page] - 1-based page number.
 * @param {number} [options.size] - page size (1..100).
 * @param {string} [options.kind] - node kind filter; comma-separated allowed.
 * @param {string} [options.state] - node state filter; comma-separated allowed.
 * @param {string} [options.q] - case-insensitive id/payload substring.
 * @param {'asc'|'desc'} [options.order] - `createdAt` direction; default `desc`.
 * @returns {{items: object[], total: number, page: number, size: number, edges: object[], refs: object, assets: object[]}} page.
 */
export function nodesPage(store, taskId, options = {}) {
  const page = clampInt(options.page, 1, 1, Number.MAX_SAFE_INTEGER)
  const size = clampInt(options.size, NODES_PAGE_DEFAULT_SIZE, 1, NODES_PAGE_MAX_SIZE)
  const ascending = String(options.order ?? 'desc').toLowerCase() === 'asc'
  const kindFilter = filterParts(options.kind)
  const stateFilter = filterParts(options.state)
  const query = typeof options.q === 'string' ? options.q.trim().toLowerCase() : ''
  const kindSet = kindFilter.length === 0 ? null : new Set(kindFilter)
  const stateSet = stateFilter.length === 0 ? null : new Set(stateFilter)

  const allNodes = (typeof store.listNodes === 'function' ? store.listNodes(taskId) : [])
    .filter((node) => node && node.taskId === taskId)
  const matching = allNodes
    .filter((node) => (kindSet === null ? true : kindSet.has(node.kind)))
    .filter((node) => (stateSet === null ? true : stateSet.has(node.state)))
    .filter((node) => matchesQuery(node, query))
    .sort((left, right) => compareNodes(left, right, ascending))

  const total = matching.length
  const start = (page - 1) * size
  const items = matching.slice(start, start + size).map((node) => ({ ...node, label: nodeLabel(node) }))
  const pageIds = new Set(items.map((node) => node.id))
  const nodeById = new Map(allNodes.map((node) => [node.id, node]))

  const edges = []
  // A null-prototype map keeps node ids such as `__proto__`/`constructor` from
  // touching `Object.prototype`; a plain `{}` would silently drop them or
  // mutate the prototype on assignment.
  const refs = Object.create(null)
  if (pageIds.size > 0) {
    let stored = []
    try {
      stored = typeof store.listEdges === 'function' ? store.listEdges(taskId) : []
    } catch {
      stored = []
    }
    for (const edge of stored) {
      if (!edge || (!pageIds.has(edge.from) && !pageIds.has(edge.to))) continue
      const Out = pageIds.has(edge.from)
      const In = pageIds.has(edge.to)
      edges.push({
        id: edge.id,
        taskId: edge.taskId ?? taskId,
        from: edge.from,
        to: edge.to,
        relation: edge.relation,
        direction: Out && In ? 'self' : Out ? 'out' : 'in',
        createdAt: edge.createdAt ?? null,
      })
      // Every edge endpoint resolves into `refs`, including endpoints that are
      // themselves on this page: the broadcast row labels an edge from this
      // lookup alone and must not assume the far end is outside the page.
      for (const other of [edge.from, edge.to]) {
        if (refs[other]) continue
        const node = nodeById.get(other)
        if (!node) continue
        refs[other] = {
          id: node.id,
          kind: node.kind,
          state: node.state,
          label: nodeLabel(node),
          createdAt: node.createdAt ?? null,
        }
      }
    }
  }

  // Anchor targets are assets, never `refs`; a broken entity lookup must not
  // hide the page, so the whole resolution degrades to an empty list.
  let assets = []
  try {
    assets = edges
      .filter((edge) => edge.relation === 'anchors' && pageIds.has(edge.from))
      .map((edge) => resolveAsset(store, edge.to, edge))
      .filter(Boolean)
  } catch {
    assets = []
  }

  return { items, total, page, size, edges, refs, assets }
}
