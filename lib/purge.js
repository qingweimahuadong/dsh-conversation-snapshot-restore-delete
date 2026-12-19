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
  const report = { removed: [], errors: [], residue: null }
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

    jobs.begin(job, 'files', Math.min(MAX_ITEMS, Array.isArray(selection.files) ? selection.files.length : 0))
    const roots = new Set(plan.records.directories.map(directory => normalizePath(directory)))
    for (const path of (selection.files ?? []).slice(0, MAX_ITEMS)) {
      job.step()
      try {
        if (!(await exists(path))) continue
        await store.trashAdd(path, 'created-file', {
          name: `file-${path.split(/[\\/]/).pop()}`,
          ...recordMeta(owner),
        })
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

/**
 * Undo one conversation: restore the workspace, then delete its records.
 *
 * 默认**不**触发老快照的旧版删除：`deleteCreated` 已废弃，只有
 * oldSnapshotPolicy='legacy-delete' + 请求显式 legacyAck=true 才会删；
 * 撤销/空对话自动清理都不会自己带上这个确认。
 */
export async function undoSession(ctx, store, jobs, snapshotId, options = {}) {
  const { restoreSnapshot } = await import('./snapshot.js')
  const record = store.getSnapshot(snapshotId)
  if (record === null) throw new Error('快照不存在')
  const sessionId = record.sessionId
  const restoreReport = await restoreSnapshot(ctx, store, jobs, snapshotId, {
    legacyAck: options.legacyAck === true,
    lineRollback: options.lineRollback ?? store.settings.lineRollback === true,
    acknowledgeDelete: options.acknowledgeDelete === true,
  })
  if (restoreReport?.cancelled === true) {
    await store.log(`rollback ${sessionId} cancelled by user`)
    return {
      restore: restoreReport,
      cleanup: { removed: [], errors: [], cancelled: true },
      cascade: { count: 0, removed: 0, errors: 0, children: [], cancelled: true },
    }
  }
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
 * @param {object} options { rootTitle, timeWindowScan, onProgress }
 *   onProgress receives { done, total, sessionId } after each descendant.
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
    try {
      options.onProgress?.({ done: report.count, total: descendants.length, sessionId: child.id })
    } catch {
      /* progress reporting must never break deletion */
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
