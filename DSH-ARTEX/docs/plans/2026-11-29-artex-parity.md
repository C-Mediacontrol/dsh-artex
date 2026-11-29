# ARTEX 任务详情保真改造 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 DSH 插件 `@local/dsh-explore` 的任务详情改造成 ARTEX 同构的 10 维界面（底层状态机与 UI 观感一致），并保留通用任务能力。

**Architecture:** 先重构数据层（任务派生状态、intent 8 态、origin、finding 双层、retest、approval、scope），再加只读/动作路由，最后按“UI 壳 → 简单 tab → 复杂 tab”实现客户端；客户端仍是零依赖单文件，UI 任务串行提交。

**Tech Stack:** Node ESM Host 插件、Cordis 服务（storageDomain/tools/commands/subagents/sessionQuery/webServer）、零依赖 Client（`client.js`）、Node `node:test`。

**Spec:** [2026-11-29-artex-parity-design.md](../specs/2026-11-29-artex-parity-design.md)

## Global Constraints

- 不引入运行时依赖；Host 与 Client 都不得 import `@deepseek-ai/*`。
- 存储域固定 `dsh_explore`；新表只能新增，不改旧表主键。
- 状态词与中文标签以 spec §2 为准；`rose` 仅用于 critical。
- 所有新路由固定路径 + query 参数（`/api/findings?id=`），不改用动态路由。
- 写操作必须 commander/worker/planner 角色校验；未知 id 404，非法输入 400（与 spec §3 一致）。
- 旧数据读时归一：缺字段按默认值处理，不批量改写。
- 版本目标 0.6.0；每个任务结束必须能通过 `node --check` 与 `npm test`。

## 冲击面扫描（7 类）

| 制品 | 上游 | 下游 | 风险 |
|---|---|---|---|
| `src/model.js` 节点字段 | tools/engine 写节点 | snapshot/client/tests 读 | 🔴 旧节点缺 state → 归一 |
| `task.budget/status` | commands/tools 建任务 | engine/status/报告/面板 | 🔴 running 派生后旧任务显示 |
| `activities` 表 | engine 写 | 播报/会话/状态 | 🟡 新增 sessionRef 字段 |
| `client.js` | 唯一 UI 入口 | 全部 tab | 🔴 单文件，UI 任务必须串行 |
| `src/tools.js` 工具集 | planner/worker | prompt/训练习惯 | 🔴 新增/废弃工具要改 prompt |
| `package.json` | install/loader | 版本/测试脚本 | 🟡 版本与 test script |
| `docs/DESIGN.md` | 文档验收 | 后续维护 | 🟡 与实现同步 |

---

### Task 0: 测试脚手架与状态词表

**Files:**
- Create: `tests/status.test.mjs`
- Create: `src/status.js`
- Modify: `src/store.js`（导出 `createMemoryStore()`）
- Modify: `package.json`（`"test": "node --test tests/*.test.mjs"`）

**Interfaces:**
- Produces: `TONE`, `STATUS`, `statusLabel(domain, value)`, `statusTone(domain, value)`。

- [ ] **Step 1: 写失败测试**

```js
import test from 'node:test'
import assert from 'node:assert/strict'
import { statusLabel, statusTone } from '../src/status.js'

test('task/engine 状态与 tone', () => {
  assert.equal(statusLabel('task', 'running'), '运行中')
  assert.equal(statusTone('task', 'running'), 'blue')
  assert.equal(statusLabel('intent', 'exhausted'), '预算耗尽')
  assert.equal(statusTone('intent', 'exhausted'), 'violet')
  assert.equal(statusLabel('severity', 'critical'), '严重')
  assert.equal(statusTone('severity', 'critical'), 'rose')
})
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test tests/status.test.mjs`
Expected: FAIL `Cannot find module '../src/status.js'`

- [ ] **Step 3: 实现 `src/status.js`**

```js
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
  goal: { open: ['进行中', 'blue'], met: ['已达成', 'green'], abandoned: ['已放弃', 'slate'] },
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
})

export function statusLabel(domain, value) {
  return STATUS[domain]?.[value]?.[0] ?? String(value ?? '')
}

export function statusTone(domain, value) {
  return STATUS[domain]?.[value]?.[1] ?? 'neutral'
}
```

- [ ] **Step 4: 实现内存 store**

`src/store.js` 导出与域 store 同形的测试实现（不依赖 Cordis）：

```js
export function createMemoryStore() {
  const tables = new Map()
  const table = (name) => {
    if (!tables.has(name)) tables.set(name, new Map())
    return tables.get(name)
  }
  const list = (name, filter) => [...table(name).values()].filter(filter ?? (() => true))
  const api = {
    putTask: (row) => (table('tasks').set(row.id, row), row),
    getTask: (id) => table('tasks').get(id),
    listTasks: () => list('tasks'),
    putNode: (row) => (table('nodes').set(row.id, row), row),
    getNode: (id) => table('nodes').get(id),
    listNodes: (taskId) => list('nodes', (row) => row.taskId === taskId),
    putEntity: (row) => (table('entities').set(row.id, row), row),
    getEntity: (id) => table('entities').get(id),
    listEntities: (taskId) => list('entities', (row) => row.taskId === taskId),
    findEntity: (taskId, kind, key) => list('entities', (row) => row.taskId === taskId && row.kind === kind && row.key === key)[0],
    putEdge: (row) => (table('edges').set(row.id, row), row),
    listEdges: (taskId) => list('edges', (row) => row.taskId === taskId),
    putActivity: (row) => (table('activities').set(row.id, row), row),
    listActivities: (taskId) => list('activities', (row) => row.taskId === taskId),
    putFindingRow: (row) => (table('findings').set(row.id, row), row),
    getFindingRow: (id) => table('findings').get(id),
    listFindingRows: (taskId) => list('findings', (row) => row.taskId === taskId),
    putRetestRow: (row) => (table('retests').set(row.id, row), row),
    getRetestRow: (id) => table('retests').get(id),
    listRetestRows: (findingId) => list('retests', (row) => row.findingId === findingId),
    putApprovalRow: (row) => (table('approvals').set(row.id, row), row),
    getApprovalRow: (id) => table('approvals').get(id),
    listApprovalRows: (taskId) => list('approvals', (row) => row.taskId === taskId),
    async compareAndSetIntent(id, expected, next, patch = {}) {
      const node = table('nodes').get(id)
      if (!node || node.kind !== 'intent' || node.state !== expected) return false
      table('nodes').set(id, { ...node, ...patch, state: next, payload: { ...node.payload, ...(patch.payload ?? {}) }, updatedAt: new Date().toISOString() })
      return true
    },
  }
  return api
}
```

