/**
 * Deletion execution for DSH 0.4.
 *
 * Recoverability first: the Session records of the whole official deletion set
 * are *copied* into the plugin trash, then DSH's own `deleteSession` lifecycle
 * runs (workspace/session-stop listeners release Agent handles and write locks,
 * persistence deletes the logs, registry accounts are cleaned). Only after it
 * succeeds are the plugin's file/attachment moves performed and leftover
 * caches removed. If the official lifecycle refuses or fails, retained copies
 * whose originals still exist are dropped and the deletion reports the error;
 * live locks are never bypassed.
 *
 * For a composition without a workspace registry (tests, legacy), the same
 * retention runs and originals are removed directly — but only when no Session
 * in the set is live.
 */
import { rm } from 'node:fs/promises'
import { basename } from 'node:path'
import { CancelledError } from './jobs.js'
import {
  dshHome, errorMessage, exists, isInsideOrSame, isPluginPath, isProtectedPath, normalizePath,
  pruneEmptyParents, readJson, statSafe,
} from './util.js'
import { attachmentPaths, residueScan } from './residue.js'
import {
  deletionSetOf, descendantsOf, listSessions, ownerMeta, ownershipFor, readEvents, readTitle,
  projectCacheFile, sessionDirectories, subagentParentBlocker, subagentStandaloneDeleteError,
} from './sessions.js'
import { workspaceForSession } from './workspace.js'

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

function policySkip(abs) {
  return isPluginPath(abs) || isProtectedPath(abs) || isInsideOrSame(dshHome(), abs)
}

/** Remove an original record after the host/fallback deletion succeeded. */
async function removeOriginal(entry) {
  try {
    if (entry.kind === 'session-log') await rm(entry.origin, { recursive: true, force: true })
    else await rm(entry.origin, { force: true })
  } catch {
    /* official deletion may already have removed it */
  }
}

/**
 * Drop retained copies whose originals still exist (deletion did not happen).
 * Copies for members whose originals are gone are kept: that partial deletion
 * stays recoverable from the trash.
 */
async function cleanupRetainedOnFailure(store, entries) {
  const kept = []
  for (const entry of entries) {
    if (await exists(entry.origin)) {
      try {
        await store.trashPurge(entry.trashId)
      } catch {
        /* best effort */
      }
      continue
    }
    kept.push(entry)
  }
  return kept
}

/**
 * Copy every Session record of the deletion set into the plugin trash.
 * Refuses to continue when a member's records cannot be located, because a
 * deletion that cannot be retained is not recoverable.
 */
async function retainDeletionRecords(ctx, store, rootId, members, sessions, options = {}) {
  const entries = []
  const cascadeChildren = Array.isArray(options.cascadeChildren) ? options.cascadeChildren : []
  for (const memberId of members) {
    let owner
    if (memberId === rootId) {
      owner = options.rootOwner ?? await resolveOwner(ctx, memberId, {
        title: options.rootTitle ?? '',
        sessions,
      })
    } else {
      owner = await resolveOwner(ctx, memberId, {
        sessions,
        parentTitle: options.rootTitle ?? '',
      })
    }
    let workspaceId = options.workspaceId ?? ''
    if (memberId !== rootId) {
      try {
        const workspace = await workspaceForSession(ctx, memberId)
        if (workspace?.id) workspaceId = workspace.id
      } catch {
        /* keep the root workspace id */
      }
    }
    const meta = {
      ...recordMeta(owner, {
        ...(workspaceId === '' ? {} : { workspaceId }),
        ...(memberId === rootId && cascadeChildren.length > 0 ? { cascadeChildren } : {}),
      }),
    }
    const target = sessions.find(row => row.id === memberId)
    let records
    try {
      const directories = await sessionDirectories(ctx, memberId, target?.location)
      const cacheFile = await projectCacheFile(memberId)
      records = { directories, cache: await exists(cacheFile) ? cacheFile : null }
    } catch (error) {
      await cleanupRetainedOnFailure(store, entries)
      throw new Error(`无法保留会话记录（${memberId}）：${errorMessage(error)}，已取消删除`)
    }
    if (records.directories.length === 0 && records.cache === null) {
      if (target === undefined) {
        // No stored Session row (e.g. a live-only or already-gone log): there
        // is nothing to retain for this member.
        continue
      }
      await cleanupRetainedOnFailure(store, entries)
      const error = new Error(`无法保留会话记录：找不到 ${memberId} 的会话目录或投影缓存，已取消删除`)
      error.code = 'retain-failed'
      throw error
    }
    for (const directory of records.directories) {
      try {
        const entry = await store.trashCopyAdd(directory, 'session-log', {
          name: `session-${memberId}`,
          ...meta,
        })
        entries.push({ trashId: entry.id, kind: 'session-log', origin: directory, sessionId: memberId })
      } catch (error) {
        await cleanupRetainedOnFailure(store, entries)
        throw new Error(`无法保留会话目录（${memberId}）：${errorMessage(error)}，已取消删除`)
      }
    }
    if (typeof records.cache === 'string') {
      try {
        const entry = await store.trashCopyAdd(records.cache, 'projcache', {
          name: `cache-${memberId}`,
          ...meta,
        })
        entries.push({ trashId: entry.id, kind: 'projcache', origin: records.cache, sessionId: memberId })
      } catch (error) {
        await cleanupRetainedOnFailure(store, entries)
        throw new Error(`无法保留投影缓存（${memberId}）：${errorMessage(error)}，已取消删除`)
      }
    }
  }
  return { entries, members }
}

