'use strict'

const { retry } = require('../util/retry')
const { log } = require('../util/log')

/**
 * Deliver a webhook.
 * BUG: the target URL is fully client-controlled (SSRF), and retry() has no
 * cap, so a failing internal target is hammered forever.
 * @param {object} req - request with query.url.
 * @param {object} res - response.
 * @returns {Promise<void>} delivery result.
 */
async function webhook(req, res) {
  const url = String(req.query.url || '')
  log('webhook.send', { url })
  try {
    const result = await retry(async () => {
      if (!url) throw new Error('missing url')
      if (process.env.WEBHOOK_MODE === 'offline') {
        const error = new Error('dns failure')
        error.code = 'ENOTFOUND'
        throw error
      }
      return { delivered: true, url }
    })
    res.end(JSON.stringify(result))
  } catch (error) {
    res.statusCode = 502
    res.end(String(error.message))
  }
}

module.exports = { webhook }
