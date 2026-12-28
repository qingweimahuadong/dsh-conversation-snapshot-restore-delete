/**
 * Small filesystem / path / encoding helpers shared by the host half.
 *
 * Rules kept here on purpose:
 *  - every path decision that can delete something goes through inside()/samePath();
 *  - nothing in this module ever reads a session log;
 *  - no third-party dependency, Node built-ins only.
 */
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import {
  copyFile, lstat, mkdir, readFile, readdir, realpath, rename, rm, rmdir, stat, writeFile,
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

/** True for a filesystem root (drive root on Windows, "/" elsewhere). */
export function isFilesystemRoot(value) {
  if (typeof value !== 'string' || value.trim() === '') return false
  const normalized = normalizePath(value).replace(/[\\/]+$/, '')
  if (/^[a-z]:$/i.test(normalized)) return true
  if (!IS_WINDOWS && normalized === '') return true
  return /^[\\/]+$/.test(normalized)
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
      // 只用非递归 rmdir：目录在这期间被别的进程写入时直接失败，绝不连带删除。
      await rmdir(current)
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

// ── 受保护目录 ──────────────────────────────────────────────────────────────
//
// 读 ~/.dsh/profiles/*/package.json 里的 link: / file: 依赖，把链接目标当作受保护
// 目录；~/.dsh/profiles 本身也受保护。回滚、扫描、删除一律跳过这些路径，
// 避免把「正在开发的插件源码 / profile 配置」当成对话产物删掉。
// 大小写不敏感、含子路径；缓存 10 秒（dshHome 变化时立即失效）。

const PROTECTED_TTL_MS = 10_000
let protectedCache = { at: 0, home: '', roots: [] }

/** Path-equal-or-contained test (case-insensitive). Unlike inside(), equal counts. */
export function isInsideOrSame(parent, child) {
  const p = String(parent).toLowerCase().replace(/[\\/]+$/, '')
  const c = String(child).toLowerCase().replace(/[\\/]+$/, '')
  if (p === '' || c === '') return false
  if (c === p) return true
  return c.startsWith(`${p}\\`) || c.startsWith(`${p}/`)
}

/** True when two directories overlap: equal, or one contains the other. */
export function pathsOverlap(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  const a = normalizePath(left).replace(/[\\/]+$/, '')
  const b = normalizePath(right).replace(/[\\/]+$/, '')
  if (a === '' || b === '') return false
  return isInsideOrSame(a, b) || isInsideOrSame(b, a)
}

/**
 * 自动识别的受保护目录清单（绝对路径数组）。
 *
 * @param {{force?: boolean}} [options]
 * @returns {string[]}
 */
export function protectedRoots(options = {}) {
  const home = normalizePath(dshHome())
  const now = Date.now()
  if (
    options.force !== true
    && protectedCache.home === home
    && protectedCache.roots.length > 0
    && now - protectedCache.at < PROTECTED_TTL_MS
  ) {
    return protectedCache.roots
  }
  const roots = []
  const profilesDir = join(home, 'profiles')
  roots.push(profilesDir)
  let names = []
  try {
    names = readdirSyncSafe(profilesDir)
  } catch {
    names = []
  }
  for (const name of names) {
    const profileDir = join(profilesDir, name)
    let raw = null
    try {
      raw = readFileSync(join(profileDir, 'package.json'), 'utf8')
    } catch {
      continue
    }
    let json = null
    try {
      json = JSON.parse(raw)
    } catch {
      continue
    }
    if (json === null || typeof json !== 'object') continue
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      const deps = json[field]
      if (deps === null || typeof deps !== 'object') continue
      for (const spec of Object.values(deps)) {
        if (typeof spec !== 'string') continue
        const match = /^(?:link|file):(.+)$/i.exec(spec.trim())
        if (match === null) continue
        let target = match[1].trim()
        if (target.toLowerCase().startsWith('file://')) {
          try {
            target = fileURLToPath(target)
          } catch {
            target = target.replace(/^file:\/\/+/i, '')
          }
        }
        const abs = isAbsolute(target) ? resolve(target) : resolve(profileDir, target)
        roots.push(normalizePath(abs))
      }
    }
    // README 教的 mklink /J 安装方式不会产生 link: 依赖，但会在
    // profiles/<p>/node_modules/<plugin> 留下 junction/symlink；把它们解析后的
    // 真实目录也加入受保护清单。
    const modulesDir = join(profileDir, 'node_modules')
    let moduleEntries = []
    try {
      moduleEntries = readdirSync(modulesDir, { withFileTypes: true })
    } catch {
      moduleEntries = []
    }
    for (const entry of moduleEntries) {
      if (!entry.isSymbolicLink() && !entry.isDirectory()) continue
      const entryPath = join(modulesDir, entry.name)
      try {
        // Windows 的 junction 在 Node 的 lstat 里可能被报成普通目录，
        // 用 realpath 是否指向别处来判断「这是一个链接」。
        const real = realpathSync.native(entryPath)
        if (normalizePath(real).toLowerCase() === normalizePath(entryPath).toLowerCase()) continue
        roots.push(normalizePath(real))
      } catch {
        /* 单个链接坏掉不影响其它保护项 */
      }
    }
  }
  const seen = new Set()
  const out = []
  for (const root of roots) {
    const key = root.toLowerCase().replace(/[\\/]+$/, '')
    if (key === '' || seen.has(key)) continue
    seen.add(key)
    out.push(root.replace(/[\\/]+$/, ''))
  }
  protectedCache = { at: now, home, roots: out }
  return out
}

/** 该路径是否落在受保护目录内（含目录本身）。 */
export function isProtectedPath(value) {
  const target = normalizePath(value)
  if (target === '') return false
  for (const root of protectedRoots()) {
    if (isInsideOrSame(root, target)) return true
  }
  return false
}

function readdirSyncSafe(directory) {
  try {
    return readdirSync(directory, { withFileTypes: true })
      .filter(entry => entry.isDirectory() || entry.isSymbolicLink())
      .map(entry => entry.name)
  } catch {
    return []
  }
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
