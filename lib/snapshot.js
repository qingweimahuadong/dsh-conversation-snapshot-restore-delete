/**
 * Snapshot capture and restore.
 *
 * Capture: metadata walk first, then content one file at a time; unchanged
 * files reuse the previous manifest's blob id, so a later snapshot only pays
 * for what actually changed.
 *
 * Restore: files missing or differing are written back from blobs, and every
 * restored file is re-hashed to prove the result. A restore NEVER deletes
 * anything by default. Files created after the snapshot are only removed when
 * the caller explicitly asks for it (`deleteCreated: true`), and even then:
 *   - only files this conversation (or one of its sub-conversations) actually
 *     wrote are candidates - unrelated workspace files are never touched;
 *   - the mtime gate skips anything older than the snapshot;
 *   - files inside installed plugin source directories are skipped;
 *   - a hard cap refuses to move more than `restoreMaxDelete` files / bytes.
 */
import { lstat, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import { CancelledError } from './jobs.js'
import {
  dshHome, ensureDir, errorMessage, formatBytes, inside, isAbsolutePath, isPluginPath, isProtectedPath,
  newId, normalizePath, protectedRoots, resolveInside, sha256, statSafe, toNumber, TRASH_BATCH_THRESHOLD,
  yieldToEventLoop, YIELD_EVERY,
} from './util.js'
import {
  descendantsOf, extractTraces, listSessions, ownerMeta, ownershipFor, readEvents,
} from './sessions.js'
import { countTree, walkTree } from './walk.js'

const MAX_REPORTED = 400
const CREATED_GATE_MS = 5000
const MAX_CREATED_SAMPLE = 30
const MAX_TOP_DIRS = 8
const MAX_TRACKED_SESSIONS = 50
const MAX_TRACKED_PATHS = 5000
const FALLBACK_MAX_DELETE = 300
const FALLBACK_MAX_DELETE_BYTES = 500 * 1024 * 1024

function previousManifest(store, workspacePath, excludeSnapshotId) {
  const rows = store.snapshotsForWorkspace(workspacePath)
    .filter(item => item.id !== excludeSnapshotId && item.status !== 'failed')
    .sort((a, b) => b.createdAt - a.createdAt)
  for (const row of rows) {
    // The manifest is read lazily by the capture; this only picks the candidate.
    return row
  }
  return null
}

/**
 * Take one snapshot for a session.
 *
 * @param {object} ctx host context
 * @param {object} store Store instance
 * @param {object} jobs Jobs instance
 * @param {object} session live Session (has .header)
 * @param {object} options { reason }
 */
export async function captureSnapshot(ctx, store, jobs, session, options = {}) {
  const cwd = session?.header?.cwd
  const sessionId = String(session?.header?.id ?? session?.id ?? '')
  if (typeof cwd !== 'string' || cwd === '' || sessionId === '') return null
  const home = normalizePath(dshHome())
  if (!isAbsolutePath(cwd) || normalizePath(cwd) === home || inside(home, cwd)) {
    return null
  }
  const info = await stat(cwd).catch(() => null)
  if (info === null || !info.isDirectory()) return null

  const settings = store.settings
  const job = jobs.create('snapshot', ['ledger', 'walk', 'content', 'finish'], { sessionId, cwd })
  const id = newId('snap')
  const warnings = []
  try {
    // 1. DSH ledger (small, captured before the conversation writes anything else).
    jobs.begin(job, 'ledger')
    const { captureLedger } = await import('./ledger.js')
    let ledger = null
    try {
      ledger = await captureLedger(ctx)
    } catch (error) {
      warnings.push(`ledger: ${errorMessage(error)}`)
    }
    if (ledger !== null) await store.writeLedger(id, ledger)

    // 2. Metadata walk.
    jobs.begin(job, 'walk')
    const tree = await walkTree(cwd, {
      excludes: settings.excludes,
      includeAll: settings.includeAll,
      maxFileBytes: settings.maxFileBytes,
      job,
      skip: isPluginPath,
    })
    job.total = tree.files.length

    // 3. Content, reused from the previous manifest when unchanged.
    jobs.begin(job, 'content', tree.files.length)
    const prevRow = previousManifest(store, cwd, null)
    const prevManifest = prevRow === null ? null : await store.readManifest(prevRow.id)
    const prevFiles = prevManifest?.files ?? {}
    const files = {}
    let bytesRaw = 0
    let bytesStored = 0
    let partial = false
    for (const entry of tree.files) {
      job.step()
      if (settings.maxWorkspaceBytes > 0 && bytesRaw > settings.maxWorkspaceBytes) {
        partial = true
        warnings.push(`超过工作区上限 ${settings.maxWorkspaceBytes} 字节，快照不完整`)
        break
      }
      const previous = prevFiles[entry.rel]
      if (
        previous !== undefined
        && previous.s === entry.size
        && previous.m === entry.mtimeMs
        && typeof previous.b === 'string'
        && (await store.hasBlob(previous.b))
      ) {
        files[entry.rel] = { s: entry.size, m: entry.mtimeMs, b: previous.b, bt: entry.btimeMs }
        bytesRaw += entry.size
        job.bump(job, 0, entry.rel)
        continue
      }
      let buffer
      try {
        buffer = await readFile(entry.abs)
      } catch (error) {
        warnings.push(`${entry.rel}: ${errorMessage(error)}`)
        tree.skipped.push({ rel: entry.rel, reason: 'read-failed' })
        continue
      }
      const hash = sha256(buffer)
      const stored = await store.putBlob(buffer)
      files[entry.rel] = { s: buffer.length, m: entry.mtimeMs, b: hash, bt: entry.btimeMs }
      bytesRaw += buffer.length
      if (!stored.reused) bytesStored += stored.storedBytes
      job.bump(job, buffer.length, entry.rel)
    }

    const manifest = {
      id,
      sessionId,
      workspacePath: cwd,
      createdAt: Date.now(),
      includeAll: settings.includeAll,
      excludes: [...settings.excludes],
      files,
      dirs: tree.dirs,
      skipped: tree.skipped.slice(0, 2000),
      status: partial ? 'partial' : 'ready',
      bytesRaw,
      bytesStored,
    }
    await store.writeManifest(id, manifest)

    jobs.begin(job, 'finish')
    const record = {
      id,
      sessionId,
      workspacePath: normalizePath(cwd),
      createdAt: Date.now(),
      status: manifest.status,
      files: Object.keys(files).length,
      bytesRaw,
      bytesStored,
      lastActivityAt: Date.now(),
      reason: options.reason ?? 'conversation-start',
      warnings: warnings.slice(0, 20),
    }
    await store.addSnapshot(record)
    await pruneSnapshots(store)
    jobs.finish(job, { snapshotId: id, files: record.files, bytesRaw, bytesStored, status: record.status })
    return record
  } catch (error) {
    if (error instanceof CancelledError) {
      jobs.fail(job, new Error('cancelled'))
    } else {
      jobs.fail(job, error)
      await store.log(`snapshot failed for ${sessionId}: ${errorMessage(error)}`)
    }
    return null
  }
}

/** Keep the newest N snapshots (and days) per workspace. */
export async function pruneSnapshots(store) {
  const settings = store.settings
  const cutoff = settings.keepDays > 0 ? Date.now() - settings.keepDays * 24 * 60 * 60 * 1000 : 0
  for (const workspace of Object.values(store.index.workspaces)) {
    const rows = (workspace.snapshots ?? []).slice().sort((a, b) => b.createdAt - a.createdAt)
    const keep = []
    const drop = []
    rows.forEach((row, index) => {
      const tooOld = cutoff > 0 && row.createdAt < cutoff
      const tooMany = index >= settings.keepSnapshots
      if (tooOld || tooMany) drop.push(row)
      else keep.push(row)
    })
    workspace.snapshots = keep
    for (const row of drop) {
      await store.removeSnapshot(row.id)
    }
  }
}

// ── restore helpers ─────────────────────────────────────────────────────────

/** Relative path with forward slashes, or '' when the path escapes the root. */
function relInside(root, abs) {
  const value = relative(root, abs)
  if (value === '' || value.startsWith('..') || /^[a-zA-Z]:/.test(value)) return ''
  return value.split(sep).join('/')
}

/** `.` for files in the workspace root, otherwise the top-level directory. */
function topDirOf(rel) {
  const index = rel.indexOf('/')
  return index === -1 ? '.' : rel.slice(0, index)
}

/** Count / bytes / top directories / first 30 relative paths of a file list. */
function summarizeCreated(rows) {
  let bytes = 0
  const top = new Map()
  for (const row of rows) {
    const size = Number(row.size) || 0
    bytes += size
    const name = topDirOf(row.rel)
    const bucket = top.get(name)
    if (bucket === undefined) top.set(name, { name, count: 1, bytes: size })
    else {
      bucket.count += 1
      bucket.bytes += size
    }
  }
  const topDirs = [...top.values()]
    .sort((a, b) => b.count - a.count || b.bytes - a.bytes)
    .slice(0, MAX_TOP_DIRS)
  return {
    count: rows.length,
    bytes,
    topDirs,
    sample: rows.slice(0, MAX_CREATED_SAMPLE).map(row => row.rel),
  }
}

function createdLimits(settings) {
  const maxFiles = Math.max(1, Math.floor(toNumber(settings.restoreMaxDelete, FALLBACK_MAX_DELETE)))
  const maxBytes = Math.max(1, Math.floor(toNumber(settings.restoreMaxDeleteBytes, FALLBACK_MAX_DELETE_BYTES)))
  return { maxFiles, maxBytes }
}

/**
 * Paths the snapshot's conversation (and its sub-conversations) actually
 * wrote, according to the stored session events. Nothing else may be treated
 * as "created by this conversation".
 *
 * @returns {Promise<{paths:string[], sessions:number, eventsFound:number}>}
 */
async function collectTrackedPaths(ctx, sessionId, root) {
  const result = { paths: [], sessions: 0, eventsFound: 0 }
  if (typeof sessionId !== 'string' || sessionId === '') return result
  let sessions = []
  try {
    sessions = await listSessions(ctx)
  } catch {
    sessions = []
  }
  let descendants = []
  try {
    descendants = descendantsOf(sessions, sessionId)
  } catch {
    descendants = []
  }
  const ids = [sessionId, ...descendants.map(row => row.id)]
    .filter(id => typeof id === 'string' && id !== '')
  const seen = new Set()
  for (const id of ids.slice(0, MAX_TRACKED_SESSIONS)) {
    let events = []
    try {
      events = await readEvents(ctx, id)
    } catch {
      events = []
    }
    if (!Array.isArray(events) || events.length === 0) continue
    result.eventsFound += 1
    result.sessions += 1
    let traces
    try {
      traces = extractTraces(events)
    } catch {
      continue
    }
    for (const write of traces.writes) {
      const abs = resolveInside(root, write.path)
      if (abs === null) continue
      const key = abs.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      result.paths.push(abs)
      if (result.paths.length >= MAX_TRACKED_PATHS) break
    }
    if (result.paths.length >= MAX_TRACKED_PATHS) break
  }
  return result
}

/**
 * Work out which current files are "created by the snapshot's conversation".
 *
 * Primary source: paths traced from the conversation events that are not in
 * the manifest. Only when no usable event exists at all do we fall back to
 * "every file not in the manifest", still filtered by the mtime gate.
 *
 * @returns {Promise<object>} { mode, candidates, older, protectedRows,
 *   fallbackProtected, trackedSessions }
 */
async function buildCreatedCandidates(ctx, store, manifest, record, root, protectedList, job) {
  const settings = store.settings
  const excludes = manifest.excludes ?? settings.excludes
  const includeAll = manifest.includeAll === true
  const manifestFiles = manifest.files ?? {}
  const snapshotAt = Number.isFinite(manifest.createdAt) ? manifest.createdAt : (Number(record.createdAt) || 0)
  const gate = snapshotAt > 0 ? snapshotAt - CREATED_GATE_MS : 0
  const tracked = await collectTrackedPaths(ctx, record.sessionId, root)
  const result = {
    mode: tracked.eventsFound > 0 ? 'tracked' : 'time-window',
    trackedSessions: tracked.sessions,
    gated: gate > 0,
    candidates: [],
    older: [],
    protectedRows: [],
    fallbackProtected: 0,
  }

  if (result.mode === 'tracked') {
    for (const abs of tracked.paths) {
      job.step()
      const rel = relInside(root, abs)
      if (rel === '') continue
      if (manifestFiles[rel] !== undefined) continue
      if (isPluginPath(abs)) continue
      if (isProtectedPath(abs, protectedList)) {
        result.protectedRows.push({ rel, abs })
        continue
      }
      const info = await statSafe(abs)
      if (info === null || !info.isFile()) continue
      const row = { rel, abs, size: info.size, mtimeMs: Math.round(info.mtimeMs) }
      if (gate > 0 && row.mtimeMs < gate) result.older.push(row)
      else result.candidates.push(row)
    }
    return result
  }

  // Fallback: the conversation has no readable event log (old or deleted
  // session). Every file outside the manifest becomes a candidate, but the
  // mtime gate, protected roots and hard caps still apply, and the UI clearly
  // says it is inferred from modification time.
  const protectedHits = { count: 0 }
  const skip = (abs) => {
    if (isPluginPath(abs)) return true
    if (isProtectedPath(abs, protectedList)) {
      protectedHits.count += 1
      return true
    }
    return false
  }
  const tree = await walkTree(root, {
    excludes,
    includeAll,
    maxFileBytes: settings.maxFileBytes,
    job,
    skip,
  })
  for (const entry of tree.files) {
    job.step()
    if (manifestFiles[entry.rel] !== undefined) continue
    const row = { rel: entry.rel, abs: entry.abs, size: entry.size, mtimeMs: entry.mtimeMs }
    if (gate > 0 && row.mtimeMs < gate) result.older.push(row)
    else result.candidates.push(row)
  }
  result.fallbackProtected = protectedHits.count
  return result
}

/** Ownership fields for the trash entry of a rollback. */
async function resolveRestoreOwner(ctx, record) {
  const sessionId = typeof record.sessionId === 'string' ? record.sessionId : ''
  const title = typeof record.title === 'string' ? record.title : ''
  try {
    return await ownershipFor(ctx, sessionId, { title })
  } catch {
    return { sessionId, title }
  }
}

/** Job result payload: bounded lists plus the created-file summary. */
function buildRestoreResult(report) {
  return {
    restored: report.restored.slice(0, MAX_REPORTED),
    deleted: report.deleted.slice(0, MAX_REPORTED),
    skipped: report.skipped.slice(0, MAX_REPORTED),
    mismatched: report.mismatched.slice(0, MAX_REPORTED),
    errors: report.errors.slice(0, MAX_REPORTED),
    created: report.created,
    verified: report.verified,
    verify: report.verified,
    ms: report.ms,
    counts: {
      restored: report.restored.length,
      deleted: report.deleted.length,
      skipped: report.skipped.length,
      mismatched: report.mismatched.length,
      errors: report.errors.length,
      protected: report.protected.length + (report.created?.protected ?? 0),
    },
  }
}

/**
 * Restore a workspace to one snapshot.
 *
 * Never destroys anything unless `options.deleteCreated === true`. Call with
 * `options.previewOnly === true` to get the plan + created-file summary without
 * writing a single byte.
 *
 * @param {object} ctx host context
 * @param {object} store Store
 * @param {object} jobs Jobs
 * @param {string} snapshotId
 * @param {object} options { deleteCreated, previewOnly }
 * @returns {Promise<object>} restore report (with a `created` summary)
 */
export async function restoreSnapshot(ctx, store, jobs, snapshotId, options = {}) {
  const record = store.getSnapshot(snapshotId)
  if (record === null) throw new Error('快照不存在')
  const manifest = await store.readManifest(snapshotId)
  if (manifest === null) throw new Error('快照清单缺失')
  const root = normalizePath(manifest.workspacePath)
  const rootInfo = await stat(root).catch(() => null)
  if (rootInfo === null || !rootInfo.isDirectory()) throw new Error('工作目录不存在，无法还原')

  const previewOnly = options.previewOnly === true
  const deleteCreated = options.deleteCreated === true
  const startedAt = Date.now()
  const job = jobs.create(
    previewOnly ? 'restore-preview' : 'restore',
    previewOnly ? ['walk', 'plan', 'prepare'] : ['walk', 'plan', 'prepare', 'write', 'delete', 'verify'],
    { snapshotId },
  )
  const report = {
    snapshotId,
    sessionId: typeof record.sessionId === 'string' ? record.sessionId : '',
    previewOnly,
    restored: [],
    deleted: [],
    skipped: [],
    mismatched: [],
    errors: [],
    protected: [],
    created: null,
    restoreCount: 0,
    verified: true,
    ms: 0,
  }
  try {
    const settings = store.settings
    const excludes = manifest.excludes ?? settings.excludes
    const includeAll = manifest.includeAll === true
    const protectedList = await protectedRoots()
    const manifestFiles = Object.entries(manifest.files ?? {})
    const dirs = Array.isArray(manifest.dirs) ? manifest.dirs : []

    // 1. Plan the manifest files. Protected plugin directories and symlinks are
    //    never written back.
    jobs.begin(job, 'walk')
    jobs.begin(job, 'plan', manifestFiles.length)
    const writes = []
    let existingManifest = 0
    for (const [rel, entry] of manifestFiles) {
      job.step()
      const abs = join(root, rel)
      if (isPluginPath(abs)) {
        report.skipped.push({ rel, reason: 'plugin' })
        continue
      }
      if (isProtectedPath(abs, protectedList)) {
        report.protected.push({ rel, kind: 'manifest-file' })
        continue
      }
      const info = await lstat(abs).catch(() => null)
      if (info !== null && info.isSymbolicLink()) {
        report.skipped.push({ rel, reason: 'symlink' })
        continue
      }
      if (info === null || !info.isFile()) {
        writes.push({ rel, entry, reason: 'missing' })
        continue
      }
      existingManifest += 1
      if (info.size !== entry.s || Math.round(info.mtimeMs) !== entry.m) {
        let same = false
        try {
          same = sha256(await readFile(abs)) === entry.b
        } catch {
          same = false
        }
        if (!same) writes.push({ rel, entry, reason: 'changed' })
      }
    }
    report.restoreCount = writes.length

    // 2. Files created after the snapshot: only the ones this conversation
    //    wrote, never the unrelated contents of the workspace.
    jobs.begin(job, 'prepare')
    const created = await buildCreatedCandidates(ctx, store, manifest, record, root, protectedList, job)
    let walkedFiles = 0
    if (created.mode === 'tracked') {
      try {
        const counts = await countTree(root, {
          excludes,
          includeAll,
          job,
          skip: abs => isPluginPath(abs) || isProtectedPath(abs, protectedList),
        })
        walkedFiles = counts.files
      } catch {
        walkedFiles = 0
      }
    }
    const candidates = created.candidates.slice().sort((a, b) => (a.rel < b.rel ? -1 : 1))
    const summary = summarizeCreated(candidates)
    const limits = createdLimits(settings)
    const exceedsFiles = summary.count > limits.maxFiles
    const exceedsBytes = summary.bytes > limits.maxBytes
    report.created = {
      mode: created.mode,
      ...summary,
      protected: created.protectedRows.length + created.fallbackProtected,
      protectedSample: created.protectedRows.slice(0, MAX_CREATED_SAMPLE).map(row => row.rel),
      retainedOlder: created.older.length,
      untracked: Math.max(0, walkedFiles - existingManifest - candidates.length - created.older.length),
      trackedSessions: created.trackedSessions,
      limits: {
        maxFiles: limits.maxFiles,
        maxBytes: limits.maxBytes,
        exceedsFiles,
        exceedsBytes,
        exceeds: exceedsFiles || exceedsBytes,
      },
    }

    if (previewOnly) {
      report.ms = Date.now() - startedAt
      jobs.finish(job, buildRestoreResult(report))
      await store.log(`restore preview ${snapshotId}: mode=${created.mode} walked=${walkedFiles} manifest=${manifestFiles.length} created=${summary.count} bytes=${summary.bytes} older=${created.older.length} protected=${report.created.protected} ms=${report.ms}`)
      return report
    }

    // Hard cap: refuse before touching the disk, with a summary the UI shows.
    if (deleteCreated && report.created.limits.exceeds) {
      const error = new Error(
        `这次要删除 ${summary.count} 个文件（约 ${formatBytes(summary.bytes)}），`
        + `超过单次回滚上限（${limits.maxFiles} 个 / ${formatBytes(limits.maxBytes)}）。`
        + '请先在设置里调高上限，或先手动清理；也可以只还原文件、不删除新建文件。',
      )
      error.code = 'restore-limit'
      error.details = { created: report.created }
      throw error
    }

    // 3. Write back missing / differing manifest files.
    jobs.begin(job, 'write', writes.length)
    for (const dir of dirs) {
      if (dir === '') continue
      try {
        await ensureDir(join(root, dir))
      } catch {
        /* a missing dir fails the file write below with a clearer message */
      }
    }
    let written = 0
    for (const write of writes) {
      job.step()
      const abs = join(root, write.rel)
      try {
        const buffer = await store.readBlob(write.entry.b)
        await ensureDir(dirname(abs))
        const temp = `${abs}.dsh-restore-${Date.now()}.tmp`
        await writeFile(temp, buffer)
        await rename(temp, abs)
        report.restored.push({ rel: write.rel, reason: write.reason })
      } catch (error) {
        report.errors.push({ rel: write.rel, message: errorMessage(error) })
      }
      written += 1
      job.bump(job, write.entry.s, write.rel)
      if (written % YIELD_EVERY === 0) await yieldToEventLoop()
    }

    // 4. Optionally move created files to trash - only after the explicit
    //    opt-in, and as one batch entry above the threshold.
    if (deleteCreated) {
      jobs.begin(job, 'delete', candidates.length)
      const owner = await resolveRestoreOwner(ctx, record)
      if (candidates.length > TRASH_BATCH_THRESHOLD) {
        const rows = candidates.map(row => ({ abs: row.abs, rel: row.rel, size: row.size }))
        try {
          const entry = await store.trashAddBatch(rows, 'restore-created-batch', {
            origin: root,
            name: `restore-batch-${snapshotId}`,
            snapshotId,
            ...ownerMeta(owner),
          }, {
            onItem: (done, totalCount, rel) => {
              job.step()
              jobs.bump(job, 0, rel)
            },
          })
          report.batchTrashId = entry.id
          for (const row of rows) report.deleted.push({ rel: row.rel })
        } catch (error) {
          report.errors.push({ rel: '', message: errorMessage(error) })
        }
      } else {
        let processed = 0
        for (const row of candidates) {
          job.step()
          try {
            await store.trashAdd(row.abs, 'restore-created', {
              name: `restore-${row.rel}`,
              snapshotId,
              ...ownerMeta(owner),
            })
            report.deleted.push({ rel: row.rel })
          } catch (error) {
            report.errors.push({ rel: row.rel, message: errorMessage(error) })
          }
          processed += 1
          job.bump(job, 0, row.rel)
          if (processed % YIELD_EVERY === 0) await yieldToEventLoop()
        }
      }
    } else {
      // Default: created files are kept. The report says how many were kept.
      for (const row of candidates.slice(0, MAX_REPORTED)) {
        report.skipped.push({ rel: row.rel, reason: 'kept-created' })
      }
    }

    // 5. Verify every restored file by hash.
    jobs.begin(job, 'verify', manifestFiles.length)
    let verified = 0
    for (const [rel, entry] of manifestFiles) {
      job.step()
      const abs = join(root, rel)
      if (isPluginPath(abs) || isProtectedPath(abs, protectedList)) {
        job.bump(job)
        continue
      }
      try {
        const buffer = await readFile(abs)
        if (sha256(buffer) !== entry.b) {
          report.mismatched.push({ rel })
          report.verified = false
        }
      } catch {
        report.mismatched.push({ rel })
        report.verified = false
      }
      verified += 1
      job.bump(job)
      if (verified % YIELD_EVERY === 0) await yieldToEventLoop()
    }

    report.ms = Date.now() - startedAt
    await store.patchSnapshot(snapshotId, { restoredAt: Date.now(), verify: report.verified ? 'ok' : 'mismatch' })
    if (store.settings.autoDeleteSnapshotAfterRestore === true) {
      await store.removeSnapshot(snapshotId)
    }
    jobs.finish(job, buildRestoreResult(report))
    // Structural telemetry only: counts and timing, never file content.
    await store.log(`restore ${snapshotId}: mode=${created.mode} walked=${walkedFiles} manifest=${manifestFiles.length} extras=${candidates.length} bytes=${summary.bytes} older=${created.older.length} protected=${report.created.protected} trashed=${report.deleted.length} restored=${report.restored.length} errors=${report.errors.length} ms=${report.ms}`)
    return report
  } catch (error) {
    jobs.fail(job, error)
    throw error
  }
}

/** Delete a snapshot record and its blobs (when no other manifest references them). */
export async function deleteSnapshot(store, snapshotId) {
  await store.removeSnapshot(snapshotId)
  return true
}

/** Find the snapshot whose session last touched a workspace. */
export function latestUndoableSnapshot(store, workspacePath) {
  const rows = store.snapshotsForWorkspace(workspacePath)
    .filter(item => item.undoneAt === undefined || item.undoneAt === null)
    .sort((a, b) => b.createdAt - a.createdAt)
  return rows.length === 0 ? null : rows[0]
}
