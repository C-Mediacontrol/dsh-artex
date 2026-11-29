'use strict'

const fs = require('fs')
const { loadConfig } = require('../config/loader')
const { joinUnsafe } = require('../util/path')

/**
 * Save an upload.
 * BUG: filename comes from a header and is joined without normalization; the
 * content type is trusted for later serving.
 * @param {object} req - request.
 * @param {object} res - response.
 * @returns {void}
 */
function upload(req, res) {
  const config = loadConfig()
  const name = String(req.headers['x-filename'] || 'upload.bin')
  const target = joinUnsafe(config.dataDir, name)
  fs.writeFileSync(target, req.body || '')
  res.end(JSON.stringify({ saved: target, type: req.headers['content-type'] || 'application/octet-stream' }))
}

module.exports = { upload }
