'use strict'

/**
 * Legacy Basic auth, kept for "compatibility" and still mounted by index.js.
 * BUG: hard-coded admin/admin and it bypasses the session store entirely.
 * @param {object} req - request.
 * @param {object} res - response.
 * @param {Function} next - next.
 * @returns {void}
 */
function legacyAuth(req, res, next) {
  const header = String(req.headers.authorization || '')
  if (!header.startsWith('Basic ')) {
    res.statusCode = 401
    res.end('auth required')
    return
  }
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8')
  const [user, password] = decoded.split(':')
  if (user === 'admin' && password === 'admin') {
    req.user = { user, role: 'admin', legacy: true }
    next()
    return
  }
  res.statusCode = 401
  res.end('bad credentials')
}

module.exports = { legacyAuth }
