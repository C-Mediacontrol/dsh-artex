'use strict'

const http = require('http')
const { loadConfig } = require('./config')
const routes = require('./api/routes')
const { report } = require('./clients/metrics')

/**
 * Build the HTTP server.
 * @returns {import('node:http').Server} server.
 */
function createServer() {
  const config = loadConfig()
  return http.createServer((req, res) => {
    const url = new URL(req.url || '/', `http://localhost:${config.port}`)
    req.query = Object.fromEntries(url.searchParams)
    req.body = ''
    if (url.pathname === '/login') routes.login(req, res)
    else if (url.pathname === '/debug/login') routes.debugLogin(req, res)
    else if (url.pathname === '/users') routes.listUsers(req, res)
    else if (url.pathname === '/admin/export') routes.adminExport(req, res)
    else if (url.pathname === '/uploads') routes.uploadFile(req, res)
    else {
      res.statusCode = 404
      res.end('not found')
    }
  })
}

if (require.main === module) {
  const config = loadConfig()
  createServer().listen(config.port, () => {
    // BUG: prints the metrics token and admin user at boot.
    console.log(`chain-demo on :${config.port} admin=${config.adminUser} token=${config.metricsToken}`)
    void report('boot', 'server-started').catch(() => {})
  })
}

module.exports = { createServer }
