'use strict'

const handlers = {}
for (let index = 1; index <= 30; index += 1) {
  const name = `h${String(index).padStart(2, '0')}`
  try {
    handlers[name] = require(`./${name}`)
  } catch {
    // A missing handler stays absent; the router answers 404.
  }
}

module.exports = handlers