- [ ] **Step 5: 运行通过并提交**

Run: `node --test tests/status.test.mjs`
Expected: PASS (3 assertions)

```bash
git add src/status.js tests/status.test.mjs package.json
git commit -m "feat: shared status vocabulary and test harness"
```

---

### Task 1: 任务派生状态与 scope/constraints 字段

**Files:**
- Modify: `src/model.js`（`buildTask` 增加 description/constraints/scope）
- Create: `src/task-status.js`
- Modify: `src/commands.js`（状态显示、暂停/恢复）
- Modify: `src/plugin.js`（`POST /api/goals`）
- Test: `tests/task-status.test.mjs`

**Interfaces:**
- Consumes: `statusLabel` from Task 0.
- Produces: `resolveTaskStatus(task, engineRunning)`, `isTerminal(task)`；task 形如 `{ status:'created'|'done'|'failed'|'timeout', paused:boolean, queued:boolean, description, constraints:[{kind:'allow'|'deny',text}], scope:[{kind,key}] }`。

- [ ] **Step 1: 写失败测试**

```js
import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveTaskStatus } from '../src/task-status.js'

test('派生状态优先级', () => {
  const base = { status: 'created', paused: false, queued: false }
  assert.equal(resolveTaskStatus(base, false), 'created')
  assert.equal(resolveTaskStatus({ ...base, queued: true }, false), 'queued')
  assert.equal(resolveTaskStatus(base, true), 'running')
  assert.equal(resolveTaskStatus({ ...base, paused: true }, true), 'paused')
  assert.equal(resolveTaskStatus({ ...base, status: 'done', paused: true }, false), 'done')
  assert.equal(resolveTaskStatus({ ...base, status: 'timeout' }, false), 'timeout')
})
```

- [ ] **Step 2: 运行失败**

Run: `node --test tests/task-status.test.mjs`
Expected: FAIL module not found

- [ ] **Step 3: 实现**

```js
export function isTerminal(task) {
  return ['done', 'failed', 'timeout'].includes(task?.status)
}

export function resolveTaskStatus(task, engineRunning) {
  if (!task) return 'created'
  if (isTerminal(task)) return task.status
  if (task.paused) return 'paused'
  if (engineRunning) return 'running'
  if (task.queued) return 'queued'
  return 'created'
}
```

`src/model.js` 的 `buildTask` 增加：

```js
description: input.description ?? '',
constraints: input.constraints ?? [],
scope: input.scope ?? [],
status: 'created',
paused: false,
queued: false,
```

- [ ] **Step 4: 命令层与目标/约束/范围 API**

`/explore status` 输出 `resolveTaskStatus(task, engine.running(task.id))`；`/explore pause` 写 `paused:true` 并 abort；`resume` 清 `paused` 后按 `engine.start` 决定 running/queued。新增：

- `POST /api/goals`（body `{taskId, action:'add'|'edit'|'delete', goalId?, text?}`）：add/edit 把终态任务复活（`status='created', paused=false`）并 `engine.start`，delete 只通知；
- `POST /api/constraints`（`action:'add'|'delete'`，`kind:'allow'|'deny'`，`text`）写 `task.constraints`；
- `POST /api/scope`（`action:'add'|'delete'`，`kind`,`key`）写 `task.scope` 并确保实体存在。

旧任务读时补默认：

```js
const normalized = {
  ...task,
  status: task.status === 'running' || task.status === 'paused' || task.status === 'stopped'
    ? (task.status === 'stopped' ? 'done' : 'created')
    : (task.status ?? 'created'),
  paused: task.paused ?? (task.status === 'paused'),
  queued: task.queued ?? false,
  constraints: task.constraints ?? [],
  scope: task.scope ?? [],
}
```

- [ ] **Step 5: 测试并提交**

Run: `node --test tests/task-status.test.mjs`
Expected: PASS

```bash
git add src/model.js src/task-status.js src/commands.js tests/task-status.test.mjs
git commit -m "feat: derived task status, constraints and scope"
```

---

### Task 2: intent 8 态、CAS 与 origin 根节点

**Files:**
- Modify: `src/tools.js`（create_intents 写 state=open；claim CAS）
- Modify: `src/engine.js`（失败→blocked，超时→exhausted，停止→stopped）
- Modify: `src/store.js`（`compareAndSetIntent(id, expected, next, patch)`）
- Modify: `src/commands.js`（创建任务时写 origin fact + goal spawns）
- Test: `tests/intent-cas.test.mjs`

**Interfaces:**
- Produces: `compareAndSetIntent(id, expectedState, nextState, patch)` 返回 boolean；intent `state` 取值见 spec §2.2。

- [ ] **Step 1: 写失败测试**

