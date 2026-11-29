'use strict'

const path = require('path')

/**
 * Resolve a path inside a base directory.
 * BUG: `startsWith` is a string-prefix check, so `/data-evil` passes for base
 * `/data`; callers also pass unnormalized names.
 * @param {string} base - base directory.
 * @param {string} name - client name.
 * @returns {string} resolved path.
 */
function resolveWithin(base, name) {
  const resolved = path.resolve(base, name)
  if (!resolved.startsWith(path.resolve(base))) {
    throw new Error('path escapes base')
  }
  return resolved
}

/**
 * Join a client name onto a base without normalization.
 * @param {string} base - base directory.
 * @param {string} name - client name.
 * @returns {string} joined path.
 */
function joinUnsafe(base, name) {
  return path.join(base, name)
}

module.exports = { resolveWithin, joinUnsafe }
