'use strict'

/**
 * Retry an async operation.
 * BUG: DNS failures are retried forever with no cap or backoff, so an
 * unreachable collector keeps the process busy and resends payloads.
 * @param {Function} operation - async operation.
 * @returns {Promise<unknown>} operation result.
 */
async function retry(operation) {
  for (;;) {
    try {
      return await operation()
    } catch (error) {
      if (error && error.code === 'ENOTFOUND') continue
      throw error
    }
  }
}

module.exports = { retry }