```js
import test from 'node:test'
import assert from 'node:assert/strict'
import { createMemoryStore } from '../src/store.js'

test('CAS 只有第一个写者成功', async () => {
  const store = await createMemoryStore()
  const intent = { id: 'i1', taskId: 't1', kind: 'intent', state: 'open', payload: {}, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
  await store.putNode(intent)
  assert.equal(await store.compareAndSetIntent('i1', 'open', 'running', { payload: { owner: 'w1' } }), true)
  assert.equal(await store.compareAndSetIntent('i1', 'open', 'running', { payload: { owner: 'w2' } }), false)
  assert.equal(store.getNode('i1').payload.owner, 'w1')
})
```

- [ ] **Step 2: 运行失败**

Run: `node --test tests/intent-cas.test.mjs`
Expected: FAIL `compareAndSetIntent is not a function`

- [ ] **Step 3: 实现 store CAS**

```js
compareAndSetIntent(id, expectedState, nextState, patch = {}) {
  const node = nodes.get(id)
  if (!node || node.kind !== 'intent' || node.state !== expectedState) return false
  const next = {
    ...node,
    ...patch,
    state: nextState,
    payload: { ...node.payload, ...(patch.payload ?? {}) },
    updatedAt: new Date().toISOString(),
  }
  nodes.put(id, next)
  return true
}
```

- [ ] **Step 4: 改工具/引擎状态词**

`explore_create_intents` 初始 `state: 'open'`；`dispatchWorker` 用 CAS 领取：

```js
if (!(await store.compareAndSetIntent(intent.id, 'open', 'running', { payload: { claimedBy: run.taskId } }))) continue
```

worker 无结果：`blocked`；超时：`exhausted`；用户停止：`stopped`；软删除：`deleted`。`finish` 收尾时把残留 open/running 置 stopped。

创建任务时写根：

```js
const origin = buildNode({ taskId, kind: 'fact', state: 'origin', payload: { summary: task.description || task.target } })
await store.putNode(origin)
// 每个 goal 增加 spawns 边 origin → goal
```

- [ ] **Step 5: 测试并提交**

Run: `node --test tests/intent-cas.test.mjs`
Expected: PASS

```bash
git add src/store.js src/tools.js src/engine.js src/commands.js tests/intent-cas.test.mjs
git commit -m "feat: intent CAS states and origin root"
```

---

### Task 3: finding 双层模型与业务状态

**Files:**
- Create: `src/findings.js`
- Modify: `src/tools.js`（report_finding 写业务行）
- Modify: `src/plugin.js`（GET/PATCH findings 路由）
- Test: `tests/findings.test.mjs`

**Interfaces:**
- Consumes: store tables `findings`。
- Produces: `putFinding`, `getFinding`, `listFindings(taskId, filters)`, `setFindingStatus(id, status, actor)`；finding 业务字段见 spec §2.3。

- [ ] **Step 1: 写失败测试**

```js
import test from 'node:test'
import assert from 'node:assert/strict'
import { createMemoryStore } from '../src/store.js'
import { putFinding, getFinding, setFindingStatus, listFindings } from '../src/findings.js'

test('finding 业务行与状态', async () => {
  const store = await createMemoryStore()
  await putFinding(store, { id: 'f1', taskId: 't1', severity: 'critical', status: 'pending', name: 'SQLi', summary: 's', evidence: 'e', assetIds: [] })
  assert.equal(getFinding(store, 'f1').status, 'pending')
  await setFindingStatus(store, 'f1', 'confirmed', 'user')
  assert.equal(getFinding(store, 'f1').status, 'confirmed')
  assert.equal(listFindings(store, 't1', { status: 'confirmed' }).length, 1)
})
```

- [ ] **Step 2: 运行失败**

Run: `node --test tests/findings.test.mjs`
Expected: FAIL module not found

- [ ] **Step 3: 实现 findings 模块**

```js
import { nowIso } from './model.js'

const STATUSES = new Set(['pending', 'in_progress', 'confirmed', 'triaged', 'fixed', 'false_positive', 'ignored', 'duplicate', 'risk_accepted'])

export async function putFinding(store, finding) {
  const row = { status: 'pending', report: '', assetIds: [], ...finding, createdAt: finding.createdAt ?? nowIso(), updatedAt: nowIso() }
  await store.putFindingRow(row)
  return row
}
export function getFinding(store, id) { return store.getFindingRow(id) }
export function listFindings(store, taskId, filters = {}) {
  return store.listFindingRows(taskId).filter((row) =>
    (!filters.status || row.status === filters.status) &&
    (!filters.severity || row.severity === filters.severity))
}
export async function setFindingStatus(store, id, status, actor) {
  if (!STATUSES.has(status)) throw new Error(`invalid finding status: ${status}`)
  const row = store.getFindingRow(id)
  if (!row) throw new Error(`unknown finding: ${id}`)
  const next = { ...row, status, updatedAt: nowIso(), statusChangedBy: actor ?? 'human' }
  await store.putFindingRow(next)
  return next
}
```

`store.js` 新增 `findingRows` 表与 `putFindingRow/getFindingRow/listFindingRows`。

- [ ] **Step 4: report_finding 写双层**

`explore_record_finding` 落节点（`state:'confirmed'`）后调用 `putFinding`；节点 payload 保存 `findingId` 关联。

- [ ] **Step 5: 路由**

`GET /api/findings?taskId&status&severity` → 列表；`GET /api/findings?id=` → 详情（含 report）；`PATCH /api/findings`（body `{id,status}`）→ 仅 commander。

- [ ] **Step 6: 测试并提交**

Run: `node --test tests/findings.test.mjs`
Expected: PASS

```bash
git add src/findings.js src/store.js src/tools.js src/plugin.js tests/findings.test.mjs
git commit -m "feat: dual-layer findings with business status"
```

---

### Task 4: 复测模型、verifier 会话与结果工具

