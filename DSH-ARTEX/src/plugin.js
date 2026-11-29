/** Host plugin entry: wires durable storage, the engine loop, tools and the /explore command. */
import { openStore } from './store.js'
import { createEngine } from './engine.js'
import { registerTools } from './tools.js'
import { pauseTask, registerCommands, resumeTask, stopTask, userMessage } from './commands.js'
import { addGoalNode, createTask, reviveTask } from './taskops.js'
import { snapshotOf } from './snapshot.js'
import { buildEntity, clampInt, nowIso } from './model.js'
import { isTerminal } from './task-status.js'
import {
  FINDING_SEVERITIES,
  FINDING_STATUSES,
  getFinding,
  isFindingSeverity,
  isFindingStatus,
  listFindings,
  setFindingStatus,
} from './findings.js'
import {
  ACTIVE_RETEST_STATUSES,
  createRetestRecord,
  finishRetest,
  retestView,
} from './retests.js'
import {
  APPROVAL_STATUSES,
  DECISION_SOURCES,
  approvalView,
  decideApproval,
  listApprovals,
} from './approvals.js'
import {
  SESSION_EVENTS_DEFAULT_LIMIT,
  SESSION_EVENTS_MAX_LIMIT,
  controlIntent,
  listSessions,
  pageSessionEvents,
  transcriptFrom,
} from './sessions.js'
import { codeAuditProfile } from './profiles/code-audit.js'
import { genericProfile } from './profiles/generic.js'
import { docResearchProfile } from './profiles/doc-research.js'
import { assetCoverageIndex, coverageGraph, entityKindOrder, taskCoverage } from './coverage.js'
import { NODES_PAGE_DEFAULT_SIZE, NODES_PAGE_MAX_SIZE, nodesPage } from './nodes-page.js'
import {
  findingBundle,
  findingViews,
  renderFindingsCsv,
  renderFindingsJson,
  renderFindingsMarkdown,
  reportFindingViews,
} from './report.js'
import { createZip } from './zip.js'

/** Cordis plugin name. */
export const name = 'dsh-explore'
/** Services this plugin needs before it can activate. */
export const inject = ['storageDomain', 'tools', 'commands', 'subagents', 'agents', 'sessionQuery']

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

const PROFILES = {
  'code-audit': codeAuditProfile,
  'doc-research': docResearchProfile,
  generic: genericProfile,
}

/**
 * Render a task's report from the current graph.
 * @param {object} store - kernel store.
 * @param {object} task - task record.
 * @param {{includeAll?: boolean}} [options] - report options.
 * @returns {string} markdown.
 */
function markdownFor(store, task, options = {}) {
  const profile = PROFILES[task.profile]
  if (!profile) return ''
  const snapshot = {
    ...snapshotOf(store, task, profile),
    // The report renders only finding nodes, but it still needs the entity
    // inventory for the per-kind asset counts and the business layer for the
    // nine-state status shown next to each finding.
    nodes: store.listNodes(task.id),
    entities: store.listEntities(task.id),
    findingViews: findingViews(store, task.id),
  }
  return profile.report(task, snapshot, { includeAll: options.includeAll === true })
}

/**
 * Whether one query value asks for `includeAll`.
 * @param {string|null} value - raw query value.
 * @returns {boolean} true for `1`/`true`/`yes`/`on`.
 */
function queryFlag(value) {
  if (value == null || value === '') return false
  return ['1', 'true', 'yes', 'on'].includes(String(value).trim().toLowerCase())
}

/**
 * Resolve the task named by a report query: `taskId` first, then `sessionId`.
 * @param {object} store - kernel store.
 * @param {URL} url - request URL.
 * @returns {object|undefined} task record.
 */
