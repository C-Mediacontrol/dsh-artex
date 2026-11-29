/** Human `/explore` command: task lifecycle, goals and hints against the durable store. */
import { buildNode, clampInt, isObservationFact, nowIso } from './model.js'
import { constraintLines, scopeLines } from './prompts.js'
import { statusLabel } from './status.js'
import { isTerminal, resolveTaskStatus } from './task-status.js'
import { addGoalNode, createTask, reviveTask } from './taskops.js'

/**
 * Register the `/explore` command.
 * @param {object} state - plugin state from `apply` (ctx, settings, storePromise, profiles, engine).
 */
export function registerCommands({ ctx, settings, storePromise, profiles, engine }) {
  ctx.commands.register({
    name: 'explore',
    description: 'Autonomous exploration engine: start, goals, hints, status, pause, resume, stop.',
    input: {
      hint: 'start <target> [--description "…"] [--goal "…"]… [--hint "…"]… | goal <text> | hint <text> | goals | status | pause | resume | stop',
    },
    async handler({ agent, rawInput }) {
      try {
        const store = await storePromise
        return await run({ ctx, store, agent, rawInput, settings, profiles, engine })
      } catch (error) {
        return { kind: 'error', text: `explore: ${error?.message ?? error}` }
      }
    },
  })
}

async function run({ ctx, store, agent, rawInput, settings, profiles, engine }) {
  const { positional, flags } = parseArgs(tokenize(String(rawInput ?? '')))
  const subcommand = (positional.shift() ?? 'status').toLowerCase()

  if (subcommand === 'start') {
    return start({ ctx, store, agent, positional, flags, settings, profiles, engine })
  }

  const task = store.taskForSession(agent.id)
  if (!task) {
    return { kind: 'error', text: '当前会话还没有探索任务；先执行 /explore start <target>' }
  }

  if (subcommand === 'goal') return addGoal({ store, agent, task, engine, text: positional.join(' ').trim() })
  if (subcommand === 'hint') return addHint({ store, agent, task, engine, text: positional.join(' ').trim() })
  if (subcommand === 'goals') return listGoals(store, task)
  if (subcommand === 'status') return status(store, task, engine)
  if (subcommand === 'pause') return pauseTask({ store, task, engine, agent })
  if (subcommand === 'resume') return resumeTask({ store, task, engine, agent })
  if (subcommand === 'stop') return stopTask({ store, task, engine, agent })
  return {
    kind: 'error',
    text: `未知子命令 ${subcommand}；可用：start | goal | hint | goals | status | pause | resume | stop`,
  }
}