/**
 * Run DSH's official deletion lifecycle for the whole set. With a registry the
 * root's `deleteSession` deletes the root and every subagent/side descendant,
 * dispatching `workspace/session-stop` first. Without a registry, only sets
 * with no live member may be removed directly.
 */
async function deleteRecordsThroughHost(ctx, store, rootId, members, retained) {
  const registry = service(ctx, 'workspaceRegistry')
  const official = registry !== undefined && typeof registry.deleteSession === 'function'
  if (!official) {
    const live = []
    for (const id of members) {
      try {
        if (service(ctx, 'sessions')?.get?.(id) !== undefined || service(ctx, 'agents')?.get?.(id)?.status === 'running') live.push(id)
      } catch {
        /* treat unreadable as not live */
      }
    }
    if (live.length > 0) {
      const error = new Error('DSH 没有提供官方会话删除接口，拒绝删除正在打开的对话（不会绕过锁）')
      error.code = 'official-delete-unavailable'
      throw error
    }
    for (const entry of retained.entries) await removeOriginal(entry)
    return { official: false, deleted: [...members], live: [] }
  }
  let deleted
  try {
    deleted = await registry.deleteSession(rootId)
  } catch (error) {
    throw error
  }
  // Official deletion succeeded: remove leftovers the host did not delete
  // (notably projection caches, whose owner may clean them asynchronously).
  for (const entry of retained.entries) await removeOriginal(entry)
  return {
    official: true,
    deleted: Array.isArray(deleted) ? deleted.map(String) : [...members],
    live: [],
  }
}

/** Move selected created files and attachments of one plan into trash. */
async function movePlanSelection(ctx, store, plan, selection, owner, report, options = {}) {
  const sessionId = plan.session.id
  const protectedDirs = Array.isArray(options.protectedDirs) ? options.protectedDirs : []
  const noteRemoved = options.noteRemoved ?? ((id, kind, path) => report.removed.push({ kind, path }))
  const noteError = options.noteError ?? ((id, kind, path, message) => report.errors.push({ kind, path, message }))
  const known = new Map()
  for (const row of [...(plan.files?.created ?? []), ...(plan.files?.scanned ?? [])]) {
    if (typeof row?.path === 'string') known.set(normalizePath(row.path).toLowerCase(), row)
  }
  const requested = Array.isArray(selection.files) ? selection.files.slice(0, MAX_ITEMS) : []
  for (const raw of requested) {
    const path = normalizePath(raw)
    const knownRow = known.get(path.toLowerCase())
    if (knownRow === undefined) continue
    try {
      if (!(await exists(path))) continue
      if (policySkip(path)) continue
      const conflict = protectedDirs.find(row => isInsideOrSame(row.path, path))
      if (conflict !== undefined) {
        report.skippedShared.push({ path, reason: 'shared-directory', sharedWith: conflict })
        continue
      }
      await store.trashAdd(path, 'created-file', {
        name: `file-${basename(path)}`,
        ...recordMeta(owner),
      })
      noteRemoved(sessionId, 'file', path)
      const boundary = knownRow.root ?? plan.session.cwd
      if (typeof boundary === 'string' && boundary !== '') {
        try {
          await pruneEmptyParents(boundary, path)
        } catch {
          /* best effort */
        }
      }
    } catch (error) {
      noteError(sessionId, 'file', path, errorMessage(error))
    }
  }
  if (selection.attachments !== false) {
    for (const object of plan.attachments?.objects ?? []) {
      if (object.shared === true) continue
      try {
        if (!(await exists(object.path))) continue
        if (protectedDirs.some(row => isInsideOrSame(row.path, object.path))) {
          report.skippedShared.push({ path: object.path, reason: 'shared-directory' })
          continue
        }
        await store.trashAdd(object.path, 'attachment', {
          name: `attachment-${object.id}`,
          ...recordMeta(owner),
        })
        noteRemoved(sessionId, 'attachment', object.path)
      } catch (error) {
        noteError(sessionId, 'attachment', object.path, errorMessage(error))
      }
    }
  }
}

