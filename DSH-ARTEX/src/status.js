/**
 * Shared status vocabulary for the ARTEX-parity task detail.
 *
 * Single source of truth for state labels and tones: the Host uses it in
 * snapshots and reports, and the Client mirrors the same table so a badge
 * reads identically in both places. Values here are fixed by the spec
 * (docs/specs/2026-11-29-artex-parity-design.md §2, §5); `rose` is reserved
 * for critical severity and is the only solid (non-tinted) tone.
 */

/** Tailwind class triple per tone; `neutral` is the unknown-value fallback. */
export const TONE = Object.freeze({
  neutral: { bg: 'bg-neutral-500/15', text: 'text-neutral-600', border: 'border-neutral-500/20' },
  blue: { bg: 'bg-blue-500/15', text: 'text-blue-600', border: 'border-blue-500/20' },
  green: { bg: 'bg-green-500/15', text: 'text-green-600', border: 'border-green-500/20' },
  amber: { bg: 'bg-amber-500/15', text: 'text-amber-600', border: 'border-amber-500/20' },
  red: { bg: 'bg-red-500/15', text: 'text-red-600', border: 'border-red-500/20' },
  rose: { bg: 'bg-rose-500', text: 'text-white', border: 'border-rose-500' },
  violet: { bg: 'bg-violet-500/15', text: 'text-violet-600', border: 'border-violet-500/20' },
  slate: { bg: 'bg-slate-500/15', text: 'text-slate-600', border: 'border-slate-500/20' },
})

/**
 * Domain → value → [Chinese label, tone]. Domains cover tasks (derived
 * display status), intent nodes, goals, finding severity, finding business
 * status, approvals, approval execution status, retests (row status and
 * verdict), and the broadcast-board node states for fact/hint/digest.
 */
export const STATUS = Object.freeze({
  task: {
    created: ['已创建', 'slate'], queued: ['排队中', 'amber'], running: ['运行中', 'blue'],
    paused: ['已暂停', 'amber'], done: ['已完成', 'green'], failed: ['失败', 'red'], timeout: ['超时', 'red'],
  },
  intent: {
    open: ['待领', 'slate'], running: ['执行中', 'blue'], paused: ['已暂停', 'amber'],
    done: ['已完成', 'green'], blocked: ['执行出错', 'red'], exhausted: ['预算耗尽', 'violet'],
    stopped: ['已停止', 'slate'], deleted: ['已删除', 'slate'],
  },
  // `met` is the snapshot's label for a graph goal that is `proven`;
  // `asserted` is a real, distinct state (proved with no evidence).
  goal: {
    open: ['进行中', 'blue'], met: ['已达成', 'green'],
    asserted: ['未证实', 'amber'], abandoned: ['已放弃', 'slate'],
  },
  severity: { critical: ['严重', 'rose'], high: ['高危', 'red'], medium: ['中危', 'amber'], low: ['低危', 'blue'] },
  finding: {
    pending: ['待处理', 'amber'], in_progress: ['处理中', 'blue'], confirmed: ['已确认', 'red'],
    triaged: ['已处理', 'green'], fixed: ['已修复', 'green'], false_positive: ['误报', 'slate'],
    ignored: ['忽略', 'slate'], duplicate: ['重复', 'slate'], risk_accepted: ['风险接受', 'violet'],
  },
  approval: {
    pending: ['待审批', 'amber'], allowed: ['已允许', 'green'], denied: ['已拒绝', 'red'], timeout: ['已超时', 'slate'],
  },
  execution: {
    not_started: ['尚未执行', 'slate'], awaiting_result: ['等待结果', 'blue'],
    not_executed: ['未执行', 'slate'], succeeded: ['执行成功', 'green'], failed: ['执行失败', 'red'], unknown: ['结果未知', 'amber'],
  },
  // ── 复测（retest 行状态 + 复测结论）─────────────────────────────────
  retest: {
    pending: ['待执行', 'slate'], running: ['执行中', 'blue'], completed: ['已完成', 'green'],
    failed: ['失败', 'red'], stopped: ['已停止', 'slate'],
  },
  // 复测结论。空字符串 '' 是合法状态（尚未给出结论），显示为“未保存”；
  // 它与未知值的回退不同，是词表里显式登记的一项（spec §2.4）。
  verdict: {
    '': ['未保存', 'neutral'],
    reproduced: ['仍可复现', 'red'], fixed: ['已修复', 'green'], inconclusive: ['无法确认', 'amber'],
  },
  // ── 播报板节点状态（STATE_META，仅 fact/hint/digest）─────────────────
  fact: {
    confirmed: ['已确认', 'green'], dismissed: ['已否定', 'slate'], origin: ['起点', 'slate'],
  },
  hint: { active: ['待采纳', 'violet'], consumed: ['已采纳', 'slate'] },
  digest: { active: ['生效中', 'green'], superseded: ['已替代', 'slate'] },
})

/**
 * Chinese label for one domain value.
 * @param {string} domain - status domain such as `task`.
 * @param {string} value - state value; unknown values echo themselves.
 * @returns {string} display label.
 */
export function statusLabel(domain, value) {
  return STATUS[domain]?.[value]?.[0] ?? String(value ?? '')
}

/**
 * Tone name for one domain value.
 * @param {string} domain - status domain such as `task`.
 * @param {string} value - state value; unknown values fall back to `neutral`.
 * @returns {string} key of {@link TONE}.
 */
export function statusTone(domain, value) {
  return STATUS[domain]?.[value]?.[1] ?? 'neutral'
}