async function start({ ctx, store, agent, positional, flags, settings, profiles, engine }) {
  const target = positional.shift()
  if (!target) {
    return {
      kind: 'error',
      text: '用法：/explore start <目标目录> [--description "一句话描述"] [--goal "审计点"]… [--hint "提示"]… [--rounds N] [--intents N]',
    }
  }

  const profileId = typeof flags.profile === 'string' ? flags.profile : 'code-audit'
  const profile = profiles[profileId]
  if (!profile) {
    return { kind: 'error', text: `未知 profile：${profileId}；当前可用：${Object.keys(profiles).join(', ')}` }
  }
  if (store.taskForSession(agent.id)) {
    return { kind: 'error', text: '当前会话已绑定一个探索任务；先 /explore stop 结束它' }
  }

  const budget = {
    maxRounds: clampInt(flags.rounds, settings.maxRounds, 1, 1000),
    maxIntents: clampInt(flags.intents, settings.maxIntents, 1, 10000),
    maxWallclockMs: clampInt(flags.wallclock, settings.maxWallclockMs, 1000, 86400000),
    workers: clampInt(flags.workers, settings.workers, 1, 16),
  }
  const goals = stringList(flags.goal)
  if (goals.length === 0) goals.push(`探索并审计：${target}`)
  const hints = stringList(flags.hint)

  const created = await createTask(store, {
    sessionId: agent.id,
    cwd: sessionCwd(ctx, agent),
    target,
    description: typeof flags.description === 'string' ? flags.description : undefined,
    profileId,
    profile,
    goals,
    hints,
    budget,
    source: 'user',
  })
  const task = created.task
  const createdGoals = created.goals

  const started = await engine.start(task.id, agent)
  if (!started) await markQueued(store, task.id)
  const informed = inform(agent, taskContext(task, createdGoals, hints), 'task-started')
  const kicked = kickoff(agent, task, createdGoals, ctx)

  return {
    kind: 'success',
    text: [
      `探索任务已创建：${task.id}`,
      `目标目录：${target}`,
      `profile：${profile.title}（${profileId}）`,
      `目标（${createdGoals.length}）：`,
      ...createdGoals.map((goal, index) => `  ${index + 1}. ${goal.text}`),
      hints.length ? `提示（${hints.length}）：${hints.join(' / ')}` : '',
      `预算：${budget.maxRounds} 轮 / ${budget.maxIntents} 意图 / ${budget.workers} worker`,
      started
        ? '引擎已启动：planner 子会话正在规划第一批意图。'
        : '引擎未启动（任务已排队）；可用 /explore resume 再次唤醒。',
      kicked.ok
        ? `已唤醒第一轮对话（agent ${kicked.status}，模型 ${kicked.model}）。`
        : `唤醒第一轮失败：${kicked.error}`,
      informed.ok ? '' : `任务上下文注入失败：${informed.error}`,
      '后续可用 /explore goal <文本> 追加目标、/explore goals 查看目标。',
    ].filter(Boolean).join('\n'),
  }
}

async function addGoal({ store, agent, task, engine, text }) {
  if (!text) return { kind: 'error', text: '用法：/explore goal <目标文本>' }
  const goal = await addGoalNode(store, task, text, 'user')
  await wake({ store, engine, task, agent })
  inform(agent, `（探索引擎）用户追加了目标：${text}（id ${goal.id}）。`, 'goal-added')
  return { kind: 'success', text: `已追加目标：${text}\n目标 id：${goal.id}` }
}

async function addHint({ store, agent, task, engine, text }) {
  if (!text) return { kind: 'error', text: '用法：/explore hint <提示文本>' }
  const hint = buildNode({ taskId: task.id, kind: 'hint', state: 'open', payload: { text, source: 'user' } })
  await store.putNode(hint)
  await wake({ store, engine, task, agent })
  inform(agent, `（探索引擎）用户追加了提示：${text}。下一轮 planner 会读到它。`, 'hint-added')
  return { kind: 'success', text: `已追加提示：${text}\n下一轮 planner 会读到它。` }
}

function listGoals(store, task) {
  const goals = store.listNodes(task.id).filter((node) => node.kind === 'goal')
  if (goals.length === 0) return { kind: 'success', text: '当前任务没有目标。' }
  return {
    kind: 'success',
    text: goals.map((goal, index) => `${index + 1}. [${goal.state}] ${goal.payload?.text ?? goal.id}`).join('\n'),
  }
}

function status(store, task, engine) {
  const nodes = store.listNodes(task.id)
  const count = (kind) => nodes.filter((node) => node.kind === kind).length
  const goals = nodes.filter((node) => node.kind === 'goal')
  const todo = Array.isArray(task.todo) ? task.todo : []
  const derived = resolveTaskStatus(task, engine.running(task.id))
  const activities = store
    .listActivities(task.id)
    .sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt)))
    .slice(-5)
  return {
    kind: 'success',
    text: [
      `任务：${task.id}（${derived} · ${statusLabel('task', derived)}）`,
      `目标目录：${task.target}`,
      `轮次：${task.rounds} / ${task.budget.maxRounds}`,
      `目标：${goals.length} 个（已证明 ${goals.filter((goal) => goal.state === 'proven').length} / 未证实 ${goals.filter((goal) => goal.state === 'asserted').length}）`,
      ...goals.map((goal) => `  - [${goal.state}] ${goal.payload?.text ?? goal.id}`),
      `意图 ${count('intent')} · 事实 ${nodes.filter(isObservationFact).length} · 发现 ${count('finding')} · 提示 ${count('hint')} · 压缩 ${count('digest')}`,
      `实体 ${store.listEntities(task.id).length} · 覆盖单位 ${task.profile === 'code-audit' ? 'file' : 'n/a'}`,
      todo.length ? `待办：${todo.join(' / ')}` : '',
      activities.length
        ? '最近活动：' + activities.map((activity) => `\n  - [${activity.kind}] ${activity.text}`).join('')
        : '',
      task.reportPath ? `报告：${task.reportPath}` : '',
      task.stoppedReason ? `结束原因：${task.stoppedReason}` : '',
    ].filter(Boolean).join('\n'),
  }
}

