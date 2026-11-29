/** Compact task snapshot shared by the panel route and future report output. */
import { isObservationFact } from './model.js'
import { resolveTaskStatus } from './task-status.js'

/**
 * Graph goal states projected onto the shared status vocabulary. The graph
 * records proof as `proven`; the panel calls that `met`. `asserted` is a real
 * state and passes through unchanged.
 */
const GOAL_STATE = Object.freeze({ proven: 'met' })

/**
 * Project one task's graph into the bounded shape the panel renders.
 * @param {object} store - kernel store.
 * @param {object|null} task - task record, or null when the session has none.
 * @param {object|null} profile - active profile.
 * @param {object} [options] - optional derived-status inputs.
 * @param {boolean} [options.running] - whether the engine holds a live run for
 *   this task. Omitted callers fall back to the paused/queued/created
 *   derivation, so report writers and tests need no engine handle.
 * @returns {object} snapshot.
 */
export function snapshotOf(store, task, profile, options = {}) {
  if (!task) return { task: null }
  const running = options?.running === true
  const nodes = store.listNodes(task.id)
  const pick = (kind) => nodes.filter((node) => node.kind === kind)
  const entities = store.listEntities(task.id)
  const edges = store.listEdges(task.id)
  const doneIntents = new Set(
    pick('intent').filter((node) => node.state === 'done').map((node) => node.id),
  )
  const nodeById = new Map(nodes.map((node) => [node.id, node]))
  const covered = new Set()
  for (const edge of edges) {
    if (edge.relation !== 'anchors') continue
    const source = nodeById.get(edge.from)
    const counted = doneIntents.has(edge.from)
      || (source?.ownerIntentId !== undefined && doneIntents.has(source.ownerIntentId))
    if (!counted) continue
    covered.add(edge.to)
  }
  const unit = profile?.coverageUnit ?? 'file'
  const units = entities.filter((entity) => entity.kind === unit)
  const coveredUnits = units.filter((entity) => covered.has(entity.id))

  return {
    task: {
      id: task.id,
      state: task.state,
      status: task.status,
      paused: task.paused === true,
      queued: task.queued === true,
      // Derived label (terminal > paused > live run > queued > created) so the
      // panel never has to know the priority rules.
      displayStatus: resolveTaskStatus(task, running),
      target: task.target,
      profile: task.profile,
      rounds: task.rounds,
      budget: task.budget,
      stoppedReason: task.stoppedReason ?? null,
      reportPath: task.reportPath ?? null,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
    },
    graph: buildGraph(nodes, entities, edges),
    todo: Array.isArray(task.todo) ? task.todo : [],
    goals: pick('goal').map((node) => ({
      id: node.id,
      state: GOAL_STATE[node.state] ?? node.state,
      text: node.payload?.text ?? node.id,
    })),
    counts: {
      intents: pick('intent').length,
      // The origin root is a fact node but task context, not a conclusion.
      facts: nodes.filter(isObservationFact).length,
      findings: pick('finding').length,
      hints: pick('hint').length,
      digests: pick('digest').length,
      entities: entities.length,
    },
    coverage: {
      unit,
      total: units.length,
      covered: coveredUnits.length,
      ratio: units.length === 0 ? 0 : Number((coveredUnits.length / units.length).toFixed(3)),
    },
    intents: pick('intent')
      .slice(-20)
      .map((node) => ({ id: node.id, state: node.state, summary: node.payload?.summary ?? node.id })),
    facts: nodes
      .filter(isObservationFact)
      .slice(-10)
      .map((node) => ({ id: node.id, summary: node.payload?.summary ?? '' })),
    findings: pick('finding')
      .slice(-10)
      .map((node) => ({
        id: node.id,
        title: node.payload?.title ?? node.id,
        severity: node.payload?.severity ?? 'info',
      })),
    hints: pick('hint').map((node) => node.payload?.text ?? '').filter(Boolean),
    generatedAt: new Date().toISOString(),
  }
}

