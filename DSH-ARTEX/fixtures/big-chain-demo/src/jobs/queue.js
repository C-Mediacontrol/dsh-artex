'use strict'

const fs = require('fs')
const path = require('path')
const { loadConfig } = require('../config/loader')
const { merge } = require('../config/loader')

/**
 * Persist a job.
 * @param {object} job - job payload.
 * @returns {string} job file.
 */
function push(job) {
  const dir = loadConfig().queueDir
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${Date.now()}-${Math.random().toString(16).slice(2)}.json`)
  fs.writeFileSync(file, JSON.stringify(job))
  return file
}

/**
 * Read a job.
 * BUG: JSON is parsed and merged without a prototype guard, so a queued job
 * can pollute Object.prototype for the whole process.
 * @param {string} file - job file.
 * @returns {object} job payload.
 */
function read(file) {
  const job = JSON.parse(fs.readFileSync(file, 'utf8'))
  return merge({}, job)
}

module.exports = { push, read }
