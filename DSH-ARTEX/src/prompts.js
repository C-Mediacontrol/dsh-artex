/** Prompt builders shared by the engine and the planner-facing worker tool. */

/**
 * Render the task's allow/deny constraints as prompt lines.
 * @param {object} task - task record.
 * @returns {string[]} deterministic prompt lines.
 */
export function constraintLines(task) {
  const constraints = Array.isArray(task?.constraints) ? task.constraints : []
  const usable = constraints.filter((item) => item && typeof item.text === 'string' && item.text.trim() !== '')
  if (usable.length === 0) return ['操作约束：无（按 profile 默认规则执行）。']
  const lines = ['操作约束（必须遵守）：']
  for (const kind of ['allow', 'deny']) {
    for (const item of usable) {
      if (item.kind !== kind) continue
      lines.push(`- ${kind}：${item.text.trim()}`)
    }
  }
  return lines
}

/**
 * Maximum number of scope rows rendered verbatim in a prompt. A task created
 * from a real repository now registers its whole target as scope (up to 2000
 * files), and listing every row in the planner/worker/verifier prompt would
 * dwarf the instructions; beyond this limit the scope is summarized per kind
 * and the model is pointed at `explore_coverage` for the full list.
 */
export const SCOPE_PROMPT_LIMIT = 40

/** Scope keys listed per kind when the scope has to be summarized. */
const SCOPE_SAMPLE_PER_KIND = 10

/**
 * Render the task's scope entries as prompt lines.
 *
 * Small scopes are listed verbatim (one row per line). A large scope — the
 * normal case for a freshly created task, whose scope is the enumerated target —
 * is summarized per kind with a bounded sample, because the authoritative
 * uncovered list is already available through `explore_coverage`.
 * @param {object} task - task record.
 * @returns {string[]} deterministic prompt lines.
 */
export function scopeLines(task) {
  const scope = Array.isArray(task?.scope) ? task.scope : []
  const usable = scope.filter((item) => item && typeof item.key === 'string' && item.key.trim() !== '')
  if (usable.length === 0) return ['测试范围：未显式登记（以目标目录为准）。']
  if (usable.length <= SCOPE_PROMPT_LIMIT) {
    return [
      '测试范围（scope）：',
      ...usable.map((item) => `- ${item.kind ?? 'unknown'}：${item.key.trim()}`),
    ]
  }
  const byKind = new Map()
  for (const item of usable) {
    const kind = typeof item.kind === 'string' && item.kind !== '' ? item.kind : 'unknown'
    const keys = byKind.get(kind) ?? []
    keys.push(item.key.trim())
    byKind.set(kind, keys)
  }
  const lines = [`测试范围（scope，共 ${usable.length} 项）：`]
  for (const [kind, keys] of byKind) {
    const sample = keys.slice(0, SCOPE_SAMPLE_PER_KIND)
    const more = keys.length > sample.length ? ' …' : ''
    lines.push(`- ${kind}：${keys.length} 项；示例：${sample.join('、')}${more}`)
  }
  lines.push('- 完整清单与未覆盖项用 explore_coverage 查询；不要臆造范围外的文件。')
  return lines
}

/**
 * Planner prompt for one round. The planner both produces intents and runs
 * workers as its own children, so their reports return inside the same turn.
 * @param {object} profile - active profile.
 * @param {object} task - task record.
 * @param {object} overview - compact graph state.
 * @returns {string} prompt text.
 */
export function plannerPrompt(profile, task, overview) {
  const workers = Math.max(1, Math.min(16, Number(task.budget?.workers) || 1))
  return [
    `你是探索任务的 planner（规划者）。任务 id：${task.id}`,
    `目标目录：${task.target}（profile：${task.profile}）`,
    '',
    '当前图态势：',
    '```json',
    JSON.stringify(overview, null, 2),
    '```',
    '',
    profile.prompts?.planner ?? '',
    '',
    ...constraintLines(task),
    ...scopeLines(task),
    '',
    '本轮流程（只规划，不执行）：',
    `1. 调用 explore_create_intents 派 0..N 条意图，taskId 必须原样传 "${task.id}"；`,
    '   每条意图写清 summary、entityIds（实体 id 数组，可空）、parents（**上游事实/发现/意图 id**，'
      + '凡是你依据已有事实派生的方向都要填，没有依据才留空）、why。',
    '2. 创建完意图后立即结束本轮；引擎会并发派发 worker（最多 ' + workers + ' 个），'
      + '它们全部结束后会再次唤醒你。',
    '3. 读 overview 的 recentFacts / recentFindings / digests 判断方向；digest 是被压缩的结论摘要，'
      + '需要成员细节时用 explore_expand_digest。',
    '4. 需要跨轮记住的计划用 explore_set_todo 写进共享待办（overview.todo 会回显；每条用短句，不要粘贴摘要）。',
    '5. 目标已被证据证明时，调用 explore_prove_goal，并传 evidenceId=证明该目标的事实/发现 id'
      + '（会产生 proves 边）；拿不出证据时用 asserted=true 标记未证实，不要谎称 proven。',
    '6. 没有新方向时不要再派意图，直接结束本轮（引擎会在无进展若干轮后收敛）。',
    '',
    '硬性要求：',
    '- 不要自己用 read/grep/glob/pwsh 读目标文件；调查由 worker 做。',
    '- 不要写 fact/finding/entity；worker 负责写回。',
    '- 不要调用 explore_run_worker：worker 由引擎调度，你只负责派意图。',
  ].join('\n')
}

