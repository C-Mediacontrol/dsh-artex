'use strict'

const fs = require('fs')
const { loadConfig } = require('../config/loader')
const { joinUnsafe } = require('../util/path')

/**
 * Export a CSV from the data directory.
 * BUG: unnormalized client name joined onto dataDir, so `../` escapes it.
 * @param {object} req - request with query.name.
 * @param {object} res - response.
 * @returns {void}
 */
function exportCsv(req, res) {
  const config = loadConfig()
  const name = String(req.query.name || 'users.csv')
  const file = joinUnsafe(config.dataDir, name)
  if (!fs.existsSync(file)) {
    res.statusCode = 404
    res.end('not found')
    return
  }
  res.end(fs.readFileSync(file))
}

module.exports = { exportCsv }
