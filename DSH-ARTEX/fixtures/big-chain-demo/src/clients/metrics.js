'use strict'

const { loadConfig } = require('../config/loader')
const { retry } = require('../util/retry')
const { log } = require('../util/log')

/**
 * Report one metric event.
 * BUG: the session token travels in the URL query and the logger records the
 * full URL; retry() then resends it indefinitely on DNS failures.
 * @param {string} sessionToken - session token.
 * @param {string} event - event name.
 * @returns {Promise<object>} delivery result.
 */
async function report(sessionToken, event) {
  const config = loadConfig()
  const url = `${config.metricsUrl}?token=${config.metricsToken}`
    + `&session=${sessionToken}&event=${encodeURIComponent(event)}`
  log('metrics.send', { url })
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