function taskFromReportQuery(store, url) {
  const taskId = (url.searchParams.get('taskId') ?? '').trim()
  if (taskId) return store.getTask(taskId)
  const sessionId = (url.searchParams.get('sessionId') ?? '').trim()
  return sessionId ? store.taskForSession(sessionId) : undefined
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
    status: task.status,
    paused: task.paused === true,
    queued: task.queued === true,
    state: task.state,
    target: task.target,
    description: task.description ?? '',
    profile: task.profile,
    constraints: Array.isArray(task.constraints) ? task.constraints : [],
    scope: Array.isArray(task.scope) ? task.scope : [],
    rounds: task.rounds,
    budget: task.budget,
    counts: snapshot?.counts ?? null,
    coverage: snapshot?.coverage ?? null,
    stoppedReason: task.stoppedReason ?? null,
    reportPath: task.reportPath ?? null,
    createdAt: task.createdAt,
    finishedAt: task.finishedAt ?? null,
    updatedAt: task.updatedAt,
    findings: nodes.filter((node) => node.kind === 'finding').length,
  }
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

  // Restart reconciliation: a task that was live when the host stopped cannot
  // keep a derived `running` status (the engine run table is empty), so it is
  // paused at `created` and any claim still marked `running` is paused with it.
  // `/explore resume` reopens paused intents to `open` through engine.start.
  //
  // A verifier child cannot outlive the host either: an active retest left over
  // from the previous process is stopped. Without that it would hold the
  // unique-active slot forever and every new POST would answer 200.
  const mountedAt = nowIso()
  state.storePromise.then(async (store) => {
    let paused = 0
    let stoppedRetests = 0
    for (const row of store.listRetestRows()) {
      if (row.status !== 'pending' && row.status !== 'running') continue
      // A row created after this mount belongs to the current process.
      if (String(row.createdAt ?? '') >= mountedAt) continue
      const stopped = await finishRetest(store, row.id, 'stopped', 'interrupted by restart').catch(() => null)
      if (stopped) stoppedRetests += 1
    }
    for (const task of store.listTasks()) {
      let changedClaim = false
      for (const node of store.listNodes(task.id)) {
        if (node.kind === 'intent' && node.state === 'running') {
          const won = await store.compareAndSetIntent(node.id, 'running', 'paused', {
            payload: { note: 'interrupted by restart' },
          })
          if (won) changedClaim = true
        }
      }
      // Targeted merge on the task's own queue: a route/engine write that
      // already ran for this task is preserved, and a task that moved on (for
      // example an explicit resume during reconciliation) declines the write.
      const updatedAt = nowIso()
      const reconciled = await store.mutateTask(task.id, (current) => {
        const live = current.state === 'running'
          || current.state === 'paused'
          || current.state === 'interrupted'
        if (isTerminal(current)) return null
        if (live || current.paused === true) {
          return {
            status: 'created',
            paused: true,
            queued: false,
            state: 'created',
            stoppedReason: current.paused === true ? (current.stoppedReason ?? null) : 'interrupted by restart',
            updatedAt,
          }
        }
        return changedClaim ? { updatedAt } : null
      })
      if (reconciled?.paused === true && reconciled.status === 'created') paused += 1
    }
    if (paused > 0) {
      ctx.logger?.warn?.(`[dsh-explore] ${paused} task(s) paused after restart`)
    }
    if (stoppedRetests > 0) {
      ctx.logger?.warn?.(`[dsh-explore] ${stoppedRetests} retest(s) stopped after restart`)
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
          // `running` comes from the engine's live run table, not the persisted
          // row, so the snapshot reports the state the user is actually seeing.
          const running = task ? state.engine.running(task.id) : false
          return new Response(JSON.stringify(snapshotOf(store, task, profile, { running })), {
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

    // ── report: live Markdown snapshot + findings CSV/JSON ────────────────
    // The report is a projection, not a stored artifact: any task state can be
    // rendered. The default selection is a confirmed graph node whose business
    // status is not a retraction (so `pending` is visible); `includeAll` opens
    // the finding section to every finding.
    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: '/dsh-explore/api/report',
      resource: async (request) => {
        try {
          const url = new URL(request.url, 'http://127.0.0.1')
          const format = (url.searchParams.get('format') ?? 'md').trim().toLowerCase()
          const includeAll = queryFlag(url.searchParams.get('includeAll'))
          const store = await state.storePromise
          const task = taskFromReportQuery(store, url)
          if (!task) {
            return new Response(JSON.stringify({ error: 'no task for this session' }), {
              status: 404,
              headers: { 'content-type': 'application/json; charset=utf-8' },
            })
          }
          if (format === 'md') {
            return new Response(markdownFor(store, task, { includeAll }), {
              status: 200,
              headers: {
                'content-type': 'text/markdown; charset=utf-8',
                'cache-control': 'no-store',
              },
            })
          }
          if (format === 'csv') {
            const views = reportFindingViews(findingViews(store, task.id), includeAll)
            return new Response(renderFindingsCsv(views), {
              status: 200,
              headers: {
                'content-type': 'text/csv; charset=utf-8',
                'content-disposition': `attachment; filename="${task.id}-findings.csv"`,
                'cache-control': 'no-store',
              },
            })
          }
          if (format === 'json') {
            const views = reportFindingViews(findingViews(store, task.id), includeAll)
            return new Response(JSON.stringify({
              task: taskSummary(store, task),
              generatedAt: nowIso(),
              findings: views,
            }, null, 2), {
              status: 200,
              headers: {
                'content-type': 'application/json; charset=utf-8',
                'cache-control': 'no-store',
              },
            })
          }
          return new Response(JSON.stringify({ error: `unsupported format: ${format}` }), {
            status: 400,
            headers: { 'content-type': 'application/json; charset=utf-8' },
          })
        } catch (error) {
          return new Response(JSON.stringify({ error: String(error?.message ?? error) }), {
            status: Number(error?.status) || 500,
            headers: { 'content-type': 'application/json; charset=utf-8' },
          })
        }
      },
    }), 'dsh-explore: report route')

    // ── findings export: four formats, zero dependencies ──────────────────
    // `md-single`, `md-zip`, `csv` and `json` all read the same business-layer
    // projection, so a row keeps its nine-state status and report in every
    // format. The export is task-scoped; an unknown task is a 404.
    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: '/dsh-explore/api/findings/export',
      resource: async (request) => {
        try {
          const url = new URL(request.url, 'http://127.0.0.1')
          const taskId = (url.searchParams.get('taskId') ?? '').trim()
          if (!taskId) {
            return jsonResponse(400, { error: 'taskId is required' })
          }
          const format = (url.searchParams.get('format') ?? 'md-single').trim().toLowerCase()
          const store = await state.storePromise
          const task = store.getTask(taskId)
          if (!task) return jsonResponse(404, { error: `unknown task ${taskId}` })
          const views = findingViews(store, task.id)
          if (format === 'md-single') {
            return new Response(renderFindingsMarkdown(task, views), {
              status: 200,
              headers: {
                'content-type': 'text/markdown; charset=utf-8',
                'content-disposition': `attachment; filename="${task.id}-findings.md"`,
                'cache-control': 'no-store',
              },
            })
          }
          if (format === 'md-zip') {
            const bundle = findingBundle(task, views)
            const archive = createZip(bundle.entries)
            return new Response(archive, {
              status: 200,
              headers: {
                'content-type': 'application/zip',
                'content-disposition': `attachment; filename="${task.id}-findings.zip"`,
                'cache-control': 'no-store',
              },
            })
          }
          if (format === 'csv') {
            return new Response(renderFindingsCsv(views), {
              status: 200,
              headers: {
                'content-type': 'text/csv; charset=utf-8',
                'content-disposition': `attachment; filename="${task.id}-findings.csv"`,
                'cache-control': 'no-store',
              },
            })
          }
          if (format === 'json') {
            return new Response(renderFindingsJson(views), {
              status: 200,
              headers: {
                'content-type': 'application/json; charset=utf-8',
                'content-disposition': `attachment; filename="${task.id}-findings.json"`,
                'cache-control': 'no-store',
              },
            })
          }
          return jsonResponse(400, { error: `unsupported format: ${format}` })
        } catch (error) {
          return jsonResponse(Number(error?.status) || 500, { error: String(error?.message ?? error) })
        }
      },
    }), 'dsh-explore: findings export route')

    // ── broadcast board: paged exploration nodes ──────────────────────────
    // One page carries everything a broadcast row needs: the nodes, the edges
    // touching them, the far-end node summaries (`refs`) and the anchor targets
    // resolved to asset labels (`assets`). `origin` is kept: it is the start of
    // the broadcast, not hidden context.
    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: '/dsh-explore/api/nodes',
      resource: async (request) => {
        try {
          const url = new URL(request.url, 'http://127.0.0.1')
          const store = await state.storePromise
          const taskId = (url.searchParams.get('taskId') ?? '').trim()
          const sessionId = (url.searchParams.get('sessionId') ?? '').trim()
          const task = taskId ? store.getTask(taskId) : (sessionId ? store.taskForSession(sessionId) : undefined)
          if (!taskId && !sessionId) throw httpError(400, 'taskId is required')
          if (!task) throw httpError(404, `unknown task ${taskId || sessionId}`)
          const page = queryInt(url.searchParams.get('page'), 1, 1, Number.MAX_SAFE_INTEGER)
          const size = queryInt(
            url.searchParams.get('size'),
            NODES_PAGE_DEFAULT_SIZE,
            1,
            NODES_PAGE_MAX_SIZE,
          )
          return jsonResponse(200, nodesPage(store, task.id, {
            page,
            size,
            kind: url.searchParams.get('kind') ?? '',
            state: url.searchParams.get('state') ?? '',
            q: url.searchParams.get('q') ?? '',
            order: url.searchParams.get('order') ?? 'desc',
          }))
        } catch (error) {
          return jsonResponse(Number(error?.status) || 500, { error: String(error?.message ?? error) })
        }
      },
    }), 'dsh-explore: nodes route')

    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: '/dsh-explore/api/task-config',
      resource: async (request) => {
        try {
          const url = new URL(request.url, 'http://127.0.0.1')
          const sessionId = (url.searchParams.get('sessionId') ?? '').trim()
          if (sessionId === '') throw httpError(400, 'sessionId is required')
          const store = await state.storePromise
          const agent = state.ctx?.agents?.get?.(sessionId) ?? null
          let cwd = agent?.session?.cwd ?? null
          try {
            cwd = state.ctx?.workingDirectory?.get?.(agent?.session) ?? cwd
          } catch {
            // The agent's own session cwd is a sufficient fallback.
          }
          return jsonResponse(200, {
            cwd,
            hasTask: Boolean(store.taskForSession(sessionId)),
            defaults: {
              rounds: clampInt(state.settings?.maxRounds, 20, 1, 1000),
              intents: clampInt(state.settings?.maxIntents, 50, 1, 10000),
              workers: clampInt(state.settings?.workers, 1, 1, 16),
              wallclockMs: clampInt(state.settings?.maxWallclockMs, 7200000, 1000, 86400000),
            },
            profiles: Object.entries(PROFILES).map(([id, profile]) => ({
              id,
              title: profile.title ?? id,
              coverageUnit: profile.coverageUnit ?? null,
            })),
          })
        } catch (error) {
          return jsonResponse(Number(error?.status) || 500, { error: String(error?.message ?? error) })
        }
      },
    }), 'dsh-explore: new task config route')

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

    // ── assets: scope-backed inventory (GET), scope registration (POST) and
    //    scope detachment (DELETE) ─────────────────────────────────────────
    // `webServer.register` rejects a duplicate `(kind, path)`, so the read and
    // the writes share this one `handler` route; both write branches reuse the
    // same origin gate as the other write routes (DELETE has no JSON body, so it
    // skips the content-type part of the gate).
    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: '/dsh-explore/api/assets',
      handler: async (request, response) => {
        try {
          if (request.method === 'GET' || request.method === 'HEAD') {
            const url = new URL(request.url, 'http://127.0.0.1')
            sendJson(response, 200, readAssets(await state.storePromise, url))
            return
          }
          if (request.method === 'POST') {
            await serveJsonWrite(request, response, 'POST', async (body) => (
              applyAssetAction(state, await state.storePromise, body)
            ))
            return
          }
          if (request.method === 'DELETE') {
            const url = new URL(request.url, 'http://127.0.0.1')
            assertWriteOrigin(request, { requireJsonContentType: false })
            sendJson(response, 200, await applyAssetDelete(state, await state.storePromise, url))
            return
          }
          response.setHeader('allow', 'GET, HEAD, POST, DELETE')
          sendJson(response, 405, { error: 'method not allowed' })
        } catch (error) {
          sendJson(response, Number(error?.status) || 500, { error: String(error?.message ?? error) })
        }
      },
    }), 'dsh-explore: assets route')

    // ── coverage: ARTEX-style denominator/numerator and the graph data ─────
    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: '/dsh-explore/api/coverage',
      resource: async (request) => {
        try {
          const url = new URL(request.url, 'http://127.0.0.1')
          const store = await state.storePromise
          const { task, profile } = taskContextFromQuery(store, url)
          return jsonResponse(200, taskCoverage(store, task, profile))
        } catch (error) {
          return jsonResponse(Number(error?.status) || 500, { error: String(error?.message ?? error) })
        }
      },
    }), 'dsh-explore: coverage route')

    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: '/dsh-explore/api/coverage-graph',
      resource: async (request) => {
        try {
          const url = new URL(request.url, 'http://127.0.0.1')
          const store = await state.storePromise
          const { task, profile } = taskContextFromQuery(store, url)
          return jsonResponse(200, coverageGraph(store, task, profile))
        } catch (error) {
          return jsonResponse(Number(error?.status) || 500, { error: String(error?.message ?? error) })
        }
      },
    }), 'dsh-explore: coverage graph route')

    // ── findings: one exact path for read and status writes ──────────────
    // `webServer.register` rejects a duplicate `(kind, path)`, so GET and PATCH
    // share this one handler: a `resource` route would occupy the path too.
    // The PATCH branch reuses the same origin/content-type gate as the POST
    // routes below.
    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: '/dsh-explore/api/findings',
      handler: async (request, response) => {
        try {
          if (request.method === 'GET' || request.method === 'HEAD') {
            const url = new URL(request.url, 'http://127.0.0.1')
            sendJson(response, 200, readFindings(await state.storePromise, url))
            return
          }
          if (request.method === 'PATCH') {
            await serveJsonWrite(request, response, 'PATCH', async (body) => (
              applyFindingStatus(await state.storePromise, body)
            ))
            return
          }
          response.setHeader('allow', 'GET, HEAD, PATCH')
          sendJson(response, 405, { error: 'method not allowed' })
        } catch (error) {
          // A high/critical finding may not be confirmed without a human
          // approval (spec §2.5): the gate's typed error becomes the documented
          // 409 body, so the client can open that approval instead of guessing.
          if (error?.code === 'approval_required') {
            sendJson(response, 409, { error: 'approval_required', approvalId: error.approvalId })
            return
          }
          sendJson(response, Number(error?.status) || 500, { error: String(error?.message ?? error) })
        }
      },
    }), 'dsh-explore: findings route')

    // ── retests: history + start on one exact path ────────────────────────
    // POST creates a retest record (202) or returns the active one (200) and
    // dispatches the independent verifier session. GET lists the finding's
    // retest history. The path is shared by both methods, hence a `handler`
    // route rather than `resource`/`registerJsonPost`.
    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: '/dsh-explore/api/retests',
      handler: async (request, response) => {
        try {
          if (request.method === 'GET' || request.method === 'HEAD') {
            const url = new URL(request.url, 'http://127.0.0.1')
            sendJson(response, 200, readRetests(await state.storePromise, url))
            return
          }
          if (request.method === 'POST') {
            await serveJsonWrite(
              request,
              response,
              'POST',
              (body) => startRetestFromApi(state, body),
              (payload) => (payload.created ? 202 : 200),
            )
            return
          }
          response.setHeader('allow', 'GET, HEAD, POST')
          sendJson(response, 405, { error: 'method not allowed' })
        } catch (error) {
          sendJson(response, Number(error?.status) || 500, { error: String(error?.message ?? error) })
        }
      },
    }), 'dsh-explore: retests route')

    // Active retests for one task, polled by the retests tab/list badge.
    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: '/dsh-explore/api/retests/active',
      resource: async (request) => {
        try {
          const url = new URL(request.url, 'http://127.0.0.1')
          return new Response(JSON.stringify(readActiveRetests(await state.storePromise, url)), {
            status: 200,
            headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
          })
        } catch (error) {
          return new Response(JSON.stringify({ error: String(error?.message ?? error) }), {
            status: Number(error?.status) || 500,
            headers: { 'content-type': 'application/json; charset=utf-8' },
          })
        }
      },
    }), 'dsh-explore: active retests route')

    // ── approvals: task-scoped record list + human decisions ──────────────
    // The list is read-only, so a `resource` route serves it; the decision is
    // a POST with the shared origin/JSON gate (same gate as the other writes).
    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: '/dsh-explore/api/approvals',
      resource: async (request) => {
        try {
          const url = new URL(request.url, 'http://127.0.0.1')
          return new Response(JSON.stringify(readApprovals(await state.storePromise, url)), {
            status: 200,
            headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
          })
        } catch (error) {
          return new Response(JSON.stringify({ error: String(error?.message ?? error) }), {
            status: Number(error?.status) || 500,
            headers: { 'content-type': 'application/json; charset=utf-8' },
          })
        }
      },
    }), 'dsh-explore: approvals route')

    // The decision route needs a dedicated handler so a `stale_approval`
    // refusal can answer `409 {error:'stale_approval', message}` instead of the
    // generic `{error: <message>}` body (`registerJsonPost` has no code-aware
    // status). Every other branch still goes through `serveJsonWrite`, so the
    // origin/content-type gate and 400/404/409 mapping are unchanged.
    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: '/dsh-explore/api/approvals/decide',
      handler: async (request, response) => {
        try {
          await serveJsonWrite(request, response, 'POST', async (body) => {
            const store = await state.storePromise
            return applyApprovalDecision(store, body)
          })
        } catch (error) {
          if (error?.code === 'stale_approval') {
            sendJson(response, 409, {
              error: 'stale_approval',
              message: String(error.message),
            })
            return
          }
          sendJson(response, Number(error?.status) || 500, { error: String(error?.message ?? error) })
        }
      },
    }), 'dsh-explore: approval decision route')

    // ── sessions: ledger, transcript, steer and kill ──────────────────────
    // The ledger is a pure store projection (engine's live-run bit included),
    // so it is a `resource` route. It groups main/planner/worker/verifier/
    // system; `verifier` rows are the retest child sessions (Task 4), which is
    // what lets the transcript route resolve a retest's `sessionRef`. The
    // transcript reads the host session log through `sessionQuery`; an
    // absent/broken service degrades to an explicit `{events: [],
    // unavailable: true}` instead of failing the tab. Every ref-addressed route
    // is task-scoped: the ref must be a row of *that* task's ledger, so a
    // caller holding taskId A cannot read or steer a child session that only
    // appears in task B's ledger.
    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: '/dsh-explore/api/sessions',
      resource: async (request) => {
        try {
          const url = new URL(request.url, 'http://127.0.0.1')
          const taskId = (url.searchParams.get('taskId') ?? '').trim()
          if (!taskId) throw httpError(400, 'taskId is required')
          const store = await state.storePromise
          const task = store.getTask(taskId)
          if (!task) throw httpError(404, `unknown task ${taskId}`)
          return jsonResponse(200, listSessions(store, task, {
            running: state.engine.running(task.id),
          }))
        } catch (error) {
          return jsonResponse(Number(error?.status) || 500, { error: String(error?.message ?? error) })
        }
      },
    }), 'dsh-explore: sessions route')

    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: '/dsh-explore/api/sessions/events',
      resource: async (request) => {
        try {
          const url = new URL(request.url, 'http://127.0.0.1')
          const taskId = (url.searchParams.get('taskId') ?? '').trim()
          if (!taskId) throw httpError(400, 'taskId is required')
          const ref = (url.searchParams.get('ref') ?? '').trim()
          if (!ref) throw httpError(400, 'ref is required')
          const before = queryInt(url.searchParams.get('before'), 0, 0, Number.MAX_SAFE_INTEGER)
          const limit = queryInt(
            url.searchParams.get('limit'),
            SESSION_EVENTS_DEFAULT_LIMIT,
            1,
            SESSION_EVENTS_MAX_LIMIT,
          )
          const store = await state.storePromise
          const found = sessionInTask(state, store, taskId, ref)
          // The task's own main session is a real host log and stays readable;
          // a retest verifier child session is readable too (the retests tab
          // jumps here); engine audit buckets are not host sessions.
          if (!READABLE_SESSION_ROLES.has(found.session.role)) {
            throw httpError(404, `unknown session ${ref} for task ${taskId}`)
          }
          const transcript = await loadTranscript(state.ctx?.sessionQuery, ref)
          if (transcript.unavailable) return jsonResponse(200, { events: [], unavailable: true })
          return jsonResponse(200, pageSessionEvents(transcript.events, { before, limit }))
        } catch (error) {
          return jsonResponse(Number(error?.status) || 500, { error: String(error?.message ?? error) })
        }
      },
    }), 'dsh-explore: session events route')

    registerJsonPost(scoped, '/dsh-explore/api/sessions/message', 'session steer', async (body, url) => (
      sendSessionMessage(state, body, url)
    ))
    registerJsonPost(scoped, '/dsh-explore/api/sessions/interrupt', 'session interrupt', async (body, url) => (
      interruptSession(state, body, url)
    ))

    // Per-intent pause/resume/cancel/rerun from the sessions tab (spec §2.6).
    // The model owns the state machine; this layer only injects the engine's
    // abort hook and maps typed errors onto HTTP statuses.
    registerJsonPost(scoped, '/dsh-explore/api/intents/control', 'intent control', async (body) => {
      const store = await state.storePromise
      return controlIntent(store, body, {
        abortWorker: (taskId, intentId) => state.engine.abortWorker(taskId, intentId),
      })
    })

    // ── task-detail write routes ─────────────────────────────────────────    // The webserver serves `resource` routes for GET/HEAD only, so these
    // mutations use `handler` routes and read the JSON body themselves.
    registerJsonPost(scoped, '/dsh-explore/api/goals', 'goals', async (body) => {
      const store = await state.storePromise
      return applyGoalAction(state, store, body)
    })
    registerJsonPost(scoped, '/dsh-explore/api/constraints', 'constraints', async (body) => {
      const store = await state.storePromise
      return applyConstraintAction(state, store, body)
    })
    registerJsonPost(scoped, '/dsh-explore/api/scope', 'scope', async (body) => {
      const store = await state.storePromise
      return applyScopeAction(state, store, body)
    })
    registerJsonPost(scoped, '/dsh-explore/api/tasks/new', 'new task', async (body) => {
      const store = await state.storePromise
      return createTaskFromApi(state, store, body)
    })
    registerJsonPost(scoped, '/dsh-explore/api/tasks/control', 'task control', async (body) => {
      const store = await state.storePromise
      return controlTaskFromApi(state, store, body)
    })
  })

  ctx.effect(() => () => {
    state.engine.shutdown()
    state.storePromise.then((store) => store.close()).catch(() => {})
  })
  registerTools(state)
  registerCommands(state)
  ctx.logger?.info?.('[dsh-explore] mounted')
}