/**
 * Execute a deletion plan. By default the whole DSH deletion set (root plus
 * subagent/side descendants) is handled as one recoverable unit: records are
 * retained first, then the official `deleteSession(root)` runs once.
 *
 * @param {object} ctx
 * @param {object} store
 * @param {object} jobs
 * @param {object} plan from buildDeletionPlan
 * @param {object} selection { files, attachments, schedules, childPlans, onlySession, protectedDirs, onlySession }
 */
export async function purgeSession(ctx, store, jobs, plan, selection = {}) {
  const sessionId = plan.session.id
  const job = jobs.create('delete', ['detach', 'records', 'files', 'attachments', 'verify'], { sessionId })
  const report = { removed: [], errors: [], residue: null, skippedShared: [] }
  const removedBySession = new Map()
  const errorsBySession = new Map()
  const noteRemoved = (id, kind, path) => {
    report.removed.push({ kind, path, ...(id === undefined ? {} : { sessionId: id }) })
    if (typeof id === 'string') removedBySession.set(id, (removedBySession.get(id) ?? 0) + 1)
  }
  const noteError = (id, kind, path, message) => {
    report.errors.push({ kind, ...(path === undefined ? {} : { path }), message, ...(id === undefined ? {} : { sessionId: id }) })
    if (typeof id === 'string') errorsBySession.set(id, (errorsBySession.get(id) ?? 0) + 1)
  }
  let childPlans = Array.isArray(selection.childPlans) ? selection.childPlans : []
  let extraPlans = []
  try {
    const sessions = await listSessions(ctx).catch(() => [])
    const onlySession = selection.onlySession === true
    if (!onlySession) {
      const blocker = subagentParentBlocker(sessions, sessionId)
      if (blocker !== null) throw subagentStandaloneDeleteError(blocker)
    }
    const members = onlySession ? [sessionId] : deletionSetOf(sessions, sessionId)
    if (!members.includes(sessionId)) members.unshift(sessionId)
    const rootTitle = typeof plan.session.title === 'string' ? plan.session.title : ''
    const ownerRoot = await resolveOwner(ctx, sessionId, {
      title: rootTitle,
      sessions,
      ...(selection.owner === undefined ? {} : { owner: selection.owner }),
    })

    // Build all child plans *before* any record is removed: they read events.
    if (!onlySession) {
      if (!Array.isArray(selection.childPlans)) {
        const treeIds = new Set(members)
        childPlans = []
        for (const child of descendantsOf(sessions, sessionId)) {
          try {
            const { buildDeletionPlan } = await import('./scan.js')
            childPlans.push(await buildDeletionPlan(ctx, store, child.id, {
              timeWindowScan: false,
              treeIds,
              cascadeChildren: false,
            }))
          } catch (error) {
            noteError(child.id, 'plan', undefined, errorMessage(error))
          }
        }
      }
      const planned = new Set([sessionId, ...childPlans.map(row => row.session.id)])
      for (const memberId of members) {
        if (planned.has(memberId)) continue
        try {
          const { buildDeletionPlan } = await import('./scan.js')
          const childPlan = await buildDeletionPlan(ctx, store, memberId, {
            timeWindowScan: optionsTimeWindow(selection),
            treeIds: new Set(members),
            cascadeChildren: false,
          })
          extraPlans.push(childPlan)
          planned.add(memberId)
        } catch {
          /* side conversation records are retained even when no plan can be built */
        }
      }
    }
    const cascadeChildren = childPlans.map(row => ({ id: row.session.id, title: row.session.title }))
    const workspaceId = String(plan.records?.workspaceIds?.[0]?.id ?? plan.session.workspaceId ?? '')

    // 1. Retain every member's records as a recoverable copy first.
    jobs.begin(job, 'detach')
    let retained
    try {
      retained = await retainDeletionRecords(ctx, store, sessionId, members, sessions, {
        rootOwner: ownerRoot,
        rootTitle,
        cascadeChildren,
        workspaceId,
      })
    } catch (error) {
      jobs.fail(job, error)
      throw error
    }

    jobs.begin(job, 'records')
    // 2. Official DSH lifecycle (or safe direct fallback without a registry).
    let lifecycle
    try {
      lifecycle = await deleteRecordsThroughHost(ctx, store, sessionId, members, retained)
    } catch (error) {
      const kept = await cleanupRetainedOnFailure(store, retained.entries)
      if (kept.length > 0) error.keptTrash = kept.map(row => row.trashId)
      jobs.fail(job, error)
      await store.log(`delete ${sessionId} refused/failed: ${errorMessage(error)}`)
      throw error
    }
    for (const entry of retained.entries) noteRemoved(entry.sessionId, entry.kind === 'session-log' ? 'session-log' : 'projcache', entry.origin)
    if (lifecycle.official !== true) {
      // Legacy/no-registry composition: detach accounting like v1.3 did.
      await detachWorkspace(ctx, plan, report, noteRemoved, noteError)
    }

    // Schedules are removed only after the official lifecycle succeeded. DSH
    // stops active tasks itself through workspace/session-stop; this cleanup
    // catches paused/ended leftovers without losing them when deletion fails.
    if (selection.schedules !== false) {
      for (const row of [plan, ...childPlans, ...extraPlans]) await removeSchedules(ctx, row, report, noteError)
    }

    // 3. Files and attachments for root, subagent children and side members.
    jobs.begin(job, 'files', 0)
    const allPlans = [plan, ...childPlans, ...extraPlans]
    for (const row of allPlans) {
      const isRoot = row.session.id === sessionId
      let owner = ownerRoot
      if (!isRoot) {
        owner = await resolveOwner(ctx, row.session.id, {
          sessions,
          title: row.session.title,
          parentTitle: rootTitle,
        })
      }
      const files = isRoot
        ? (Array.isArray(selection.files) ? selection.files : [])
        : (row.files?.created ?? []).map(item => item.path)
      await movePlanSelection(ctx, store, row, {
        files,
        attachments: isRoot ? selection.attachments : true,
      }, owner, report, {
        protectedDirs: selection.protectedDirs,
        noteRemoved: (id, kind, path) => noteRemoved(id, kind, path),
        noteError: (id, kind, path, message) => noteError(id, kind, path, message),
      })
    }

    // 4. Verify and report.
    jobs.begin(job, 'verify')
    const residue = await residueScan(ctx, store, plan)
    report.residue = residue
    for (const memberId of members) {
      try {
        ctx.emit?.('api-session/removed', memberId)
      } catch {
        /* best effort */
      }
    }
    const cascadeChildrenReport = childPlans.map(row => {
      const id = row.session.id
      const removed = removedBySession.get(id) ?? 0
      const errors = errorsBySession.get(id) ?? 0
      return { id, title: row.session.title, ok: errors === 0, removed, errors }
    })
    const cascade = {
      count: childPlans.length,
      removed: cascadeChildrenReport.reduce((sum, row) => sum + row.removed, 0),
      errors: cascadeChildrenReport.reduce((sum, row) => sum + row.errors, 0),
      children: cascadeChildrenReport,
    }
    if (childPlans.length > 0) {
      await auditCascade(store, 'delete', sessionId, rootTitle, cascade)
    }
    const result = {
      ok: report.errors.length === 0,
      removed: report.removed.slice(0, 400),
      errors: report.errors.slice(0, 100),
      skippedShared: report.skippedShared.slice(0, 200),
      residue,
      cascade,
      retained: retained.entries.length,
      official: lifecycle.official === true,
      counts: {
        removed: report.removed.length,
        errors: report.errors.length,
        residue: residue.items.length,
        children: childPlans.length,
        retained: retained.entries.length,
        skippedShared: report.skippedShared.length,
      },
    }
    jobs.finish(job, result)
    await store.log(
      `delete ${sessionId}: official=${lifecycle.official === true} retained=${retained.entries.length} `
      + `removed=${report.removed.length} errors=${report.errors.length} residue=${residue.items.length} children=${childPlans.length}`,
    )
    return result
  } catch (error) {
    if (error instanceof CancelledError) jobs.fail(job, new Error('cancelled'))
    else jobs.fail(job, error)
    throw error
  }
}

