/** Host plugin entry: wires durable storage, the engine loop, tools and the /explore command. */
import { openStore } from './store.js'
import { createEngine } from './engine.js'
import { registerTools } from './tools.js'
import { registerCommands } from './commands.js'
import { snapshotOf } from './snapshot.js'
import { nowIso } from './model.js'
import { codeAuditProfile } from './profiles/code-audit.js'
import { docResearchProfile } from './profiles/doc-research.js'

/** Cordis plugin name. */
export const name = 'dsh-explore'
/** Services this plugin needs before it can activate. */
export const inject = ['storageDomain', 'tools', 'commands', 'subagents']

/** Defaults; a row's `config` overrides them at mount time. */
export const DEFAULTS = {
  maxRounds: 20,
  maxIntents: 50,
  maxWallclockMs: 7200000,
  workers: 1,
  reportDir: '',
  digest: true,
  digestThreshold: 10,
  noProgressRounds: 3,
}

const PROFILES = { 'code-audit': codeAuditProfile, 'doc-research': docResearchProfile }

/**
 * Render a task's report from the current graph.
 * @param {object} store - kernel store.
 * @param {object} task - task record.
 * @returns {string} markdown.
 */
function markdownFor(store, task) {
  const profile = PROFILES[task.profile]
  if (!profile) return ''
  const snapshot = { ...snapshotOf(store, task, profile), nodes: store.listNodes(task.id) }
  return profile.report(task, snapshot)
}

/**
 * Compact task summary for the history list.
 * @param {object} store - kernel store.
 * @param {object} task - task record.
 * @returns {object} summary.
 */
function taskSummary(store, task) {
  const profile = PROFILES[task.profile]
  const nodes = store.listNodes(task.id)
  const snapshot = profile ? snapshotOf(store, task, profile) : null
  return {
    id: task.id,
    sessionId: task.sessionId,
    state: task.state,
    target: task.target,
    profile: task.profile,
    rounds: task.rounds,
    budget: task.budget,
    counts: snapshot?.counts ?? null,
    coverage: snapshot?.coverage ?? null,
    stoppedReason: task.stoppedReason ?? null,
    reportPath: task.reportPath ?? null,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    findings: nodes.filter((node) => node.kind === 'finding').length,
  }
}

/**
 * CSV-escape one cell.
 * @param {unknown} value - cell value.
 * @returns {string} quoted cell.
 */
function csvCell(value) {
  return `"${String(value ?? '').replace(/"/g, '""')}"`
}

/**
 * Export findings as CSV.
 * @param {object} store - kernel store.
 * @param {object} task - task record.
 * @returns {string} CSV text.
 */
function findingsCsv(store, task) {
  const rows = [['id', 'severity', 'title', 'summary', 'evidence', 'createdAt'].map(csvCell).join(',')]
  for (const finding of store.listNodes(task.id).filter((node) => node.kind === 'finding')) {
    const payload = finding.payload ?? {}
    rows.push([
      finding.id,
      payload.severity ?? 'info',
      payload.title ?? '',
      payload.summary ?? '',
      payload.evidence ?? '',
      finding.createdAt,
    ].map(csvCell).join(','))
  }
  return rows.join('\n')
}

/**
 * Mount the engine: open the domain store once, create the loop driver, then
 * register the tool and command surfaces. The store handle is closed and every
 * running loop is aborted when the plugin unloads.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {Record<string, unknown>} config - row config from cordis.patch.yml.
 */