/** Largest JSON body accepted by a task-detail write route. */
const MAX_BODY_BYTES = 256 * 1024

/** Coverage filters accepted by `GET /dsh-explore/api/assets`. */
const ASSET_COVERAGE_FILTERS = Object.freeze(['covered', 'uncovered', 'out-of-scope'])

/**
 * Build an error carrying the HTTP status the route should answer.
 * @param {number} status - HTTP status.
 * @param {string} message - client-facing message.
 * @returns {Error} tagged error.
 */
function httpError(status, message) {
  const error = new Error(message)
  error.status = status
  return error
}

/**
 * Write one JSON response with no-store caching.
 * @param {import('node:http').ServerResponse} response - response.
 * @param {number} status - HTTP status.
 * @param {unknown} payload - JSON-serializable body.
 * @returns {void}
 */
function sendJson(response, status, payload) {
  if (response.headersSent) {
    response.end()
    return
  }
  const text = JSON.stringify(payload)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  response.end(text)
}

/**
 * Build one JSON `Response` for a read-only (`resource`) route.
 * @param {number} status - HTTP status.
 * @param {unknown} payload - JSON-serializable body.
 * @returns {Response} response.
 */
function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/**
 * Parse one bounded integer query parameter.
 * @param {string|null} value - raw query value.
 * @param {number} fallback - value used when the parameter is absent.
 * @param {number} min - inclusive lower bound.
 * @param {number} max - inclusive upper bound.
 * @returns {number} bounded integer.
 */
