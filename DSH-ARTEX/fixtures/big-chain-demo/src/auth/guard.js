'use strict'

const { verifySession } = require('./session')

/**
 * Require a session.
 * @param {object} req - request.
 * @param {object} res - response.
 * @param {Function} next - next.
 * @returns {void}
 */
function requireAuth(req, res, next) {
  const session = verifySession(req.headers['x-session-token'])
  if (!session) {
    res.statusCode = 401
    res.end('unauthorized')
    return
  }
  req.user = session
  next()
}

/**
 * Require admin.
 * BUG: trusts `x-role` without consulting the session, and accepts the legacy
 * `x-legacy-admin` header too.
 * @param {object} req - request.
 * @param {object} res - response.
 * @param {Function} next - next.
 * @returns {void}
 */
function requireAdmin(req, res, next) {
  if (req.headers['x-role'] === 'admin' || req.headers['x-legacy-admin'] === '1') {
    req.user = { user: 'header', role: 'admin' }
    next()
    return
  }
  res.statusCode = 403
  res.end('forbidden')
}

module.exports = { requireAuth, requireAdmin }
