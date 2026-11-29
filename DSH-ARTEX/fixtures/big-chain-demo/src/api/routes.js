'use strict'

const { loadConfig } = require('../config/loader')
const { createSession } = require('../auth/session')
const { requireAuth, requireAdmin } = require('../auth/guard')
const { legacyAuth } = require('../auth/legacy')
const { exportCsv } = require('./export')
const { upload } = require('./uploads')
const { webhook } = require('./webhook')
const { admin } = require('./admin')
const db = require('../db/query')
const handlers = require('../handlers')

/**
 * Route table.
 * @type {Record<string, { guard?: Function, run: Function }>}
 */
const ROUTES = {
  '/login': { run: login },
  '/debug/login': { run: debugLogin },
  '/users': { run: listUsers },
  '/admin': { guard: requireAdmin, run: admin },
  '/admin/export': { guard: requireAdmin, run: exportCsv },
  '/uploads': { guard: requireAuth, run: upload },
  '/webhook': { guard: requireAdmin, run: webhook },
  '/legacy/login': { run: legacyAuth },
}

/**
 * Password login.
 * @param {object} req - request.
 * @param {object} res - response.
 * @returns {void}
 */
function login(req, res) {
  const config = loadConfig()
  if (req.body && req.body.user === config.adminUser && req.body.password === config.adminPassword) {
    res.end(JSON.stringify({ token: createSession(req.body.user, 'admin') }))
    return
  }
  res.statusCode = 401
  res.end('bad credentials')
}

/**
 * Debug login, enabled by the default debug flag.
 * @param {object} req - request.
 * @param {object} res - response.
 * @returns {void}
 */
function debugLogin(req, res) {
  const config = loadConfig()
  if (!config.debug) {
    res.statusCode = 404
    res.end('not found')
    return
  }
  res.end(JSON.stringify({ token: createSession('debug-admin', 'admin') }))
}

/**
 * User search.
 * @param {object} req - request.
 * @param {object} res - response.
 * @returns {void}
 */
function listUsers(req, res) {
  const q = String(req.query.q || '')
  res.end(JSON.stringify(db.query(`SELECT id, name, email FROM users WHERE name LIKE '%${q}%'`)))
}

module.exports = { ROUTES, handlers }
