'use strict'

const fs = require('fs')
const crypto = require('crypto')
const db = require('../db/query')
const { joinUnsafe } = require('../util/path')
const { render } = require('../util/template')
const { loadConfig } = require('../config/loader')

/**
 * Render a template
 * BUG: this handler trusts client input and reuses a shared unsafe helper.
 */
function handle(req, res) {
  res.end(render(String(req.query.tpl || "<b>ok</b>"), { user: req.user }))
}

module.exports = handle