function queryInt(value, fallback, min, max) {
  if (value === null || value === '') return fallback
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) throw httpError(400, 'pagination values must be integers')
  return Math.min(max, Math.max(min, Math.trunc(parsed)))
}

/**
 * Read and parse one JSON request body.
 * @param {import('node:http').IncomingMessage} request - request.
 * @returns {Promise<object>} parsed body; empty bodies become `{}`.
 */
function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let tooLarge = false
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        // Keep draining so the 413 response can still be written; do not
        // buffer the oversized remainder.
        tooLarge = true
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      if (tooLarge) {
        reject(httpError(413, 'request body too large'))
        return
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (raw === '') {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(httpError(400, 'invalid JSON body'))
      }
    })
    request.on('error', (error) => reject(error))
  })
}

/**
 * Enforce the write-route origin gate.
 *
 * This is cross-site/CSRF mitigation, not identity authentication: there is no
 * principal on a loopback route, so it only rejects requests a browser marks
 * as cross-site, sends with a foreign Origin, or fails to type as JSON.
 * @param {import('node:http').IncomingMessage} request - request.
 * @param {{requireJsonContentType?: boolean}} [options] - DELETE carries no JSON
 *   body, so it checks only the origin/site part of the gate.
 * @returns {void}
 */
function assertWriteOrigin(request, options = {}) {
  const header = (name) => {
    const value = request.headers?.[name]
    return Array.isArray(value) ? value[0] : value
  }
  const site = header('sec-fetch-site')
  if (typeof site === 'string' && site.toLowerCase() === 'cross-site') {
    throw httpError(403, 'cross-site write rejected')
  }
  const origin = header('origin')
  if (origin != null && origin !== '') {
    let parsed
    try {
      parsed = new URL(origin)
    } catch {
      throw httpError(403, 'invalid Origin header')
    }
    const host = header('host')
    if (typeof host !== 'string' || host === '' || parsed.host.toLowerCase() !== host.toLowerCase()) {
      throw httpError(403, 'cross-origin write rejected')
    }
  }
  if (options.requireJsonContentType === false) return
  const contentType = String(header('content-type') ?? '').split(';')[0].trim().toLowerCase()
  if (contentType !== 'application/json') {
    throw httpError(403, 'content-type must be application/json')
  }
}

/**
 * Serve one JSON write exchange: method check, origin/content-type gate, body
 * parse and JSON response. Shared by the POST routes and the findings PATCH,
 * which must share one exact path with its GET read.
 * @param {import('node:http').IncomingMessage} request - request.
 * @param {import('node:http').ServerResponse} response - response.
 * @param {string} method - the only accepted HTTP method.
 * @param {(body: object, url: URL) => Promise<object>} handle - body handler;
 *   the request URL is passed so a route can accept the same selector from a
 *   query parameter or the JSON body.
 * @param {number|((payload: object) => number)} [statusOf] - response status, or
 *   a resolver for handlers whose success status depends on the outcome (the
 *   retest POST answers 202 when it created a row and 200 when it returned the
 *   active one). Defaults to 200.
 * @returns {Promise<void>} resolves once a response has been written.
 */
async function serveJsonWrite(request, response, method, handle, statusOf = 200) {
  if (request.method !== method) {
    response.setHeader('allow', method)
    sendJson(response, 405, { error: 'method not allowed' })
    return
  }
  try {
    assertWriteOrigin(request)
  } catch (error) {
    sendJson(response, Number(error?.status) || 403, { error: String(error?.message ?? error) })
    return
  }
  let body
  try {
    body = await readJsonBody(request)
  } catch (error) {
    sendJson(response, Number(error?.status) || 400, { error: String(error?.message ?? error) })
    return
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    sendJson(response, 400, { error: 'body must be a JSON object' })
    return
  }
  const url = new URL(request.url ?? '/', 'http://127.0.0.1')
  const payload = await handle(body, url)
  const status = typeof statusOf === 'function' ? statusOf(payload) : statusOf
  sendJson(response, status, payload)
}

/**
 * Register one POST-only JSON route.
 * @param {object} scoped - webserver-scoped context.
 * @param {string} path - exact route path.
 * @param {string} label - route label for the effect message.
 * @param {(body: object, url: URL) => Promise<object>} handle - body handler.
 * @returns {void}
 */
function registerJsonPost(scoped, path, label, handle) {
  scoped.effect(() => scoped.webServer.register({
    kind: 'exact',
    path,
    handler: async (request, response) => {
      try {
        await serveJsonWrite(request, response, 'POST', handle)
      } catch (error) {
        sendJson(response, Number(error?.status) || 500, { error: String(error?.message ?? error) })
      }
    },
  }), `dsh-explore: ${label} route`)
}

/**
 * Resolve the task named by a write body.
 * @param {object} store - kernel store.
 * @param {unknown} taskId - body taskId.
 * @returns {object} task record.
 */
function requireTask(store, taskId) {
  if (typeof taskId !== 'string' || taskId.trim() === '') {
    throw httpError(400, 'taskId is required')
  }
  const task = store.getTask(taskId)
  if (!task) throw httpError(404, `unknown task ${taskId}`)
  return task
}

/**
 * Resolve the task and profile named by a read query's `taskId`.
 * @param {object} store - kernel store.
 * @param {URL} url - request URL.
 * @returns {{task: object, profile: object|null}} resolved task and profile.
 */
function taskContextFromQuery(store, url) {
  const taskId = (url.searchParams.get('taskId') ?? '').trim()
  const task = requireTask(store, taskId)
  return { task, profile: PROFILES[task.profile] ?? null }
}

/**
 * Compare two entity rows by profile kind order, kind name, key and id.
 * @param {object|null} profile - active profile.
 * @param {object} left - asset row.
 * @param {object} right - asset row.
 * @returns {number} sort delta.
 */
function compareAssetRows(profile, left, right) {
  const byOrder = entityKindOrder(profile, left.kind) - entityKindOrder(profile, right.kind)
  if (byOrder !== 0) return byOrder
  for (const field of ['kind', 'key', 'id']) {
    const a = String(left[field] ?? '')
    const b = String(right[field] ?? '')
    if (a !== b) return a < b ? -1 : 1
  }
  return 0
}

/**
 * Validate one action value.
 * @param {unknown} value - body action.
 * @param {string[]} allowed - accepted actions.
 * @returns {string} the validated action.
 */
function requireAction(value, allowed) {
  const action = typeof value === 'string' ? value : ''
  if (!allowed.includes(action)) {
    throw httpError(400, `action must be one of ${allowed.join(', ')}`)
  }
  return action
}

/**
 * Reject unknown fields on a write body.
 *
 * A task-detail route accepts a fixed shape; a typo (`scope` vs `scopeKey`) or
 * a stray field used to be silently ignored, which made a client believe it had
 * written something it had not. It is a 400 instead.
 * @param {object} body - parsed JSON body.
 * @param {string[]} allowed - exact accepted keys.
 * @param {string} label - route name used in the message.
 * @returns {void}
 */
function assertOnlyFields(body, allowed, label) {
  const unexpected = Object.keys(body).filter((key) => !allowed.includes(key))
  if (unexpected.length > 0) {
    throw httpError(
      400,
      `only ${allowed.join(', ')} may be supplied to ${label}; unexpected: ${unexpected.join(', ')}`,
    )
  }
}

/**
 * Read one findings query into its JSON payload.
 *
 * `id` selects the detail view (the row already carries `report`); otherwise
 * `taskId` is required and `status`/`severity` narrow the list. Both filters are
 * validated against the shared vocabulary so a typo is a 400 rather than a
 * silently empty list.
 * @param {object} store - kernel store.
 * @param {URL} url - request URL.
 * @returns {{finding: object}|{findings: object[]}} payload.
 */
