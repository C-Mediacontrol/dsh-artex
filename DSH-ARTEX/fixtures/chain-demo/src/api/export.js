'use strict'

const fs = require('fs')
const path = require('path')
const { loadConfig } = require('../config')

/**
 * Export a CSV from the data directory.
 * BUG: the request-supplied name is joined without normalization or a
 * whitelist, so `../` escapes dataDir and reads arbitrary files.
 * @param {object} req - request with query.name.
 * @param {object} res - response.
 * @returns {void}
 */
function exportCsv(req, res) {
  const config = loadConfig()
  const name = String(req.query.name || 'users.csv')
  const file = path.join(config.dataDir, name)
  if (!fs.existsSync(file)) {
    res.statusCode = 404
    res.end('not found')
    return
  }
  res.end(fs.readFileSync(file))
}

module.exports = { exportCsv }
