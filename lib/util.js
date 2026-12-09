/**
 * Small filesystem / path / encoding helpers shared by the host half.
 *
 * Rules kept here on purpose:
 *  - every path decision that can delete something goes through inside()/samePath();
 *  - nothing in this module ever reads a session log;
 *  - no third-party dependency, Node built-ins only.
 */
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import {
  copyFile, lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile,
} from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync, gzipSync } from 'node:zlib'

export const IS_WINDOWS = process.platform === 'win32'

/** Absolute DSH home, resolved the same way the harness resolves it. */
export function dshHome() {
  const configured = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  if (configured !== '') return resolve(configured)
  return join(homedir(), '.dsh')
}

/** Plugin data root. */
export function dataDir() {
  return join(dshHome(), 'conversation-snapshot')
}

export function dataPath(...parts) {
  return join(dataDir(), ...parts)
}

/** Default backup root (outside DSH home, so a restore never eats the backups). */
export function defaultBackupRoot() {
  return join(homedir(), 'dsh-backups')
}

export function tempRoot() {
  return join(tmpdir(), 'dsh-conversation-snapshot')
}

export function nowIso() {
  return new Date().toISOString()
}

export function newId(prefix) {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
  return `${prefix}-${stamp}-${randomBytes(3).toString('hex')}`
}

export function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

export function gzip(buffer) {
  return gzipSync(buffer, { level: 6 })
}

export function gunzip(buffer) {
  return gunzipSync(buffer)
}

export function normalizePath(value) {
  if (typeof value !== 'string' || value === '') return ''
  try {
    return resolve(value)
  } catch {
    return value
  }
}

const SELF_MARKER = `${sep}node_modules${sep}dsh-conversation-snapshot-restore-delete`
let cachedPluginRoot = null

/** Real directory of this package (resolves a profile junction). */
export function pluginRoot() {
  if (cachedPluginRoot !== null) return cachedPluginRoot
  const raw = fileURLToPath(new URL('..', import.meta.url))
  try {
    cachedPluginRoot = realpathSync.native(raw).replace(/[\\/]+$/, '')
  } catch {
    cachedPluginRoot = normalizePath(raw).replace(/[\\/]+$/, '')
  }
  return cachedPluginRoot
}

/** True for this plugin's own files, whether loaded from a link or a copy. */
export function isPluginPath(value) {
  const path = normalizePath(value).toLowerCase()
  if (path === '') return false
  const root = pluginRoot().toLowerCase()
  if (path === root || path.startsWith(root + sep)) return true
  return path.includes(SELF_MARKER)
}

// A rollback must never move a file that lives inside an installed plugin's
// source directory. Deleting those broke the profile link and DSH then failed
// with `cannot resolve profile bundle`, so every destructive path consults
// protectedRoots() first.
const PROTECTED_ROOTS_TTL_MS = 10_000
let protectedCache = { home: '', at: 0, roots: [] }

/**
 * Directories that hold installed plugin sources: every absolute `link:` /
 * `file:` dependency target in `~/.dsh/profiles/<name>/package.json`, plus
 * `~/.dsh/profiles` itself. Cached for ten seconds and keyed by DSH home.
 *
 * @returns {Promise<string[]>} normalized absolute paths
 */
