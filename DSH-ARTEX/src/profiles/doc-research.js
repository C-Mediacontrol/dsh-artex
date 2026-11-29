/**
 * Documentation-research profile: proves the kernel carries a second,
 * non-security domain without any new mechanism.
 */
import { isObservationFact } from '../model.js'

export const docResearchProfile = {
  id: 'doc-research',
  title: '文档/资料调研',

  entityKinds: {
    corpus: { label: '资料集', icon: 'archive', order: 0 },
    doc: { label: '文档', icon: 'file', order: 1, parent: 'corpus' },
    section: { label: '章节', icon: 'hash', order: 2, parent: 'doc' },
    topic: { label: '主题', icon: 'box', order: 3 },
    claim: { label: '论点', icon: 'quote', order: 4, parent: 'topic' },
  },

  coverageUnit: 'doc',
  findingSeverity: ['high', 'medium', 'low', 'info'],

  /**
   * Canonicalize a model-supplied entity key.
   * @param {string} kind - entity kind.
   * @param {string} raw - raw key.
   * @returns {string} stable key.
   */
  normalizeKey(kind, raw) {
    const value = String(raw ?? '').trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/')
    if (kind === 'topic' || kind === 'claim') return value.replace(/\s+/g, ' ').toLowerCase()
    const stripped = value.replace(/^\.\//, '').replace(/\/$/, '')
    return stripped === '' ? '.' : stripped
  },

  /**
   * Resolve one entity's containing entity for the coverage graph.
   *
   * A stored `parentId` wins (explicit containment written by a caller). A
   * document nests under its `attrs.corpus`; a section nests under its
   * document when the key is `<docKey>#<heading>` and under the previous
   * heading level when the heading path itself uses `/` (`doc.md#1/2` →
   * `doc.md#1`); a claim nests under its `attrs.topic`.
   * @param {object} entity - entity record.
   * @returns {string|{kind: string, key: string}|null} parent entity id,
   *   parent descriptor, or null.
   */
  parentOf(entity) {
    if (!entity || typeof entity !== 'object') return null
    if (typeof entity.parentId === 'string' && entity.parentId !== '') return entity.parentId
    const key = String(entity.key ?? '')
    if (entity.kind === 'doc') {
      const corpus = typeof entity.attrs?.corpus === 'string' ? entity.attrs.corpus.trim() : ''
      return corpus === '' ? null : { kind: 'corpus', key: corpus }
    }
    if (entity.kind === 'section') {
      const hash = key.indexOf('#')
      if (hash > 0) {
        const docKey = key.slice(0, hash)
        const heading = key.slice(hash + 1)
        const slash = heading.lastIndexOf('/')
        if (slash > 0) return { kind: 'section', key: `${docKey}#${heading.slice(0, slash)}` }
        return { kind: 'doc', key: docKey }
      }
      const docKey = typeof entity.attrs?.doc === 'string' ? entity.attrs.doc.trim() : ''
      return docKey === '' ? null : { kind: 'doc', key: docKey }
    }
    if (entity.kind === 'claim') {
      const topic = typeof entity.attrs?.topic === 'string' ? entity.attrs.topic.trim() : ''
      return topic === '' ? null : { kind: 'topic', key: topic }
    }
    return null
  },

  prompts: {
    planner: [
      '你在规划一个文档调研任务。读 explore_overview 与 todo：',
      '只对锚定了尚未覆盖文档的方向派意图；没有新方向时输出 0 个意图是合法的。',
      '每条意图写清：读哪份文档、验证什么说法、产出什么事实或矛盾点才算完成。',
    ].join('\n'),
    worker: [
      '你在执行一条文档调研意图。只用你领到的意图锚定的文档与 DSH 内置工具（read/grep/glob）。',
      '每个观察写成 fact（带证据：文件路径 + 引文片段）；资料间矛盾或结论风险写成 finding。',
      '查完必须调用 explore_finish_work，即使没有发现问题也要说明读了哪些文档。',
    ].join('\n'),
    verifier: [
      '你在复核一条文档调研 finding。只读原始文档与引文片段，用原引文重放判断该说法是否仍成立；',
      '不得修改 finding 原文，结论只写入复测记录（reproduced / fixed / inconclusive）。',
    ].join('\n'),
  },

  /**
   * Render the closing report for one finished task.
   * @param {object} task - task record.
   * @param {object} snapshot - nodes/entities of the task.
   * @returns {string} markdown report.
   */
  report(task, snapshot) {
    const findings = snapshot.nodes?.filter((node) => node.kind === 'finding') ?? []
    const facts = snapshot.nodes?.filter(isObservationFact) ?? []
    const rank = { critical: 0, high: 1, medium: 2, low: 3, info: 4 }
    const sorted = findings.slice().sort((left, right) => {
      const bySeverity = (rank[left.payload?.severity] ?? 5) - (rank[right.payload?.severity] ?? 5)
      if (bySeverity !== 0) return bySeverity
      return String(left.createdAt).localeCompare(String(right.createdAt))
    })
    const lines = [
      `# 文档调研报告：${task.target}`,
      '',
      `- 任务：${task.id}`,
      `- 状态：${task.state}${task.stoppedReason ? `（${task.stoppedReason}）` : ''}`,
      `- 轮次：${task.rounds}`,
      `- 生成时间：${new Date().toISOString()}`,
      `- 已覆盖文档：${snapshot.coverage?.covered ?? 0} / ${snapshot.coverage?.total ?? 0}`,
      `- 事实：${facts.length}`,
      `- 发现：${findings.length}`,
      '',
      '## 发现',
      '',
    ]
    if (sorted.length === 0) lines.push('本次未记录发现。')
    else {
      for (const finding of sorted) {
        const payload = finding.payload ?? {}
        lines.push(`### [${payload.severity ?? 'info'}] ${payload.title ?? finding.id}`)
        if (payload.evidence) lines.push('', '```', String(payload.evidence), '```')
        lines.push('')
      }
    }
    return lines.join('\n')
  },
}
