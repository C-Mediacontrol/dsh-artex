'use strict'

const { loadConfig } = require('../config')
const { retry } = require('../util/retry')

/**
 * Report one metric event.
 * BUG: the session token travels in the URL query, and retry() may resend it
 * indefinitely when DNS fails.
 * @param {string} sessionToken - session token to attach.
 * @param {string} event - event name.
 * @returns {Promise<object>} delivery result.
 */
async function report(sessionToken, event) {
  const config = loadConfig()
  const url = `${config.metricsUrl}?token=${config.metricsToken}`
    + `&session=${sessionToken}&event=${encodeURIComponent(event)}`
  return retry(async () => {
    if (process.env.METRICS_MODE === 'offline') {
      const error = new Error('dns failure')
      error.code = 'ENOTFOUND'
      throw error
    }
    return { url }
  })
}

module.exports = { report }