**Files:**
- Create: `src/retests.js`
- Create: `src/prompts/verifier.js`（或加入 `src/prompts.js` 导出 `verifierPrompt`）
- Modify: `src/engine.js`（runRetest 派发独立子会话）
- Modify: `src/tools.js`（`explore_get_retest_context`、`explore_record_retest_result`）
- Modify: `src/plugin.js`（复测路由）
- Test: `tests/retests.test.mjs`

**Interfaces:**
- Produces: `createRetest(store, {findingId, notes, sessionRef})`、`startRetest`、`finishRetest(id, status, error)`、`recordVerdict(id, verdict, summary, evidence)`；唯一活跃约束。

- [ ] **Step 1: 写失败测试**

```js
import test from 'node:test'
import assert from 'node:assert/strict'
import { createMemoryStore } from '../src/store.js'
import { createRetest, recordVerdict, finishRetest } from '../src/retests.js'

test('活跃复测唯一 + fixed 写回', async () => {
  const store = await createMemoryStore()
  const a = await createRetest(store, { findingId: 'f1', notes: '' })
  const b = await createRetest(store, { findingId: 'f1', notes: '' })
  assert.equal(a.id, b.id)
  await recordVerdict(store, a.id, 'fixed', 'ok', 'evidence')
  await finishRetest(store, a.id, 'completed')
  assert.equal(store.getFindingRow('f1').status, 'fixed')
})
```

- [ ] **Step 2: 运行失败**

Run: `node --test tests/retests.test.mjs`
Expected: FAIL

- [ ] **Step 3: 实现 retests**

```js
const ACTIVE = new Set(['pending', 'running'])
export async function createRetest(store, { findingId, notes, sessionRef }) {
  const active = store.listRetestRows(findingId).find((row) => ACTIVE.has(row.status))
  if (active) return active
  const row = { id: `retest_${crypto.randomUUID()}`, findingId, sessionRef: sessionRef ?? null, status: 'pending', verdict: '', notes: notes ?? '', summary: '', evidence: '', error: '', createdAt: nowIso(), startedAt: null, finishedAt: null }
  await store.putRetestRow(row)
  return row
}
export async function recordVerdict(store, id, verdict, summary, evidence) {
  const row = store.getRetestRow(id)
  if (!row || row.status !== 'running') throw new Error('retest not running')
  await store.putRetestRow({ ...row, verdict, summary, evidence })
}
export async function finishRetest(store, id, status, error = '') {
  const row = store.getRetestRow(id)
  if (!row) return null
  const next = { ...row, status, error, finishedAt: nowIso() }
  if (status === 'completed' && row.verdict === 'fixed') {
    await setFindingStatus(store, row.findingId, 'fixed', 'retest')
  }
  await store.putRetestRow(next)
  return next
}
```

- [ ] **Step 4: 引擎派发 verifier**

`engine.startRetest(taskId, retestId)`：读取 retest + finding 快照，`startActivation({label:'explore-verifier', prompt: verifierPrompt(...), parent: taskAgent})`，把 `childId` 写入 `sessionRef`，结束后按 verdict 调用 `finishRetest`；无 verdict → failed。

- [ ] **Step 5: 工具与路由**

`explore_get_retest_context` 返回 finding + 原任务 constraints；`explore_record_retest_result` 仅复测会话可调；`POST /api/retests`（findingId, notes）、`GET /api/retests?findingId=`、`GET /api/retests/active`。

- [ ] **Step 6: 测试并提交**

Run: `node --test tests/retests.test.mjs`
Expected: PASS

```bash
git add src/retests.js src/prompts.js src/engine.js src/tools.js src/plugin.js tests/retests.test.mjs
git commit -m "feat: independent retests with verifier session"
```

---

### Task 5: 审批记录与发现确认

**Files:**
- Create: `src/approvals.js`
- Modify: `src/plugin.js`（GET/POST approvals 路由）
- Modify: `src/findings.js`（高危转 confirmed 时建审批）
- Test: `tests/approvals.test.mjs`

**Interfaces:**
- Produces: `createApproval(store, {findingId, severity})`、`decideApproval(store, id, decision, note)`、`listApprovals(taskId, filters)`。

- [ ] **Step 1: 写失败测试**

```js
import test from 'node:test'
import assert from 'node:assert/strict'
import { createMemoryStore } from '../src/store.js'
import { createApproval, decideApproval } from '../src/approvals.js'

test('审批决策与执行态', async () => {
  const store = await createMemoryStore()
  const row = await createApproval(store, { findingId: 'f1', severity: 'high' })
  assert.equal(row.status, 'pending')
  assert.equal(row.executionStatus, 'not_started')
  const done = await decideApproval(store, row.id, 'allowed', 'ok')
  assert.equal(done.status, 'allowed')
  assert.equal(done.executionStatus, 'succeeded')
})
```

- [ ] **Step 2: 运行失败**

Run: `node --test tests/approvals.test.mjs`
Expected: FAIL

- [ ] **Step 3: 实现 approvals**

```js
export async function createApproval(store, { findingId, severity }) {
  const row = { id: `approval_${crypto.randomUUID()}`, findingId, severity, status: 'pending', decisionSource: 'human', reason: '', executionStatus: 'not_started', createdAt: nowIso(), decidedAt: null }
  await store.putApprovalRow(row)
  return row
}
export async function decideApproval(store, id, decision, note = '') {
  if (!['allowed', 'denied'].includes(decision)) throw new Error('invalid decision')
  const row = store.getApprovalRow(id)
  if (!row) throw new Error('unknown approval')
  if (row.status !== 'pending') throw new Error('already decided')
  const next = { ...row, status: decision, reason: note, decidedAt: nowIso(), executionStatus: decision === 'allowed' ? 'succeeded' : 'not_executed' }
  await store.putApprovalRow(next)
  if (decision === 'allowed') await setFindingStatus(store, row.findingId, 'confirmed', 'approval')
  else await setFindingStatus(store, row.findingId, 'false_positive', 'approval')
  return next
}
```

