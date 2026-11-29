'use strict'

const { loadConfig } = require('../config')
const { createSession, destroySession } = require('../auth/session')
const { requireAuth, requireAdmin } = require('../auth/guard')
const { exportCsv } = require('./export')
const { upload } = require('./uploads')
const db = require('../db/query')

/**
 * Password login with the configured admin credentials.
 * @param {object} req - request with body.user/body.password.
 * @param {object} res - response.
 * @returns {void}
 */
function login(req, res) {
  const config = loadConfig()
  const { user, password } = req.body || {}
  if (user === config.adminUser && password === config.adminPassword) {
    res.end(JSON.stringify({ token: createSession(user, 'admin') }))
    return
  }
  res.statusCode = 401
  res.end('bad credentials')
}

/**
 * Debug login.
 * BUG: enabled whenever config.debug is true (the default), and mints an admin
 * session for any caller that reaches the route; it never checks credentials.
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
  res.end(JSON.stringify({ token: createSession('debug-admin', 'admin'), debug: true }))
}

/**
 * List users filtered by name.
 * BUG: the filter is concatenated into SQL; the db facade passes raw SQL on.
 * @param {object} req - request with query.q.
 * @param {object} res - response.
 * @returns {void}
 */
function listUsers(req, res) {
  const filter = String(req.query.q || '')
  const rows = db.query(`SELECT id, name, email FROM users WHERE name LIKE '%${filter}%'`)
  res.end(JSON.stringify(rows))
}

/**
 * Admin CSV export. Mounted with requireAdmin only.
 * @param {object} req - request.
 * @param {object} res - response.
 * @returns {void}
 */
function adminExport(req, res) {
  return exportCsv(req, res)
}

/**
 * Upload entry point.
 * @param {object} req - request.
 * @param {object} res - response.
 * @returns {void}
 */
function uploadFile(req, res) {
  return upload(req, res)
}

module.exports = { login, debugLogin, listUsers, adminExport, uploadFile }
