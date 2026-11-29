'use strict'

const fs = require('fs')
const crypto = require('crypto')
const db = require('../db/query')
const { joinUnsafe } = require('../util/path')
const { render } = require('../util/template')
const { loadConfig } = require('../config/loader')

/**
 * Proxy a fetch
 * BUG: this handler trusts client input and reuses a shared unsafe helper.
 */
function handle(req, res) {
  void fetch(String(req.query.url || "http://127.0.0.1/")); res.end("ok")
}

module.exports = handle