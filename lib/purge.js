/**
 * Deletion execution: every removal is a move into the plugin trash, then a
 * residue scan proves what is left (if anything).
 */
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { CancelledError } from './jobs.js'
import {
  dshHome, errorMessage, exists, normalizePath, pruneEmptyParents, readJson, statSafe,
} from './util.js'
import { attachmentPaths, residueScan } from './residue.js'
import { readEvents } from './sessions.js'

function service(ctx, name) {
  try {
    return ctx.get(name)
  } catch {
    return undefined
  }
}

const MAX_ITEMS = 5000

/**
 * Execute a deletion plan.
 *
 * @param {object} ctx
 * @param {object} store
 * @param {object} jobs
 * @param {object} plan from buildDeletionPlan
 * @param {object} selection { files: string[] (absolute paths), attachments: boolean, schedules: boolean }
 */
export async function purgeSession(ctx, store, jobs, plan, selection = {}) {
  const sessionId = plan.session.id
  const job = jobs.create('delete', ['detach', 'records', 'files', 'attachments', 'verify'], { sessionId })
  const report = { removed: [], errors: [], residue: null }
  try {
    // Live sessions are detached first so the store stops writing into a
    // directory that is about to disappear.
    jobs.begin(job, 'detach')
    if (plan.session.live === true || plan.session.running === true) {
      await detachLive(ctx, sessionId)
    }

    jobs.begin(job, 'records')
    await detachWorkspace(ctx, plan, report)
    if (selection.schedules !== false) await removeSchedules(ctx, plan, report)

    const workspaceId = Array.isArray(plan.records.workspaceIds) && plan.records.workspaceIds.length > 0
      ? String(plan.records.workspaceIds[0]?.id ?? '')
      : ''
    const title = typeof plan.session.title === 'string' ? plan.session.title : ''
    for (const directory of plan.records.directories) {
      job.step()
      try {
        await store.trashAdd(directory, 'session-log', { name: `session-${sessionId}`, sessionId, workspaceId, title })
        report.removed.push({ kind: 'session-log', path: directory })
      } catch (error) {
        report.errors.push({ kind: 'session-log', path: directory, message: errorMessage(error) })
      }
    }
    if (typeof plan.records.projcache === 'string') {
      job.step()
      try {
        await store.trashAdd(plan.records.projcache, 'projcache', { name: `cache-${sessionId}`, sessionId, workspaceId, title })
        report.removed.push({ kind: 'projcache', path: plan.records.projcache })
      } catch (error) {
        report.errors.push({ kind: 'projcache', path: plan.records.projcache, message: errorMessage(error) })
      }
    }

    jobs.begin(job, 'files', Math.min(MAX_ITEMS, Array.isArray(selection.files) ? selection.files.length : 0))
    const roots = new Set(plan.records.directories.map(directory => normalizePath(directory)))
    for (const path of (selection.files ?? []).slice(0, MAX_ITEMS)) {
      job.step()
      try {
        if (!(await exists(path))) continue
        await store.trashAdd(path, 'created-file', { name: `file-${path.split(/[\\/]/).pop()}`, sessionId })
        report.removed.push({ kind: 'file', path })
        const cwd = plan.session.cwd
        if (typeof cwd === 'string' && cwd !== '') await pruneEmptyParents(cwd, path)
      } catch (error) {
        report.errors.push({ kind: 'file', path, message: errorMessage(error) })
      }
      job.bump(job, 0, path)
    }

    jobs.begin(job, 'attachments')
    if (selection.attachments !== false) {
      for (const object of plan.attachments.objects) {
        job.step()
        if (object.shared === true) continue
        try {
          if (!(await exists(object.path))) continue
          await store.trashAdd(object.path, 'attachment', { name: `attachment-${object.id}`, sessionId })
          report.removed.push({ kind: 'attachment', path: object.path })
        } catch (error) {
          report.errors.push({ kind: 'attachment', path: object.path, message: errorMessage(error) })
        }
      }
    }

    jobs.begin(job, 'verify')
    const residue = await residueScan(ctx, store, plan)
    report.residue = residue
    try {
      ctx.emit?.('api-session/removed', sessionId)
    } catch {
      /* best effort */
    }
    const result = {
      ok: report.errors.length === 0,
      removed: report.removed.slice(0, 400),
      errors: report.errors.slice(0, 100),
      residue,
      counts: {
        removed: report.removed.length,
        errors: report.errors.length,
        residue: residue.items.length,
      },
    }
    jobs.finish(job, result)
    await store.log(`delete ${sessionId}: removed=${report.removed.length} errors=${report.errors.length} residue=${residue.items.length}`)
    return result
  } catch (error) {
    if (error instanceof CancelledError) jobs.fail(job, new Error('cancelled'))
    else jobs.fail(job, error)
    throw error
  }
}

