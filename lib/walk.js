/**
 * Workspace tree walking for snapshots and restores.
 *
 * The walk is metadata-only: it never reads file contents. Content is read by
 * the snapshot writer one file at a time, so a huge workspace never lands in
 * memory at once, and a job can stop between files.
 */
import { readdir, lstat } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { CancelledError } from './jobs.js'

/** Turn user-visible exclude rules into matchers. */
export function compileExcludes(rules, includeAll) {
  if (includeAll === true) return { test: () => false }
  const list = Array.isArray(rules) ? rules : []
  const names = new Set()
  const prefixes = []
  const globs = []
  for (const raw of list) {
    const rule = String(raw).trim().replace(/\\/g, '/').replace(/^\.\//, '')
    if (rule === '') continue
    if (rule.includes('/')) {
      prefixes.push(rule.endsWith('/') ? rule : `${rule}/`)
    } else if (rule.includes('*') || rule.includes('?')) {
      const escaped = rule.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
      globs.push(new RegExp(`^${escaped}$`, 'i'))
    } else {
      names.add(rule.toLowerCase())
    }
  }
  return {
    test(relPath, name) {
      const normalized = relPath.replace(/\\/g, '/')
      const lowerName = String(name).toLowerCase()
      if (names.has(lowerName)) return true
      for (const prefix of prefixes) {
        if (normalized.toLowerCase().startsWith(prefix.toLowerCase())) return true
      }
      for (const glob of globs) {
        if (glob.test(name)) return true
      }
      return false
    },
  }
}

/**
 * Walk one directory tree without reading contents.
 *
 * @param {string} root absolute workspace root
 * @param {object} options { excludes, includeAll, maxFileBytes, job, maxEntries }
 */
export async function walkTree(root, options = {}) {
  const matcher = compileExcludes(options.excludes ?? [], options.includeAll === true)
  const maxFileBytes = Number(options.maxFileBytes ?? 0)
  const job = options.job ?? null
  const maxEntries = Number(options.maxEntries ?? 200000)
  const files = []
  const dirs = ['']
  const skipped = []
  let excluded = 0

  async function visit(directory, relDirectory) {
    if (job !== null) job.step()
    if (files.length + dirs.length > maxEntries) {
      skipped.push({ rel: relDirectory, reason: 'too-many-entries' })
      return
    }
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch (error) {
      skipped.push({ rel: relDirectory, reason: error?.code ?? 'read-failed' })
      return
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : 1))
    for (const entry of entries) {
      if (job !== null) job.step()
      const rel = relDirectory === '' ? entry.name : `${relDirectory}/${entry.name}`
      const abs = join(directory, entry.name)
      if (typeof options.skip === 'function' && options.skip(abs, rel) === true) {
        excluded += 1
        if (typeof options.onSkip === 'function') options.onSkip(abs, rel)
        continue
      }
      if (matcher.test(rel, entry.name)) {
        excluded += 1
        continue
      }
      if (entry.isSymbolicLink()) {
        skipped.push({ rel, reason: 'symlink' })
        continue
      }
      if (entry.isDirectory()) {
        dirs.push(rel)
        await visit(abs, rel)
        continue
      }
      if (!entry.isFile()) {
        skipped.push({ rel, reason: 'not-a-file' })
        continue
      }
      let info
      try {
        info = await lstat(abs)
      } catch (error) {
        skipped.push({ rel, reason: error?.code ?? 'stat-failed' })
        continue
      }
      if (maxFileBytes > 0 && info.size > maxFileBytes) {
        skipped.push({ rel, reason: 'too-large', size: info.size })
        continue
      }
      files.push({
        rel,
        abs,
        size: info.size,
        mtimeMs: Math.round(info.mtimeMs),
        btimeMs: Math.round(info.birthtimeMs || 0),
        mode: info.mode & 0o777,
      })
    }
  }

  await visit(root, '')
  return { root, files, dirs, skipped, excluded }
}

/** Relative path with forward slashes for manifests. */
export function toRel(root, abs) {
  return relative(root, abs).split(sep).join('/')
}

export { CancelledError }
