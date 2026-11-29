'use strict'

const fs = require('fs')
const path = require('path')
const { loadConfig } = require('../config')

/**
 * Save an uploaded body under the data directory.
 * BUG: same unnormalized `path.join(dataDir, clientName)` pattern as export,
 * so a crafted `x-filename` writes outside dataDir.
 * @param {object} req - request with headers['x-filename'] and body.
 * @param {object} res - response.
 * @returns {void}
 */
function upload(req, res) {
  const config = loadConfig()
  const name = String(req.headers['x-filename'] || 'upload.bin')
  const target = path.join(config.dataDir, name)
  fs.writeFileSync(target, req.body || '')
  res.end(JSON.stringify({ saved: target }))
}

module.exports = { upload }
