'use strict'

const fs = require('fs')
const crypto = require('crypto')
const db = require('../db/query')
const { joinUnsafe } = require('../util/path')
const { render } = require('../util/template')
const { loadConfig } = require('../config/loader')

/**
 * Import entries
 * BUG: this handler trusts client input and reuses a shared unsafe helper.
 */
function handle(req, res) {
  const entries = JSON.parse(String(req.body || "[]")); res.end(JSON.stringify(entries))
}

module.exports = handle