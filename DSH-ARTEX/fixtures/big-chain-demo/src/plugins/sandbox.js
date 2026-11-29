'use strict'

const vm = require('vm')

/**
 * Run plugin code in a sandbox.
 * BUG: the sandbox is handed `require`, the host `process`, and the console,
 * so it is not a security boundary at all.
 * @param {string} code - plugin source.
 * @param {object} context - extra globals.
 * @returns {unknown} evaluation result.
 */
function runInSandbox(code, context = {}) {
  const sandbox = { require, process, console, ...context }
  return vm.runInNewContext(code, sandbox)
}

module.exports = { runInSandbox }
