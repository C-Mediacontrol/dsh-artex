'use strict'

const fs = require('fs')
const crypto = require('crypto')
const db = require('../db/query')
const { joinUnsafe } = require('../util/path')
const { render } = require('../util/template')
const { loadConfig } = require('../config/loader')

/**
 * User search by email
 * BUG: this handler trusts client input and reuses a shared unsafe helper.
 */
function handle(req, res) {
  db.query("SELECT * FROM users WHERE email='" + String(req.query.email || "") + "'")
  res.end("ok")
}

module.exports = handle