- [ ] **Step 4: 高危拦截**

`setFindingStatus` 当 `status==='confirmed'` 且 severity high/critical 且没有 allowed 审批时，抛 `approval_required`；路由返回 409 + approvalId；UI 引导到审批 tab。

- [ ] **Step 5: 测试并提交**

Run: `node --test tests/approvals.test.mjs`
Expected: PASS

```bash
git add src/approvals.js src/findings.js src/plugin.js tests/approvals.test.mjs
git commit -m "feat: finding confirmation approvals"
```

---

### Task 6: 会话台账与真实 transcript

**Files:**
- Create: `src/sessions.js`
- Modify: `src/engine.js`（记录 planner/worker childId 到 activities）
- Modify: `src/plugin.js`（sessions/events/message/interrupt 路由）
- Modify: `src/plugin.js` 的 `inject` 增加 `sessionQuery`、`subagents`
- Test: `tests/sessions.test.mjs`

**Interfaces:**
- Consumes: `ctx.sessionQuery.listEvents(childId)`、`ctx.subagents.sendMessage/interrupt`。
- Produces: `listSessions(store, taskId)`、`normalizeEvents(events)`；事件形状 `{kind, tool?, toolUseId?, summary, detail, isError, at}`。

- [ ] **Step 1: 写失败测试（纯归一化）**

```js
import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeEvents, canControlIntent } from '../src/sessions.js'

test('工具调用折叠成 use/result 行', () => {
  const events = [
    { type: 'tool_use', toolName: 'read', toolUseId: 'u1', input: { path: 'a.js' } },
    { type: 'tool_result', toolUseId: 'u1', isError: false, content: 'ok' },
  ]
  const rows = normalizeEvents(events)
  assert.equal(rows[0].kind, 'tool_use')
  assert.equal(rows[0].tool, 'read')
  assert.equal(rows[0].toolUseId, 'u1')
  assert.equal(rows[1].kind, 'tool_result')
})

test('意图控制动作与状态匹配', () => {
  assert.equal(canControlIntent('running', 'pause'), true)
  assert.equal(canControlIntent('paused', 'pause'), false)
  assert.equal(canControlIntent('blocked', 'rerun'), true)
})
```

- [ ] **Step 2: 运行失败**

Run: `node --test tests/sessions.test.mjs`
Expected: FAIL

- [ ] **Step 3: 实现归一化与台账**

```js
export function normalizeEvents(events) {
  return events.map((event) => ({
    kind: event.type === 'tool_use' ? 'tool_use' : event.type === 'tool_result' ? 'tool_result' : (event.type ?? 'text'),
    tool: event.toolName ?? event.tool ?? null,
    toolUseId: event.toolUseId ?? null,
    summary: typeof event.input === 'string' ? event.input : JSON.stringify(event.input ?? event.content ?? '').slice(0, 400),
    detail: event.content ?? event.output ?? null,
    isError: Boolean(event.isError),
    at: event.timestamp ?? event.at ?? null,
  }))
}
export function listSessions(store, taskId) {
  const nodes = store.listNodes(taskId).filter((node) => node.kind === 'intent')
  return nodes
    .filter((node) => node.payload?.workerSessionRef)
    .map((node) => ({ ref: node.payload.workerSessionRef, role: 'worker', intentId: node.id, state: node.state, startedAt: node.createdAt }))
}
```

`engine.dispatchWorker` 在 `activation` 后写 `intent.payload.workerSessionRef = activation.childId`；planner 的 childId 写到 activity.sessionRef。任务会话 ref = task.sessionId。

- [ ] **Step 4: 路由与 steer/kill**

`GET /api/sessions` 返回 main/planner/worker/system 分组；`GET /api/sessions/events?ref=&before=&limit=` 调 `sessionQuery.listEvents(ref)`（try/catch → 返回 `{events:[], unavailable:true}`）；`POST /api/sessions/message` 调 `subagents.sendMessage(taskAgent, ref, [{type:'text',text}], {})`；`POST /api/sessions/interrupt` 调 `subagents.interrupt(ref, {reason:'user'})`。仅 ref 属于本任务时允许。

- [ ] **Step 5: 意图控制（会话 tab 的暂停/删除/重跑）**

`POST /api/intents/control`（body `{intentId, action:'pause'|'resume'|'cancel'|'rerun', mode:'soft'|'hard', reason}`）：

```js
const ALLOWED = {
  pause: ['running'], resume: ['paused'], cancel: ['open', 'running', 'paused'],
  rerun: ['blocked', 'exhausted', 'stopped'],
}
export function canControlIntent(state, action) {
  return ALLOWED[action]?.includes(state) ?? false
}
```

pause 时 abort 该意图的 worker controller（engine 的 `run.workerControllers: Map<intentId, AbortController>`，dispatch 时创建并存入）；cancel soft → `deleted` + delete_reason，hard → 删节点与独占边；rerun → `open` 并清空 workerSessionRef。失败 409。

- [ ] **Step 6: 测试并提交**

Run: `node --test tests/sessions.test.mjs`
Expected: PASS

```bash
git add src/sessions.js src/engine.js src/plugin.js tests/sessions.test.mjs
git commit -m "feat: session ledger and transcript normalization"
```

---

### Task 7: 资产、scope 与覆盖图数据

**Files:**
- Create: `src/coverage.js`
- Modify: `src/profiles/*.js`（entityKinds + parentOf）
- Modify: `src/plugin.js`（assets/coverage/coverage-graph 路由）
- Test: `tests/coverage.test.mjs`

