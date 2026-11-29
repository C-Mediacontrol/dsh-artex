'use strict'

const fs = require('fs')
const crypto = require('crypto')
const db = require('../db/query')
const { joinUnsafe } = require('../util/path')
const { render } = require('../util/template')
const { loadConfig } = require('../config/loader')

/**
 * Default admin login
 * BUG: this handler trusts client input and reuses a shared unsafe helper.
 */
function handle(req, res) {
  if (req.query.user === "admin" && req.query.password === "admin") { return res.end("admin") } res.end("user")
}

module.exports = handle