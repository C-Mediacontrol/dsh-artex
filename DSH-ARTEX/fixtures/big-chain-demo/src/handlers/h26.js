'use strict'

const fs = require('fs')
const crypto = require('crypto')
const db = require('../db/query')
const { joinUnsafe } = require('../util/path')
const { render } = require('../util/template')
const { loadConfig } = require('../config/loader')

/**
 * Set a session cookie
 * BUG: this handler trusts client input and reuses a shared unsafe helper.
 */
function handle(req, res) {
  res.setHeader("Set-Cookie", "session=" + String(req.query.token || "") + "; Path=/"); res.end("ok")
}

module.exports = handle