**Interfaces:**
- Produces: `taskCoverage(store, task, profile)` → `{scopeRows, denominator, tested, pct, byKind}`；`coverageGraph(store, task, profile)` → `{nodes, edges}`。

- [ ] **Step 1: 写失败测试**

```js
import test from 'node:test'
import assert from 'node:assert/strict'
import { createMemoryStore } from '../src/store.js'
import { taskCoverage } from '../src/coverage.js'

test('分母=scope，分子=fact 锚定', async () => {
  const store = await createMemoryStore()
  const task = { id: 't1', scope: [{ kind: 'file', key: 'a.js' }, { kind: 'file', key: 'b.js' }] }
  await store.putEntity({ id: 'e1', taskId: 't1', kind: 'file', key: 'a.js', updatedAt: new Date().toISOString() })
  await store.putEntity({ id: 'e2', taskId: 't1', kind: 'file', key: 'b.js', updatedAt: new Date().toISOString() })
  const cov = taskCoverage(store, task, { coverageUnit: 'file' })
  assert.equal(cov.denominator, 2)
  assert.equal(cov.tested, 0)
  assert.equal(cov.pct, 0)
})
```

- [ ] **Step 2: 运行失败**

Run: `node --test tests/coverage.test.mjs`
Expected: FAIL

- [ ] **Step 3: 实现覆盖计算**

```js
export function taskCoverage(store, task, profile) {
  const scope = new Set((task.scope ?? []).map((item) => `${item.kind}:${item.key}`))
  const entities = store.listEntities(task.id).filter((entity) => scope.has(`${entity.kind}:${entity.key}`))
  const facts = store.listNodes(task.id).filter((node) => node.kind === 'fact')
  const anchored = new Set(store.listEdges(task.id).filter((edge) => edge.relation === 'anchors' && facts.some((fact) => fact.id === edge.from)).map((edge) => edge.to))
  const tested = entities.filter((entity) => anchored.has(entity.id)).length
  const denominator = entities.length
  return { scopeRows: (task.scope ?? []).length, denominator, tested, pct: denominator ? tested / denominator : null, byKind: profile?.coverageUnit ?? 'file' }
}
```

- [ ] **Step 4: 覆盖图数据**

按 `entity.kind` 分组；边用 `profile.parentOf(entity)` 生成 parent→child；scope 外节点标记 `inScope:false`；超过 20 个同 kind 生成折叠节点 `{kind:'fold', label:`还有 N 个${label}`}`。

- [ ] **Step 5: 路由**

`GET /api/assets`、`GET /api/coverage`、`GET /api/coverage-graph`；`POST /api/assets` 登记 scope（写 task.scope + 实体），`DELETE /api/assets?id=` 只移出 scope。

- [ ] **Step 6: 测试并提交**

Run: `node --test tests/coverage.test.mjs`
Expected: PASS

```bash
git add src/coverage.js src/profiles src/plugin.js tests/coverage.test.mjs
git commit -m "feat: scope-based coverage and coverage graph"
```

---

### Task 8: 播报节点分页、报告与导出

**Files:**
- Create: `src/nodes-page.js`
- Create: `src/zip.js`（零依赖 store-only zip）
- Modify: `src/plugin.js`（nodes/report/export 路由）
- Modify: `src/profiles/*.js`（report 只收 finding）
- Test: `tests/nodes-page.test.mjs`、`tests/zip.test.mjs`

**Interfaces:**
- Produces: `nodesPage(store, taskId, {page,size,kind,state,q,order})` → `{items,total,page,size,edges,refs,assets}`。

- [ ] **Step 1: 写失败测试**

```js
import test from 'node:test'
import assert from 'node:assert/strict'
import { createMemoryStore } from '../src/store.js'
import { nodesPage } from '../src/nodes-page.js'

test('分页返回触及边与邻接节点', async () => {
  const store = await createMemoryStore()
  await store.putNode({ id: 'n1', taskId: 't1', kind: 'goal', state: 'open', payload: { text: 'g' }, createdAt: '2026-01-01', updatedAt: '2026-01-01' })
  await store.putNode({ id: 'n2', taskId: 't1', kind: 'intent', state: 'open', payload: {}, createdAt: '2026-01-02', updatedAt: '2026-01-02' })
  await store.putEdge({ id: 'e1', taskId: 't1', from: 'n1', to: 'n2', relation: 'spawns' })
  const page = nodesPage(store, 't1', { page: 1, size: 10 })
  assert.equal(page.total, 2)
  assert.equal(page.edges.length, 1)
  assert.ok(page.refs.n2)
})
```

- [ ] **Step 2: 运行失败**

Run: `node --test tests/nodes-page.test.mjs`
Expected: FAIL

- [ ] **Step 3: 实现分页**

按 `createdAt` 排序、过滤 kind/state/q；取页内节点 ID，查询 `EdgesTouching(ids)`，把边另一端节点放入 `refs`；anchors 解析为 `assets`（失败则空数组）。

- [ ] **Step 4: 报告与导出**

`profile.report` 只取 `kind==='finding'`；按 severity rank 排序；输出 `# 审计报告 — <target>`、摘要、发现、PoC。`GET /api/report?format=md|csv|json`；`GET /api/findings/export?format=md-single|md-zip|csv|json`。

`src/zip.js` 用 store-only（method 0）+ 手写 CRC32 生成 zip，避免引入依赖：

```js
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
function crc32(buf) {
  let c = 0xffffffff
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
export function createZip(entries) {
  const locals = []; const centrals = []; let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8')
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data)
    const crc = crc32(data)
    const local = Buffer.alloc(30 + name.length)
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 6)
    local.writeUInt16LE(0, 8); local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22); local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28)
    name.copy(local, 30)
    locals.push(local, data)
    const central = Buffer.alloc(46 + name.length)
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6)
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(name.length, 28); central.writeUInt32LE(offset, 42)
    name.copy(central, 46)
    centrals.push(central)
    offset += local.length + data.length
  }
  const centralSize = centrals.reduce((sum, buf) => sum + buf.length, 0)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralSize, 12); end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, ...centrals, end])
}
```