function readFindings(store, url) {
  const id = (url.searchParams.get('id') ?? '').trim()
  if (id) {
    const finding = getFinding(store, id)
    if (!finding) throw httpError(404, `unknown finding ${id}`)
    // The detail view keeps the two internal fields: `report` is the Markdown
    // body (spec §3 makes it detail-only), and `synthesized: true` is a
    // read-time marker meaning the record was derived from a legacy finding
    // node and has no persisted business row yet.
    return { finding }
  }
  const taskId = (url.searchParams.get('taskId') ?? '').trim()
  if (!taskId) throw httpError(400, 'taskId is required')
  const status = (url.searchParams.get('status') ?? '').trim()
  const severity = (url.searchParams.get('severity') ?? '').trim()
  if (status && !isFindingStatus(status)) {
    throw httpError(400, `status must be one of ${FINDING_STATUSES.join(', ')}`)
  }
  if (severity && !isFindingSeverity(severity)) {
    throw httpError(400, `severity must be one of ${FINDING_SEVERITIES.join(', ')}`)
  }
  // `report` and the internal `synthesized` marker belong to the detail view
  // only (spec §3); the list stays bounded and exposes no read-time marker.
  const findings = listFindings(store, taskId, { status, severity }).map((finding) => {
    const { report: _report, synthesized: _synthesized, ...rest } = finding
    return rest
  })
  return { findings }
}

/**
 * Validate one entity kind against the profile vocabulary. A missing/empty kind
 * is left to the caller (the write path answers “kind is required”); a profile
 * without an `entityKinds` table accepts any kind rather than guessing one.
 * @param {object|null|undefined} profile - active profile.
 * @param {string} kind - candidate entity kind.
 * @returns {void}
 */
function assertAssetKind(profile, kind) {
  if (typeof kind !== 'string' || kind === '') return
  const knownKinds = Object.keys(profile?.entityKinds ?? {})
  if (knownKinds.length === 0) return
  if (!knownKinds.includes(kind)) {
    throw httpError(400, `kind must be one of ${knownKinds.join(', ')}`)
  }
}

/**
 * Read one assets query into its JSON payload.
 *
 * The list is the task-scoped entity table enriched with the coverage facts the
 * 测试资产 tab needs: how many anchors point at it, whether it is inside the
 * declared scope, and the resulting three-way coverage state. `kind` is
 * validated against the profile vocabulary and `coverage` against the shared
 * filter vocabulary, so a typo is a 400 rather than a silently empty list.
 * @param {object} store - kernel store.
 * @param {URL} url - request URL.
 * @returns {{assets: object[], total: number}} payload.
 */
function readAssets(store, url) {
  const { task, profile } = taskContextFromQuery(store, url)
  const kindFilter = (url.searchParams.get('kind') ?? '').trim()
  const coverageFilter = (url.searchParams.get('coverage') ?? '').trim()
  assertAssetKind(profile, kindFilter)
  if (coverageFilter && !ASSET_COVERAGE_FILTERS.includes(coverageFilter)) {
    throw httpError(400, `coverage must be one of ${ASSET_COVERAGE_FILTERS.join(', ')}`)
  }

  const { inScope, tested, anchors } = assetCoverageIndex(store, task)
  const assets = store.listEntities(task.id)
    .filter((entity) => (kindFilter === '' ? true : entity.kind === kindFilter))
    .map((entity) => {
      const scoped = inScope.has(entity.id)
      const covered = tested.has(entity.id)
      return {
        id: entity.id,
        kind: entity.kind,
        key: entity.key,
        label: String(entity.key ?? entity.id),
        attrs: entity.attrs ?? {},
        anchors: anchors.get(entity.id) ?? 0,
        inScope: scoped,
        tested: covered,
        coverage: !scoped ? 'out-of-scope' : covered ? 'covered' : 'uncovered',
        createdAt: entity.createdAt ?? null,
        updatedAt: entity.updatedAt ?? null,
      }
    })
    .filter((asset) => (coverageFilter === '' ? true : asset.coverage === coverageFilter))
    .sort((left, right) => compareAssetRows(profile, left, right))

  return { assets, total: assets.length }
}

/**
 * Apply one assets write body: `add` registers the range entry and ensures the
 * entity exists, `remove`/`delete` only unmaps the scope entry (the entity, its
 * anchors and its history stay). Both delegate to the Task 1 scope
 * implementation so the normalization/notification rules have a single owner.
 * `kind` is validated against the profile vocabulary exactly like the GET
 * filter, so a typo is a 400 here too.
 * @param {object} state - plugin state.
 * @param {object} store - kernel store.
 * @param {object} body - `{taskId, action, kind, key}`.
 * @returns {Promise<object>} JSON result.
 */
async function applyAssetAction(state, store, body) {
  assertOnlyFields(body, ['taskId', 'action', 'kind', 'key'], 'the assets route')
  const action = requireAction(body.action, ['add', 'remove', 'delete'])
  const task = requireTask(store, body.taskId)
  const kind = typeof body.kind === 'string' ? body.kind.trim() : ''
  assertAssetKind(PROFILES[task.profile] ?? null, kind)
  const result = await applyScopeAction(state, store, {
    taskId: task.id,
    action: action === 'add' ? 'add' : 'delete',
    kind: body.kind,
    key: body.key,
  })
  return { ok: true, action, scope: result.scope, entityId: result.entityId }
}

/**
 * Apply one assets DELETE: resolve the entity by id, unmap its scope entry and
 * keep the entity itself. The task is derived from the entity, so a caller that
 * only knows the asset id can detach it; a supplied `taskId` must match.
 * @param {object} state - plugin state.
 * @param {object} store - kernel store.
 * @param {URL} url - request URL (`id` required, `taskId` optional).
 * @returns {Promise<object>} JSON result.
 */
async function applyAssetDelete(state, store, url) {
  const id = (url.searchParams.get('id') ?? '').trim()
  if (!id) throw httpError(400, 'id is required')
  const entity = store.getEntity(id)
  if (!entity) throw httpError(404, `unknown asset ${id}`)
  const taskId = (url.searchParams.get('taskId') ?? '').trim()
  if (taskId && taskId !== entity.taskId) throw httpError(404, `unknown asset ${id}`)
  const result = await applyScopeAction(state, store, {
    taskId: entity.taskId,
    action: 'delete',
    kind: entity.kind,
    key: entity.key,
  })
  return { ok: true, action: 'delete', scope: result.scope, entityId: result.entityId }
}

/**
 * Apply one findings PATCH body. Only the business status is mutable in this
 * task, so any other field is rejected rather than silently ignored; severity
 * and name arrive with the approval work.
 * @param {object} store - kernel store.
 * @param {object} body - `{id, status}`.
 * @returns {Promise<object>} `{ok, finding}`.
 */
async function applyFindingStatus(store, body) {
  const id = typeof body.id === 'string' ? body.id.trim() : ''
  if (!id) throw httpError(400, 'id is required')
  const unexpected = Object.keys(body).filter((key) => key !== 'id' && key !== 'status')
  if (unexpected.length > 0) {
    throw httpError(400, `only id and status may be changed; unexpected: ${unexpected.join(', ')}`)
  }
  const status = typeof body.status === 'string' ? body.status.trim() : ''
  if (!status) throw httpError(400, 'status is required')
  try {
    const finding = await setFindingStatus(store, id, status, 'human')
    return { ok: true, finding }
  } catch (error) {
    if (error?.code === 'invalid_status') throw httpError(400, String(error.message))
    if (error?.code === 'unknown_finding') throw httpError(404, String(error.message))
    throw error
  }
}

/**
 * Deterministic newest-first ordering for retest history. `createdAt` is the
 * primary key and the id breaks ties, so equal timestamps stay stable.
 * @param {object} left - retest row.
 * @param {object} right - retest row.
 * @returns {number} comparator result.
 */
function byNewest(left, right) {
  const order = String(right.createdAt ?? '').localeCompare(String(left.createdAt ?? ''))
  return order !== 0 ? order : String(right.id).localeCompare(String(left.id))
}

/**
 * Read one finding's retest history.
 * @param {object} store - kernel store.
 * @param {URL} url - request URL (`findingId` required).
 * @returns {{retests: object[], total: number}} wire payload.
 */
function readRetests(store, url) {
  const findingId = (url.searchParams.get('findingId') ?? '').trim()
  if (!findingId) throw httpError(400, 'findingId is required')
  if (!getFinding(store, findingId)) throw httpError(404, `unknown finding ${findingId}`)
  const retests = store.listRetestRows(findingId).slice().sort(byNewest).map(retestView)
  return { retests, total: retests.length }
}

/**
 * Read the active (`pending`/`running`) retests of one task. A retest row has
 * no taskId of its own, so the finding's business row is the join path.
 * @param {object} store - kernel store.
 * @param {URL} url - request URL (`taskId` required).
 * @returns {{retests: object[], total: number}} wire payload.
 */
function readActiveRetests(store, url) {
  const taskId = (url.searchParams.get('taskId') ?? '').trim()
  if (!taskId) throw httpError(400, 'taskId is required')
  if (!store.getTask(taskId)) throw httpError(404, `unknown task ${taskId}`)
  const active = new Set(ACTIVE_RETEST_STATUSES)
  const retests = store.listRetestRows()
    .filter((row) => active.has(row.status))
    .filter((row) => getFinding(store, row.findingId)?.taskId === taskId)
    .sort(byNewest)
    .map(retestView)
  return { retests, total: retests.length }
}

/** Default/maximum page size of the approval list. */
const APPROVALS_PAGE_DEFAULT_SIZE = 20
const APPROVALS_PAGE_MAX_SIZE = 200

