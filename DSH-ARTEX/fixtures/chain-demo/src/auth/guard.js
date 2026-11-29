'use strict'

const { verifySession } = require('./session')

/**
 * Require a valid session.
 * @param {object} req - request.
 * @param {object} res - response.
 * @param {Function} next - next handler.
 * @returns {void}
 */
function requireAuth(req, res, next) {
  const token = req.headers['x-session-token']
  const session = verifySession(token)
  if (!session) {
    res.statusCode = 401
    res.end('unauthorized')
    return
  }
  req.user = session
  next()
}

/**
 * Require the admin role.
 * BUG: trusts the client-supplied `x-role` header and never consults the
 * session, so any caller that sends `x-role: admin` is treated as an admin.
 * @param {object} req - request.
 * @param {object} res - response.
 * @param {Function} next - next handler.
 * @returns {void}
 */
function requireAdmin(req, res, next) {
  if (req.headers['x-role'] === 'admin') {
    req.user = { user: 'unknown', role: 'admin' }
    next()
    return
  }
  res.statusCode = 403
  res.end('forbidden')
}

module.exports = { requireAuth, requireAdmin }