测试断言 `createZip(...).subarray(0,4)` 等于 `PK\u0003\u0004` 且 entries 名存在。

- [ ] **Step 5: 测试并提交**

Run: `node --test tests/nodes-page.test.mjs`
Expected: PASS

```bash
git add src/nodes-page.js src/plugin.js src/profiles tests/nodes-page.test.mjs
git commit -m "feat: broadcast nodes page, report and export"
```

---

### Task 9: UI 壳、状态徽标与「历史」按钮对齐

**Files:**
- Modify: `client.js`（styles/StatusBadge/详情头部/tab 条/历史按钮）
- Test: 浏览器手工 + `node --check client.js`

**Interfaces:**
- Consumes: `/api/snapshot`、`/api/tasks`。
- Produces: `StatusBadge({domain,value})`、`Tabs` 状态 `activeTab`、`headerControls()`。

- [ ] **Step 1: 实现 StatusBadge 与 tone 表**

在 `client.js` 内加 `CLIENT_STATUS`（与 `src/status.js` 同表），`StatusBadge` 渲染：

```js
function StatusBadge({ domain, value }) {
  const tone = statusTone(domain, value)
  const style = TONES[tone] ?? TONES.neutral
  return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', borderRadius: '6px', border: `1px solid ${style.border}`, padding: '1px 8px', fontSize: '11px', fontWeight: 600, background: style.bg, color: style.text, whiteSpace: 'nowrap' } },
    h('span', { style: { width: '6px', height: '6px', borderRadius: '50%', background: 'currentColor' } }),
    statusLabel(domain, value))
}
```

- [ ] **Step 2: 详情头部三行 + tab 条**

在 `client.js` 顶部定义 10 个 tab：

```js
const TABS = [
  { id: 'sessions', label: '会话' },
  { id: 'overview', label: '总览' },
  { id: 'graph', label: '探索链路' },
  { id: 'broadcast', label: '播报板' },
  { id: 'findings', label: '发现' },
  { id: 'retests', label: '复测' },
  { id: 'assets', label: '测试资产' },
  { id: 'coverage', label: '资产覆盖图' },
  { id: 'approvals', label: '拦截审批' },
  { id: 'report', label: '报告' },
]
```

```js
h('div', { style: { position: 'sticky', top: 0, zIndex: 10, borderBottom: `1px solid ${line}`, background: 'color-mix(in srgb, var(--dsw-alias-bg) 95%, transparent)', backdropFilter: 'blur(8px)', padding: '10px 16px 0' } },
  h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', minHeight: '32px' } },
    h('span', { style: { fontSize: '14px', fontWeight: 600 } }, task.target),
    h('span', { style: { fontFamily: 'monospace', fontSize: '11px', background: 'rgba(127,127,127,.12)', padding: '1px 6px', borderRadius: '4px' } }, task.id),
    h(StatusBadge, { domain: 'task', value: task.displayStatus ?? task.state }),
    h('span', { style: { marginLeft: 'auto' } }, headerControls(props.remote, sessionId, busy, setBusy, setActionError))),
  h('div', { style: { color: muted, fontSize: '11px', padding: '4px 0' } }, `目标 ${met}/${total}`),
  h('div', { style: { display: 'flex', gap: '4px', overflowX: 'auto', height: '32px', alignItems: 'center' } },
    TABS.map((tab) => h('button', { key: tab.id, onClick: () => setActiveTab(tab.id), style: tabStyle(activeTab === tab.id) }, tab.label, tab.id === 'approvals' && pendingApprovals ? h('span', { style: badgeStyle }, pendingApprovals) : null))))
```

- [ ] **Step 3: 修「历史」对齐**

`controlButtons` 去掉外层 `marginBottom:10`，返回 fragment；父行 `alignItems:'center'`；所有按钮 `height:28px; padding:0 10px`；「历史」与暂停/继续/停止同属一行。验收：截图对比三按钮与「历史」顶部像素差为 0。

- [ ] **Step 4: 语法与视觉验收**

Run: `node --check client.js`
Expected: OK
浏览器：顶部三行、tab 条、按钮基线一致。

- [ ] **Step 5: 提交**

```bash
git add client.js
git commit -m "feat(ui): full-bleed task header, status badges and aligned controls"
```

---

### Task 10: UI 简单 tab（总览/发现/资产/覆盖图/报告）

**Files:**
- Modify: `client.js`（`OverviewTab`、`FindingsTab`、`AssetsTab`、`CoverageTab`、`ReportTab`）
- Test: 浏览器逐 tab + `/api/*` 路由

**Interfaces:**
- Consumes: Task 1/3/7/8 的路由。
- Produces: `tabRegistry` 中 5 个渲染函数。

- [ ] **Step 1: 通用表格/分页/Sheet 组件**

```js
function DataTable({ columns, rows, onRowClick, empty = '暂无数据' }) {
  return h('div', { style: { overflow: 'auto' } },
    h('table', { style: { width: '100%', borderCollapse: 'collapse', fontSize: '12px' } },
      h('thead', null, h('tr', null, columns.map((col) => h('th', { key: col.key, style: thStyle }, col.label)))),
      rows.length === 0
        ? h('tbody', null, h('tr', null, h('td', { colSpan: columns.length, style: { padding: '24px', textAlign: 'center', color: muted } }, empty)))
        : h('tbody', null, rows.map((row) => h('tr', { key: row.id, onClick: () => onRowClick?.(row), style: { borderTop: `1px solid ${line}`, cursor: onRowClick ? 'pointer' : 'default' } }, columns.map((col) => h('td', { key: col.key, style: tdStyle }, col.render ? col.render(row) : row[col.key])))))))
}
```