/**
 * Read one task's approval records (spec §2.5/§3). `taskId` is required; the
 * filters are validated against their shared vocabulary so a typo is a 400
 * rather than a silently empty list. `source` is accepted as a synonym of
 * `decisionSource` (the ARTEX field name vs. the record field name), and both
 * may be sent as long as they agree.
 *
 * The list is paged: `page` defaults to 1 and `size` to 20 (capped at
 * {@link APPROVALS_PAGE_MAX_SIZE}); `total` always reports the filtered count,
 * not the page length. Every row is joined with its finding's
 * name/severity/status because the approval table shows the finding column.
 * @param {object} store - kernel store.
 * @param {URL} url - request URL.
 * @returns {{approvals: object[], total: number, page: number, size: number}} wire payload.
 */
function readApprovals(store, url) {
  const taskId = (url.searchParams.get('taskId') ?? '').trim()
  if (!taskId) throw httpError(400, 'taskId is required')
  // The list is task-scoped: an unknown task is a 404, not an empty page that
  // makes a stale tab look healthy.
  if (!store.getTask(taskId)) throw httpError(404, `unknown task ${taskId}`)
  const status = (url.searchParams.get('status') ?? '').trim()
  const decisionSource = (url.searchParams.get('decisionSource') ?? '').trim()
  const source = (url.searchParams.get('source') ?? '').trim()
  if (status && !APPROVAL_STATUSES.includes(status)) {
    throw httpError(400, `status must be one of ${APPROVAL_STATUSES.join(', ')}`)
  }
  if (decisionSource && !DECISION_SOURCES.includes(decisionSource)) {
    throw httpError(400, `decisionSource must be one of ${DECISION_SOURCES.join(', ')}`)
  }
  if (source && !DECISION_SOURCES.includes(source)) {
    throw httpError(400, `source must be one of ${DECISION_SOURCES.join(', ')}`)
  }
  if (source && decisionSource && source !== decisionSource) {
    throw httpError(400, 'source and decisionSource must agree when both are supplied')
  }
  const page = queryInt(url.searchParams.get('page'), 1, 1, Number.MAX_SAFE_INTEGER)
  const size = queryInt(
    url.searchParams.get('size'),
    APPROVALS_PAGE_DEFAULT_SIZE,
    1,
    APPROVALS_PAGE_MAX_SIZE,
  )
  const rows = listApprovals(store, taskId, { status, decisionSource: decisionSource || source })
  const start = (page - 1) * size
  const approvals = rows.slice(start, start + size).map((row) => approvalView(store, row))
  return { approvals, total: rows.length, page, size }
}

/**
 * Apply one approval decision body. Only `id`, `decision` and `note` are
 * accepted, so a typo in a field name is a 400 instead of a silent drop. The
 * module owns the pending-only rule; this layer only maps its typed codes onto
 * HTTP statuses (400 invalid input, 404 unknown row, 409 already decided or
 * stale against the finding's current business status).
 * @param {object} store - kernel store.
 * @param {object} body - `{id, decision, note?}`.
 * @returns {Promise<object>} `{ok, approval}`.
 */
async function applyApprovalDecision(store, body) {
  const unexpected = Object.keys(body).filter((key) => key !== 'id' && key !== 'decision' && key !== 'note')
  if (unexpected.length > 0) {
    throw httpError(400, `only id, decision and note may be supplied; unexpected: ${unexpected.join(', ')}`)
  }
  const id = typeof body.id === 'string' ? body.id.trim() : ''
  if (!id) throw httpError(400, 'id is required')
  if (body.note !== undefined && typeof body.note !== 'string') {
    throw httpError(400, 'note must be a string')
  }
  try {
    const approval = await decideApproval(store, id, body.decision, body.note ?? '')
    return { ok: true, approval: approvalView(store, approval) }
  } catch (error) {
    if (error?.code === 'invalid_decision' || error?.code === 'invalid_approval') {
      throw httpError(400, String(error.message))
    }
    if (error?.code === 'unknown_approval') throw httpError(404, String(error.message))
    if (error?.code === 'already_decided') throw httpError(409, String(error.message))
    if (error?.code === 'stale_approval') {
      // The route handler turns this code into `409 {error:'stale_approval'}`.
      const stale = httpError(409, String(error.message))
      stale.code = 'stale_approval'
      throw stale
    }
    throw error
  }
}

/**
 * Load one transcript and let `transcriptFrom` decide whether it is readable.
 *
 * `sessionQuery.listEvents` is the documented ledger read and is always tried
 * first, so a backend that only implements it still works. The shipped
 * implementation returns lightweight `{type, seq, time, surface}` records with
 * no tool/text payload, though; when that is all it gives us, the full-log read
 * (`sessionQuery.readSession`, also verified on this host) supplies the data
 * the tool folding needs. Each read is captured as a nullable result (`null` =
 * that read failed, an array = it succeeded, empty or not) and handed to the
 * pure {@link transcriptFrom}, so availability never depends on record counts:
 * a successful empty read is an empty transcript, not a missing log. Only when
 * every read fails does the transcript become unavailable.
 * @param {object} sessionQuery - host session query service.
 * @param {string} ref - child session id.
 * @returns {Promise<{events: object[], unavailable: boolean}>} transcript plus read state.
 */
async function loadTranscript(sessionQuery, ref) {
  let listed = null
  if (typeof sessionQuery?.listEvents === 'function') {
    try {
      const events = await sessionQuery.listEvents(ref)
      if (Array.isArray(events)) listed = events
    } catch {
      // `listed` stays null: this read failed, the snapshot may still answer.
    }
  }
  let snapshot = null
  if (typeof sessionQuery?.readSession === 'function') {
    try {
      const read = await sessionQuery.readSession(ref)
      const events = Array.isArray(read) ? read : read?.events
      if (Array.isArray(events)) snapshot = events
    } catch {
      // `snapshot` stays null: this read failed too.
    }
  }
  return transcriptFrom({ listed, snapshot })
}

/** Ledger roles that name a real host session the transcript route can read. */
// `verifier` is the retest child session (Task 4): it is a real host log like a
// worker, so it is readable, but a retest is not an intent and is never
// steerable (see STEERABLE_SESSION_ROLES).
const READABLE_SESSION_ROLES = Object.freeze(new Set(['main', 'planner', 'worker', 'verifier']))

/** Ledger roles the steer/kill routes may address; the main session is not. */
const STEERABLE_SESSION_ROLES = Object.freeze(new Set(['planner', 'worker']))

/**
 * Resolve one ledger ref inside one task's ledger.
 *
 * This is the per-task isolation point (review finding I-3): a ref is only
 * addressable through the task that recorded it, never through another task's
 * id. A row without a recorded child id (`refKnown: false`) names no host
 * session and can never match.
 *
 * The row may be any ledger role, including the retest `verifier` child a
 * finding's retest recorded; what a caller may *do* with it is decided by the
 * role gates in the routes, not here.
 * @param {object} state - plugin state.
 * @param {object} store - kernel store.
 * @param {string} taskId - owning task id from the query/body.
 * @param {string} ref - host child session id.
 * @returns {{task: object, session: object}} located task and ledger row.
 */
function sessionInTask(state, store, taskId, ref) {
  const task = requireTask(store, taskId)
  const ledger = listSessions(store, task, { running: state.engine.running(task.id) })
  const session = ledger.sessions.find((row) => row.refKnown && row.ref === ref)
  if (!session) throw httpError(404, `unknown session ${ref} for task ${task.id}`)
  return { task, session }
}

/**
 * Resolve one steer/kill target and enforce the shared preconditions: the ref
 * belongs to the named task's ledger, it is a planner/worker row (the task
 * session itself and a retest verifier are refused explicitly), and its child
 * session is still `running` or `paused` (spec §2.6).
 * @param {object} state - plugin state.
 * @param {object} store - kernel store.
 * @param {string} taskId - owning task id.
 * @param {string} ref - host child session id.
 * @returns {{task: object, session: object, agent: object|null}} located target.
 */
function steerableSession(state, store, taskId, ref) {
  const found = sessionInTask(state, store, taskId, ref)
  if (found.session.role === 'main') {
    throw httpError(400, 'the task session cannot be steered or interrupted through itself')
  }
  if (found.session.role === 'verifier') {
    throw httpError(400, 'a retest verifier session cannot be steered or interrupted')
  }
  if (!STEERABLE_SESSION_ROLES.has(found.session.role)) {
    throw httpError(404, `unknown session ${ref} for task ${found.task.id}`)
  }
  if (found.session.status !== 'running' && found.session.status !== 'paused') {
    throw httpError(409, `session ${ref} is ${found.session.status}, not running or paused`)
  }
  return { task: found.task, session: found.session, agent: taskAgent(state.ctx, found.task) }
}

/**
 * Resolve the required `taskId` of a ref-addressed write from the JSON body,
 * falling back to the request query so both contract spellings work.
 * @param {object} body - parsed JSON body.
 * @param {URL} url - request URL.
 * @returns {string} non-empty task id.
 */
function requireTaskId(body, url) {
  if (body.taskId !== undefined && typeof body.taskId !== 'string') {
    throw httpError(400, 'taskId must be a string')
  }
  const fromBody = typeof body.taskId === 'string' ? body.taskId.trim() : ''
  const fromQuery = (url?.searchParams?.get('taskId') ?? '').trim()
  const taskId = fromBody || fromQuery
  if (!taskId) throw httpError(400, 'taskId is required')
  return taskId
}

