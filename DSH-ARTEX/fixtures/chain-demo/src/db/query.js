'use strict'

/**
 * Tiny in-memory query facade.
 * BUG: accepts raw SQL text, so every caller that concatenates user input
 * hands it straight through.
 * @param {string} sql - SQL text.
 * @returns {Array<object>} rows (always empty in the fixture).
 */
function query(sql) {
  if (process.env.DEBUG_SQL === '1') console.log('[sql]', sql)
  return []
}

module.exports = { query }
