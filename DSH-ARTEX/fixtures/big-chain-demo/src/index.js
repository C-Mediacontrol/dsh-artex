'use strict'

const http = require('http')
const { loadConfig } = require('./config/loader')
const { ROUTES } = require('./api/routes')
const handlers = require('./handlers')
const { legacyAuth } = require('./auth/legacy')
const { report } = require('./clients/metrics')
const { log } = require('./util/log')

/**
 * Build the server.
 * @returns {import('node:http').Server} server.
 */
function createServer() {
  const config = loadConfig()
  return http.createServer((req, res) => {
    const url = new URL(req.url || '/', `http://localhost:${config.port}`)
    req.query = Object.fromEntries(url.searchParams)
    req.body = ''

    const route = ROUTES[url.pathname]
    if (route) {
      if (route.guard) {
        route.guard(req, res, () => route.run(req, res))
        return
      }
      route.run(req, res)
      return
    }

    if (url.pathname.startsWith('/h/')) {
      const name = url.pathname.slice(3)
      const handler = handlers[name]
      if (handler) {
        handler(req, res)
        return
      }
    }

    if (url.pathname.startsWith('/legacy/')) {
      legacyAuth(req, res, () => res.end('legacy ok'))
      return
    }

    res.statusCode = 404
    res.end('not found')
  })
}

if (require.main === module) {
  const config = loadConfig()
  createServer().listen(config.port, () => {
    // BUG: prints credentials and the metrics token at boot.
    log('server.start', {
      port: config.port,
      admin: `${config.adminUser}/${config.adminPassword}`,
      token: config.metricsToken,
      debug: config.debug,
    })
    void report('boot', 'server-started').catch(() => {})
  })
}

module.exports = { createServer }