/**
 * Resurrect one terminal task so a new goal or an explicit resume can run it.
 * Kept as a command-layer alias for callers of the original name; the shared
 * implementation (budget extension and fresh run window) lives in taskops.
 * @param {object} store - kernel store.
 * @param {object} task - task record.
 * @returns {Promise<object>} current or revived task.
 */
export async function reviveTerminalTask(store, task) {
  return reviveTask(store, task)
}

/**
 * Mark a non-terminal, unpaused task as waiting in the queue.
 *
 * The write is a targeted `mutateTask` merge: a live engine reservation, a
 * settle or a route edit that landed first must not be rolled back to `queued`
 * by a stale read, and a task that moved on declines the write.
 * @param {object} store - kernel store.
 * @param {string} taskId - task id.
 * @returns {Promise<void>} completion.
 */
async function markQueued(store, taskId) {
  await store.mutateTask(taskId, (current) => (
    isTerminal(current) || current.paused ? null : { queued: true, state: 'queued' }
  ))
}

async function wake({ store, engine, task, agent }) {
  const current = store.getTask(task.id)
  if (!current) return
  if (isTerminal(current)) await reviveTask(store, current)
  // A paused task only receives the notification; /explore resume starts it.
  else if (current.paused) return
  await engine.start(task.id, agent)
  if (!engine.running(task.id)) await markQueued(store, task.id)
}

export async function pauseTask({ store, task, engine, agent }) {
  const current = store.getTask(task.id) ?? task
  const was = resolveTaskStatus(current, engine.running(task.id))
  if (isTerminal(current)) {
    return { kind: 'error', text: `任务已结束（${current.status}），无需暂停` }
  }
  if (was === 'paused') return { kind: 'success', text: '任务已处于 paused 状态' }
  await engine.pause(task.id)
  inform(agent, `（探索引擎）任务 ${task.id} 已暂停。`, 'task-paused')
  return { kind: 'success', text: `任务状态：${was} → paused` }
}

export async function resumeTask({ store, task, engine, agent }) {
  const current = store.getTask(task.id) ?? task
  const running = engine.running(task.id)
  const was = resolveTaskStatus(current, running)
  if (was === 'running') return { kind: 'success', text: '任务已在运行；引擎已重新挂载' }

  const revived = isTerminal(current)
  let base
  if (revived) {
    // Revival resets the run window (rounds/startedAt) and extends an
    // exhausted budget, otherwise the restarted loop would settle at once.
    base = await reviveTask(store, current)
  } else {
    // A non-terminal paused task reopens its run window here. Restart
    // reconciliation parks interrupted tasks as `paused` but leaves the old
    // `startedAt`, so without the refresh the loop would recompute the
    // wallclock deadline from the previous run and settle as `timeout` before
    // the first planner round.
    const resumed = await store.mutateTask(task.id, (latest) => (
      isTerminal(latest)
        ? null
        : {
          status: latest.status ?? 'created',
          paused: false,
          queued: false,
          // A paused task whose zombie run is still registered must not be
          // written back as `state:'paused'` with `paused:false`; mirror the run
          // instead until engine.start rewrites it.
          state: latest.paused ? (running ? 'running' : 'created') : latest.state,
          ...(latest.paused ? { startedAt: nowIso() } : {}),
        }
    ))
    base = resumed ?? store.getTask(task.id) ?? current
  }
  await engine.start(task.id, agent)

  // No engine run means the task waits in the queue until a session is free.
  if (!engine.running(task.id)) await markQueued(store, task.id)

  const next = resolveTaskStatus(store.getTask(task.id) ?? base, engine.running(task.id))
  inform(agent, `（探索引擎）任务 ${task.id} 已恢复：${next}。`, 'task-resumed')
  return { kind: 'success', text: `任务状态：${was} → ${next}` }
}