/**
 * Apply one steer body. Delivery is model-authored text to another member of
 * the task's subagent tree, so the sender is always the task session agent.
 * @param {object} state - plugin state.
 * @param {object} body - `{taskId, ref, message}`.
 * @param {URL} url - request URL (query fallback for `taskId`).
 * @returns {Promise<object>} `{ok, ref, messageId}`.
 */
async function sendSessionMessage(state, body, url) {
  const unexpected = Object.keys(body).filter((key) => !['taskId', 'ref', 'message'].includes(key))
  if (unexpected.length > 0) {
    throw httpError(400, `only taskId, ref and message may be supplied; unexpected: ${unexpected.join(', ')}`)
  }
  const taskId = requireTaskId(body, url)
  const ref = typeof body.ref === 'string' ? body.ref.trim() : ''
  if (!ref) throw httpError(400, 'ref is required')
  const text = typeof body.message === 'string' ? body.message : ''
  if (text.trim() === '') throw httpError(400, 'message is required')

  const store = await state.storePromise
  const target = steerableSession(state, store, taskId, ref)
  if (!target.agent) throw httpError(409, 'task session is not live')
  const subagents = state.ctx?.subagents
  if (typeof subagents?.sendMessage !== 'function') {
    throw httpError(503, 'subagents service is unavailable')
  }
  // The host requires a real cancellation signal on the send options. This
  // route owns no cancellation, so it passes an unowned, never-aborted signal.
  const options = { signal: new AbortController().signal }
  let messageId
  try {
    messageId = await subagents.sendMessage(target.agent, ref, [{ type: 'text', text }], options)
  } catch (error) {
    // The host rejects a target outside the sender's tree as UNAUTHORIZED;
    // that is a state conflict for this route, not a server failure.
    if (error?.code === 'UNAUTHORIZED') throw httpError(409, String(error?.message ?? error))
    throw error
  }
  return { ok: true, ref, messageId: messageId ?? null }
}

/**
 * Apply one kill body. The host admits a `SubagentInterruptAuthority`; the
 * trusted user operation is `{kind: 'user'}`, and `reason` rides along for
 * audit/diagnostics.
 * @param {object} state - plugin state.
 * @param {object} body - `{taskId, ref, reason?}`.
 * @param {URL} url - request URL (query fallback for `taskId`).
 * @returns {Promise<object>} `{ok, ref, reason}`.
 */
async function interruptSession(state, body, url) {
  const unexpected = Object.keys(body).filter((key) => !['taskId', 'ref', 'reason'].includes(key))
  if (unexpected.length > 0) {
    throw httpError(400, `only taskId, ref and reason may be supplied; unexpected: ${unexpected.join(', ')}`)
  }
  const taskId = requireTaskId(body, url)
  const ref = typeof body.ref === 'string' ? body.ref.trim() : ''
  if (!ref) throw httpError(400, 'ref is required')
  if (body.reason !== undefined && typeof body.reason !== 'string') {
    throw httpError(400, 'reason must be a string')
  }
  const reason = typeof body.reason === 'string' && body.reason.trim() !== ''
    ? body.reason.trim()
    : 'user'
  const store = await state.storePromise
  steerableSession(state, store, taskId, ref)
  const subagents = state.ctx?.subagents
  if (typeof subagents?.interrupt !== 'function') {
    throw httpError(503, 'subagents service is unavailable')
  }
  subagents.interrupt(ref, { kind: 'user', reason })
  return { ok: true, ref, reason }
}

/**
 * Apply one retest POST body: create (or reuse) the active record, then dispatch
 * the independent verifier session. Dispatch returns as soon as the row is
 * `running`, so a 202 answers while the verifier is still reviewing; responses
 * carry `notesApplied` because a reused active row keeps its original notes. A
 * dispatch failure is recorded on the row rather than leaving a silent
 * `pending` forever.
 * @param {object} state - plugin state.
 * @param {object} body - `{findingId, notes?}`.
 * @returns {Promise<object>} `{ok, created, notesApplied, started, retest}`.
 */
async function startRetestFromApi(state, body) {
  const unexpected = Object.keys(body).filter((key) => key !== 'findingId' && key !== 'notes')
  if (unexpected.length > 0) {
    throw httpError(400, `only findingId and notes may be supplied; unexpected: ${unexpected.join(', ')}`)
  }
  const findingId = typeof body.findingId === 'string' ? body.findingId.trim() : ''
  if (!findingId) throw httpError(400, 'findingId is required')
  if (body.notes !== undefined && typeof body.notes !== 'string') {
    throw httpError(400, 'notes must be a string')
  }
  const store = await state.storePromise
  const finding = getFinding(store, findingId)
  if (!finding) throw httpError(404, `unknown finding ${findingId}`)
  const task = finding.taskId ? store.getTask(finding.taskId) : null
  if (!task) throw httpError(404, `unknown task for finding ${findingId}`)

  let outcome
  try {
    outcome = await createRetestRecord(store, { findingId, notes: body.notes ?? '' })
  } catch (error) {
    if (error?.code === 'unknown_finding') throw httpError(404, String(error.message))
    if (error?.code) throw httpError(400, String(error.message))
    throw error
  }

  let retest = outcome.retest
  let started = false
  if (outcome.created) {
    try {
      const dispatch = await state.engine.startRetest(task.id, retest.id)
      started = dispatch?.started === true
      retest = dispatch?.retest ?? store.getRetestRow(retest.id) ?? retest
    } catch (error) {
      // The record already exists; failing it is honest and keeps the unique
      // active slot free for a retry.
      retest = await finishRetest(store, retest.id, 'failed', `start failed: ${error?.message ?? error}`)
        .catch(() => store.getRetestRow(retest.id) ?? retest)
    }
  }
  return {
    ok: true,
    created: outcome.created,
    // A reused active row keeps its own notes; the notes in this POST are not
    // applied. The flag makes that drop explicit instead of silent.
    notesApplied: outcome.created,
    started,
    retest: retestView(retest),
  }
}

/**
 * Look up the live agent of a task session, when the host still holds one.
 * @param {object} ctx - plugin context.
 * @param {object} task - task record.
 * @returns {object|null} agent handle.
 */
function taskAgent(ctx, task) {
  if (!task?.sessionId) return null
  try {
    return ctx?.agents?.get?.(task.sessionId) ?? null
  } catch {
    return null
  }
}

/**
 * Push one notification into the task session without reviving it.
 * @param {object} ctx - plugin context.
 * @param {object} task - task record.
 * @param {string} text - message text.
 * @param {string} form - source form.
 * @returns {boolean} whether the notification was delivered.
 */
function notifyTask(ctx, task, text, form) {
  const agent = taskAgent(ctx, task)
  if (!agent) return false
  try {
    agent.inject(userMessage(text, { kind: 'explore', form }))
    return true
  } catch {
    return false
  }
}

/**
 * Add, edit or delete one goal. Add/edit also resurrect a terminal task and
 * wake the engine; delete only notifies the task session.
 * @param {object} state - plugin state.
 * @param {object} store - kernel store.
 * @param {object} body - `{taskId, action, goalId?, text?}`.
 * @returns {Promise<object>} JSON result.
 */
/** Trim a JSON array/string into non-empty strings. */
function stringList(value) {
  const list = Array.isArray(value) ? value : (typeof value === 'string' ? [value] : [])
  return list.map((item) => String(item ?? '').trim()).filter(Boolean)
}

/**
 * Create and start one exploration task from the interactive new-task form.
 * The HTTP layer has no Agent, so the task session's live Agent is resolved by
 * id; when it is not live the task is parked as `queued` instead of pretending
 * a planner is running.
 * @param {object} state - plugin state.
 * @param {object} store - kernel store.
 * @param {object} body - `{sessionId,target,description,profile,goals,hints,rounds,intents,workers,wallclockMs,cwd}`.
 * @returns {Promise<object>} `{ok,taskId,started,goals}`.
 */
async function createTaskFromApi(state, store, body = {}) {
  const sessionId = String(body.sessionId ?? '').trim()
  const target = String(body.target ?? '').trim()
  if (sessionId === '') throw httpError(400, 'sessionId is required')
  if (target === '') throw httpError(400, 'target is required')
  if (store.taskForSession(sessionId)) throw httpError(409, 'this session already has an exploration task')
  const profileId = String(body.profile ?? 'code-audit').trim() || 'code-audit'
  const profile = PROFILES[profileId]
  if (!profile) throw httpError(404, `unknown profile ${profileId}`)
  const goals = stringList(body.goals)
  if (goals.length === 0) goals.push(`探索并审计：${target}`)
  const hints = stringList(body.hints)
  const agent = state.ctx?.agents?.get?.(sessionId) ?? null
  let cwd = typeof body.cwd === 'string' && body.cwd.trim() !== '' ? body.cwd.trim() : null
  if (cwd === null) {
    cwd = agent?.session?.cwd ?? null
    try {
      cwd = state.ctx?.workingDirectory?.get?.(agent?.session) ?? cwd
    } catch {
      // Fall back to the agent session's own cwd.
    }
  }
  const budget = {
    maxRounds: clampInt(body.rounds, clampInt(state.settings?.maxRounds, 20, 1, 1000), 1, 1000),
    maxIntents: clampInt(body.intents, clampInt(state.settings?.maxIntents, 50, 1, 10000), 1, 10000),
    maxWallclockMs: clampInt(body.wallclockMs, clampInt(state.settings?.maxWallclockMs, 7200000, 1000, 86400000), 1000, 86400000),
    workers: clampInt(body.workers, clampInt(state.settings?.workers, 1, 1, 16), 1, 16),
  }
  const created = await createTask(store, {
    sessionId,
    cwd,
    target,
    description: typeof body.description === 'string' ? body.description : undefined,
    profileId,
    profile,
    goals,
    hints,
    budget,
    source: 'user',
  })
  let started = false
  if (agent) {
    started = await state.engine.start(created.task.id, agent)
  }
  if (!started) {
    await store.mutateTask(created.task.id, (current) => (
      current.paused || isTerminal(current) ? null : { queued: true, state: 'queued' }
    )).catch(() => {})
  }
  return {
    ok: true,
    taskId: created.task.id,
    started,
    goals: created.goals.length,
    budget,
  }
}

