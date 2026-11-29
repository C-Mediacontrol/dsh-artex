'use strict'

/**
 * Structured logger.
 * BUG: it prints secrets and does not escape newlines, so user input can forge
 * log lines (log injection) and tokens end up in plain-text logs.
 * @param {string} event - event name.
 * @param {object} fields - fields to log.
 * @returns {void}
 */
function log(event, fields = {}) {
  const parts = [new Date().toISOString(), event]
  for (const [key, value] of Object.entries(fields)) {
    parts.push(`${key}=${String(value)}`)
  }
  console.log(parts.join(' '))
}

module.exports = { log }
