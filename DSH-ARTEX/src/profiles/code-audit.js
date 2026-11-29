/**
 * Code-audit profile: the first non-security domain that proves the kernel is
 * domain-neutral. Entities are repository objects, the coverage unit is a
 * file, and findings are defects or risks in reviewed code.
 */
import { isObservationFact } from '../model.js'

export const codeAuditProfile = {
  id: 'code-audit',
  title: '代码库审计',

  /** Entity vocabulary; `parent` names the kind a normalized key nests under. */
  entityKinds: {
    repo: { label: '仓库' },
    dir: { label: '目录', parent: 'repo' },
    file: { label: '文件', parent: 'dir' },
    module: { label: '模块' },
    symbol: { label: '符号', parent: 'file' },
    dependency: { label: '依赖' },
    config: { label: '配置' },
  },

  coverageUnit: 'file',
  findingSeverity: ['critical', 'high', 'medium', 'low', 'info'],

  /**
   * Canonicalize a model-supplied entity key.
   * @param {string} kind - entity kind.
   * @param {string} raw - raw key from the model.
   * @returns {string} stable key.
   */
  normalizeKey(kind, raw) {
    const value = String(raw ?? '').trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/')
    if (kind === 'dependency') return value.replace(/\s+/g, '')
    const stripped = value.replace(/^\.\//, '').replace(/\/$/, '')
    return stripped === '' ? '.' : stripped
  },

  prompts: {
    planner: [
      '你在规划一个代码库审计任务。读 explore_overview 与 todo：',
      '只对「锚定了尚未覆盖文件」的方向派意图；没有新方向时输出 0 个意图是合法的。',
      '每条意图必须写明：查什么文件/模块、验证什么假设、产出什么事实才算完成。',
    ].join('\n'),
    worker: [
      '你在执行一条代码审计意图。只用你领到的意图锚定的文件与 DSH 内置工具（read/grep/glob/pwsh）。',
      '每个观察都写成 fact（带证据 path:line 或命令摘要）；发现缺陷写成 finding（severity + 证据）。',
      '查完必须调用 explore_finish_work，即使没有发现问题也要说明查了什么。',
    ].join('\n'),
    verifier: [
      '你在复核一条代码审计 finding。只读原证据（相关源码、命令输出、diff），重放原触发条件或检查原修复点；',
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
    const facts = (snapshot.nodes ?? []).filter(isObservationFact)
    const findings = snapshot.nodes.filter((node) => node.kind === 'finding')
    const rank = { critical: 0, high: 1, medium: 2, low: 3, info: 4 }
    const sorted = findings.slice().sort((left, right) => {
      const bySeverity = (rank[left.payload?.severity] ?? 5) - (rank[right.payload?.severity] ?? 5)
      if (bySeverity !== 0) return bySeverity
      return String(left.createdAt).localeCompare(String(right.createdAt))
    })
    const covered = snapshot.coverage?.covered ?? 0
    const total = snapshot.coverage?.total ?? 0
    const lines = [
      `# 代码库审计报告：${task.target}`,
      '',
      `- 任务：${task.id}`,
      `- 状态：${task.state}${task.stoppedReason ? `（${task.stoppedReason}）` : ''}`,
      `- 轮次：${task.rounds}`,
      `- 生成时间：${new Date().toISOString()}`,
      `- 覆盖：${covered} / ${total} ${snapshot.coverage?.unit ?? 'file'}`,
      `- 实体：${snapshot.counts?.entities ?? 0}`,
      `- 事实：${facts.length}`,
      `- 发现：${findings.length}`,
      '',
      '## 发现',
      '',
    ]
    if (sorted.length === 0) {
      lines.push('本次未记录发现。')
    } else {
      for (const finding of sorted) {
        const payload = finding.payload ?? {}
        lines.push(`### [${payload.severity ?? 'info'}] ${payload.title ?? finding.id}`)
        if (payload.summary && payload.summary !== payload.title) lines.push('', String(payload.summary))
        if (payload.evidence) lines.push('', '```', String(payload.evidence), '```')
        lines.push('')
      }
    }
    if (facts.length > 0) {
      lines.push('## 事实摘要', '')
      for (const fact of facts.slice(0, 15)) {
        lines.push(`- ${fact.payload?.summary ?? fact.id}`)
      }
      if (facts.length > 15) lines.push(`- …共 ${facts.length} 条`)
      lines.push('')
    }
    return lines.join('\n')
  },
}