async function detachWorkspace(ctx, plan, report) {
  const registry = service(ctx, 'workspaceRegistry')
  if (registry === undefined) return
  const sessionId = plan.session.id
  try {
    if (typeof registry.unarchiveSession === 'function') registry.unarchiveSession(sessionId)
  } catch (error) {
    report.errors.push({ kind: 'unarchive', message: errorMessage(error) })
  }
  try {
    if (typeof registry.unpinSession === 'function') registry.unpinSession(sessionId)
  } catch (error) {
    report.errors.push({ kind: 'unpin', message: errorMessage(error) })
  }
  try {
    if (typeof registry.list === 'function') {
      for (const workspace of registry.list()) {
        if (!Array.isArray(workspace?.sessionIds) || !workspace.sessionIds.includes(sessionId)) continue
        if (typeof workspace.detachSession === 'function') {
          await workspace.detachSession(sessionId)
          report.removed.push({ kind: 'workspace-entry', path: workspace.path })
        }
      }
    }
  } catch (error) {
    report.errors.push({ kind: 'detach', message: errorMessage(error) })
  }
}

async function removeSchedules(ctx, plan, report) {
  const schedule = service(ctx, 'schedule')
  if (schedule === undefined || typeof schedule.edit !== 'function') return
  for (const task of plan.records.schedules) {
    try {
      await schedule.edit({ id: task.id, action: 'delete' })
      report.removed.push({ kind: 'schedule', id: task.id })
    } catch (error) {
      report.errors.push({ kind: 'schedule', id: task.id, message: errorMessage(error) })
    }
  }
}

/** Stop and release a live session before its files are removed. */
export async function detachLive(ctx, sessionId) {
  const persistence = service(ctx, 'sessionPersistence')
  try {
    await persistence?.flush?.()
  } catch {
    /* flush is best effort */
  }
  try {
    const sessions = service(ctx, 'sessions')
    const agents = service(ctx, 'agents')
    const session = sessions?.get?.(sessionId)
    if (session !== undefined) {
      const entry = sessions.liveEntryFor?.(session)
      if (entry !== undefined) sessions.detachEntered?.(entry)
    }
    const agentEntry = agents?.store?.get?.(sessionId)
    if (agentEntry !== undefined) agents.detachEntered?.(agentEntry)
  } catch {
    /* internal seams vary by version; deletion still proceeds */
  }
}

/** Undo one conversation: restore the workspace, then delete its records. */
export async function undoSession(ctx, store, jobs, snapshotId) {
  const { restoreSnapshot } = await import('./snapshot.js')
  const record = store.getSnapshot(snapshotId)
  if (record === null) throw new Error('快照不存在')
  const sessionId = record.sessionId
  const restoreReport = await restoreSnapshot(ctx, store, jobs, snapshotId, { deleteCreated: true })
  let title = ''
  try {
    const { readTitle } = await import('./sessions.js')
    const value = await readTitle(ctx, sessionId)
    if (typeof value === 'string' && value !== '' && value !== sessionId) title = value
  } catch {
    /* title is cosmetic */
  }
  const cleanup = await cleanupSessionRecords(ctx, store, jobs, sessionId)
  await store.patchSnapshot(snapshotId, {
    undoneAt: Date.now(),
    ...(title === '' ? {} : { title }),
  })
  if (store.settings.autoDeleteSnapshotAfterRestore === true) await store.removeSnapshot(snapshotId)
  return { restore: restoreReport, cleanup }
}

