/**
 * Deletion execution: every removal is a move into the plugin trash, then a
 * residue scan proves what is left (if anything).
 */
import { readFile, rm } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { CancelledError } from './jobs.js'
import {
  dshHome, errorMessage, exists, isProtectedPath, normalizePath, protectedRoots, pruneEmptyParents,
  readJson, statSafe, TRASH_BATCH_THRESHOLD, yieldToEventLoop, YIELD_EVERY,
} from './util.js'
import { attachmentPaths, residueScan } from './residue.js'
import {
  descendantsOf, listSessions, ownerMeta, ownershipFor, readEvents, readTitle,
} from './sessions.js'

function service(ctx, name) {
  try {
    return ctx.get(name)
  } catch {
    return undefined
  }
}

const MAX_ITEMS = 5000

/** Relative path with forward slashes, or '' when the path escapes the root. */
function relInside(root, abs) {
  const value = relative(root, abs)
  if (value === '' || value.startsWith('..') || /^[a-zA-Z]:/.test(value)) return ''
  return value.split(sep).join('/')
}

/** Ownership fields for a trash item; falls back to a fresh lookup. */
async function resolveOwner(ctx, sessionId, options = {}) {
  if (options.owner !== null && typeof options.owner === 'object') return options.owner
  try {
    return await ownershipFor(ctx, sessionId, {
      title: typeof options.title === 'string' ? options.title : '',
      parentTitle: typeof options.parentTitle === 'string' ? options.parentTitle : '',
      ...(Array.isArray(options.sessions) ? { sessions: options.sessions } : {}),
    })
  } catch {
    return { sessionId, title: typeof options.title === 'string' ? options.title : '' }
  }
}

