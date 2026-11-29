/** Model-facing kernel tools: five-node exploration graph, domain-neutral. */
import { buildEntity, buildNode, clampInt, isObservationFact, newId, nowIso } from './model.js'
import { assetCoverageIndex, taskCoverage } from './coverage.js'
import { getFinding, putFinding } from './findings.js'
import { isRetestVerdict, recordVerdict, retestForSession, retestView } from './retests.js'
import { addGoalNode, createTask } from './taskops.js'
import { isTerminal } from './task-status.js'

/** Per-task entity write queue so concurrent workers cannot duplicate one key. */
const entityQueues = new Map()

/**
 * Serialize entity upserts for one task.
 * @param {string} taskId - task id.
 * @param {Function} job - async job.
 * @returns {Promise<unknown>} job result.
 */
async function withEntityLock(taskId, job) {
  const previous = entityQueues.get(taskId) ?? Promise.resolve()
  let release
  const current = new Promise((resolve) => { release = resolve })
  entityQueues.set(taskId, previous.then(() => current).catch(() => {}))
  await previous
  try {
    return await job()
  } finally {
    release()
  }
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

function str(description) {
  return { type: 'string', description }
}

function num(description) {
  return { type: 'number', description }
}

function bool(description) {
  return { type: 'boolean', description }
}

/**
 * Whether the caller is the task session itself (the commander), rather than a
 * planner or worker child. Worker-only tools must reject the commander.
 * @param {object} exec - tool execution context.
 * @param {object} task - task record.
 * @returns {boolean} true for the commander.
 */
function isCommander(exec, task) {
  return Boolean(exec?.agent?.id && task?.sessionId && exec.agent.id === task.sessionId)
}

/**
 * Whether the caller is a verifier session. A verifier is bound to a retest row
 * (`retestForSession`) and may only read evidence and save its verdict; every
 * exploration-graph write is refused by this gate, not just discouraged by the
 * prompt. The retest tools stay available.
 * @param {object} store - kernel store.
 * @param {object} exec - tool execution context.
 * @returns {boolean} true for a verifier session.
 */
function isVerifierSession(store, exec) {
  return Boolean(retestForSession(store, exec?.agent?.id))
}

function objectSchema(properties, required = []) {
  const schema = { type: 'object', properties, additionalProperties: false }
  if (required.length > 0) schema.required = required
  return schema
}

function textOutput() {
  return {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: String(value) }],
  }
}

function dump(value) {
  return JSON.stringify(value, null, 2)
}

function parseJson(text, fallback) {
  if (typeof text !== 'string' || text.trim() === '') return fallback
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/**
 * Insert or merge one entity for one task.
 *
 * The existence check is a **fresh** `store.findEntity` inside the caller's
 * `withEntityLock` job, never an index snapshot a worker built before waiting
 * for the lock: two workers upserting the same `(kind, key)` would otherwise
 * both miss each other and create two rows for one logical entity.
 * @param {object} store - kernel store.
 * @param {object|null} profile - active profile (key normalization).
 * @param {string} taskId - owning task id.
 * @param {object} spec - `{kind, key, attrs?}`.
 * @returns {Promise<object|undefined>} stored entity.
 */
async function upsertEntity(store, profile, taskId, spec) {
  const kind = String(spec?.kind ?? 'file')
  const raw = String(spec?.key ?? '')
  if (raw === '') return undefined
  const normalize = profile?.normalizeKey ?? ((_kind, value) => String(value))
  const key = normalize(kind, raw)
  // Authoritative read *inside* the lock: a stale pre-lock index may already be
  // obsolete, and trusting it is exactly the duplicate-entity bug.
  const existing = store.findEntity(taskId, kind, key)
  if (existing) {
    if (spec?.attrs && typeof spec.attrs === 'object') {
      const merged = { ...existing, attrs: { ...existing.attrs, ...spec.attrs }, updatedAt: nowIso() }
      await store.putEntity(merged)
      return merged
    }
    return existing
  }
  const entity = buildEntity({ taskId, kind, key, attrs: spec?.attrs ?? {} })
  await store.putEntity(entity)
  return entity
}

async function anchor(store, taskId, nodeId, entityId) {
  const exists = store
    .listEdges(taskId)
    .some((edge) => edge.relation === 'anchors' && edge.from === nodeId && edge.to === entityId)
  if (exists) return
  await store.putEdge({
    id: newId('edge'),
    taskId,
    from: nodeId,
    to: entityId,
    relation: 'anchors',
    createdAt: nowIso(),
  })
}

/**
 * Derive one finding's `vulnclass` from its title. An ASCII title becomes a
 * lowercase hyphen slug; a title with no ASCII alphanumerics (CJK, punctuation)
 * keeps its original text, so the field is never an empty placeholder.
 * @param {unknown} title - finding title.
 * @returns {string} slug, or the trimmed title when no slug can be derived.
 */
function vulnclassOf(title) {
  const text = String(title ?? '').trim()
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '')
  return slug || text
}

