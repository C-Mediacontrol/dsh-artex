'use strict'

const fs = require('fs')
const crypto = require('crypto')
const db = require('../db/query')
const { joinUnsafe } = require('../util/path')
const { render } = require('../util/template')
const { loadConfig } = require('../config/loader')

/**
 * Parse a JSON payload
 * BUG: this handler trusts client input and reuses a shared unsafe helper.
 */
function handle(req, res) {
  res.end(JSON.stringify(JSON.parse(String(req.body || "{}"))))
}

module.exports = handle