/**
 * Bounded node-link projection for the graph view. Active digests collapse
 * their members (edges are rewired onto the digest, `covers` is structural and
 * never drawn), mirroring ARTEX's collapseDigestGraph.
 * @param {Array<object>} nodes - exploration nodes of the task.
 * @param {Array<object>} entities - entities of the task.
 * @param {Array<object>} edges - edges of the task.
 * @returns {{nodes: Array<object>, edges: Array<object>, truncated: boolean}} graph.
 */
function buildGraph(nodes, entities, edges) {
  const limits = { goal: 50, intent: 40, fact: 40, finding: 40, hint: 20, entity: 80 }
  const byId = new Map(nodes.map((node) => [node.id, node]))

  const labelOf = (node) => {
    const payload = node.payload ?? {}
    if (node.kind === 'goal' || node.kind === 'hint') return payload.text ?? node.id
    if (node.kind === 'intent' || node.kind === 'fact') return payload.summary ?? node.id
    if (node.kind === 'digest') return payload.summary ?? '压缩'
    return payload.title ?? node.id
  }

  const activeDigests = nodes.filter((node) => node.kind === 'digest' && node.state === 'active')
  const digestIds = new Set(activeDigests.map((node) => node.id))
  const covers = edges.filter((edge) => edge.relation === 'covers' && digestIds.has(edge.from))
  const memberToDigest = new Map()
  for (const edge of covers) memberToDigest.set(edge.to, edge.from)

  const remap = (id) => memberToDigest.get(id) ?? id
  const seen = new Set()
  const remapped = []
  for (const edge of edges) {
    if (edge.relation === 'covers') continue
    const from = remap(edge.from)
    const to = remap(edge.to)
    if (from === to) continue
    const key = `${from}>${to}:${edge.relation}`
    if (seen.has(key)) continue
    seen.add(key)
    remapped.push({ from, to, relation: edge.relation })
  }
  // yields(A→B) and derived_from(B→A) are inverse; keep the production edge.
  const produced = new Set(remapped.filter((edge) => edge.relation === 'yields').map((edge) => `${edge.from} ${edge.to}`))
  const collapsedEdges = remapped.filter(
    (edge) => !(edge.relation === 'derived_from' && produced.has(`${edge.to} ${edge.from}`)),
  )

  const kept = []
  let truncated = false
  const visible = nodes.filter((node) => node.kind !== 'digest' && !memberToDigest.has(node.id))
  for (const kind of ['goal', 'intent', 'fact', 'finding', 'hint']) {
    const items = visible.filter((node) => node.kind === kind)
    const limit = limits[kind] ?? 50
    if (items.length > limit) truncated = true
    for (const node of items.slice(-limit)) {
      kept.push({
        id: node.id,
        kind,
        state: node.state,
        label: labelOf(node),
        severity: node.payload?.severity ?? null,
      })
    }
  }
  for (const entity of entities
    .slice()
    .sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)))
    .slice(0, limits.entity)) {
    kept.push({ id: entity.id, kind: 'entity', state: '', label: entity.key })
  }
  if (entities.length > limits.entity) truncated = true

  for (const digest of activeDigests) {
    const memberIds = covers.filter((edge) => edge.from === digest.id).map((edge) => edge.to)
    const memberLabels = memberIds
      .map((id) => byId.get(id))
      .filter(Boolean)
      .map((node) => labelOf(node))
    kept.push({
      id: digest.id,
      kind: 'digest',
      state: digest.state,
      label: labelOf(digest),
      severity: null,
      members: memberLabels.slice(0, 10),
      memberCount: memberIds.length,
    })
  }

  const ids = new Set(kept.map((node) => node.id))
  const keptEdges = collapsedEdges.filter((edge) => ids.has(edge.from) && ids.has(edge.to))
  return { nodes: kept, edges: keptEdges, truncated }
}
