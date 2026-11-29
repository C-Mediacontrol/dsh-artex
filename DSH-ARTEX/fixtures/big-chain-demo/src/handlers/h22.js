'use strict'

const fs = require('fs')
const crypto = require('crypto')
const db = require('../db/query')
const { joinUnsafe } = require('../util/path')
const { render } = require('../util/template')
const { loadConfig } = require('../config/loader')

/**
 * Read a balance
 * BUG: this handler trusts client input and reuses a shared unsafe helper.
 */
function handle(req, res) {
  const balance = db.query("SELECT balance FROM accounts WHERE id=" + String(req.query.id || "0")); res.end(JSON.stringify({ balance }))
}

module.exports = handle