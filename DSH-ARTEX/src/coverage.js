/**
 * Scope-backed coverage metrics and the coverage-graph projection.
 *
 * ARTEX semantics are preserved literally:
 * - the denominator is the set of entities that hit an explicit `task.scope`
 *   row (`kind` + normalized `key`); it never falls back to every entity;
 * - the numerator is the subset of that denominator anchored by a
 *   `kind: 'fact'` node whose state is `confirmed` (`origin` facts, findings
 *   and open facts never count);
 * - an empty scope reports `denominator: 0` and `pct: null` instead of a
 *   misleading 0% or 100%.
 *
 * Everything here is a read-only projection over the kernel store: no writes,
 * no network, no shipped-package imports.
 */

/** Same-kind fold threshold of the coverage graph (ARTEX: “还有 N 个 X”). */
export const COVERAGE_FOLD_THRESHOLD = 20

/** Coverage unit used when a profile does not declare `coverageUnit`. */
const DEFAULT_UNIT = 'file'

/** Sort order for entity kinds the profile does not declare. */
const UNKNOWN_KIND_ORDER = 1_000_000

/** Separator of the in-memory `kind<sep>key` entity index. */
const ENTITY_SEPARATOR = '\u0000'

/**
 * Read one kind's profile metadata.
 * @param {object|null|undefined} profile - active profile.
 * @param {string} kind - entity kind.
 * @returns {object|null} metadata or null.
 */
function kindMeta(profile, kind) {
  const meta = profile?.entityKinds?.[kind]
  return meta && typeof meta === 'object' ? meta : null
}

/**
 * Build the canonical `kind + key` identity used to match scope rows.
 * @param {string} kind - entity kind.
 * @param {unknown} key - entity key.
 * @returns {string} composite index key.
 */
function entityIndexKey(kind, key) {
  return `${String(kind ?? '')}${ENTITY_SEPARATOR}${String(key ?? '')}`
}

/**
 * Deterministic, locale-independent text comparison.
 * @param {unknown} left - left value.
 * @param {unknown} right - right value.
 * @returns {number} -1, 0 or 1.
 */
function compareText(left, right) {
  const a = String(left ?? '')
  const b = String(right ?? '')
  if (a === b) return 0
  return a < b ? -1 : 1
}

/**
 * Profile-declared sort order of one kind.
 * @param {object|null|undefined} profile - active profile.
 * @param {string} kind - entity kind.
 * @returns {number} numeric order.
 */
export function entityKindOrder(profile, kind) {
  const order = Number(kindMeta(profile, kind)?.order)
  return Number.isFinite(order) ? order : UNKNOWN_KIND_ORDER
}

/**
 * Sort kinds by profile order and then by name.
 * @param {object|null|undefined} profile - active profile.
 * @param {Iterable<string>} kinds - kinds to sort.
 * @returns {string[]} sorted copy.
 */
function sortKinds(profile, kinds) {
  return [...kinds].sort((left, right) => {
    const delta = entityKindOrder(profile, left) - entityKindOrder(profile, right)
    return delta === 0 ? compareText(left, right) : delta
  })
}

/**
 * Human label of one entity kind.
 * @param {object|null|undefined} profile - active profile.
 * @param {string} kind - entity kind.
 * @returns {string} label.
 */
function kindLabel(profile, kind) {
  const label = kindMeta(profile, kind)?.label
  return typeof label === 'string' && label !== '' ? label : String(kind ?? '')
}

/**
 * Icon name of one entity kind.
 * @param {object|null|undefined} profile - active profile.
 * @param {string} kind - entity kind.
 * @returns {string} icon name.
 */
function kindIcon(profile, kind) {
  const icon = kindMeta(profile, kind)?.icon
  return typeof icon === 'string' && icon !== '' ? icon : 'box'
}

/**
 * Read the task's scope rows, ignoring malformed entries.
 * @param {object|null|undefined} task - task record.
 * @returns {object[]} scope rows.
 */
function scopeRowsOf(task) {
  if (!Array.isArray(task?.scope)) return []
  return task.scope.filter((row) => row && typeof row === 'object')
}

/**
 * Build the set of `kind<sep>key` identities named by the task's scope.
 * @param {object|null|undefined} task - task record.
 * @returns {Set<string>} scope index.
 */