/**
 * Finding fields a verifier is allowed to see, in a stable order. The original
 * finding stays read-only for the verifier (spec §2.4); the prompt carries a
 * copy but never an id the tool would accept as a write target.
 * @param {object} finding - finding business row.
 * @returns {object} prompt-safe view.
 */
function findingView(finding) {
  return {
    id: finding.id,
    taskId: finding.taskId ?? null,
    name: finding.name ?? '',
    vulnclass: finding.vulnclass ?? null,
    severity: finding.severity ?? 'info',
    summary: finding.summary ?? '',
    evidence: finding.evidence ?? '',
    report: finding.report ?? '',
    assetIds: Array.isArray(finding.assetIds) ? finding.assetIds : [],
    status: finding.status ?? 'pending',
  }
}

/**
 * Prompt for the independent verifier session of one retest. It opens with the
 * finding snapshot and the **original task constraints**, and closes with the
 * four rules that make the round auditable: read the context first, verify
 * minimally, never rewrite the finding, and save a verdict before ending.
 * @param {object} profile - active profile.
 * @param {object} task - task record.
 * @param {object} finding - finding business row captured at start.
 * @param {object} retest - running retest row (its `notes` are shown).
 * @returns {string} prompt text.
 */
export function verifierPrompt(profile, task, finding, retest) {
  return [
    '你是独立复测会话的 verifier（复核者）。你不属于任务的 planner/worker，只对一条 finding 做最小针对性复核。',
    `复测 id：${retest.id}；finding id：${finding.id}；任务 id：${task.id}`,
    `任务目标：${task.target}（profile：${task.profile}）`,
    '',
    '待复核 finding（发起瞬间的快照，只读）：',
    '```json',
    JSON.stringify(findingView(finding), null, 2),
    '```',
    ...(retest.notes ? [`用户补充说明（notes）：${retest.notes}`] : []),
    '',
    profile.prompts?.verifier ?? '',
    '',
    ...constraintLines(task),
    ...scopeLines(task),
    '',
    '执行顺序（必须遵守）：',
    '1. 先调用 explore_get_retest_context，读取复测记录、finding 快照与原任务约束；',
    '2. 再做最小针对性验证：重放原证据路径、原触发条件或针对原修复点检查，不做无关的全量探索；',
    '3. 不得修改 finding 原文（name/summary/evidence/report）；结论只写入复测记录；',
    '4. 结束前必须调用 explore_record_retest_result，verdict 取 reproduced、fixed 或 inconclusive，'
      + '并给出 summary 与 evidence；没有保存结论的会话会被记为 failed。',
    '',
    '硬性要求：',
    '- 只读原证据，不调用 explore_record_fact / explore_record_finding / explore_finish_work；',
    '- 本会话不占用任务的 worker 并发，也不需要也不能派 intent；',
    '- 原任务约束（allow/deny）同样适用于本会话。',
  ].join('\n')
}

/**
 * Worker prompt for one claimed intent.
 * @param {object} profile - active profile.
 * @param {object} task - task record.
 * @param {object} intent - claimed intent node.
 * @returns {string} prompt text.
 */
export function workerPrompt(profile, task, intent) {
  const unit = profile.coverageUnit ?? 'file'
  return [
    '你是探索任务的 worker（执行者），是 planner 的子代理，报告会回到 planner。',
    `任务 id：${task.id}；意图 id：${intent.id}`,
    `任务目标：${task.target}（profile：${task.profile}）`,
    '',
    '你领到的意图：',
    '```json',
    JSON.stringify(intent.payload, null, 2),
    '```',
    '',
    profile.prompts?.worker ?? '',
    '',
    ...constraintLines(task),
    ...scopeLines(task),
    '',
    '硬性要求：',
    '- 调查只用 read/grep/glob/pwsh 等工具，不要修改目标仓库。',
    `- 每个观察调用 explore_record_fact，taskId="${task.id}"、intentId="${intent.id}"，并带 evidence。`,
    '- 发现缺陷调用 explore_record_finding，带 severity 与 evidence。',
    `- 发现的覆盖单位（kind="${unit}"）用 explore_upsert_entity 登记：taskId、intentId 原样传，`
      + 'key 用**相对目标目录**的路径，不要混用绝对路径、盘符或带目标前缀的路径（同一文件只能有一个 key）。',
    `- 结束时必须调用 explore_finish_work，intentId="${intent.id}"，outcome=done 或 blocked。`,
  ].join('\n')
}