export async function stopTask({ store, task, engine, agent }) {
  const current = store.getTask(task.id) ?? task
  const was = resolveTaskStatus(current, engine.running(task.id))
  if (isTerminal(current)) {
    return {
      kind: 'success',
      text: `任务已结束（${current.status}）` + (current.reportPath ? `\n报告：${current.reportPath}` : ''),
    }
  }
  engine.stop(task.id)
  const reportPath = await engine.finalize(task.id, 'done', 'user')
  const stopped = store.getTask(task.id) ?? current
  inform(agent, `（探索引擎）任务 ${task.id} 已结束：done（user）。`, 'task-done')
  return {
    kind: 'success',
    text: `任务状态：${was} → ${resolveTaskStatus(stopped, false)}`
      + (reportPath ? `\n报告：${reportPath}` : ''),
  }
}

/**
 * Build a valid user-role message. The inbox and session projections expect
 * `id` and `role`, which only the shipped `createUserMessage` helper would add;
 * a linked plugin cannot import it, so the fields are constructed here.
 * @param {string} text - message text.
 * @param {object} source - message source; `{ kind: 'user' }` for a turn-opening
 *   message the client renders like a user prompt.
 * @returns {object} frozen user message.
 */
export function userMessage(text, source) {
  const content = Object.freeze([Object.freeze({ type: 'text', text })])
  return Object.freeze({
    id: crypto.randomUUID(),
    role: 'user',
    content,
    source: Object.freeze(source),
  })
}

/**
 * Wake the task session's own agent so a command-started task immediately has
 * a first assistant turn. `/explore` is a human-plane command and would
 * otherwise leave a brand-new session on its hero screen with no model turn.
 * The source is `user` so the client treats it as the session's first prompt.
 * @param {object} agent - task session agent.
 * @param {object} task - task record.
 * @param {Array<{id: string, text: string}>} goals - created goals.
 * @returns {{ok: boolean, status?: string, error?: string}} outcome.
 */
function kickoff(agent, task, goals, ctx) {
  try {
    const model = ensureModel(agent, ctx)
    agent.followup(userMessage([
      `（探索引擎）已启动探索任务：${task.target}`,
      `目标（${goals.length}）：${goals.map((goal) => goal.text).join('；')}`,
      `预算：${task.budget.maxRounds} 轮 / ${task.budget.maxIntents} 意图。`,
      '请用一两句话向用户说明你接下来会如何跟踪这个任务，并提示可用 /explore status 查看进度；不要调用工具。',
    ].join('\n'), { kind: 'user' }))
    return { ok: true, status: safeStatus(agent), model }
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) }
  }
}

/**
 * Report the route a turn would use, selecting the deployment default when the
 * session has not recorded one yet. A missing selection would otherwise make
 * the kickoff turn fail before any model request.
 * @param {object} agent - agent handle.
 * @param {object} ctx - plugin context.
 * @returns {string} human-readable route.
 */
function ensureModel(agent, ctx) {
  try {
    const current = agent.model?.current?.()
    if (current) return `${current.provider}/${current.model}`
    const fallback = ctx?.agentDefaultModel?.currentSelection?.()
    if (fallback) {
      agent.model?.select?.(fallback)
      return `${fallback.provider}/${fallback.model}（默认）`
    }
    return '未设置'
  } catch (error) {
    return `读取失败：${error?.message ?? error}`
  }
}

