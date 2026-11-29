import test from 'node:test'
import assert from 'node:assert/strict'
import {
  SCOPE_PROMPT_LIMIT,
  constraintLines,
  plannerPrompt,
  scopeLines,
  workerPrompt,
} from '../src/prompts.js'
import { taskContext } from '../src/commands.js'

const PROFILE = {
  id: 'code-audit',
  coverageUnit: 'file',
  prompts: { planner: '规划提示', worker: '执行提示' },
}

function makeTask(overrides = {}) {
  return {
    id: 'task_1',
    target: 'fixtures/chain-demo',
    profile: 'code-audit',
    budget: { maxRounds: 5, maxIntents: 10, maxWallclockMs: 60000, workers: 2 },
    constraints: [
      { kind: 'allow', text: '只读 src/' },
      { kind: 'deny', text: '不要修改生产配置' },
    ],
    scope: [{ kind: 'file', key: 'src/api/routes.js' }],
    ...overrides,
  }
}

test('constraintLines/scopeLines 输出确定性的 allow/deny 与 scope 文本', () => {
  const task = makeTask()
  assert.deepEqual(constraintLines(task), [
    '操作约束（必须遵守）：',
    '- allow：只读 src/',
    '- deny：不要修改生产配置',
  ])
  assert.deepEqual(scopeLines(task), [
    '测试范围（scope）：',
    '- file：src/api/routes.js',
  ])
})

test('constraintLines/scopeLines 忽略空文本与未登记范围', () => {
  const task = makeTask({
    constraints: [
      { kind: 'allow', text: '   ' },
      { kind: 'maybe', text: '未知种类' },
      { kind: 'deny', text: '保留' },
    ],
    scope: [{ kind: 'file', key: '   ' }],
  })
  assert.deepEqual(constraintLines(task), [
    '操作约束（必须遵守）：',
    '- deny：保留',
  ])
  assert.deepEqual(scopeLines(task), ['测试范围：未显式登记（以目标目录为准）。'])
  assert.deepEqual(constraintLines(makeTask({ constraints: [] })), [
    '操作约束：无（按 profile 默认规则执行）。',
  ])
})

test('scopeLines：超过上限时按 kind 汇总采样，不再逐项铺满 prompt', () => {
  const scope = Array.from({ length: 120 }, (_value, index) => ({
    kind: 'file',
    key: `src/f${String(index).padStart(3, '0')}.js`,
  }))
  const lines = scopeLines(makeTask({ scope }))
  assert.ok(lines.length <= 4, 'a large scope must stay a handful of lines')
  assert.ok(lines[0].includes('共 120 项'))
  assert.match(lines[1], /^- file：120 项；示例：src\/f000\.js、/)
  assert.ok(lines[1].includes('…'))
  assert.ok(lines[lines.length - 1].includes('explore_coverage'))
  // The verbatim list is capped by the declared threshold, not by luck.
  const atLimit = Array.from({ length: SCOPE_PROMPT_LIMIT }, (_value, index) => ({
    kind: 'file',
    key: `src/f${index}.js`,
  }))
  assert.equal(scopeLines(makeTask({ scope: atLimit })).length, SCOPE_PROMPT_LIMIT + 1)
})

test('plannerPrompt 注入 allow/deny 约束与 scope 文本', () => {
  const text = plannerPrompt(PROFILE, makeTask(), { goals: [] })
  assert.ok(text.includes('操作约束（必须遵守）：'))
  assert.ok(text.includes('- allow：只读 src/'))
  assert.ok(text.includes('- deny：不要修改生产配置'))
  assert.ok(text.includes('测试范围（scope）：'))
  assert.ok(text.includes('- file：src/api/routes.js'))
  // Allow is listed before deny, independent of input order.
  assert.ok(text.indexOf('- allow：') < text.indexOf('- deny：'))
  assert.ok(text.includes('规划提示'))
})

test('workerPrompt 注入 allow/deny 约束与 scope 文本', () => {
  const intent = { id: 'node_intent_1', payload: { summary: '检查路由鉴权' } }
  const text = workerPrompt(PROFILE, makeTask(), intent)
  assert.ok(text.includes('- allow：只读 src/'))
  assert.ok(text.includes('- deny：不要修改生产配置'))
  assert.ok(text.includes('- file：src/api/routes.js'))
  assert.ok(text.includes('执行提示'))
})

test('taskContext 带上约束与范围简述', () => {
  const task = makeTask()
  const text = taskContext(
    task,
    [{ id: 'node_goal_1', text: '审计鉴权' }],
    ['从路由入口开始'],
  )
  assert.ok(text.includes('约束与范围（planner/worker 会读到同样内容）：'))
  assert.ok(text.includes('操作约束（必须遵守）：'))
  assert.ok(text.includes('- allow：只读 src/'))
  assert.ok(text.includes('- deny：不要修改生产配置'))
  assert.ok(text.includes('测试范围（scope）：'))
  assert.ok(text.includes('- file：src/api/routes.js'))
})

test('无约束/无范围时 planner、worker 与 taskContext 都给出明确默认', () => {
  const task = makeTask({ constraints: [], scope: [] })
  for (const text of [
    plannerPrompt(PROFILE, task, {}),
    workerPrompt(PROFILE, task, { id: 'node_intent_1', payload: {} }),
    taskContext(task, [{ id: 'node_goal_1', text: '审计' }], []),
  ]) {
    assert.ok(text.includes('操作约束：无（按 profile 默认规则执行）。'))
    assert.ok(text.includes('测试范围：未显式登记（以目标目录为准）。'))
  }
})