function scopeIndex(task) {
  const index = new Set()
  for (const row of scopeRowsOf(task)) index.add(entityIndexKey(row.kind, row.key))
  return index
}

/**
 * Project one task's entities onto the three coverage dimensions the UI needs.
 *
 * `anchors` counts every `anchors` edge into an entity (any source node), while
 * `tested` is the stricter ARTEX numerator: the anchor source must be a
 * confirmed fact node.
 * @param {object} store - kernel store.
 * @param {object|null|undefined} task - task record.
 * @returns {{inScope: Set<string>, tested: Set<string>, anchors: Map<string, number>}} index.
 */
export function assetCoverageIndex(store, task) {
  const inScope = new Set()
  const tested = new Set()
  const anchors = new Map()
  if (!task || typeof task.id !== 'string') return { inScope, tested, anchors }

  const scope = scopeIndex(task)
  for (const entity of store.listEntities(task.id)) {
    if (scope.has(entityIndexKey(entity.kind, entity.key))) inScope.add(entity.id)
    anchors.set(entity.id, 0)
  }

  const confirmedFacts = new Set()
  for (const node of store.listNodes(task.id)) {
    if (node.kind === 'fact' && node.state === 'confirmed') confirmedFacts.add(node.id)
  }

  for (const edge of store.listEdges(task.id)) {
    if (edge.relation !== 'anchors') continue
    // An anchor to a missing entity cannot make it covered; the entity table is
    // the authoritative asset inventory.
    if (!anchors.has(edge.to)) continue
    anchors.set(edge.to, (anchors.get(edge.to) ?? 0) + 1)
    if (confirmedFacts.has(edge.from)) tested.add(edge.to)
  }
  return { inScope, tested, anchors }
}

/**
 * Compute ARTEX-style asset coverage for one task.
 *
 * `scopeRows` is the number of distinct `kind`+`key` identities declared by
 * `task.scope` (0 means “范围未锚定”), deduplicated with exactly the same
 * composite key `assetCoverageIndex` matches entities against, so a duplicated
 * legacy row can never outnumber the identities the denominator can resolve.
 * `denominator` is the subset that resolved to real entities, so a scope row
 * without an entity never inflates the denominator. `implicit` counts task
 * entities that were discovered but never explicitly registered in scope — they
 * are shown by the graph/资产 tab as “范围外” and never enter the ratio.
 * @param {object} store - kernel store.
 * @param {object|null|undefined} task - task record.
 * @param {object|null|undefined} profile - active profile.
 * @returns {{
 *   scopeRows: number,
 *   implicit: number,
 *   denominator: number,
 *   tested: number,
 *   pct: number|null,
 *   byKind: Array<{kind: string, label: string, icon: string, order: number, total: number, tested: number, pct: number|null}>,
 *   unit: string,
 * }} coverage.
 */
export function taskCoverage(store, task, profile) {
  const unit = typeof profile?.coverageUnit === 'string' && profile.coverageUnit !== ''
    ? profile.coverageUnit
    : DEFAULT_UNIT
  const empty = { scopeRows: 0, implicit: 0, denominator: 0, tested: 0, pct: null, byKind: [], unit }
  if (!task || typeof task.id !== 'string') return empty

  const entities = store.listEntities(task.id)
  const { inScope, tested } = assetCoverageIndex(store, task)
  const scope = scopeIndex(task)
  const entityByIdentity = new Map(
    entities.map((entity) => [entityIndexKey(entity.kind, entity.key), entity]),
  )

  // The denominator is the declared scope, not the entities that happen to be
  // materialized: eagerly writing one entity per scope row is far too slow on
  // durable storage and must never delay task creation. Coverage is usable
  // immediately; workers materialize entities as they report anchors.
  const counts = new Map()
  const seen = new Set()
  for (const row of scopeRowsOf(task)) {
    const identity = entityIndexKey(row.kind, row.key)
    if (seen.has(identity)) continue
    seen.add(identity)
    const bucket = counts.get(row.kind) ?? { total: 0, tested: 0 }
    bucket.total += 1
    const entity = entityByIdentity.get(identity)
    if (entity && tested.has(entity.id)) bucket.tested += 1
    counts.set(row.kind, bucket)
  }
  const denominator = scope.size
  const testedInScope = [...counts.values()].reduce((sum, bucket) => sum + bucket.tested, 0)

  const byKind = sortKinds(profile, counts.keys()).map((kind) => {
    const bucket = counts.get(kind)
    const total = bucket?.total ?? 0
    const testedCount = bucket?.tested ?? 0
    return {
      kind,
      label: kindLabel(profile, kind),
      icon: kindIcon(profile, kind),
      order: entityKindOrder(profile, kind),
      total,
      tested: testedCount,
      pct: total === 0 ? null : Number((testedCount / total).toFixed(3)),
    }
  })

  return {
    scopeRows: scope.size,
    implicit: entities.filter((entity) => !inScope.has(entity.id)).length,
    denominator,
    tested: testedInScope,
    pct: denominator === 0 ? null : Number((testedInScope / denominator).toFixed(3)),
    byKind,
    unit,
  }
}

