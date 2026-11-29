'use strict'

const connections = []

/**
 * Fake pool.
 * BUG: connections are returned without a timeout release, so a slow query
 * leaks pool slots; `release` is easy to forget at call sites.
 * @returns {object} connection handle.
 */
function acquire() {
  const connection = { id: connections.length + 1, createdAt: Date.now() }
  connections.push(connection)
  return connection
}

/**
 * Release a connection.
 * @param {object} connection - handle.
 * @returns {void}
 */
function release(connection) {
  const index = connections.indexOf(connection)
  if (index >= 0) connections.splice(index, 1)
}

module.exports = { acquire, release, connections }
