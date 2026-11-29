import test from 'node:test'
import assert from 'node:assert/strict'
import { TONE, STATUS, statusLabel, statusTone } from '../src/status.js'

test('task/engine 状态与 tone', () => {
  assert.equal(statusLabel('task', 'running'), '运行中')
  assert.equal(statusTone('task', 'running'), 'blue')
  assert.equal(statusLabel('intent', 'exhausted'), '预算耗尽')
  assert.equal(statusTone('intent', 'exhausted'), 'violet')
  assert.equal(statusLabel('severity', 'critical'), '严重')
  assert.equal(statusTone('severity', 'critical'), 'rose')
})

test('goal 词表：met 保持已达成，asserted 为未证实', () => {
  assert.equal(statusLabel('goal', 'met'), '已达成')
  assert.equal(statusTone('goal', 'met'), 'green')
  assert.equal(statusLabel('goal', 'asserted'), '未证实')
  assert.equal(statusTone('goal', 'asserted'), 'amber')
  assert.equal(statusLabel('goal', 'open'), '进行中')
})

test('复测、结论与播报板节点状态域', () => {
  // retest 行状态
  assert.equal(statusLabel('retest', 'pending'), '待执行')
  assert.equal(statusTone('retest', 'pending'), 'slate')
  assert.equal(statusLabel('retest', 'running'), '执行中')
  assert.equal(statusTone('retest', 'running'), 'blue')
  assert.equal(statusLabel('retest', 'completed'), '已完成')
  assert.equal(statusTone('retest', 'completed'), 'green')
  assert.equal(statusLabel('retest', 'failed'), '失败')
  assert.equal(statusTone('retest', 'failed'), 'red')
  assert.equal(statusLabel('retest', 'stopped'), '已停止')
  assert.equal(statusTone('retest', 'stopped'), 'slate')

  // 复测结论（'' 是合法状态：尚未保存结论）
  assert.equal(statusLabel('verdict', ''), '未保存')
  assert.equal(statusTone('verdict', ''), 'neutral')
  assert.equal(statusLabel('verdict', 'reproduced'), '仍可复现')
  assert.equal(statusTone('verdict', 'reproduced'), 'red')
  assert.equal(statusLabel('verdict', 'fixed'), '已修复')
  assert.equal(statusTone('verdict', 'fixed'), 'green')
  assert.equal(statusLabel('verdict', 'inconclusive'), '无法确认')
  assert.equal(statusTone('verdict', 'inconclusive'), 'amber')

  // 播报板 fact 状态
  assert.equal(statusLabel('fact', 'confirmed'), '已确认')
  assert.equal(statusTone('fact', 'confirmed'), 'green')
  assert.equal(statusLabel('fact', 'dismissed'), '已否定')
  assert.equal(statusTone('fact', 'dismissed'), 'slate')
  assert.equal(statusLabel('fact', 'origin'), '起点')
  assert.equal(statusTone('fact', 'origin'), 'slate')

  // 播报板 hint / digest 状态
  assert.equal(statusLabel('hint', 'active'), '待采纳')
  assert.equal(statusTone('hint', 'active'), 'violet')
  assert.equal(statusLabel('hint', 'consumed'), '已采纳')
  assert.equal(statusTone('hint', 'consumed'), 'slate')
  assert.equal(statusLabel('digest', 'active'), '生效中')
  assert.equal(statusTone('digest', 'active'), 'green')
  assert.equal(statusLabel('digest', 'superseded'), '已替代')
  assert.equal(statusTone('digest', 'superseded'), 'slate')
})

test('新增状态域的值集合完整', () => {
  assert.deepEqual(Object.keys(STATUS.retest).sort(), ['completed', 'failed', 'pending', 'running', 'stopped'])
  assert.deepEqual(Object.keys(STATUS.verdict).sort(), ['', 'fixed', 'inconclusive', 'reproduced'])
  assert.deepEqual(Object.keys(STATUS.fact).sort(), ['confirmed', 'dismissed', 'origin'])
  assert.deepEqual(Object.keys(STATUS.hint).sort(), ['active', 'consumed'])
  assert.deepEqual(Object.keys(STATUS.digest).sort(), ['active', 'superseded'])
})

test('未知域与未知值回退到中性显示', () => {
  assert.equal(statusLabel('nope', 'x'), 'x')
  assert.equal(statusTone('nope', 'x'), 'neutral')
  assert.equal(statusLabel('task', undefined), '')
  assert.equal(statusTone('task', 'nope'), 'neutral')
})

test('词表与 tone 表自洽', () => {
  assert.deepEqual(Object.keys(TONE).sort(), [
    'amber',
    'blue',
    'green',
    'neutral',
    'red',
    'rose',
    'slate',
    'violet',
  ])
  const rose = []
  for (const [domain, values] of Object.entries(STATUS)) {
    for (const [value, [label, tone]] of Object.entries(values)) {
      assert.ok(label.length > 0, `${domain}/${value} 缺标签`)
      assert.ok(TONE[tone], `${domain}/${value} 引用未知 tone ${tone}`)
      if (tone === 'rose') rose.push(`${domain}/${value}`)
    }
  }
  assert.deepEqual(rose, ['severity/critical'])
})
