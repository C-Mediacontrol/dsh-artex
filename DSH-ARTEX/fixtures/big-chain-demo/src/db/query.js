'use strict'

/**
 * Query facade.
 * BUG: raw SQL text, no parameter binding; callers concatenate user input.
 * @param {string} sql - SQL text.
 * @returns {Array<object>} rows.
 */
function query(sql) {
  if (process.env.DEBUG_SQL === '1') console.log('[sql]', sql)
  return []
}

/**
 * Paginated query.
 * @param {string} table - table name.
 * @param {string} order - order clause.
 * @returns {Array<object>} rows.
 */
function page(table, order) {
  return query(`SELECT * FROM ${table} ORDER BY ${order}`)
}

module.exports = { query, page }
