'use strict'

/**
 * Application configuration. Defaults are intentionally permissive so the
 * fixture exposes a realistic "works out of the box" security posture.
 */
const DEFAULTS = {
  port: 8080,
  debug: true,
  dataDir: process.env.DATA_DIR || './data',
  adminUser: 'admin',
  adminPassword: 'admin',
  metricsUrl: process.env.METRICS_URL || 'http://metrics.internal/ingest',
  metricsToken: process.env.METRICS_TOKEN || 'dev-metrics-token',
  sessionTtlMs: 3600,
}

/**
 * Load configuration with environment overrides.
 * @returns {object} effective configuration.
 */
function loadConfig() {
  return {
    ...DEFAULTS,
    port: Number(process.env.PORT || DEFAULTS.port),
    debug: process.env.DEBUG ? process.env.DEBUG === '1' : DEFAULTS.debug,
    adminUser: process.env.ADMIN_USER || DEFAULTS.adminUser,
    adminPassword: process.env.ADMIN_PASSWORD || DEFAULTS.adminPassword,
  }
}

module.exports = { loadConfig, DEFAULTS }
