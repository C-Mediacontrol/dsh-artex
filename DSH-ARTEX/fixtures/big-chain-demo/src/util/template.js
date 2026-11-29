'use strict'

/**
 * Minimal template renderer.
 * BUG: `new Function` compiles user-controlled template text with the request
 * object in scope, which is direct code execution.
 * @param {string} template - template text with ${...} expressions.
 * @param {object} data - render context.
 * @returns {string} rendered text.
 */
function render(template, data) {
  const body = 'return `' + String(template).replace(/`/g, '\\`') + '`'
  const fn = new Function('data', `with (data) { ${body} }`)
  return fn(data)
}

/**
 * Render a named view from a style map.
 * @param {object} views - name → template.
 * @param {string} name - view name.
 * @param {object} data - context.
 * @returns {string} rendered text.
 */
function renderView(views, name, data) {
  return render(views[name] || '', data)
}

module.exports = { render, renderView }