function optionsTimeWindow(selection) {
  return selection?.timeWindowScan === true
}

async function detachWorkspace(ctx, plan, report, noteRemoved, noteError) {
  const registry = service(ctx, 'workspaceRegistry')
  if (registry === undefined) return
  const sessionId = plan.session.id
  try {
    if (typeof registry.unarchiveSession === 'function') await registry.unarchiveSession(sessionId)
  } catch (error) {
    noteError(sessionId, 'unarchive', undefined, errorMessage(error))
  }
  try {
    if (typeof registry.unpinSession === 'function') await registry.unpinSession(sessionId)
  } catch (error) {
    noteError(sessionId, 'unpin', undefined, errorMessage(error))
  }
  try {
    if (typeof registry.list === 'function') {
      for (const workspace of registry.list()) {
        if (!Array.isArray(workspace?.sessionIds) || !workspace.sessionIds.includes(sessionId)) continue
        if (typeof workspace.detachSession === 'function') {
          await workspace.detachSession(sessionId)
          noteRemoved(sessionId, 'workspace-entry', wsPath(workspace))
        }
      }
    }
  } catch (error) {
    noteError(sessionId, 'detach', undefined, errorMessage(error))
  }
}

function wsPath(workspace) {
  if (typeof workspace?.defaultEnvironmentId === 'string') {
    try {
      return String(workspace.defaultEnvironmentId)
    } catch {
      return ''
    }
  }
  return typeof workspace?.path === 'string' ? workspace.path : ''
}