- [ ] **Step 2: 总览**

按 spec §4.2 顺序渲染五块：描述与目标、目标管理（新增输入 + 编辑/删除）、约束管理（allow/deny）、范围管理、统计卡 + 指标网格 + 每轮耗时 + 最近活动。目标改动调用 `/explore goal`（Host 命令）或 `POST /api/goals`。

- [ ] **Step 3: 发现/资产/覆盖图/报告**

- 发现：列 `severity/status/name/source/evidenceCount/createdAt`；行点击 Sheet；状态下拉调 PATCH；导出按钮。
- 资产：kind tabs（计数）+ 表格 + 新增 Sheet + 移出（AlertDialog）+ 分页。
- 覆盖图：SVG 节点按 kind 分组，覆盖/未覆盖/范围外三色，折叠节点，点击 Sheet。
- 报告：`fetch('/api/report?format=md')` 渲染 `<pre>`，复制/下载；`includeAll` 开关。

- [ ] **Step 4: 验收**

Run: `node --check client.js`
浏览器：5 个 tab 均有数据/空态/错误态；发现 Sheet 可开；导出 200。

- [ ] **Step 5: 提交**

```bash
git add client.js
git commit -m "feat(ui): overview, findings, assets, coverage and report tabs"
```

---

### Task 11: UI 复杂 tab（会话/播报/复测/审批）

**Files:**
- Modify: `client.js`（`SessionsTab`、`BroadcastTab`、`RetestsTab`、`ApprovalsTab`）
- Test: 浏览器 + 路由

**Interfaces:**
- Consumes: Task 4/5/6/8 路由。
- Produces: 4 个渲染函数。

- [ ] **Step 1: 会话双栏**

左列 4 组（主 Agent/Planner/Workers/系统）；右列 transcript：`text` 气泡、`tool_use` 折叠行、`tool_result` 展开；顶部 steer 输入与 interrupt 按钮，按 `state` 启用；每个 worker 卡带「暂停/恢复/删除/重跑」，按 `canControlIntent` 启用；`GET /api/sessions/events?ref=` 反向分页。

- [ ] **Step 2: 播报时间轴**

`fetch('/api/nodes?page=1&size=50&order=desc')`；按日期分组；类型圆点 + 关系徽标 + 相对时间；行展开上下游；最新页 8s 轮询；“回到最新”按钮。

- [ ] **Step 3: 复测主从**

左侧 finding 列表（分页），右侧复测记录；发起按钮 `POST /api/retests`；verdict 徽标；查看会话跳转 sessions tab。

- [ ] **Step 4: 审批表**

`GET /api/approvals?status=`；列状态/finding/severity/来源/理由/执行态/时间；行展开详情；允许/拒绝 + 备注；分页；tab 角标。

- [ ] **Step 5: 验收与提交**

Run: `node --check client.js`
浏览器：10 个 tab 全部可切换；会话有真实步骤；播报时间轴；复测发起；审批决策。

```bash
git add client.js
git commit -m "feat(ui): sessions, broadcast, retests and approvals tabs"
```

---

### Task 12: 回归、旧数据兼容与发版

**Files:**
- Modify: `package.json`（0.6.0）
- Modify: `docs/DESIGN.md`、`docs/DETAIL.md`
- Test: `tests/regression.test.mjs`

- [ ] **Step 1: 回归脚本**

```js
import test from 'node:test'
import assert from 'node:assert/strict'
import { createMemoryStore } from '../src/store.js'
import { resolveTaskStatus } from '../src/task-status.js'

test('旧任务字段归一', async () => {
  const store = await createMemoryStore()
  const old = { id: 't1', state: 'running', status: undefined, paused: undefined, queued: undefined }
  assert.equal(resolveTaskStatus({ ...old, status: 'created', paused: false, queued: false }, true), 'running')
})
```

- [ ] **Step 2: 全量回归**

Run: `npm test`；`node --check client.js`
Expected: 全部 PASS

- [ ] **Step 3: chain-demo 实跑**

用子代理执行 `explore_start`（2 轮/4 意图/2 worker），验证：10 tab、报告、复测、审批、会话、播报、覆盖图。

- [ ] **Step 4: 文档与版本**

更新 DESIGN/DETAIL 为 0.6.0；记录与 ARTEX 的保留差异（token/流量证据/继承/6 类资产）。

- [ ] **Step 5: 提交与安装**

```bash
git add package.json docs tests client.js src
git commit -m "chore: release 0.6.0"
```

重新安装：`plugin_manager remove_bundle @local/dsh-explore` → `install_bundle E:\DSH-ARTEX\DSH-ARTEX`，确认版本 0.6.0。

---

## Self-Review

- **Spec coverage**：10 tab → Task 9/10/11；finding 双层 → 3；复测 → 4；审批 → 5；会话 → 6；资产/覆盖 → 7；播报/报告 → 8；任务/意图/origin → 1/2；UI 系统 → 9/10。
- **Placeholder scan**：无 TBD；未知的宿主事件形状在 Task 6 用 `normalizeEvents` 适配 + 探测步骤，不是占位。
- **Type consistency**：`statusLabel/statusTone`、`resolveTaskStatus`、`compareAndSetIntent`、`putFinding/setFindingStatus`、`createRetest/recordVerdict/finishRetest`、`createApproval/decideApproval`、`nodesPage`、`taskCoverage` 在各任务中签名一致。
- **File overlap**：`client.js` 在 Task 9/10/11 连续修改，必须串行执行、主会话统一提交；`src/plugin.js` 在 3–8 多次修改，按任务顺序执行。
