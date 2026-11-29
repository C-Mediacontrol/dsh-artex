/**
 * Generic task profile: the neutral template for work that is neither a code
 * audit nor a document survey (a migration, a reconstruction plan, an
 * investigation, a build-out). It reuses the file coverage unit so scope and
 * coverage stay meaningful, but its prompts do not assume defects or findings.
 */
import { renderTaskReport } from '../report.js'
import { enumerateScope } from './scope.js'

export const genericProfile = {
  id: 'generic',
  title: '通用任务',

  entityKinds: {
    repo: { label: '工作区', icon: 'archive', order: 0 },
    dir: { label: '目录', icon: 'folder', order: 1, parent: 'repo' },
    file: { label: '文件', icon: 'file', order: 2, parent: 'dir' },
    doc: { label: '文档', icon: 'book', order: 3, parent: 'dir' },
    module: { label: '模块', icon: 'box', order: 4, parent: 'file' },
    dependency: { label: '依赖', icon: 'link', order: 5 },
    claim: { label: '结论', icon: 'check', order: 6 },
  },

  coverageUnit: 'file',
  findingSeverity: ['critical', 'high', 'medium', 'low', 'info'],

  /** Enumerate the files below the target as the coverage denominator. */
  scopeFor(target) {
    return enumerateScope(target, { kind: 'file' })
  },

  /** Canonicalize a model-supplied entity key. */
  normalizeKey(kind, raw) {
    const value = String(raw ?? '').trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/')
    if (kind === 'dependency') return value.replace(/\s+/g, '')
    const stripped = value.replace(/^\.\//, '').replace(/\/$/, '')
    return stripped === '' ? '.' : stripped
  },

  /** Resolve one entity's containing entity for the coverage graph. */
  parentOf(entity) {
    if (!entity || typeof entity !== 'object') return null
    if (typeof entity.parentId === 'string' && entity.parentId !== '') return entity.parentId
    const key = String(entity.key ?? '')
    if (entity.kind === 'dir') {
      if (key === '' || key === '.') return null
      const slash = key.lastIndexOf('/')
      return { kind: 'dir', key: slash === -1 ? '.' : (key.slice(0, slash) || '.') }
    }
    if (entity.kind === 'file' || entity.kind === 'doc') {
      const slash = key.lastIndexOf('/')
      return { kind: 'dir', key: slash === -1 ? '.' : (key.slice(0, slash) || '.') }
    }
    if (entity.kind === 'module' || entity.kind === 'claim') {
      const file = typeof entity.attrs?.file === 'string' ? entity.attrs.file.trim() : ''
      if (file !== '') return { kind: 'file', key: file }
      const hash = key.indexOf('#')
      if (hash > 0) return { kind: 'file', key: key.slice(0, hash) }
    }
    return null
  },

  prompts: {
    planner: [
      '你在规划一个通用探索/交付任务。先读 explore_overview、todo 与已有事实，明确本轮还缺哪些可验证的交付。',
      '只对能推进交付、且尚无事实覆盖的方向派意图；没有新方向时输出 0 个意图是合法的。',
      '每条意图写清：读哪些输入、产出什么文件或结论、用什么证据证明完成。',
    ].join('\n'),
    worker: [
      '你在执行一条通用任务意图。只用意图锚定的输入与 DSH 内置工具（read/grep/glob/pwsh/write/edit）。',
      '每完成一个可验证的观察或产出，调用 explore_record_fact 记录，并在 evidence 里写文件路径、命令或数字。',
      '如果发现的是缺陷而非普通结论，可以写成 finding；纯交付/调研结论写 fact 即可。',
      '结束时必须调用 explore_finish_work，说明完成了什么、还缺什么。',
    ].join('\n'),
    verifier: [
      '你在复核一条通用任务的结论或交付。只读原证据与产出物，检查它是否满足意图声明；',
      '不得改写原结论，结论只写入复测记录（reproduced / fixed / inconclusive）。',
    ].join('\n'),
  },

  /** Render the closing report; a generic task usually reports findings too. */
  report(task, snapshot, options = {}) {
    return renderTaskReport({
      title: '任务报告',
      profile: genericProfile,
      task,
      snapshot,
      includeAll: options?.includeAll === true,
    })
  },
}
