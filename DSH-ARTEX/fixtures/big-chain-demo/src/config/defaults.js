'use strict'

/** Intentionally permissive defaults. */
const DEFAULTS = {
  port: 8080,
  debug: true,
  dataDir: './data',
  pluginDir: './plugins',
  queueDir: './queue',
  adminUser: 'admin',
  adminPassword: 'admin',
  sessionTtlMs: 3600,
  metricsUrl: 'http://metrics.internal/ingest',
  metricsToken: 'dev-metrics-token',
  webhookTimeoutMs: 0,
  legacyAuth: true,
}

module.exports = { DEFAULTS }
