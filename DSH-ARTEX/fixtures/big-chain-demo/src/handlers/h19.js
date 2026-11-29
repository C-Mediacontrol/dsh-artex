'use strict'

const fs = require('fs')
const crypto = require('crypto')
const db = require('../db/query')
const { joinUnsafe } = require('../util/path')
const { render } = require('../util/template')
const { loadConfig } = require('../config/loader')

/**
 * State change over GET
 * BUG: this handler trusts client input and reuses a shared unsafe helper.
 */
function handle(req, res) {
  if (req.method === "GET") { console.log("state changed"); } res.end("ok")
}

module.exports = handle