/** Delete an empty draft permanently. It never enters the trash. */
export async function removeEmptyDraft(ctx, store, sessionId) {
  const { listSessions, sessionDirectories, projectCacheFile } = await import('./sessions.js')
  const sessions = await listSessions(ctx)
  const target = sessions.find(item => item.id === sessionId)
  const directories = await sessionDirectories(ctx, sessionId, target?.location)
  for (const directory of directories) {
    try { await rm(directory, { recursive: true, force: true }) } catch { /* best effort */ }
  }
  let cache = ''
  try { cache = await projectCacheFile(sessionId) } catch { cache = '' }
  if (cache !== '' && await exists(cache)) {
    try { await rm(cache, { force: true }) } catch { /* best effort */ }
  }
  const registry = service(ctx, 'workspaceRegistry')
  for (const workspace of registry?.list?.() ?? []) {
    if (!Array.isArray(workspace?.sessionIds) || !workspace.sessionIds.includes(sessionId)) continue
    if (typeof workspace.detachSession === 'function') {
      try { await workspace.detachSession(sessionId) } catch { /* best effort */ }
    }
  }
  const record = store.index.sessions[sessionId]
  if (record?.snapshotId !== undefined) {
    try { await store.removeSnapshot(record.snapshotId) } catch { /* snapshot may be gone */ }
  }
  delete store.index.sessions[sessionId]
  await store.save()
  try { ctx.emit?.('api-session/removed', sessionId) } catch { /* best effort */ }
  return true
}

/** Delete records for a session without touching workspace files. */
export async function cleanupSessionRecords(ctx, store, jobs, sessionId) {
  const { listSessions, readTitle, sessionDirectories, projectCacheFile } = await import('./sessions.js')
  const sessions = await listSessions(ctx)
  const target = sessions.find(item => item.id === sessionId)
  let title = ''
  try {
    const value = await readTitle(ctx, sessionId)
    if (typeof value === 'string' && value !== sessionId) title = value
  } catch {
    title = ''
  }
  const openNow = service(ctx, 'sessions')?.get?.(sessionId) !== undefined
  let workspaceId = null
  try {
    const registry = service(ctx, 'workspaceRegistry')
    for (const workspace of registry?.list?.() ?? []) {
      if (Array.isArray(workspace?.sessionIds) && workspace.sessionIds.includes(sessionId)) {
        workspaceId = String(workspace.id)
        break
      }
    }
  } catch {
    /* membership is a hint, not required */
  }
  const plan = {
    session: { id: sessionId, live: openNow || target?.live === true, running: false, cwd: target?.cwd ?? null },
    records: {
      directories: await sessionDirectories(ctx, sessionId, target?.location),
      projcache: (await exists(await projectCacheFile(sessionId))) ? await projectCacheFile(sessionId) : null,
      schedules: [],
    },
    attachments: { objects: [] },
  }
  const job = jobs.create('cleanup', ['detach', 'records', 'verify'], { sessionId })
  const report = { removed: [], errors: [] }
  try {
    jobs.begin(job, 'detach')
    if (plan.session.live === true) await detachLive(ctx, sessionId)
    await detachWorkspace(ctx, plan, report)
    jobs.begin(job, 'records')
    for (const directory of plan.records.directories) {
      try {
        await store.trashAdd(directory, 'session-log', { name: `session-${sessionId}`, sessionId, workspaceId, title })
        report.removed.push({ kind: 'session-log', path: directory })
      } catch (error) {
        report.errors.push({ kind: 'session-log', path: directory, message: errorMessage(error) })
      }
    }
    if (typeof plan.records.projcache === 'string') {
      try {
        await store.trashAdd(plan.records.projcache, 'projcache', { name: `cache-${sessionId}`, sessionId, workspaceId, title })
        report.removed.push({ kind: 'projcache', path: plan.records.projcache })
      } catch (error) {
        report.errors.push({ kind: 'projcache', path: plan.records.projcache, message: errorMessage(error) })
      }
    }
    jobs.begin(job, 'verify')
    const { residueScan: scan } = await import('./residue.js')
    const residue = await scan(ctx, store, plan)
    jobs.finish(job, { ok: report.errors.length === 0, removed: report.removed, errors: report.errors, residue })
    return { ...report, residue }
  } catch (error) {
    jobs.fail(job, error)
    throw error
  }
}

export { attachmentPaths, readEvents, readFile, readJson, rm, statSafe, join, dshHome }
