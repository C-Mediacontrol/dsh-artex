'use strict'

const fs = require('fs')
const crypto = require('crypto')
const db = require('../db/query')
const { joinUnsafe } = require('../util/path')
const { render } = require('../util/template')
const { loadConfig } = require('../config/loader')

/**
 * Update a profile
 * BUG: this handler trusts client input and reuses a shared unsafe helper.
 */
function handle(req, res) {
  const merged = Object.assign({}, { role: "user" }, JSON.parse(String(req.body || "{}"))); res.end(JSON.stringify(merged))
}

module.exports = handle