/**
 * Register every kernel tool on the plugin context.
 * @param {object} state - plugin state from `apply`.
 */
export function registerTools({ ctx, settings, storePromise, profiles, engine }) {
  async function resolve(exec, taskId) {
    const store = await storePromise
    const task = taskId ? store.getTask(taskId) : store.taskForSession(exec.agent?.id)
    return { store, task }
  }

  const definitions = [
    {
      name: 'explore_overview',
      description:
        'Read the exploration task: state, goals, node counts, shared todo list, budget and recent activity. '
        + 'Pass taskId when calling from a planner or worker child session.',
      parameters: objectSchema({
        taskId: str('Task id; omit to use the task bound to the calling session.'),
      }),
      output: textOutput(),
      async execute(args, exec) {
        const { store, task } = await resolve(exec, args.taskId)
        if (!task) return dump({ task: null, note: 'No exploration task here. Run /explore start <target>.' })
        const nodes = store.listNodes(task.id)
        const count = (kind) => nodes.filter((node) => node.kind === kind).length
        return dump({
          task: {
            id: task.id,
            profile: task.profile,
            target: task.target,
            state: task.state,
            rounds: task.rounds,
            budget: task.budget,
            reportPath: task.reportPath ?? null,
            createdAt: task.createdAt,
          },
          goals: nodes
            .filter((node) => node.kind === 'goal')
            .map((node) => ({ id: node.id, state: node.state, text: node.payload?.text })),
          todo: task.todo,
          counts: {
            intents: count('intent'),
            // The origin root is a fact node but task context, not a conclusion.
            facts: nodes.filter(isObservationFact).length,
            findings: count('finding'),
            hints: count('hint'),
            digests: count('digest'),
            entities: store.listEntities(task.id).length,
          },
        })
      },
    },

    {
      name: 'explore_list_nodes',
      description: 'List exploration nodes (goal, intent, fact, finding, hint) with optional kind/state filters and paging.',
      parameters: objectSchema({
        taskId: str('Task id; omit to use the task bound to the calling session.'),
        kind: str('Filter by node kind: goal, intent, fact, finding or hint.'),
        state: str('Filter by state, such as open, running, paused, done, blocked or exhausted.'),
        offset: num('Zero-based offset; default 0.'),
        limit: num('Page size; default 20, maximum 100.'),
        includeCovered: bool('Include members folded into a digest; default false.'),
      }),
      output: textOutput(),
      async execute(args, exec) {
        const { store, task } = await resolve(exec, args.taskId)
        if (!task) return dump({ task: null, nodes: [] })
        const offset = clampInt(args.offset, 0, 0, 100000)
        const limit = clampInt(args.limit, 20, 1, 100)
        const all = store.listNodes(task.id)
        const covered = new Set(
          store.listEdges(task.id)
            .filter((edge) => edge.relation === 'covers')
            .map((edge) => edge.to),
        )
        const nodes = all
          .filter((node) => args.includeCovered === true || node.kind === 'digest' || !covered.has(node.id))
          .filter((node) => (args.kind ? node.kind === args.kind : true))
          .filter((node) => (args.state ? node.state === args.state : true))
          .sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt)))
        return dump({ total: nodes.length, offset, limit, nodes: nodes.slice(offset, offset + limit) })
      },
    },

    {
      name: 'explore_expand_digest',
      description: 'Expand one compressed digest into the member nodes it covers.',
      parameters: objectSchema({ digestId: str('Digest node id.') }, ['digestId']),
      output: textOutput(),
      async execute(args) {
        const store = await storePromise
        const digest = store.getNode(args.digestId)
        if (!digest || digest.kind !== 'digest') {
          return dump({ digest: null, error: `unknown digest ${args.digestId}` })
        }
        const memberIds = store
          .listEdges(digest.taskId)
          .filter((edge) => edge.relation === 'covers' && edge.from === digest.id)
          .map((edge) => edge.to)
        return dump({
          digest: { id: digest.id, summary: digest.payload?.summary },
          total: memberIds.length,
          members: memberIds.map((id) => store.getNode(id)).filter(Boolean),
        })
      },
    },

    {
      name: 'explore_get_node',
      description: 'Read one exploration node in full by id.',
      parameters: objectSchema({ id: str('Node id.') }, ['id']),
      output: textOutput(),
      async execute(args) {
        const store = await storePromise
        const node = store.getNode(args.id)
        return dump(node ?? { node: null, note: `No node ${args.id}.` })
      },
    },

    {
      name: 'explore_list_entities',
      description: 'List entities discovered by the task (profile-defined kinds such as file, module or dependency).',
      parameters: objectSchema({
        taskId: str('Task id; omit to use the task bound to the calling session.'),
        kind: str('Filter by entity kind.'),
        prefix: str('Keep only keys starting with this text.'),
        offset: num('Zero-based offset; default 0.'),
        limit: num('Page size; default 50, maximum 200.'),
      }),
      output: textOutput(),
      async execute(args, exec) {
        const { store, task } = await resolve(exec, args.taskId)
        if (!task) return dump({ task: null, entities: [] })
        const offset = clampInt(args.offset, 0, 0, 100000)
        const limit = clampInt(args.limit, 50, 1, 200)
        const entities = store
          .listEntities(task.id)
          .filter((entity) => (args.kind ? entity.kind === args.kind : true))
          .filter((entity) => (args.prefix ? String(entity.key).startsWith(args.prefix) : true))
          .sort((left, right) => String(left.key).localeCompare(String(right.key)))
        return dump({ total: entities.length, offset, limit, entities: entities.slice(offset, offset + limit) })
      },
    },

    {
      name: 'explore_coverage',
      description:
        'Report scope-backed coverage for the task: total = entities matched by the task scope, covered = those '
        + 'anchored by a confirmed fact, ratio = covered / total (null when the scope matches nothing). Uncovered '
        + 'lists in-scope entity keys; entities outside the scope never appear in either number.',
      parameters: objectSchema({
        taskId: str('Task id; omit to use the task bound to the calling session.'),
        limit: num('Maximum in-scope uncovered keys to return; default 50, maximum 200.'),
      }),
      output: textOutput(),
      async execute(args, exec) {
        const { store, task } = await resolve(exec, args.taskId)
        if (!task) {
          return dump({
            task: null,
            coverage: null,
            note: 'No exploration task here; scope coverage needs a task bound to the session or a taskId.',
          })
        }
        const profile = profiles[task.profile]
        // Read the exact projection the panel and snapshot read, so the
        // model-facing numbers can never drift from their scope semantics.
        const coverage = taskCoverage(store, task, profile)
        const { inScope, tested } = assetCoverageIndex(store, task)
        const uncovered = store
          .listEntities(task.id)
          .filter((entity) => inScope.has(entity.id) && !tested.has(entity.id))
          .map((entity) => String(entity.key))
          .sort((left, right) => (left === right ? 0 : left < right ? -1 : 1))
        const limit = clampInt(args.limit, 50, 1, 200)
        return dump({
          unit: coverage.unit,
          total: coverage.denominator,
          covered: coverage.tested,
          ratio: coverage.pct,
          uncovered: uncovered.slice(0, limit),
          uncoveredTruncated: uncovered.length > limit,
        })
      },
    },

    {
      name: 'explore_start',
      description:
        'Start an exploration task in the calling session: creates the task, its goals and hints, and starts the '
        + 'planner loop. Use the /explore command for the same effect from the input box.',
      parameters: objectSchema({
        target: str('Directory or target description to explore.'),
        description: str('Optional one-line task description; becomes the origin fact summary when set.'),
        goals: str('JSON array of goal statements; omit for one default goal.'),
        hints: str('JSON array of strategic hints.'),
        profile: str('Profile id; default code-audit.'),
        rounds: num('Planner round budget; default 20.'),
        intents: num('Intent budget; default 50.'),
        workers: num('Maximum concurrent workers; default 1.'),
        wallclockMs: num('Wall-clock budget in milliseconds; default 2h, capped at 24h.'),
      }, ['target']),
      output: textOutput(),
      async execute(args, exec) {
        const store = await storePromise
        // A verifier is bound to one retest row and reviews an existing
        // finding; starting a new exploration task would escape that scope.
        // Refuse before any task/session bookkeeping is written.
        if (isVerifierSession(store, exec)) {
          return dump({ started: false, error: 'verifier sessions may not start exploration tasks' })
        }
        const sessionId = exec.agent?.id
        if (!sessionId) return dump({ started: false, error: 'no calling agent' })
        if (store.taskForSession(sessionId)) {
          return dump({ started: false, error: 'this session already has a task; stop it first' })
        }
        const profileId = typeof args.profile === 'string' ? args.profile : 'code-audit'
        const profile = profiles[profileId]
        if (!profile) return dump({ started: false, error: `unknown profile ${profileId}` })

        const rawGoals = parseJson(args.goals, [])
        const goals = Array.isArray(rawGoals)
          ? rawGoals.map((goal) => String(goal).trim()).filter(Boolean)
          : []
        if (goals.length === 0) goals.push(`探索并审计：${args.target}`)
        const rawHints = parseJson(args.hints, [])
        const hints = Array.isArray(rawHints) ? rawHints.map((hint) => String(hint).trim()).filter(Boolean) : []

        const budget = {
          maxRounds: clampInt(args.rounds, settings.maxRounds, 1, 1000),
          maxIntents: clampInt(args.intents, settings.maxIntents, 1, 10000),
          maxWallclockMs: clampInt(args.wallclockMs, settings.maxWallclockMs, 1000, 86400000),
          workers: clampInt(args.workers, settings.workers, 1, 16),
        }

        const created = await createTask(store, {
          sessionId,
          cwd: sessionCwd(ctx, exec.agent),
          target: args.target,
          description: typeof args.description === 'string' ? args.description : undefined,
          profileId,
          profile,
          goals,
          hints,
          budget,
          source: 'model',
        })
        const started = await engine.start(created.task.id, exec.agent)
        if (!started) {
          // Targeted merge: a live reservation or a concurrent settle is kept.
          await store.mutateTask(created.task.id, (latest) => (
            isTerminal(latest) || latest.paused ? null : { queued: true, state: 'queued' }
          ))
        }

        return dump({
          started,
          taskId: created.task.id,
          target: args.target,
          profile: profileId,
          goals: created.goals,
          budget,
          ...(started ? {} : { reason: 'engine did not start; task queued for /explore resume' }),
        })
      },
    },

    {
      name: 'explore_add_goal',
      description: 'Add a goal to the task bound to this session. Only the task session may add goals.',
      parameters: objectSchema({ text: str('Goal statement.') }, ['text']),
      output: textOutput(),
      async execute(args, exec) {
        const store = await storePromise
        if (isVerifierSession(store, exec)) {
          return dump({ added: false, error: 'verifier sessions may not add goals' })
        }
        const task = store.taskForSession(exec.agent?.id)
        if (!task) return dump({ added: false, note: 'No exploration task in this session.' })
        if (task.sessionId !== exec.agent?.id) return dump({ added: false, note: 'Only the task session may add goals.' })
        const goal = await addGoalNode(store, task, args.text, 'user')
        await store.mutateTask(task.id, () => ({ updatedAt: nowIso() }))
        return dump({ added: true, goal: { id: goal.id, text: args.text } })
      },
    },

    {
      name: 'explore_add_hint',
      description: 'Add a strategic hint to the task bound to this session. Only the task session may add hints.',
      parameters: objectSchema({ text: str('Hint text.') }, ['text']),
      output: textOutput(),
      async execute(args, exec) {
        const store = await storePromise
        if (isVerifierSession(store, exec)) {
          return dump({ added: false, error: 'verifier sessions may not add hints' })
        }
        const task = store.taskForSession(exec.agent?.id)
        if (!task) return dump({ added: false, note: 'No exploration task in this session.' })
        if (task.sessionId !== exec.agent?.id) return dump({ added: false, note: 'Only the task session may add hints.' })
        const hint = buildNode({ taskId: task.id, kind: 'hint', state: 'open', payload: { text: args.text, source: 'user' } })
        await store.putNode(hint)
        await store.mutateTask(task.id, () => ({ updatedAt: nowIso() }))
        return dump({ added: true, hint: { id: hint.id, text: args.text } })
      },
    },

    // ── planner tools ───────────────────────────────────────────────────
    {
      name: 'explore_set_todo',
      description: 'Planner-only: replace the shared todo list that every later round sees in the overview.',
      parameters: objectSchema({
        taskId: str('Task id.'),
        todo: str('JSON array of todo strings; replaces the list.'),
      }, ['taskId', 'todo']),
      output: textOutput(),
      async execute(args, exec) {
        const store = await storePromise
        if (isVerifierSession(store, exec)) {
          return dump({ error: 'verifier sessions may not change the todo list' })
        }
        const task = store.getTask(args.taskId)
        if (!task) return dump({ error: `unknown task ${args.taskId}` })
        if (isCommander(exec, task)) return dump({ error: 'planner-only tool' })
        const list = parseJson(args.todo, [])
        const todo = Array.isArray(list)
          ? list.map((item) => String(item).trim()).filter(Boolean).slice(0, 50)
          : []
        // Only the todo list is owned: a concurrent round/status write survives.
        const updated = await store.mutateTask(task.id, () => ({ todo }))
        if (!updated) return dump({ error: `unknown task ${args.taskId}` })
        return dump({ todo })
      },
    },

    {
      name: 'explore_create_intents',
      description:
        'Planner-only: create intent nodes for the next round. Intents are the only way exploration advances; '
        + 'each becomes a worker activation.',
      parameters: objectSchema({
        taskId: str('Task id.'),
        intents: str('JSON array of { summary, entityIds?, parents?, why? }.'),
      }, ['taskId', 'intents']),
      output: textOutput(),
      async execute(args, exec) {
        const store = await storePromise
        if (isVerifierSession(store, exec)) {
          return dump({ created: 0, error: 'verifier sessions may not create intents' })
        }
        const task = store.getTask(args.taskId)
        if (!task) return dump({ created: 0, error: `unknown task ${args.taskId}` })
        if (isCommander(exec, task)) return dump({ created: 0, error: 'planner-only tool' })
        const list = parseJson(args.intents, [])
        if (!Array.isArray(list)) return dump({ created: 0, error: 'intents must be a JSON array' })

        const existing = store.listNodes(task.id).filter((node) => node.kind === 'intent').length
        const room = Math.max(0, task.budget.maxIntents - existing)
        if (room === 0) {
          return dump({ created: 0, error: `intent budget reached (${task.budget.maxIntents})` })
        }

        const created = []
        for (const item of list.slice(0, Math.min(20, room))) {
          if (!item || typeof item.summary !== 'string') continue
          const node = buildNode({
            taskId: task.id,
            kind: 'intent',
            state: 'open',
            payload: {
              summary: item.summary,
              entityIds: Array.isArray(item.entityIds) ? item.entityIds : [],
              parents: Array.isArray(item.parents) ? item.parents : [],
              why: item.why ?? null,
            },
          })
          await store.putNode(node)
          let parents = node.payload.parents
          if (parents.length === 0 && node.payload.entityIds.length > 0) {
            // Deepening links: an intent that targets an already-anchored entity
            // derives from the facts/findings that touched it first.
            const entities = new Set(node.payload.entityIds)
            const related = []
            for (const edge of store.listEdges(task.id)) {
              if (edge.relation !== 'anchors' || !entities.has(edge.to)) continue
              const source = store.getNode(edge.from)
              if (!source) continue
              if (source.kind !== 'fact' && source.kind !== 'finding') continue
              if (!related.includes(source.id)) related.push(source.id)
            }
            if (related.length > 0) parents = related.slice(0, 3)
          }
          if (parents.length === 0) {
            const goal = store
              .listNodes(task.id)
              .find((candidate) => candidate.kind === 'goal' && candidate.state === 'open')
            if (goal) parents = [goal.id]
          }
          for (const parent of parents) {
            const parentNode = store.getNode(parent)
            await store.putEdge({
              id: newId('edge'),
              taskId: task.id,
              from: parent,
              to: node.id,
              relation: parentNode?.kind === 'goal' ? 'spawns' : 'derived_from',
              createdAt: nowIso(),
            })
          }
          for (const entityId of node.payload.entityIds) {
            await anchor(store, task.id, node.id, entityId)
          }
          created.push({ id: node.id, summary: node.payload.summary })
        }
        return dump({ created: created.length, intents: created })
      },
    },

    {
      name: 'explore_run_worker',
      description:
        'Deprecated: workers are dispatched by the engine. Create intents and end the round instead.',
      parameters: objectSchema({
        taskId: str('Task id.'),
        intentId: str('Intent node id to execute.'),
      }, ['taskId', 'intentId']),
      output: textOutput(),
      isConcurrencySafe: () => true,
      async execute(_args, exec) {
        const store = await storePromise
        if (isVerifierSession(store, exec)) {
          return dump({ ran: false, error: 'verifier sessions may not dispatch workers' })
        }
        // Kept only so old prompts that still call it get a clear answer. The
        // engine owns claiming (CAS open → running); this tool never claims.
        return dump({ ran: false, error: 'workers are dispatched by the engine; create intents and end this round' })
      },
    },

    {
      name: 'explore_prove_goal',
      description:
        'Planner-only: prove a goal with graph evidence, or record it as asserted (not proven). '
        + 'Evidence must be a confirmed fact or finding of this task; origin/dismissed nodes never prove a goal.',
      parameters: objectSchema({
        goalId: str('Goal node id.'),
        evidenceId: str('Confirmed fact or finding node id of this task; required unless asserted is true.'),
        asserted: bool('Record the goal as asserted without evidence; asserted goals do not count as proven.'),
        evidence: str('Why the goal is proven.'),
      }, ['goalId']),
      output: textOutput(),
      async execute(args, exec) {
        const store = await storePromise
        if (isVerifierSession(store, exec)) {
          return dump({ proven: false, error: 'verifier sessions may not prove goals' })
        }
        const goal = store.getNode(args.goalId)
        if (!goal || goal.kind !== 'goal') return dump({ proven: false, error: `unknown goal ${args.goalId}` })
        const task = store.getTask(goal.taskId)
        if (isCommander(exec, task)) return dump({ proven: false, error: 'planner-only tool' })
        if (!args.evidenceId && args.asserted !== true) {
          return dump({
            proven: false,
            error: 'evidenceId is required; pass asserted=true to record an unproven assertion',
          })
        }
        let provesEdge = null
        let nextState = 'asserted'
        if (args.evidenceId) {
          const source = store.getNode(args.evidenceId)
          if (!source || source.taskId !== goal.taskId || (source.kind !== 'fact' && source.kind !== 'finding')) {
            return dump({ proven: false, error: 'evidenceId must be a fact or finding of this task' })
          }
          // Only confirmed observations count as proof. The task root is a
          // `fact` with state `origin`; a dismissed conclusion is retracted.
          if (source.state !== 'confirmed') {
            return dump({
              proven: false,
              error: `evidenceId must be a confirmed fact or finding; ${source.id} is ${source.state}`,
            })
          }
          const exists = store
            .listEdges(goal.taskId)
            .some((edge) => edge.relation === 'proves' && edge.from === source.id && edge.to === goal.id)
          if (!exists) {
            await store.putEdge({
              id: newId('edge'),
              taskId: goal.taskId,
              from: source.id,
              to: goal.id,
              relation: 'proves',
              createdAt: nowIso(),
            })
          }
          provesEdge = { from: source.id, to: goal.id }
          nextState = 'proven'
        }
        const updated = {
          ...goal,
          state: nextState,
          payload: {
            ...goal.payload,
            evidence: args.evidence ?? null,
            asserted: !args.evidenceId,
            provenAt: nowIso(),
          },
          updatedAt: nowIso(),
        }
        await store.putNode(updated)
        return dump({ proven: nextState === 'proven', asserted: nextState === 'asserted', goalId: goal.id, provesEdge })
      },
    },

    // ── verifier tools (independent retest session) ──────────────────────
    // Both tools take **no finding id**: the server resolves the retest from the
    // calling session, so a verifier can only review the finding it was started
    // for (ARTEX §5.4). They are unavailable to the commander or a planner by
    // construction, because those sessions have no retest bound to them.
    {
      name: 'explore_get_retest_context',
      description:
        'Verifier-only: read the retest bound to this verifier session, its finding snapshot and the '
        + 'original task constraints. Call this before any verification.',
      parameters: objectSchema({}),
      output: textOutput(),
      async execute(_args, exec) {
        const store = await storePromise
        const retest = retestForSession(store, exec?.agent?.id)
        if (!retest) {
          return dump({
            retest: null,
            finding: null,
            constraints: [],
            error: 'no retest context for this session; this tool is verifier-only',
          })
        }
        // The snapshot is the evidence the plan was built from; a legacy row
        // without one falls back to the live business row.
        const finding = retest.snapshot?.finding ?? getFinding(store, retest.findingId) ?? null
        const task = finding?.taskId ? store.getTask(finding.taskId) : undefined
        const constraints = Array.isArray(task?.constraints)
          ? task.constraints
          : (Array.isArray(retest.snapshot?.constraints) ? retest.snapshot.constraints : [])
        return dump({ retest: retestView(retest), finding, constraints })
      },
    },

    {
      name: 'explore_record_retest_result',
      description:
        'Verifier-only: save this retest\'s verdict (reproduced, fixed or inconclusive) with a summary and '
        + 'evidence. Only a running retest accepts a verdict; replaying the same verdict is allowed, a '
        + 'different one is refused.',
      parameters: objectSchema({
        verdict: str('reproduced, fixed or inconclusive.'),
        summary: str('Conclusion summary; required, must not be empty.'),
        evidence: str('Evidence Markdown (path:line, command output or citation); required, must not be empty.'),
      }, ['verdict', 'summary', 'evidence']),
      output: textOutput(),
      async execute(args, exec) {
        const store = await storePromise
        const retest = retestForSession(store, exec?.agent?.id)
        if (!retest) {
          return dump({ recorded: false, error: 'no retest context for this session; this tool is verifier-only' })
        }
        const verdict = typeof args.verdict === 'string' ? args.verdict.trim() : ''
        if (!isRetestVerdict(verdict)) {
          return dump({ recorded: false, error: 'verdict must be one of reproduced, fixed, inconclusive' })
        }
        // A verdict without a body is not reviewable evidence, so both fields are
        // mandatory; only whitespace counts as empty.
        const summary = typeof args.summary === 'string' ? args.summary.trim() : ''
        if (summary === '') return dump({ recorded: false, error: 'summary is required and must not be empty' })
        const evidence = typeof args.evidence === 'string' ? args.evidence.trim() : ''
        if (evidence === '') return dump({ recorded: false, error: 'evidence is required and must not be empty' })
        try {
          const updated = await recordVerdict(store, retest.id, verdict, summary, evidence)
          return dump({ recorded: true, retest: retestView(updated) })
        } catch (error) {
          return dump({ recorded: false, error: String(error?.message ?? error) })
        }
      },
    },

    // ── worker tools ────────────────────────────────────────────────────
    {
      name: 'explore_claim_intent',
      description:
        'Deprecated: the engine claims open intents with a compare-and-set; no tool claims intents. '
        + 'A paused intent stays paused until a resume reopens it, and a finished task stops its residual intents.',
      parameters: objectSchema({ taskId: str('Task id.') }, ['taskId']),
      output: textOutput(),
      async execute() {
        return dump({
          intent: null,
          note: 'Deprecated: intents are claimed only by the engine via compare-and-set (open → running); '
            + 'pause parks them as paused and task finish stops them. Use explore_create_intents instead.',
        })
      },
    },

    {
      name: 'explore_record_fact',
      description: 'Worker-only: record one observation as a fact node owned by the current intent.',
      parameters: objectSchema({
        taskId: str('Task id.'),
        intentId: str('Intent node id.'),
        summary: str('What was observed.'),
        evidence: str('Evidence: path:line, command output, or citation.'),
        entities: str('JSON array of { kind, key, attrs? } to register and anchor.'),
      }, ['taskId', 'intentId', 'summary']),
      output: textOutput(),
      async execute(args, exec) {
        const store = await storePromise
        if (isVerifierSession(store, exec)) {
          return dump({ recorded: false, error: 'verifier sessions may not record facts' })
        }
        const task = store.getTask(args.taskId)
        const intent = store.getNode(args.intentId)
        if (!task || !intent || intent.kind !== 'intent' || intent.taskId !== task.id) {
          return dump({ recorded: false, error: 'unknown task or intent' })
        }
        if (isCommander(exec, task)) return dump({ recorded: false, error: 'worker-only tool' })
        if (intent.state !== 'running') return dump({ recorded: false, error: `intent is ${intent.state}, not running` })
        const profile = profiles[task.profile] ?? {}
        const specs = parseJson(args.entities, [])
        const entityIds = []
        for (const spec of Array.isArray(specs) ? specs : []) {
          const entity = await withEntityLock(task.id, () => upsertEntity(store, profile, task.id, spec))
          if (entity) entityIds.push(entity.id)
        }

        const node = buildNode({
          taskId: task.id,
          kind: 'fact',
          // Worker-written facts are confirmed observations (spec §2.2); the
          // task root uses the separate `origin` state.
          state: 'confirmed',
          ownerIntentId: intent.id,
          payload: {
            summary: args.summary,
            evidence: args.evidence ?? null,
            entityIds,
          },
        })
        await store.putNode(node)
        await store.putEdge({
          id: newId('edge'),
          taskId: task.id,
          from: intent.id,
          to: node.id,
          relation: 'yields',
          createdAt: nowIso(),
        })
        for (const entityId of entityIds) {
          await anchor(store, task.id, node.id, entityId)
          await anchor(store, task.id, intent.id, entityId)
        }
        return dump({ recorded: true, factId: node.id, entities: entityIds })
      },
    },

    {
      name: 'explore_record_finding',
      description: 'Worker-only: record one defect or risk as a confirmed finding node plus its business row.',
      parameters: objectSchema({
        taskId: str('Task id.'),
        intentId: str('Intent node id.'),
        title: str('Short finding title.'),
        severity: str('Severity from the profile scale: critical, high, medium, low or info.'),
        evidence: str('Evidence: path:line, command output, or citation.'),
        summary: str('Optional one-line summary; defaults to an empty string.'),
        entities: str('JSON array of { kind, key, attrs? } to register and anchor.'),
      }, ['taskId', 'intentId', 'title', 'severity', 'evidence']),
      output: textOutput(),
      async execute(args, exec) {
        const store = await storePromise
        if (isVerifierSession(store, exec)) {
          return dump({ recorded: false, error: 'verifier sessions may not record findings' })
        }
        const task = store.getTask(args.taskId)
        const intent = store.getNode(args.intentId)
        if (!task || !intent || intent.kind !== 'intent' || intent.taskId !== task.id) {
          return dump({ recorded: false, error: 'unknown task or intent' })
        }
        if (isCommander(exec, task)) return dump({ recorded: false, error: 'worker-only tool' })
        if (intent.state !== 'running') return dump({ recorded: false, error: `intent is ${intent.state}, not running` })
        const profile = profiles[task.profile] ?? {}
        const severity = String(args.severity ?? 'info')
        if (Array.isArray(profile.findingSeverity) && !profile.findingSeverity.includes(severity)) {
          return dump({ recorded: false, error: `severity must be one of ${profile.findingSeverity.join(', ')}` })
        }
        const summary = typeof args.summary === 'string' ? args.summary.trim() : ''
        const vulnclass = vulnclassOf(args.title)
        const specs = parseJson(args.entities, [])
        const entityIds = []
        for (const spec of Array.isArray(specs) ? specs : []) {
          const entity = await withEntityLock(task.id, () => upsertEntity(store, profile, task.id, spec))
          if (entity) entityIds.push(entity.id)
        }

        const node = buildNode({
          taskId: task.id,
          kind: 'finding',
          // A finding node is `confirmed` or `dismissed` (spec §2.2); the nine
          // handling states live on the business row below.
          state: 'confirmed',
          ownerIntentId: intent.id,
          payload: {
            title: args.title,
            vulnclass,
            severity,
            summary,
            evidence: args.evidence ?? null,
            entityIds,
          },
        })
        // The row is keyed by the same id; the payload keeps the join key too so
        // a reader holding only the node can find its business row.
        node.payload = { ...node.payload, findingId: node.id }
        await store.putNode(node)
        // Ownership before payload: the yields edge and the anchors are what
        // make this node a readable legacy finding. Writing the business row
        // last means a failed row write leaves a valid `pending` legacy finding
        // (node + edge + anchors) instead of an unowned node.
        await store.putEdge({
          id: newId('edge'),
          taskId: task.id,
          from: intent.id,
          to: node.id,
          relation: 'yields',
          createdAt: nowIso(),
        })
        for (const entityId of entityIds) {
          await anchor(store, task.id, node.id, entityId)
          await anchor(store, task.id, intent.id, entityId)
        }
        await putFinding(store, {
          id: node.id,
          nodeId: node.id,
          taskId: task.id,
          name: args.title,
          vulnclass,
          severity,
          summary,
          evidence: args.evidence ?? '',
          assetIds: entityIds,
          worker: exec?.agent?.id ?? null,
        })
        return dump({ recorded: true, findingId: node.id, entities: entityIds })
      },
    },

    {
      name: 'explore_upsert_entity',
      description: 'Register or merge one entity in the task entity graph; the key is normalized by the profile.',
      parameters: objectSchema({
        taskId: str('Task id.'),
        kind: str('Entity kind declared by the profile, such as file, module or dependency.'),
        key: str('Raw entity key; the profile normalizes it.'),
        attrs: str('Optional JSON object of attributes.'),
        intentId: str('Intent that discovered this entity; anchors it so coverage counts it.'),
      }, ['taskId', 'kind', 'key']),
      output: textOutput(),
      async execute(args, exec) {
        const store = await storePromise
        if (isVerifierSession(store, exec)) {
          return dump({ entity: null, error: 'verifier sessions may not write entities' })
        }
        const task = store.getTask(args.taskId)
        if (!task) return dump({ entity: null, error: `unknown task ${args.taskId}` })
        if (isCommander(exec, task)) return dump({ entity: null, error: 'worker-only tool' })
        if (!String(args.kind ?? '').trim()) return dump({ entity: null, error: 'kind must not be empty' })
        if (!String(args.key ?? '').trim()) return dump({ entity: null, error: 'key must not be empty' })
        const profile = profiles[task.profile] ?? {}
        const entity = await withEntityLock(
          task.id,
          () => upsertEntity(store, profile, task.id, {
            kind: args.kind,
            key: args.key,
            attrs: parseJson(args.attrs, {}),
            }),
        )
        if (entity && typeof args.intentId === 'string') {
          const intent = store.getNode(args.intentId)
          if (intent && intent.kind === 'intent' && intent.taskId === task.id) {
            await anchor(store, task.id, intent.id, entity.id)
          }
        }
        return dump({ entity: entity ? { id: entity.id, kind: entity.kind, key: entity.key } : null })
      },
    },

    {
      name: 'explore_finish_work',
      description: 'Worker-only: finish the claimed intent with its outcome.',
      parameters: objectSchema({
        intentId: str('Intent node id.'),
        outcome: str('done or blocked (legacy `failed` is accepted as blocked).'),
        note: str('Short summary of what was done or why it failed.'),
      }, ['intentId', 'outcome']),
      output: textOutput(),
      async execute(args, exec) {
        const store = await storePromise
        if (isVerifierSession(store, exec)) {
          return dump({ finished: false, error: 'verifier sessions may not finish work' })
        }
        const intent = store.getNode(args.intentId)
        if (!intent || intent.kind !== 'intent') return dump({ finished: false, error: `unknown intent ${args.intentId}` })
        const task = store.getTask(intent.taskId)
        if (isCommander(exec, task)) return dump({ finished: false, error: 'worker-only tool' })
        // Only a live claim may be settled. An already-settled intent (or one
        // the task sweep stopped) is reported, never silently accepted.
        if (intent.state !== 'running') return dump({ finished: false, error: `intent is ${intent.state}, not running` })
        const requested = String(args.outcome ?? '').trim()
        if (requested !== 'done' && requested !== 'blocked' && requested !== 'failed') {
          return dump({ finished: false, error: 'outcome must be done or blocked' })
        }
        const state = requested === 'done' ? 'done' : 'blocked'
        const won = await store.compareAndSetIntent(intent.id, 'running', state, {
          payload: { note: args.note ?? null, finishedAt: nowIso() },
        })
        if (!won) {
          const current = store.getNode(intent.id)
          return dump({ finished: false, error: `intent is ${current?.state ?? 'unknown'}, not running` })
        }
        return dump({ finished: true, intentId: intent.id, state })
      },
    },
  ]

  for (const definition of definitions) {
    ctx.tools.register(definition)
  }
}
