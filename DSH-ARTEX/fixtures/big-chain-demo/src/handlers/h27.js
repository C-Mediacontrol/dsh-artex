'use strict'

const fs = require('fs')
const crypto = require('crypto')
const db = require('../db/query')
const { joinUnsafe } = require('../util/path')
const { render } = require('../util/template')
const { loadConfig } = require('../config/loader')

/**
 * Decode a JWT
 * BUG: this handler trusts client input and reuses a shared unsafe helper.
 */
function handle(req, res) {
  const payload = JSON.parse(Buffer.from(String(req.query.jwt || "").split(".")[1] || "e30", "base64").toString("utf8")); res.end(JSON.stringify(payload))
}

module.exports = handle