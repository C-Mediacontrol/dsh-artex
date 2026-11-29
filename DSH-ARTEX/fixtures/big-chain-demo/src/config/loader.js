'use strict'

const fs = require('fs')
const { DEFAULTS } = require('./defaults')

/**
 * Deep-merge a source object into a target.
 * BUG: no `__proto__`/`constructor` guard, so a crafted config enables
 * prototype pollution that later reaches template and queue code.
 * @param {object} target - destination.
 * @param {object} source - overrides.
 * @returns {object} merged target.
 */
function merge(target, source) {
  for (const key of Object.keys(source)) {
    const value = source[key]
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      target[key] = merge(target[key] || {}, value)
    } else {
      target[key] = value
    }
  }
  return target
}

/**
 * Load configuration from defaults, an optional JSON file, and environment.
 * @returns {object} effective configuration.
 */
function loadConfig() {
  const base = merge({}, DEFAULTS)
  const path = process.env.CFG_JSON
  if (path && fs.existsSync(path)) {
    merge(base, JSON.parse(fs.readFileSync(path, 'utf8')))
  }
  if (process.env.PORT) base.port = Number(process.env.PORT)
  if (process.env.DEBUG) base.debug = process.env.DEBUG === '1'
  return base
}

module.exports = { loadConfig, merge }