export async function protectedRoots(options = {}) {
  const home = dshHome()
  const now = Date.now()
  if (options.force !== true && protectedCache.home === home && now - protectedCache.at < PROTECTED_ROOTS_TTL_MS) {
    return protectedCache.roots
  }
  const roots = new Set()
  const profiles = join(home, 'profiles')
  roots.add(normalizePath(profiles))
  for (const profile of await listDirs(profiles)) {
    const pkg = await readJson(join(profiles, profile, 'package.json'), null)
    const dependencies = pkg !== null && typeof pkg === 'object' ? pkg.dependencies : null
    if (dependencies === null || typeof dependencies !== 'object') continue
    for (const spec of Object.values(dependencies)) {
      if (typeof spec !== 'string') continue
      const match = /^(?:link|file):(.+)$/i.exec(spec.trim())
      if (match === null) continue
      const target = match[1].trim().replace(/^["']|["']$/g, '')
      if (target === '' || !isAbsolute(target)) continue
      roots.add(normalizePath(target))
    }
  }
  protectedCache = { home, at: now, roots: [...roots] }
  return protectedCache.roots
}

/** Drop the protected-root cache (tests and a profile change need this). */
export function invalidateProtectedRoots() {
  protectedCache = { home: '', at: 0, roots: [] }
}

/**
 * `value` is inside one of the protected plugin directories.
 *
 * @param {string} value
 * @param {string[]} [roots] result of protectedRoots(); omitting it uses the
 *   cached list and always protects `~/.dsh/profiles`
 */
export function isProtectedPath(value, roots) {
  const path = normalizePath(value).toLowerCase()
  if (path === '') return false
  const list = Array.isArray(roots) && roots.length > 0
    ? roots
    : [...protectedCache.roots, join(dshHome(), 'profiles')]
  for (const root of list) {
    const key = normalizePath(root).toLowerCase()
    if (key === '') continue
    if (path === key || path.startsWith(key + sep)) return true
  }
  return false
}

/** Let the host answer HTTP requests between two chunks of heavy file work. */
export function yieldToEventLoop() {
  return new Promise(resolvePromise => setImmediate(resolvePromise))
}

/** How many items one operation handles before yielding to the event loop. */
export const YIELD_EVERY = 25

/** Above this many files one operation becomes a single trash batch entry. */
export const TRASH_BATCH_THRESHOLD = 20

/** `child` is strictly inside `parent` (case-insensitive on Windows). */
export function inside(parent, child) {
  if (typeof parent !== 'string' || typeof child !== 'string') return false
  const p = normalizePath(parent).toLowerCase()
  const c = normalizePath(child).toLowerCase()
  if (p === '' || c === '') return false
  if (p === c) return false
  const prefix = p.endsWith(sep) ? p : p + sep
  return c.startsWith(prefix)
}

export function samePath(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  return normalizePath(left).toLowerCase() === normalizePath(right).toLowerCase()
}

export function isAbsolutePath(value) {
  return typeof value === 'string' && isAbsolute(value)
}

/** Resolve a possibly relative path against a base, without requiring existence. */
export function resolveInside(base, value) {
  if (typeof value !== 'string' || value.trim() === '') return null
  const raw = value.trim()
  const abs = isAbsolute(raw) ? resolve(raw) : resolve(base, raw)
  return inside(base, abs) ? abs : null
}

export async function realpathSafe(value) {
  try {
    return await realpath(value)
  } catch {
    return null
  }
}

export async function statSafe(value) {
  try {
    return await stat(value)
  } catch {
    return null
  }
}

export async function lstatSafe(value) {
  try {
    return await lstat(value)
  } catch {
    return null
  }
}

export async function exists(value) {
  try {
    await stat(value)
    return true
  } catch {
    return false
  }
}

export function existsSyncSafe(value) {
  try {
    return existsSync(value)
  } catch {
    return false
  }
}

export async function ensureDir(value) {
  await mkdir(value, { recursive: true })
}

export async function readJson(value, fallback = null) {
  try {
    const text = await readFile(value, 'utf8')
    return JSON.parse(text)
  } catch {
    return fallback
  }
}

export async function readText(value, fallback = null) {
  try {
    return await readFile(value, 'utf8')
  } catch {
    return fallback
  }
}

/** Write JSON via temp file + rename, so a crash never leaves half a document. */
export async function writeJsonAtomic(target, value) {
  await ensureDir(dirname(target))
  const temp = `${target}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(temp, JSON.stringify(value, null, 2), 'utf8')
  await rename(temp, target)
}

export async function writeTextAtomic(target, value) {
  await ensureDir(dirname(target))
  const temp = `${target}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(temp, value, 'utf8')
  await rename(temp, target)
}

export async function listDirs(value) {
  try {
    const entries = await readdir(value, { withFileTypes: true })
    return entries.filter(entry => entry.isDirectory()).map(entry => entry.name)
  } catch {
    return []
  }
}

export function formatBytes(bytes) {
  const value = typeof bytes === 'number' && Number.isFinite(bytes) ? bytes : 0
  if (value < 1024) return `${value} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let size = value / 1024
  let unit = 0
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024
    unit += 1
  }
  return `${size >= 10 ? size.toFixed(0) : size.toFixed(1)} ${units[unit]}`
}

/** Move a file or directory into a trash destination, falling back to copy+delete. */
export async function moveInto(source, destination) {
  await ensureDir(dirname(destination))
  try {
    await rename(source, destination)
    return { moved: true, destination }
  } catch (error) {
    if (error?.code !== 'EXDEV' && error?.code !== 'EPERM' && error?.code !== 'EACCES') {
      throw error
    }
    const info = await lstatSafe(source)
    if (info === null) throw error
    if (info.isDirectory()) {
      await copyDir(source, destination)
      await rm(source, { recursive: true, force: true })
    } else {
      await copyFile(source, destination)
      await rm(source, { force: true })
    }
    return { moved: true, destination }
  }
}

async function copyDir(source, destination) {
  await ensureDir(destination)
  const entries = await readdir(source, { withFileTypes: true })
  for (const entry of entries) {
    const from = join(source, entry.name)
    const to = join(destination, entry.name)
    if (entry.isDirectory()) await copyDir(from, to)
    else if (entry.isFile()) await copyFile(from, to)
  }
}

/** Remove empty parent directories up to (and excluding) a boundary. */
export async function pruneEmptyParents(boundary, from) {
  let current = dirname(from)
  const stop = normalizePath(boundary)
  while (inside(boundary, current) || normalizePath(current) === stop) {
    if (normalizePath(current) === stop) break
    try {
      const entries = await readdir(current)
      if (entries.length > 0) break
      await rm(current, { recursive: true, force: true })
    } catch {
      break
    }
    current = dirname(current)
    if (current === stop) break
  }
}

/** A stable short key for a workspace path (used in the index). */
export function workspaceKey(path) {
  return sha256(Buffer.from(normalizePath(path).toLowerCase(), 'utf8')).slice(0, 16)
}

/** Keep only printable, bounded text for UI-facing fields. */
export function clip(value, max = 200) {
  const text = typeof value === 'string' ? value : ''
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

export function toNumber(value, fallback = 0) {
  const num = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(num) ? num : fallback
}

export function errorMessage(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

export function sleep(ms) {
  return new Promise(resolvePromise => setTimeout(resolvePromise, ms))
}

/** Read a JSON document that is a storage-domain unit; returns null on any problem. */
export async function readJsonSafe(value) {
  return readJson(value, null)
}
