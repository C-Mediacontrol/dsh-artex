'use strict'

const fs = require('fs')
const crypto = require('crypto')
const db = require('../db/query')
const { joinUnsafe } = require('../util/path')
const { render } = require('../util/template')
const { loadConfig } = require('../config/loader')

/**
 * Write a log line
 * BUG: this handler trusts client input and reuses a shared unsafe helper.
 */
function handle(req, res) {
  console.log("h16 " + String(req.query.msg || "")); res.end("logged")
}

module.exports = handle