/** Trash meta for one trashed conversation record. */
function recordMeta(owner, extra = {}) {
  return { ...ownerMeta(owner), ...extra }
}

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
  const report = { removed: [], errors: [], protected: [], residue: null }
  const owner = await resolveOwner(ctx, sessionId, {
    title: typeof plan.session.title === 'string' ? plan.session.title : '',
    ...(selection.owner === undefined ? {} : { owner: selection.owner }),
  })
  const cascadeChildren = Array.isArray(plan.cascade?.children)
    ? plan.cascade.children.filter(row => typeof row?.id === 'string' && row.id !== '')
    : []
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
    for (const directory of plan.records.directories) {
      job.step()
      try {
        await store.trashAdd(directory, 'session-log', {
          name: `session-${sessionId}`,
          ...recordMeta(owner, {
            workspaceId,
            ...(cascadeChildren.length > 0 ? { cascadeChildren } : {}),
          }),
        })
        report.removed.push({ kind: 'session-log', path: directory })
      } catch (error) {
        report.errors.push({ kind: 'session-log', path: directory, message: errorMessage(error) })
      }
    }
    if (typeof plan.records.projcache === 'string') {
      job.step()
      try {
        await store.trashAdd(plan.records.projcache, 'projcache', {
          name: `cache-${sessionId}`,
          ...recordMeta(owner, { workspaceId }),
        })
        report.removed.push({ kind: 'projcache', path: plan.records.projcache })
      } catch (error) {
        report.errors.push({ kind: 'projcache', path: plan.records.projcache, message: errorMessage(error) })
      }
    }

    jobs.begin(job, 'files')
    const protectedList = await protectedRoots()
    const cwd = typeof plan.session.cwd === 'string' ? plan.session.cwd : ''
    const requested = []
    for (const path of (selection.files ?? []).slice(0, MAX_ITEMS)) {
      job.step()
      if (isProtectedPath(path, protectedList)) {
        // An installed plugin's source is never deleted; count it for the report.
        report.protected.push({ kind: 'file', path })
        continue
      }
      if (!(await exists(path))) continue
      requested.push(path)
    }
    jobs.progress(job, { total: requested.length })
    const batchRows = requested.map(path => ({ abs: path, rel: cwd === '' ? '' : relInside(cwd, path) }))
    const batchable = cwd !== ''
      && batchRows.length > TRASH_BATCH_THRESHOLD
      && batchRows.every(row => row.rel !== '')
    if (batchable) {
      // More than 20 files: one trash entry keeps the settings page fast.
      try {
        await store.trashAddBatch(batchRows.map(row => ({ abs: row.abs, rel: row.rel })), 'delete-created-batch', {
          origin: normalizePath(cwd),
          name: `delete-batch-${sessionId}`,
          ...recordMeta(owner),
        }, {
          onItem: (done, totalCount, rel) => {
            job.step()
            jobs.bump(job, 0, rel)
          },
        })
        for (const row of batchRows) report.removed.push({ kind: 'file', path: row.abs, batch: true })
        for (const row of batchRows) {
          try {
            await pruneEmptyParents(cwd, row.abs)
          } catch {
            /* empty-dir cleanup is cosmetic */
          }
        }
      } catch (error) {
        report.errors.push({ kind: 'file-batch', message: errorMessage(error) })
      }
    } else {
      let processed = 0
      for (const path of requested) {
        job.step()
        try {
          await store.trashAdd(path, 'created-file', {
            name: `file-${path.split(/[\\/]/).pop()}`,
            ...recordMeta(owner),
          })
          report.removed.push({ kind: 'file', path })
          if (cwd !== '') await pruneEmptyParents(cwd, path)
        } catch (error) {
          report.errors.push({ kind: 'file', path, message: errorMessage(error) })
        }
        processed += 1
        job.bump(job, 0, path)
        if (processed % YIELD_EVERY === 0) await yieldToEventLoop()
      }
    }
    report.protectedCount = report.protected.length

    jobs.begin(job, 'attachments')
    if (selection.attachments !== false) {
      for (const object of plan.attachments.objects) {
        job.step()
        if (object.shared === true) continue
        try {
          if (!(await exists(object.path))) continue
          await store.trashAdd(object.path, 'attachment', {
            name: `attachment-${object.id}`,
            ...recordMeta(owner),
          })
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
      protected: report.protected.slice(0, 100),
      residue,
      counts: {
        removed: report.removed.length,
        errors: report.errors.length,
        protected: report.protected.length,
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

/**
 * Undo one conversation: restore the workspace, then delete its records.
 *
 * `options.deleteCreated` decides whether the newest conversation's own new
 * files are moved to trash. The UI always previews first and passes the user's
 * explicit choice; the legacy default keeps the old "undo = also remove the
 * files it created" contract for internal callers.
 *
 * @param {object} ctx
 * @param {object} store
 * @param {object} jobs
 * @param {string} snapshotId
 * @param {object} options { deleteCreated }
 */
export async function undoSession(ctx, store, jobs, snapshotId, options = {}) {
  const { restoreSnapshot } = await import('./snapshot.js')
  const record = store.getSnapshot(snapshotId)
  if (record === null) throw new Error('快照不存在')
  const sessionId = record.sessionId
  const restoreReport = await restoreSnapshot(ctx, store, jobs, snapshotId, {
    deleteCreated: options.deleteCreated !== false,
  })
  let title = ''
  try {
    const { readTitle } = await import('./sessions.js')
    const value = await readTitle(ctx, sessionId)
    if (typeof value === 'string' && value !== '' && value !== sessionId) title = value
  } catch {
    /* title is cosmetic */
  }
  let descendants = []
  try {
    const { listDescendantSessions, readTitle: readTitleSafe } = await import('./sessions.js')
    descendants = await listDescendantSessions(ctx, sessionId)
    const cascadeChildren = []
    for (const row of descendants.slice(0, 100)) {
      let childTitle = ''
      try {
        childTitle = await readTitleSafe(ctx, row.id)
        if (childTitle === row.id) childTitle = ''
      } catch {
        childTitle = ''
      }
      cascadeChildren.push({ id: row.id, title: childTitle })
    }
    const cleanup = await cleanupSessionRecords(ctx, store, jobs, sessionId, { cascadeChildren })
    let cascade = { count: 0, removed: 0, errors: 0, children: [] }
    try {
      cascade = await cleanupDescendants(ctx, store, jobs, sessionId, title)
    } catch (error) {
      cascade = { count: 0, removed: 0, errors: 1, children: [], error: errorMessage(error) }
      await store.log(`cascade rollback ${sessionId} failed: ${errorMessage(error)}`)
    }
    await store.patchSnapshot(snapshotId, {
      undoneAt: Date.now(),
      ...(title === '' ? {} : { title }),
    })
    if (store.settings.autoDeleteSnapshotAfterRestore === true) await store.removeSnapshot(snapshotId)
    return { restore: restoreReport, cleanup, cascade }
  } catch (error) {
    await store.log(`rollback ${sessionId} failed: ${errorMessage(error)}`)
    throw error
  }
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
export async function cleanupSessionRecords(ctx, store, jobs, sessionId, options = {}) {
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
  const owner = await resolveOwner(ctx, sessionId, {
    title,
    sessions,
    ...(options.owner === undefined ? {} : { owner: options.owner }),
  })
  const cascadeChildren = Array.isArray(options.cascadeChildren)
    ? options.cascadeChildren.filter(row => typeof row?.id === 'string' && row.id !== '')
    : []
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
        await store.trashAdd(directory, 'session-log', {
          name: `session-${sessionId}`,
          ...recordMeta(owner, {
            ...(workspaceId === null ? {} : { workspaceId }),
            ...(cascadeChildren.length > 0 ? { cascadeChildren } : {}),
          }),
        })
        report.removed.push({ kind: 'session-log', path: directory })
      } catch (error) {
        report.errors.push({ kind: 'session-log', path: directory, message: errorMessage(error) })
      }
    }
    if (typeof plan.records.projcache === 'string') {
      try {
        await store.trashAdd(plan.records.projcache, 'projcache', {
          name: `cache-${sessionId}`,
          ...recordMeta(owner, { ...(workspaceId === null ? {} : { workspaceId }) }),
        })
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

async function deletionPlanFor(ctx, store, sessionId, options) {
  const { buildDeletionPlan } = await import('./scan.js')
  return buildDeletionPlan(ctx, store, sessionId, options)
}

async function auditCascade(store, reason, rootSessionId, rootTitle, report) {
  const title = typeof rootTitle === 'string' ? rootTitle : ''
  try {
    await store.recordCascade({
      reason,
      rootSessionId,
      rootTitle: title,
      children: report.children.map(row => ({ id: row.id, title: row.title })),
      removed: report.removed,
      errors: report.errors,
    })
  } catch {
    /* the audit trail must never break the deletion */
  }
  try {
    await store.log(`cascade ${reason} ${rootSessionId}: children=${report.count} removed=${report.removed} errors=${report.errors}`)
  } catch {
    /* logging never breaks an operation */
  }
}

/**
 * Permanently delete every subagent conversation below `rootSessionId`.
 *
 * Each subagent gets its own deletion plan and its own trash entries, so its
 * session log, projection cache, attachments and created files are attributed
 * to that subagent conversation in the trash ("belongs to <parent title>").
 * Anything shared with a conversation outside the tree is kept.
 *
 * @param {object} ctx
 * @param {object} store
 * @param {object} jobs
 * @param {string} rootSessionId
 * @param {object} options { rootTitle, timeWindowScan }
 */
export async function purgeDescendants(ctx, store, jobs, rootSessionId, options = {}) {
  const report = { count: 0, removed: 0, errors: 0, children: [] }
  let sessions = []
  try {
    sessions = await listSessions(ctx)
  } catch {
    return report
  }
  const descendants = descendantsOf(sessions, rootSessionId)
  if (descendants.length === 0) return report
  const rootTitle = typeof options.rootTitle === 'string' ? options.rootTitle : ''
  const treeIds = new Set([rootSessionId, ...descendants.map(row => row.id)])
  const owners = new Map()
  for (const child of descendants) {
    try {
      owners.set(child.id, await ownershipFor(ctx, child.id, { sessions, parentTitle: rootTitle }))
    } catch {
      owners.set(child.id, { sessionId: child.id, title: '' })
    }
  }
  // Delete newest first: a grandchild's parent still exists when it is
  // described in the scan, which keeps titles and shared-file detection sane.
  const queue = [...descendants].sort((a, b) => b.createdAt - a.createdAt)
  for (const child of queue) {
    try {
      const plan = await deletionPlanFor(ctx, store, child.id, {
        timeWindowScan: options.timeWindowScan === true,
        treeIds,
        cascadeChildren: false,
      })
      const result = await purgeSession(ctx, store, jobs, plan, {
        files: plan.files.created.map(row => row.path),
        attachments: true,
        schedules: true,
        owner: owners.get(child.id),
      })
      report.count += 1
      report.removed += result.counts.removed
      report.errors += result.counts.errors
      report.children.push({
        id: child.id,
        title: plan.session.title,
        ok: result.ok,
        removed: result.counts.removed,
        errors: result.counts.errors,
      })
    } catch (error) {
      report.count += 1
      report.errors += 1
      report.children.push({
        id: child.id,
        title: owners.get(child.id)?.title ?? '',
        ok: false,
        removed: 0,
        errors: 1,
        message: errorMessage(error),
      })
    }
  }
  await auditCascade(store, 'delete', rootSessionId, rootTitle, report)
  return report
}

/**
 * Rollback flavour of the cascade: the snapshot restore already moved their
 * files to trash, so only the subagent records (session dir + projection
 * cache + workspace detach) are removed here.
 */
export async function cleanupDescendants(ctx, store, jobs, rootSessionId, rootTitle) {
  const report = { count: 0, removed: 0, errors: 0, children: [] }
  let sessions = []
  try {
    sessions = await listSessions(ctx)
  } catch {
    return report
  }
  const descendants = descendantsOf(sessions, rootSessionId)
  if (descendants.length === 0) return report
  const title = typeof rootTitle === 'string' ? rootTitle : ''
  const owners = new Map()
  for (const child of descendants) {
    try {
      owners.set(child.id, await ownershipFor(ctx, child.id, { sessions, parentTitle: title }))
    } catch {
      owners.set(child.id, { sessionId: child.id, title: '' })
    }
  }
  for (const child of [...descendants].sort((a, b) => b.createdAt - a.createdAt)) {
    try {
      const cleanup = await cleanupSessionRecords(ctx, store, jobs, child.id, { owner: owners.get(child.id) })
      report.count += 1
      report.removed += cleanup.removed.length
      report.errors += cleanup.errors.length
      report.children.push({
        id: child.id,
        title: owners.get(child.id)?.title ?? '',
        ok: cleanup.errors.length === 0,
        removed: cleanup.removed.length,
        errors: cleanup.errors.length,
      })
    } catch (error) {
      report.count += 1
      report.errors += 1
      report.children.push({
        id: child.id,
        title: owners.get(child.id)?.title ?? '',
        ok: false,
        removed: 0,
        errors: 1,
        message: errorMessage(error),
      })
    }
  }
  await auditCascade(store, 'rollback', rootSessionId, title, report)
  return report
}

export { attachmentPaths, readEvents, readFile, readJson, rm, statSafe, join, dshHome }
