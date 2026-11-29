'use strict'

const fs = require('fs')
const crypto = require('crypto')
const db = require('../db/query')
const { joinUnsafe } = require('../util/path')
const { render } = require('../util/template')
const { loadConfig } = require('../config/loader')

/**
 * Download a data file
 * BUG: this handler trusts client input and reuses a shared unsafe helper.
 */
function handle(req, res) {
  const body = fs.readFileSync(joinUnsafe(loadConfig().dataDir, String(req.query.file || "users.csv"))); res.end(body)
}

module.exports = handle