async function removeSchedules(ctx, plan, report, noteError) {
  const schedule = service(ctx, 'schedule')
  if (schedule === undefined || typeof schedule.edit !== 'function') return
  for (const task of plan?.records?.schedules ?? []) {
    try {
      const result = await schedule.edit({ id: task.id, action: 'delete' })
      // DSH's own session-stop handler may already have removed an active task.
      if (result?.code === 'schedule_not_found') continue
      report.removed.push({ kind: 'schedule', id: task.id })
    } catch (error) {
      if (noteError) noteError(plan.session.id, 'schedule', undefined, errorMessage(error))
      else report.errors.push({ kind: 'schedule', id: task.id, message: errorMessage(error) })
    }
  }
}

/**
 * Undo one conversation: restore the snapshot, then delete its records through
 * the official lifecycle while retaining recoverable copies in the trash.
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
    const value = await readTitle(ctx, sessionId)
    if (typeof value === 'string' && value !== '' && value !== sessionId) title = value
  } catch {
    /* title is cosmetic */
  }
  try {
    const tree = await cleanupSessionTree(ctx, store, jobs, sessionId, {
      rootTitle: title,
      workspaceId: record.workspaceId ?? '',
    })
    await store.patchSnapshot(snapshotId, {
      undoneAt: Date.now(),
      ...(title === '' ? {} : { title }),
    })
    if (store.settings.autoDeleteSnapshotAfterRestore === true) await store.removeSnapshot(snapshotId)
    return { restore: restoreReport, cleanup: tree.cleanup, cascade: tree.cascade }
  } catch (error) {
    await store.log(`rollback ${sessionId} failed: ${errorMessage(error)}`)
    throw error
  }
}

