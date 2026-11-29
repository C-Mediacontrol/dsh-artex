/**
 * Cold-node compaction, aligned with ARTEX's digest layer: finished intents and
 * their conclusions are folded into `digest` nodes (members stay in the store,
 * linked by `covers`), so the rendered graph keeps a workable node count.
 */
import { buildNode, isObservationFact, newId, nowIso } from './model.js'

const MAX_GROUPS = 4
const KEEP_HOT = 6

/**
 * Fold cold intent groups into digests.
 * @param {object} store - kernel store.
 * @param {object} task - task record.
 * @param {{threshold?: number}} options - trigger threshold.
 * @returns {Promise<{created: number}>} number of digests created.
 */
export async function compactTask(store, task, options = {}) {
  const threshold = Number.isFinite(options.threshold) ? Math.max(2, options.threshold) : 10
  const nodes = store.listNodes(task.id)
  const edges = store.listEdges(task.id)
  const covered = new Set(
    edges.filter((edge) => edge.relation === 'covers').map((edge) => edge.to),
  )

  const facts = nodes
    .filter((node) => (isObservationFact(node) || node.kind === 'finding') && !covered.has(node.id))
    .sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt)))
  if (facts.length < threshold) return { created: 0 }

  // The newest conclusions stay hot; only older ones are eligible.
  const candidates = facts.slice(0, Math.max(0, facts.length - KEEP_HOT))
  const byOwner = new Map()
  for (const node of candidates) {
    if (!node.ownerIntentId) continue
    const intent = nodes.find((candidate) => candidate.id === node.ownerIntentId)
    if (!intent || intent.kind !== 'intent') continue
    // Only settled intents are cold enough to fold; `open`/`running`/`paused`
    // are still live (legacy `queued` reads as `open` before this point).
    if (intent.state === 'open' || intent.state === 'running' || intent.state === 'paused') continue
    if (covered.has(intent.id)) continue
    if (!byOwner.has(intent.id)) byOwner.set(intent.id, { intent, members: [] })
    byOwner.get(intent.id).members.push(node)
  }

  const groups = [...byOwner.values()]
    .filter((group) => group.members.length >= 2)
    .sort((left, right) => right.members.length - left.members.length)
    .slice(0, MAX_GROUPS)

  let created = 0
  for (const group of groups) {
    const summary = summarize(group)
    const facts = group.members.filter((member) => member.kind === 'fact')
    const findings = group.members.filter((member) => member.kind === 'finding')
    const digest = buildNode({
      taskId: task.id,
      kind: 'digest',
      state: 'active',
      payload: {
        summary,
        memberIds: {
          intents: [group.intent.id],
          facts: facts.map((member) => member.id),
          findings: findings.map((member) => member.id),
        },
        counts: { intents: 1, facts: facts.length, findings: findings.length },
      },
    })
    await store.putNode(digest)
    for (const member of [group.intent, ...group.members]) {
      await store.putEdge({
        id: newId('edge'),
        taskId: task.id,
        from: digest.id,
        to: member.id,
        relation: 'covers',
        createdAt: nowIso(),
      })
    }
    created += 1
  }
  return { created }
}

/**
 * One-line summary of a folded group.
 * @param {{intent: object, members: Array<object>}} group - fold group.
 * @returns {string} summary text.
 */
function summarize(group) {
  const clip = (text, limit) => {
    const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
    if (clean.length <= limit) return clean
    const cut = clean.slice(0, limit)
    const space = cut.lastIndexOf(' ')
    return `${space > limit * 0.6 ? cut.slice(0, space) : cut}…`
  }
  const intentText = clip(group.intent.payload?.summary, 34)
  const first = group.members[0]
  const firstText = clip(first?.payload?.summary ?? first?.payload?.title, 70)
  return [
    `压缩：意图「${intentText}」`,
    `· ${group.members.length} 条结论`,
    firstText ? `· ${firstText}` : '',
  ].filter(Boolean).join(' ').slice(0, 240)
}