export function apply(ctx, config) {
  const settings = { ...DEFAULTS, ...(config ?? {}) }
  const state = {
    ctx,
    settings,
    profiles: PROFILES,
    storePromise: openStore(ctx),
  }
  state.engine = createEngine(state)
  state.storePromise.catch((error) => {
    ctx.logger?.error?.(`[dsh-explore] storage unavailable: ${error?.message ?? error}`)
  })

  // Restart reconciliation: a task left running when the host stopped becomes
  // `interrupted`, and any claim still marked `running` returns to `queued` so
  // it can be dispatched again by `/explore resume`.
  state.storePromise.then(async (store) => {
    let interrupted = 0
    for (const task of store.listTasks()) {
      let changed = false
      for (const node of store.listNodes(task.id)) {
        if (node.kind === 'intent' && node.state === 'running') {
          await store.putNode({ ...node, state: 'queued', updatedAt: nowIso() })
          changed = true
        }
      }
      if (task.state === 'running') {
        await store.putTask({
          ...task,
          state: 'interrupted',
          stoppedReason: 'interrupted by restart',
          updatedAt: nowIso(),
        })
        interrupted += 1
      } else if (changed) {
        await store.putTask({ ...task, updatedAt: nowIso() })
      }
    }
    if (interrupted > 0) {
      ctx.logger?.warn?.(`[dsh-explore] ${interrupted} task(s) marked interrupted after restart`)
    }
  }).catch((error) => {
    ctx.logger?.error?.(`[dsh-explore] reconciliation failed: ${error?.message ?? error}`)
  })


  ctx.inject(['webServer'], (scoped) => {
    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: '/dsh-explore/api/snapshot',
      resource: async (request) => {
        try {
          const url = new URL(request.url, 'http://127.0.0.1')
          const sessionId = url.searchParams.get('sessionId') ?? ''
          const store = await state.storePromise
          const task = store.taskForSession(sessionId)
          const profile = task ? PROFILES[task.profile] ?? null : null
          return new Response(JSON.stringify(snapshotOf(store, task, profile)), {
            status: 200,
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
            },
          })
        } catch (error) {
          return new Response(JSON.stringify({ error: String(error?.message ?? error) }), {
            status: 500,
            headers: { 'content-type': 'application/json; charset=utf-8' },
          })
        }
      },
    }), 'dsh-explore: snapshot route')

    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: '/dsh-explore/api/report',
      resource: async (request) => {
        try {
          const url = new URL(request.url, 'http://127.0.0.1')
          const sessionId = url.searchParams.get('sessionId') ?? ''
          const format = (url.searchParams.get('format') ?? 'md').toLowerCase()
          const store = await state.storePromise
          const task = store.taskForSession(sessionId)
          if (!task) {
            return new Response(JSON.stringify({ error: 'no task for this session' }), {
              status: 404,
              headers: { 'content-type': 'application/json; charset=utf-8' },
            })
          }
          if (format === 'csv') {
            return new Response(findingsCsv(store, task), {
              status: 200,
              headers: {
                'content-type': 'text/csv; charset=utf-8',
                'content-disposition': `attachment; filename="${task.id}-findings.csv"`,
              },
            })
          }
          if (format === 'json') {
            return new Response(JSON.stringify({
              task: taskSummary(store, task),
              findings: store.listNodes(task.id).filter((node) => node.kind === 'finding'),
            }, null, 2), {
              status: 200,
              headers: { 'content-type': 'application/json; charset=utf-8' },
            })
          }
          return new Response(markdownFor(store, task), {
            status: 200,
            headers: { 'content-type': 'text/markdown; charset=utf-8' },
          })
        } catch (error) {
          return new Response(JSON.stringify({ error: String(error?.message ?? error) }), {
            status: 500,
            headers: { 'content-type': 'application/json; charset=utf-8' },
          })
        }
      },
    }), 'dsh-explore: report route')

    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: '/dsh-explore/api/tasks',
      resource: async (request) => {
        try {
          const url = new URL(request.url, 'http://127.0.0.1')
          const limit = Math.max(1, Math.min(100, Number(url.searchParams.get('limit') ?? 20) || 20))
          const store = await state.storePromise
          const tasks = store.listTasks()
            .slice()
            .sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)))
            .slice(0, limit)
            .map((task) => taskSummary(store, task))
          return new Response(JSON.stringify({ tasks }), {
            status: 200,
            headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
          })
        } catch (error) {
          return new Response(JSON.stringify({ error: String(error?.message ?? error) }), {
            status: 500,
            headers: { 'content-type': 'application/json; charset=utf-8' },
          })
        }
      },
    }), 'dsh-explore: task list route')
  })

  ctx.effect(() => () => {
    state.engine.shutdown()
    state.storePromise.then((store) => store.close()).catch(() => {})
  })
  registerTools(state)
  registerCommands(state)
  ctx.logger?.info?.('[dsh-explore] mounted')
}
