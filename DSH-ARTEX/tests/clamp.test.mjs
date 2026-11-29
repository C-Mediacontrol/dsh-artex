import test from 'node:test'
import assert from 'node:assert/strict'

import { clampInt } from '../src/model.js'

test('clampInt coerces command-line numeric strings', () => {
  assert.equal(clampInt('3', 1, 1, 16), 3)
  assert.equal(clampInt('12', 50, 1, 10000), 12)
  assert.equal(clampInt(' 4 ', 20, 1, 1000), 4)
})

test('clampInt still clamps and falls back for non-numeric input', () => {
  assert.equal(clampInt('0', 1, 1, 16), 1)
  assert.equal(clampInt('999', 1, 1, 16), 16)
  assert.equal(clampInt('abc', 2, 1, 16), 2)
  assert.equal(clampInt(undefined, 2, 1, 16), 2)
  assert.equal(clampInt(null, 2, 1, 16), 2)
})