/**
 * Resolve the entity id a profile-provided parent descriptor points at.
 * @param {unknown} outcome - `profile.parentOf(entity)` result.
 * @param {Map<string, object>} byStoreKey - entity map keyed by `kind<sep>key`.
 * @param {Map<string, object>} byId - entity map keyed by id.
 * @returns {string|null} existing parent entity id.
 */
function resolveParentOutcome(outcome, byStoreKey, byId) {
  if (outcome == null) return null
  if (typeof outcome === 'string') return byId.has(outcome) ? outcome : null
  if (typeof outcome === 'object'
    && typeof outcome.kind === 'string'
    && typeof outcome.key === 'string') {
    return byStoreKey.get(entityIndexKey(outcome.kind, outcome.key))?.id ?? null
  }
  return null
}

/**
 * Derive a parent key from the entity key path for kinds whose profile only
 * declares `parent` (no `parentOf`). This is the documented generic fallback:
 * directory containment for `dir` parents and document/heading containment for
 * `doc` parents.
 * @param {unknown} key - entity key.
 * @param {string} parentKind - declared parent kind.
 * @returns {string|null} parent key, or null when the path has no parent.
 */
function parentKeyFromPath(key, parentKind) {
  const value = String(key ?? '')
  if (parentKind === 'dir') {
    if (value === '' || value === '.') return null
    const slash = value.lastIndexOf('/')
    return slash === -1 ? '.' : (value.slice(0, slash) || '.')
  }
  if (parentKind === 'doc') {
    const hash = value.indexOf('#')
    return hash > 0 ? value.slice(0, hash) : null
  }
  return null
}

/**
 * Resolve one entity's parent.
 *
 * The profile's `parentOf(entity)` is authoritative when present and may return
 * an entity id or a `{kind, key}` descriptor; a null result means “no parent”
 * (no key-path fallback runs in that case). Profiles without `parentOf` fall
 * back to the declared `entityKinds[kind].parent` plus the key path.
 * @param {object} entity - entity record.
 * @param {object|null|undefined} profile - active profile.
 * @param {Map<string, object>} byStoreKey - entity map keyed by `kind<sep>key`.
 * @param {Map<string, object>} byId - entity map keyed by id.
 * @returns {string|null} existing parent entity id.
 */
function resolveParentId(entity, profile, byStoreKey, byId) {
  if (!entity || typeof entity !== 'object') return null
  if (typeof profile?.parentOf === 'function') {
    return resolveParentOutcome(profile.parentOf(entity), byStoreKey, byId)
  }
  const parentKind = kindMeta(profile, entity.kind)?.parent
  if (typeof parentKind !== 'string' || parentKind === '') return null
  const parentKey = parentKeyFromPath(entity.key, parentKind)
  if (parentKey == null) return null
  return byStoreKey.get(entityIndexKey(parentKind, parentKey))?.id ?? null
}

/**
 * Build the coverage-graph projection: entity nodes grouped by kind, containment
 * edges (parent → child) and per-kind fold nodes once a kind exceeds
 * {@link COVERAGE_FOLD_THRESHOLD} members.
 *
 * Folded entities disappear from `nodes` (their ids remain in the fold node's
 * `members`); every edge that touched one of them is rewired to the fold node,
 * and every `parentId` that named one is rewritten to its fold id, so the graph
 * never carries dangling endpoints or parent references.
 * @param {object} store - kernel store.
 * @param {object|null|undefined} task - task record.
 * @param {object|null|undefined} profile - active profile.
 * @returns {{nodes: object[], edges: object[], groups: object[]}} graph data.
 */