/** Delete an empty draft permanently. It never enters the trash. */
export async function removeEmptyDraft(ctx, store, sessionId) {
  const sessions = await listSessions(ctx)
  const target = sessions.find(item => item.id === sessionId)
  const registry = service(ctx, 'workspaceRegistry')
  const official = registry !== undefined && typeof registry.deleteSession === 'function'
  if (official) {
    // Empty drafts are not live (the caller checks), so the official lifecycle
    // releases nothing and removes the record from persistence and accounting.
    await registry.deleteSession(sessionId)
  } else {
    let live = false
    try {
      live = service(ctx, 'sessions')?.get?.(sessionId) !== undefined
        || service(ctx, 'agents')?.get?.(sessionId)?.status === 'running'
    } catch {
      live = false
    }
    if (live) throw new Error('DSH 没有提供官方会话删除接口，拒绝删除正在打开的对话（不会绕过锁）')
    const directories = await sessionDirectories(ctx, sessionId, target?.location)
    for (const directory of directories) {
      try { await rm(directory, { recursive: true, force: true }) } catch { /* best effort */ }
    }
    for (const workspace of registry?.list?.() ?? []) {
      if (!Array.isArray(workspace?.sessionIds) || !workspace.sessionIds.includes(sessionId)) continue
      if (typeof workspace.detachSession === 'function') {
        try { await workspace.detachSession(sessionId) } catch { /* best effort */ }
      }
    }
  }
  // Clean up leftovers (projection cache or a log the host did not remove).
  let cache = ''
  try { cache = await projectCacheFile(sessionId) } catch { cache = '' }
  if (cache !== '' && await exists(cache)) {
    try { await rm(cache, { force: true }) } catch { /* best effort */ }
  }
  for (const directory of await sessionDirectories(ctx, sessionId, target?.location)) {
    if (await exists(directory)) {
      try { await rm(directory, { recursive: true, force: true }) } catch { /* best effort */ }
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

/**
 * Delete records for one session without touching workspace files. Retains a
 * trash copy first, then uses the official lifecycle when available.
 */
export async function cleanupSessionRecords(ctx, store, jobs, sessionId, options = {}) {
  const sessionIdSafe = String(sessionId)
  const sessions = await listSessions(ctx).catch(() => [])
  let title = ''
  try {
    const value = await readTitle(ctx, sessionIdSafe)
    if (typeof value === 'string' && value !== sessionIdSafe) title = value
  } catch {
    title = ''
  }
  const owner = await resolveOwner(ctx, sessionIdSafe, {
    title,
    sessions,
    ...(options.owner === undefined ? {} : { owner: options.owner }),
  })
  const cascadeChildren = Array.isArray(options.cascadeChildren)
    ? options.cascadeChildren.filter(row => typeof row?.id === 'string' && row.id !== '')
    : []
  let workspaceId = typeof options.workspaceId === 'string' ? options.workspaceId : ''
  if (workspaceId === '') {
    try {
      workspaceId = (await workspaceForSession(ctx, sessionIdSafe))?.id ?? ''
    } catch {
      workspaceId = ''
    }
  }
  const job = jobs.create('cleanup', ['detach', 'records', 'verify'], { sessionId: sessionIdSafe })
  const report = { removed: [], errors: [] }
  try {
    jobs.begin(job, 'detach')
    let retained
    try {
      retained = await retainDeletionRecords(ctx, store, sessionIdSafe, [sessionIdSafe], sessions, {
        rootOwner: owner,
        rootTitle: title,
        cascadeChildren,
        workspaceId,
      })
    } catch (error) {
      jobs.fail(job, error)
      throw error
    }
    jobs.begin(job, 'records')
    try {
      await deleteRecordsThroughHost(ctx, store, sessionIdSafe, [sessionIdSafe], retained)
    } catch (error) {
      const kept = await cleanupRetainedOnFailure(store, retained.entries)
      if (kept.length > 0) error.keptTrash = kept.map(row => row.trashId)
      jobs.fail(job, error)
      throw error
    }
    for (const entry of retained.entries) report.removed.push({ kind: entry.kind, path: entry.origin })
    jobs.begin(job, 'verify')
    const plan = {
      session: { id: sessionIdSafe, live: false, running: false, cwd: null },
      records: { directories: retained.entries.filter(row => row.kind === 'session-log').map(row => row.origin), projcache: null },
      files: { created: [], scanned: [] },
      attachments: { objects: [] },
    }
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
 * Remove the Session records of a root and its subagent/side descendants as
 * one recoverable unit (used by undo). Returns the `cleanup` and `cascade`
 * report shapes expected by the undo route.
 */
export async function cleanupSessionTree(ctx, store, jobs, rootSessionId, options = {}) {
  const sessions = await listSessions(ctx).catch(() => [])
  const members = deletionSetOf(sessions, rootSessionId)
  if (!members.includes(rootSessionId)) members.unshift(rootSessionId)
  const descendants = descendantsOf(sessions, rootSessionId)
  const rootTitle = typeof options.rootTitle === 'string' ? options.rootTitle : ''
  const childrenMeta = []
  for (const child of descendants) {
    let childTitle = ''
    try {
      childTitle = await readTitle(ctx, child.id)
      if (childTitle === child.id) childTitle = ''
    } catch {
      childTitle = ''
    }
    childrenMeta.push({ id: child.id, title: childTitle })
  }
  const owner = await resolveOwner(ctx, rootSessionId, { title: rootTitle, sessions })
  let workspaceId = typeof options.workspaceId === 'string' ? options.workspaceId : ''
  if (workspaceId === '') {
    try {
      workspaceId = (await workspaceForSession(ctx, rootSessionId))?.id ?? ''
    } catch {
      workspaceId = ''
    }
  }
  const cleanup = { removed: [], errors: [], cancelled: false }
  const cascade = { count: descendants.length, removed: 0, errors: 0, children: [] }
  let retained
  try {
    retained = await retainDeletionRecords(ctx, store, rootSessionId, members, sessions, {
      rootOwner: owner,
      rootTitle,
      cascadeChildren: childrenMeta,
      workspaceId,
    })
  } catch (error) {
    await store.log(`rollback ${rootSessionId} retention failed: ${errorMessage(error)}`)
    throw error
  }
  try {
    await deleteRecordsThroughHost(ctx, store, rootSessionId, members, retained)
  } catch (error) {
    const kept = await cleanupRetainedOnFailure(store, retained.entries)
    if (kept.length > 0) error.keptTrash = kept.map(row => row.trashId)
    await store.log(`rollback ${rootSessionId} record cleanup failed: ${errorMessage(error)}`)
    throw error
  }
  const removedBySession = new Map()
  for (const entry of retained.entries) {
    cleanup.removed.push({ kind: entry.kind, path: entry.origin, sessionId: entry.sessionId })
    removedBySession.set(entry.sessionId, (removedBySession.get(entry.sessionId) ?? 0) + 1)
  }
  for (const child of childrenMeta) {
    const removed = removedBySession.get(child.id) ?? 0
    cascade.children.push({ id: child.id, title: child.title, ok: true, removed, errors: 0 })
    cascade.removed += removed
  }
  if (descendants.length > 0) await auditCascade(store, 'rollback', rootSessionId, rootTitle, cascade)
  // The root conversation record is part of the audit too (v1.3 behaviour).
  if (cleanup.removed.length === 0) cleanup.removed.push(...retained.entries.map(row => ({ kind: row.kind, path: row.origin })))
  return { cleanup, cascade }
}

/**
 * Permanently delete every subagent conversation below `rootSessionId`.
 *
 * Kept for callers/tests that delete descendants directly. Production deletion
 * deletes the root through DSH's lifecycle, which removes the whole set in one
 * call; this helper processes each descendant on its own (`onlySession`) and
 * therefore requires a composition where the official deleteSession is not
 * needed (or where the creator is already gone).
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
        onlySession: true,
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
 * Rollback flavour of the cascade for callers that remove only the children's
 * records (undo now uses `cleanupSessionTree`, which deletes the whole set via
 * the official lifecycle and retains copies in trash).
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

export { attachmentPaths, readEvents, readJson, rm, statSafe, dshHome }
