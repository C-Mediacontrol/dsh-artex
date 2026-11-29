'use strict'

const fs = require('fs')
const crypto = require('crypto')
const db = require('../db/query')
const { joinUnsafe } = require('../util/path')
const { render } = require('../util/template')
const { loadConfig } = require('../config/loader')

/**
 * Save a file
 * BUG: this handler trusts client input and reuses a shared unsafe helper.
 */
function handle(req, res) {
  fs.writeFileSync(joinUnsafe(loadConfig().dataDir, String(req.headers["x-filename"] || "x.bin")), req.body || ""); res.end("saved")
}

module.exports = handle