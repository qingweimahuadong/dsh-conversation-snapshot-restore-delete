/**
 * Snapshot capture and restore.
 *
 * Capture: metadata walk first, then content one file at a time; unchanged
 * files reuse the previous manifest's blob id, so a later snapshot only pays
 * for what actually changed.
 *
 * Restore: files missing or differing are written back from blobs, files
 * created after the snapshot are moved to trash (never deleted in place), and
 * every restored file is re-hashed to prove the result.
 */
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { CancelledError } from './jobs.js'
import {
  dshHome, ensureDir, errorMessage, inside, isAbsolutePath, isPluginPath, newId, normalizePath, sha256,
} from './util.js'
import { ownerMeta, ownershipFor } from './sessions.js'
import { walkTree } from './walk.js'

const MAX_REPORTED = 400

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

/**
 * Restore a workspace to one snapshot.
 *
 * @param {object} ctx host context
 * @param {object} store Store
 * @param {object} jobs Jobs
 * @param {string} snapshotId
 * @param {object} options { deleteCreated, verify }
 */
export async function restoreSnapshot(ctx, store, jobs, snapshotId, options = {}) {
  const record = store.getSnapshot(snapshotId)
  if (record === null) throw new Error('快照不存在')
  const manifest = await store.readManifest(snapshotId)
  if (manifest === null) throw new Error('快照清单缺失')
  const root = manifest.workspacePath
  const rootInfo = await stat(root).catch(() => null)
  if (rootInfo === null || !rootInfo.isDirectory()) throw new Error('工作目录不存在，无法还原')

  const job = jobs.create('restore', ['walk', 'plan', 'write', 'verify'], { snapshotId })
  const report = { restored: [], deleted: [], skipped: [], mismatched: [], errors: [], verified: true }
  try {
    jobs.begin(job, 'walk')
    const tree = await walkTree(root, {
      excludes: manifest.excludes ?? store.settings.excludes,
      includeAll: manifest.includeAll === true,
      maxFileBytes: store.settings.maxFileBytes,
      job,
      skip: isPluginPath,
    })
    const currentByRel = new Map(tree.files.map(entry => [entry.rel, entry]))

    jobs.begin(job, 'plan', Object.keys(manifest.files).length)
    const writes = []
    for (const [rel, entry] of Object.entries(manifest.files)) {
      job.step()
      const current = currentByRel.get(rel)
      if (current === undefined) {
        writes.push({ rel, entry, reason: 'missing' })
      } else if (current.size !== entry.s || current.mtimeMs !== entry.m) {
        let same = false
        try {
          const buffer = await readFile(join(root, rel))
          same = sha256(buffer) === entry.b
        } catch {
          same = false
        }
        if (!same) writes.push({ rel, entry, reason: 'changed' })
      }
      job.bump(job)
    }

    const extras = tree.files.filter(entry => manifest.files[entry.rel] === undefined)
    const dirs = Array.isArray(manifest.dirs) ? manifest.dirs : []

    jobs.begin(job, 'write', writes.length)
    for (const dir of dirs) {
      if (dir === '') continue
      try {
        await ensureDir(join(root, dir))
      } catch {
        /* a missing dir fails the file write below with a clearer message */
      }
    }
    for (const write of writes) {
      job.step()
      const abs = join(root, write.rel)
      if (isPluginPath(abs)) continue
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
      job.bump(job, write.entry.s, write.rel)
    }

    if (options.deleteCreated === true) {
      // Files created after the snapshot are moved to trash, attributed to the
      // conversation that snapshot belongs to, so the trash groups them.
      let restoreOwner = null
      const ownerForRestore = async () => {
        if (restoreOwner !== null) return restoreOwner
        const sessionId = typeof record.sessionId === 'string' ? record.sessionId : ''
        const fallbackTitle = typeof record.title === 'string' ? record.title : ''
        try {
          restoreOwner = await ownershipFor(ctx, sessionId, { title: fallbackTitle })
        } catch {
          restoreOwner = { sessionId, title: fallbackTitle }
        }
        return restoreOwner
      }
      for (const extra of extras) {
        job.step()
        try {
          const owner = await ownerForRestore()
          await store.trashAdd(extra.abs, 'restore-created', {
            name: `restore-${extra.rel}`,
            snapshotId,
            ...ownerMeta(owner),
          })
          report.deleted.push({ rel: extra.rel })
        } catch (error) {
          report.errors.push({ rel: extra.rel, message: errorMessage(error) })
        }
      }
    } else {
      report.skipped.push(...extras.map(entry => ({ rel: entry.rel, reason: 'kept-created' })))
    }

    jobs.begin(job, 'verify', Object.keys(manifest.files).length)
    for (const [rel, entry] of Object.entries(manifest.files)) {
      job.step()
      if (isPluginPath(join(root, rel))) {
        job.bump(job)
        continue
      }
      try {
        const buffer = await readFile(join(root, rel))
        if (sha256(buffer) !== entry.b) {
          report.mismatched.push({ rel })
          report.verified = false
        }
      } catch {
        report.mismatched.push({ rel })
        report.verified = false
      }
      job.bump(job)
    }

    await store.patchSnapshot(snapshotId, { restoredAt: Date.now(), verify: report.verified ? 'ok' : 'mismatch' })
    if (store.settings.autoDeleteSnapshotAfterRestore === true) {
      await store.removeSnapshot(snapshotId)
    }
    jobs.finish(job, {
      restored: report.restored.slice(0, MAX_REPORTED),
      deleted: report.deleted.slice(0, MAX_REPORTED),
      skipped: report.skipped.slice(0, MAX_REPORTED),
      mismatched: report.mismatched.slice(0, MAX_REPORTED),
      errors: report.errors.slice(0, MAX_REPORTED),
      verified: report.verified,
      counts: {
        restored: report.restored.length,
        deleted: report.deleted.length,
        skipped: report.skipped.length,
        mismatched: report.mismatched.length,
        errors: report.errors.length,
      },
    })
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
