/**
 * Target enumeration shared by the profiles' `scopeFor(target)`.
 *
 * A task's coverage denominator is the set of scope rows that resolve to a real
 * entity, so a new task needs its units registered up front instead of waiting
 * for a worker to happen to report them:
 *
 * - the walk is recursive and deterministic (directory entries sorted by name);
 * - VCS data, dependencies and build output (`.git`/`node_modules`/`dist`/
 *   `build`) are never coverage units;
 * - keys are **relative to the target** and always use `/`, matching the key a
 *   worker writes through `explore_upsert_entity` (prompts tell it to use a
 *   path relative to the target directory);
 * - the result is capped at {@link SCOPE_LIMIT} rows.
 *
 * Node builtins only: the plugin stays dependency-free.
 */
import { readdir, stat } from 'node:fs/promises'
import path from 'node:path'

/** Maximum scope rows one task may register; keeps a huge tree bounded. */
export const SCOPE_LIMIT = 2000

/** Directory names that are never walked (VCS, dependencies, build output). */
export const IGNORED_DIRECTORIES = Object.freeze(['.git', 'node_modules', 'dist', 'build'])

/**
 * Normalize one key to the kernel's `/` separator form.
 * @param {string} value - path fragment.
 * @returns {string} normalized fragment.
 */
function normalizeKey(value) {
  return String(value ?? '').replace(/\\/g, '/')
}

/**
 * Normalize an extension filter to lowercase dot-prefixed names.
 * @param {unknown} extensions - caller extensions such as `md` or `.md`.
 * @returns {string[]|null} normalized filter, or null for “any file”.
 */
function normalizeExtensions(extensions) {
  if (!Array.isArray(extensions) || extensions.length === 0) return null
  return extensions
    .map((value) => String(value ?? '').trim().toLowerCase())
    .filter(Boolean)
    .map((value) => (value.startsWith('.') ? value : `.${value}`))
}

/**
 * Recursively collect matching regular files under one directory.
 *
 * Unreadable directories are skipped instead of failing the whole walk: a
 * permission error on one subtree must not erase the coverage units that were
 * readable. Symlinks are not followed (a `Dirent` reports them as links, not
 * directories), which also rules out cycles.
 * @param {string} dir - absolute directory.
 * @param {string[]|null} extensions - extension filter, or null for any file.
 * @param {number} limit - maximum number of files to collect.
 * @param {string[]} out - accumulator of absolute file paths.
 * @returns {Promise<void>} completion.
 */
async function walk(dir, extensions, limit, out) {
  if (out.length >= limit) return
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  entries.sort((left, right) => (
    left.name === right.name ? 0 : (left.name < right.name ? -1 : 1)
  ))
  for (const entry of entries) {
    if (out.length >= limit) return
    if (entry.isDirectory()) {
      if (IGNORED_DIRECTORIES.includes(entry.name)) continue
      await walk(path.join(dir, entry.name), extensions, limit, out)
      continue
    }
    if (!entry.isFile()) continue
    if (extensions) {
      const extension = path.extname(entry.name).toLowerCase()
      if (!extensions.includes(extension)) continue
    }
    out.push(path.join(dir, entry.name))
  }
}

/**
 * Enumerate the coverage units of one target.
 *
 * A directory yields one row per matching file below it; a file target yields
 * that file's basename (relative to its own directory). A missing/unreadable
 * target throws — `createTask` treats that as “scope enumeration failed” and
 * creates the task with an empty scope instead of blocking it.
 * @param {string} target - directory or file path.
 * @param {object} [options] - enumeration options.
 * @param {string} [options.kind] - scope row kind; defaults to `file`.
 * @param {string[]} [options.extensions] - file extensions to keep; omitted means every file.
 * @param {number} [options.limit] - row cap; defaults to {@link SCOPE_LIMIT}.
 * @returns {Promise<Array<{kind: string, key: string}>>} scope rows.
 */
export async function enumerateScope(target, options = {}) {
  const kind = typeof options.kind === 'string' && options.kind.trim() !== ''
    ? options.kind.trim()
    : 'file'
  const extensions = normalizeExtensions(options.extensions)
  const requested = Number(options.limit)
  const limit = Number.isFinite(requested) && requested > 0
    ? Math.min(SCOPE_LIMIT, Math.trunc(requested))
    : SCOPE_LIMIT
  const raw = String(target ?? '').trim()
  if (raw === '') return []

  const root = path.resolve(raw)
  const info = await stat(root)
  if (info.isFile()) {
    if (extensions && !extensions.includes(path.extname(root).toLowerCase())) return []
    return [{ kind, key: normalizeKey(path.basename(root)) }]
  }
  if (!info.isDirectory()) return []

  const files = []
  await walk(root, extensions, limit, files)

  const scope = []
  const seen = new Set()
  for (const file of files) {
    const key = normalizeKey(path.relative(root, file))
    if (key === '' || seen.has(key)) continue
    seen.add(key)
    scope.push({ kind, key })
    if (scope.length >= limit) break
  }
  return scope
}
