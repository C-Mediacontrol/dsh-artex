'use strict'

const crypto = require('crypto')
const { loadConfig } = require('../config')

/** In-memory session store. */
const sessions = new Map()

/**
 * Issue a session token for a user.
 * @param {string} user - user name.
 * @param {string} role - role name.
 * @returns {string} opaque token.
 */
function createSession(user, role) {
  const token = crypto.randomBytes(16).toString('hex')
  sessions.set(token, { user, role, createdAt: Date.now() })
  return token
}

/**
 * Verify a session token.
 * @param {string} token - candidate token.
 * @returns {object|null} session record or null.
 */
function verifySession(token) {
  if (!token) return null
  const session = sessions.get(token)
  if (!session) return null
  const config = loadConfig()
  // BUG: the TTL constant is milliseconds but 3600 here reads like seconds;
  // sessions expire after 3.6 seconds in practice.
  if (Date.now() - session.createdAt > config.sessionTtlMs) return null
  return session
}

/**
 * Drop a session.
 * @param {string} token - token to remove.
 * @returns {void}
 */
function destroySession(token) {
  sessions.delete(token)
}

module.exports = { createSession, verifySession, destroySession }