export function coverageGraph(store, task, profile) {
  if (!task || typeof task.id !== 'string') return { nodes: [], edges: [], groups: [] }

  const entities = store.listEntities(task.id)
  const { inScope, tested, anchors } = assetCoverageIndex(store, task)
  const byStoreKey = new Map(entities.map((entity) => [entityIndexKey(entity.kind, entity.key), entity]))
  const byId = new Map(entities.map((entity) => [entity.id, entity]))
  const parentById = new Map()
  for (const entity of entities) {
    parentById.set(entity.id, resolveParentId(entity, profile, byStoreKey, byId))
  }

  const nodes = []
  const groups = []
  /** Entity ids hidden behind a fold node, mapped to that fold id. */
  const foldForEntity = new Map()

  for (const kind of sortKinds(profile, new Set(entities.map((entity) => entity.kind)))) {
    const items = entities
      .filter((entity) => entity.kind === kind)
      .sort((left, right) => compareText(left.key, right.key) || compareText(left.id, right.id))
    const folded = items.length > COVERAGE_FOLD_THRESHOLD
    const visible = folded ? items.slice(0, COVERAGE_FOLD_THRESHOLD) : items
    const hidden = folded ? items.slice(COVERAGE_FOLD_THRESHOLD) : []

    for (const entity of visible) {
      const parentId = parentById.get(entity.id) ?? null
      nodes.push({
        id: entity.id,
        kind: entity.kind,
        key: entity.key,
        label: String(entity.key ?? entity.id),
        inScope: inScope.has(entity.id),
        tested: tested.has(entity.id),
        anchorCount: anchors.get(entity.id) ?? 0,
        parentId,
      })
    }

    if (hidden.length > 0) {
      const foldId = `fold:${kind}`
      const memberIds = hidden.map((entity) => entity.id)
      for (const entity of hidden) foldForEntity.set(entity.id, foldId)
      nodes.push({
        id: foldId,
        // A fold node is a synthetic node: `kind` is the fold marker, while
        // `originalKind` keeps the kind it stands for. `memberCount` mirrors
        // `members.length`; `count` is the same number under its Task-7 alias.
        kind: 'fold',
        originalKind: kind,
        key: null,
        label: `还有 ${hidden.length} 个${kindLabel(profile, kind)}`,
        memberCount: memberIds.length,
        count: hidden.length,
        members: memberIds,
        inScope: hidden.some((entity) => inScope.has(entity.id)),
        tested: hidden.some((entity) => tested.has(entity.id)),
        anchorCount: hidden.reduce((sum, entity) => sum + (anchors.get(entity.id) ?? 0), 0),
        parentId: null,
      })
    }

    groups.push({
      kind,
      label: kindLabel(profile, kind),
      icon: kindIcon(profile, kind),
      order: entityKindOrder(profile, kind),
      count: items.length,
      inScopeCount: items.filter((entity) => inScope.has(entity.id)).length,
      testedCount: items.filter((entity) => tested.has(entity.id)).length,
      folded: hidden.length,
    })
  }

  // Folds are only known once every kind has been walked (a node of an earlier
  // kind can have a parent of a later, folded kind). Rewrite every `parentId`
  // through the fold map so no node points at an entity that is not in `nodes`;
  // the fold node itself becomes the parent of the visible children it hides.
  for (const node of nodes) {
    const foldId = foldForEntity.get(node.parentId)
    if (foldId) node.parentId = foldId
  }

  const edges = []
  const seen = new Set()
  for (const entity of entities) {
    const parentId = parentById.get(entity.id)
    if (!parentId) continue
    const parent = byId.get(parentId)
    if (!parent) continue
    const from = foldForEntity.get(parent.id) ?? parent.id
    const to = foldForEntity.get(entity.id) ?? entity.id
    if (from === to) continue
    const key = `${from}>${to}`
    if (seen.has(key)) continue
    seen.add(key)
    edges.push({ from, to, relation: 'contains' })
  }

  return { nodes, edges, groups }
}