/**
 * Read the live agent status without letting a diagnostic break the command.
 * @param {object} agent - agent handle.
 * @returns {string} status or `unknown`.
 */
function safeStatus(agent) {
  try {
    return String(agent.status ?? 'unknown')
  } catch {
    return 'unknown'
  }
}

/**
 * Push model-facing context into the task session so its own agent can answer
 * questions about the task; command results alone never reach the model.
 * @param {object} agent - task session agent.
 * @param {string} text - context text.
 * @param {string} form - source form for the injected message.
 * @returns {{ok: boolean, error?: string}} outcome.
 */
function inform(agent, text, form) {
  try {
    agent.inject(userMessage(text, { kind: 'explore', form }))
    return { ok: true }
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) }
  }
}

/**
 * Build the model-facing task context pushed into the task session.
 * @param {object} task - task record.
 * @param {Array<{id: string, text: string}>} goals - task goals.
 * @param {string[]} hints - user hints.
 * @returns {string} context text.
 */
export function taskContext(task, goals, hints) {
  const constraints = constraintLines(task)
  const scope = scopeLines(task)
  return [
    '（探索引擎 · 任务上下文）',
    `任务 id：${task.id}`,
    `目标目录：${task.target}`,
    `profile：${task.profile}`,
    '目标：',
    ...goals.map((goal, index) => `  ${index + 1}. ${goal.text}（id ${goal.id}）`),
    hints.length ? `用户提示：${hints.join(' / ')}` : '',
    '约束与范围（planner/worker 会读到同样内容）：',
    ...constraints.map((line) => `  ${line}`),
    ...scope.map((line) => `  ${line}`),
    `预算：${task.budget.maxRounds} 轮 / ${task.budget.maxIntents} 意图 / ${task.budget.workers} worker`,
    '当前状态：引擎运行中；planner 子代理负责规划，worker 是 planner 的子代理。',
    '你可以用 explore_overview / explore_list_nodes / explore_coverage 查询进度；不要自行读取目标仓库，也不要调用 explore_run_worker（planner 专用）。',
    '用户问进展时，先查图再回答；不要臆造事实或发现。',
  ].filter(Boolean).join('\n')
}

/**
 * Resolve the session's working directory for report placement.
 * @param {object} ctx - plugin context.
 * @param {object} agent - session agent.
 * @returns {string|null} absolute directory or null.
 */
function sessionCwd(ctx, agent) {
  try {
    return ctx?.workingDirectory?.get?.(agent.session) ?? agent.session?.cwd ?? null
  } catch {
    return agent.session?.cwd ?? null
  }
}

function stringList(value) {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean)
  if (typeof value === 'string' && value.trim()) return [value.trim()]
  return []
}

/**
 * Split a command line into tokens, honoring single and double quotes so a
 * multi-word `--goal "审计 鉴权"` arrives as one token.
 * @param {string} input - raw command input.
 * @returns {string[]} tokens.
 */
export function tokenize(input) {
  const tokens = []
  let current = ''
  let quote = null
  for (const char of input) {
    if (quote) {
      if (char === quote) quote = null
      else current += char
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (/\s/.test(char)) {
      if (current !== '') {
        tokens.push(current)
        current = ''
      }
      continue
    }
    current += char
  }
  if (current !== '') tokens.push(current)
  return tokens
}

export function parseArgs(tokens) {
  const positional = []
  const flags = {}
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (!token.startsWith('--')) {
      positional.push(token)
      continue
    }
    const name = token.slice(2)
    const next = tokens[index + 1]
    const value = next && !next.startsWith('--') ? next : true
    if (value !== true) index += 1
    if (name === 'goal' || name === 'hint') {
      if (!Array.isArray(flags[name])) flags[name] = []
      flags[name].push(String(value))
    } else {
      flags[name] = value
    }
  }
  return { positional, flags }
}
