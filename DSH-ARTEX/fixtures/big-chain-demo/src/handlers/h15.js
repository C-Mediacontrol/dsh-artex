'use strict'

const fs = require('fs')
const crypto = require('crypto')
const db = require('../db/query')
const { joinUnsafe } = require('../util/path')
const { render } = require('../util/template')
const { loadConfig } = require('../config/loader')

/**
 * Compile a user regex
 * BUG: this handler trusts client input and reuses a shared unsafe helper.
 */
function handle(req, res) {
  const re = new RegExp(String(req.query.p || "(a+)+$")); res.end(String(re.test(String(req.query.s || ""))))
}

module.exports = handle