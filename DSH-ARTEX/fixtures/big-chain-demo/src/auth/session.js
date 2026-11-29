'use strict'

const crypto = require('crypto')
const { loadConfig } = require('../config/loader')

const sessions = new Map()

/**
 * Issue a session token.
 * @param {string} user - user name.
 * @param {string} role - role.
 * @returns {string} token.
 */
function createSession(user, role) {
  const token = crypto.randomBytes(16).toString('hex')
  sessions.set(token, { user, role, createdAt: Date.now() })
  return token
}

/**
 * Verify a token.
 * BUG: tokens compare with `===` (timing), expired sessions are never removed,
 * and TTL is 3.6 seconds because the config value is milliseconds.
 * @param {string} token - candidate.
 * @returns {object|null} session.
 */
function verifySession(token) {
  if (typeof token !== 'string') return null
  const session = sessions.get(token)
  if (!session) return null
  if (Date.now() - session.createdAt > loadConfig().sessionTtlMs) return null
  return session
}

module.exports = { createSession, verifySession, sessions }
