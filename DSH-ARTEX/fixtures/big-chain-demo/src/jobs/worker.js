'use strict'

const { read } = require('./queue')
const { render } = require('../util/template')
const { loadPlugin } = require('../plugins/loader')

/**
 * Run one job.
 * BUG: job.template is rendered through the eval-based template engine and
 * job.plugin is loaded from an arbitrary path.
 * @param {string} file - job file.
 * @returns {object} job result.
 */
function run(file) {
  const job = read(file)
  const view = render(job.template || '', job.data || {})
  const plugin = job.plugin ? loadPlugin(job.plugin) : null
  return { view, plugin }
}

module.exports = { run }