/**
 * Pause/resume/stop one task over HTTP. The command functions own the state
 * machine; this adapter only resolves the session's live Agent.
 * @param {object} state - plugin state.
 * @param {object} store - kernel store.
 * @param {object} body - `{sessionId,action}`.
 * @returns {Promise<object>} `{ok,text}`.
 */
async function controlTaskFromApi(state, store, body = {}) {
  const sessionId = String(body.sessionId ?? '').trim()
  const action = String(body.action ?? '').trim()
  if (sessionId === '') throw httpError(400, 'sessionId is required')
  const task = store.taskForSession(sessionId)
  if (!task) throw httpError(404, 'no exploration task for this session')
  const handlers = { pause: pauseTask, resume: resumeTask, stop: stopTask }
  const handler = handlers[action]
  if (!handler) throw httpError(400, `action must be one of ${Object.keys(handlers).join(', ')}`)
  const agent = state.ctx?.agents?.get?.(sessionId) ?? null
  if (action === 'resume' && !agent) throw httpError(409, 'the task session is not live; open it first')
  const result = await handler({ store, task, engine: state.engine, agent })
  if (result?.kind === 'error') throw httpError(409, result.text)
  return { ok: true, text: result?.text ?? '' }
}

async function applyGoalAction(state, store, body) {
  assertOnlyFields(body, ['taskId', 'action', 'goalId', 'text'], 'the goals route')
  const task = requireTask(store, body.taskId)
  const action = requireAction(body.action, ['add', 'edit', 'delete'])
  const text = typeof body.text === 'string' ? body.text.trim() : ''

  let goal = null
  if (action !== 'add') {
    const goalId = typeof body.goalId === 'string' ? body.goalId : ''
    if (!goalId) throw httpError(400, 'goalId is required')
    goal = store.getNode(goalId)
    if (!goal || goal.kind !== 'goal' || goal.taskId !== task.id) {
      throw httpError(404, `unknown goal ${goalId}`)
    }
    // Abandoned is the only goal state that may not be edited or deleted again;
    // a repeated delete is a conflict, not a success.
    if (goal.state === 'abandoned') {
      throw httpError(409, `goal ${goalId} is abandoned`)
    }
  }

  if (action === 'delete') {
    const removed = {
      ...goal,
      state: 'abandoned',
      payload: { ...goal.payload, deletedAt: nowIso() },
      updatedAt: nowIso(),
    }
    await store.putNode(removed)
    notifyTask(
      state.ctx,
      task,
      `（探索引擎）用户删除了目标：${goal.payload?.text ?? goal.id}（id ${goal.id}）。`,
      'goal-deleted',
    )
    return { ok: true, action, goal: { id: goal.id, text: goal.payload?.text ?? '' }, revived: false, started: false }
  }

  if (!text) throw httpError(400, 'text is required')
  if (action === 'add') {
    goal = await addGoalNode(store, task, text, 'user')
  } else {
    goal = {
      ...goal,
      payload: { ...goal.payload, text, editedAt: nowIso() },
      updatedAt: nowIso(),
    }
    await store.putNode(goal)
  }

  const revived = isTerminal(task)
  const current = await reviveTask(store, task)
  const agent = taskAgent(state.ctx, current)
  const started = agent ? await state.engine.start(current.id, agent) : false
  // Only a task with no live run waits in the queue. A run that is already
  // executing (start rejected it as a duplicate) must keep the `running`
  // mirror engine.start wrote, otherwise a goal added mid-run would rewrite
  // the task as `queued` and lie about its state. The merge is targeted so a
  // concurrent settle is not rolled back.
  if (!started && !state.engine.running(current.id)) {
    await store.mutateTask(current.id, (latest) => (
      isTerminal(latest) || latest.paused ? null : { queued: true, state: 'queued' }
    ))
  }
  notifyTask(
    state.ctx,
    current,
    `（探索引擎）用户${action === 'add' ? '追加' : '编辑'}了目标：${text}（id ${goal.id}）。`,
    `goal-${action}`,
  )
  return { ok: true, action, goal: { id: goal.id, text }, revived, started }
}

/**
 * Add or delete one allow/deny constraint.
 * @param {object} state - plugin state.
 * @param {object} store - kernel store.
 * @param {object} body - `{taskId, action, kind, text}`.
 * @returns {Promise<object>} JSON result.
 */
async function applyConstraintAction(state, store, body) {
  assertOnlyFields(body, ['taskId', 'action', 'kind', 'text'], 'the constraints route')
  const task = requireTask(store, body.taskId)
  const action = requireAction(body.action, ['add', 'delete'])
  const kind = body.kind
  if (kind !== 'allow' && kind !== 'deny') {
    throw httpError(400, "kind must be 'allow' or 'deny'")
  }
  const text = typeof body.text === 'string' ? body.text.trim() : ''
  if (!text) throw httpError(400, 'text is required')

  // Targeted merge on the task queue: the list is rebuilt from the latest row,
  // so a concurrent scope/round/status write is never rolled back to the stale
  // snapshot this request read.
  const updated = await store.mutateTask(task.id, (current) => {
    const constraints = Array.isArray(current.constraints) ? current.constraints.slice() : []
    const index = constraints.findIndex((item) => item?.kind === kind && item?.text === text)
    if (action === 'add') {
      if (index === -1) constraints.push({ kind, text })
    } else {
      if (index === -1) throw httpError(404, 'constraint not found')
      constraints.splice(index, 1)
    }
    return { constraints }
  })
  if (!updated) throw httpError(404, `unknown task ${task.id}`)
  notifyTask(
    state.ctx,
    updated,
    `（探索引擎）用户${action === 'add' ? '新增' : '删除'}了约束（${kind}）：${text}。`,
    `constraint-${action}`,
  )
  return { ok: true, action, constraints: updated.constraints }
}

/**
 * Add or delete one scope entry. Adding ensures the matching entity exists;
 * deleting only unmaps the scope and keeps the entity.
 * @param {object} state - plugin state.
 * @param {object} store - kernel store.
 * @param {object} body - `{taskId, action, kind, key}`.
 * @returns {Promise<object>} JSON result.
 */
async function applyScopeAction(state, store, body) {
  assertOnlyFields(body, ['taskId', 'action', 'kind', 'key'], 'the scope route')
  const task = requireTask(store, body.taskId)
  const action = requireAction(body.action, ['add', 'delete'])
  const kind = typeof body.kind === 'string' ? body.kind.trim() : ''
  const rawKey = typeof body.key === 'string' ? body.key.trim() : ''
  if (!kind) throw httpError(400, 'kind is required')
  if (!rawKey) throw httpError(400, 'key is required')

  const profile = PROFILES[task.profile]
  // The scope vocabulary is the profile's entity kinds: a typo is a 400 here,
  // exactly like the assets route, instead of an entity nobody can ever cover.
  assertAssetKind(profile ?? null, kind)
  const normalize = typeof profile?.normalizeKey === 'function'
    ? (entityKind, value) => profile.normalizeKey(entityKind, value)
    : (_entityKind, value) => String(value)
  const key = normalize(kind, rawKey)

  let entityId = null
  if (action === 'add') {
    let entity = store.findEntity(task.id, kind, key)
    if (!entity) {
      entity = buildEntity({ taskId: task.id, kind, key })
      await store.putEntity(entity)
    }
    entityId = entity.id
  } else {
    entityId = store.findEntity(task.id, kind, key)?.id ?? null
  }

  // Targeted merge on the task queue: the entry list is rebuilt from the
  // latest row, so a terminal status or a fresh round count written while this
  // request was creating its entity is preserved instead of rolled back.
  const updated = await store.mutateTask(task.id, (current) => {
    const scope = Array.isArray(current.scope) ? current.scope.slice() : []
    const index = scope.findIndex((item) => item?.kind === kind && item?.key === key)
    if (action === 'add') {
      if (index === -1) scope.push({ kind, key })
    } else {
      if (index === -1) throw httpError(404, 'scope entry not found')
      scope.splice(index, 1)
    }
    return { scope }
  })
  if (!updated) throw httpError(404, `unknown task ${task.id}`)
  notifyTask(
    state.ctx,
    updated,
    `（探索引擎）用户${action === 'add' ? '登记' : '移出'}了测试范围：${kind}:${key}。`,
    `scope-${action}`,
  )
  return { ok: true, action, scope: updated.scope, entityId }
}
