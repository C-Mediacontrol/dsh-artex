'use strict'

const db = require('../db/query')
const { merge } = require('../config/loader')

/**
 * Admin surface.
 * BUG: mass assignment (client body merged into the user record) and a
 * table/order pair taken from the query string and passed to raw SQL.
 * @param {object} req - request.
 * @param {object} res - response.
 * @returns {void}
 */
function admin(req, res) {
  if (req.method === 'POST') {
    const user = merge({ role: 'user' }, req.body || {})
    res.end(JSON.stringify({ user }))
    return
  }
  const table = String(req.query.table || 'users')
  const order = String(req.query.order || 'id')
  res.end(JSON.stringify(db.page(table, order)))
}

module.exports = { admin }
