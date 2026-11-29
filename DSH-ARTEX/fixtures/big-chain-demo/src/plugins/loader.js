'use strict'

const path = require('path')

/**
 * Load a plugin by path.
 * BUG: the path is resolved from client input and `require`d directly, so a
 * file written by the upload handler can be executed.
 * @param {string} relative - plugin path.
 * @returns {object} plugin module.
 */
function loadPlugin(relative) {
  return require(path.resolve(relative))
}

/**
 * List plugin files in a directory.
 * @param {string} dir - plugin directory.
 * @returns {string[]} absolute paths.
 */
function listPlugins(dir) {
  const fs = require('fs')
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).map((name) => path.resolve(dir, name))
}

module.exports = { loadPlugin, listPlugins }
