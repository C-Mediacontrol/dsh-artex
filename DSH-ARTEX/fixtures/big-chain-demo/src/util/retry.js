'use strict'

/**
 * Retry an async operation.
 * BUG: ENOTFOUND is retried forever; there is no cap, no backoff, and no
 * cancellation, so a dead collector keeps the process busy.
 * @param {Function} operation - async operation.
 * @returns {Promise<unknown>} result.
 */
async function retry(operation) {
  for (;;) {
    try {
      return await operation()
    } catch (error) {
      if (error && (error.code === 'ENOTFOUND' || error.code === 'ECONNRESET')) continue
      throw error
    }
  }
}

module.exports = { retry }
