/**
 * dsh-conversation-snapshot-restore-delete — host half.
 *
 * Three capabilities over one small durable store:
 *   1. snapshots taken when a conversation starts, restoring files on undo;
 *   2. clean deletion of old conversations (records + created files + trash);
 *   3. full DSH backups restored offline by a detached helper.
 *
 * The plugin never calls a model to read a conversation, never registers an
 * agent tool, and never puts event text into a response or a log line.
 */
import { existsSync } from 'node:fs'
import { Store, settingsForClient } from './lib/store.js'
import { Jobs, CancelledError } from './lib/jobs.js'
import { captureSnapshot, previewRestore, restoreSnapshot, latestUndoableSnapshot } from './lib/snapshot.js'
import { WorkspaceWatchers } from './lib/watch.js'
import { buildDeletionPlan } from './lib/scan.js'
import { purgeSession, removeEmptyDraft, undoSession } from './lib/purge.js'
import {
  deletionSetOf, descendantsOf, listSessions, readEvents, readTitle,
  subagentParentBlocker, subagentStandaloneDeleteError,
} from './lib/sessions.js'
import { listScheduleTasks, scheduleTargetsSession, scheduleTargetsWorkspace } from './lib/schedule.js'
import {
  createBackup, deleteBackup, inspectBackupRestore, listBackups, startRestore, takeRestoreResult,
} from './lib/backup.js'
import { suggestSelections, repairItem } from './lib/ai.js'
import {
  dshHome, dataDir, errorMessage, isFilesystemRoot, isInsideOrSame, isPluginPath, isProtectedPath,
  lstatSafe, normalizePath, pathsOverlap, protectedRoots, readJson, samePath, toNumber, writeJsonAtomic,
} from './lib/util.js'
import {
  listWorkspaces, recordedEnvironmentId, sessionRoots,
  workspaceDirectorySafety, workspaceForSession, workspaceMembership,
} from './lib/workspace.js'

export const name = 'dsh-conversation-snapshot-restore-delete'
export const inject = ['webServer']

const ROUTE = '/conversation-snapshot'
const HEADER = 'x-dsh-conversation-snapshot'
const MAX_BODY_BYTES = 256 * 1024
const TITLE_TTL_MS = 30_000
const SNAPSHOT_WAIT_MS = 120_000
/** Bounded wait for the workspace attach DSH performs after `session/created`. */
const WORKSPACE_ATTACH_WAIT_MS = 5000

function sendJson(res, status, value) {
  if (res.headersSent) {
    res.end()
    return
  }
  const body = Buffer.from(JSON.stringify(value), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.byteLength),
    'cache-control': 'no-store',
  })
  res.end(body)
}

function trustRejection(req) {
  const site = String(req.headers['sec-fetch-site'] ?? '')
  if (site === 'cross-site') return 403
  const host = String(req.headers.host ?? '').toLowerCase().replace(/:\d+$/, '')
  if (host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]' || host === 'dsh-app') return undefined
  const origin = String(req.headers.origin ?? '')
  if (origin === '' || origin === 'null' || origin === 'dsh-app://app') return undefined
  if (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)) return undefined
  return 403
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function emit(sessionId) {
  return sessionId
}

/** True when a session log contains anything a human produced or triggered. */
function hasSessionContent(events) {
  return events.some((event) => {
    const type = String(event?.type ?? '')
    return type === 'user/message' || type === 'assistant/message'
      || type === 'deliverables/presented' || type.startsWith('tool/')
      || type.startsWith('assistant/')
  })
}

/** 回滚计数：一律用服务端的总量计数器，不用被截断的样本数组长度。 */
function restoreCounts(report) {
  const totals = report?.totals ?? {}
  return {
    restored: totals.restored ?? report.restored?.length ?? 0,
    deleted: totals.deleted ?? report.deleted?.length ?? 0,
    shared: totals.shared ?? report.shared?.length ?? 0,
    unowned: totals.unowned ?? report.unowned?.length ?? 0,
    protected: totals.protected ?? report.protectedCount ?? 0,
    keptOther: totals.keptOther ?? report.keptByOthers?.length ?? 0,
    deletedByOthers: totals.deletedByOthers ?? report.deletedByOthers?.length ?? 0,
    changedAfterLedger: totals.changedAfterLedger ?? report.changedAfterLedger?.length ?? 0,
    unsafe: totals.unsafe ?? report.unsafe?.length ?? 0,
    incomplete: report.incomplete === true ? 1 : 0,
    lines: totals.linesCut ?? report.lines?.cut?.length ?? 0,
    linesBackupOnly: totals.linesBackupOnly ?? report.lines?.backupOnly?.length ?? 0,
    linesFailed: totals.linesFailed ?? report.lines?.failed?.length ?? 0,
    mismatched: totals.mismatched ?? report.mismatched?.length ?? 0,
    errors: totals.errors ?? report.errors?.length ?? 0,
    unbaselinedKept: totals.unbaselinedKept ?? 0,
    roots: totals.roots ?? report.roots?.length ?? 0,
    unavailableRoots: totals.unavailableRoots ?? 0,
    unbaselinedRoots: totals.unbaselinedRoots ?? 0,
  }
}

/** 回滚结果的 UI 载荷：计数 + 保留清单 + 行级结果。 */
function restorePayload(report) {
  return {
    counts: restoreCounts(report),
    verified: report.verified,
    cancelled: report.cancelled === true,
    oldSnapshot: report.oldSnapshot === true,
    incomplete: report.incomplete === true,
    legacy: report.legacy === true,
    keptByOthers: report.keptByOthers,
    deletedByOthers: report.deletedByOthers,
    changedAfterLedger: report.changedAfterLedger,
    unsafe: report.unsafe,
    warnings: report.warnings,
    shared: report.shared,
    unowned: report.unowned,
    lines: report.lines,
    roots: report.roots,
    unavailableRoots: report.unavailableRoots,
    unbaselinedRoots: report.unbaselinedRoots,
    unbaselinedKept: report.unbaselinedKept,
  }
}

/**
 * 回滚请求的公共选项。
 *
 * `deleteCreated` 不再能触发老快照的旧版删除：旧版删除只能由
 * 设置 oldSnapshotPolicy='legacy-delete' + 请求显式 legacyAck=true 进入。
 */
function restoreOptions(body) {
  return {
    legacyAck: body?.legacyAck === true,
    lineRollback: body?.lineRollback,
    acknowledgeDelete: body?.acknowledgeDelete === true,
  }
}

class Runtime {
  constructor(ctx) {
    this.ctx = ctx
    this.store = new Store(ctx)
    this.jobs = new Jobs()
    this.pendingSnapshots = new Map()
    this.snapshotWaitStop = new Set()
    this.titleCache = new Map()
    this.timer = null
    this.draftTimer = null
    this.draftCandidates = new Map()
    this.draftTick = false
    this.started = false
    this.lastRestore = null
    this.hooks = []
    this.watcher = null
  }

  async start() {
    if (this.started) return
    this.started = true
    this.openPromise = this.store.open()
    await this.openPromise
    try {
      // The workspace registry may finish initializing after the store opens;
      // retry the legacy-bucket migration once it is readable.
      await this.store.migrateLegacyBuckets()
    } catch {
      /* legacy buckets stay readable and restorable by id */
    }
    try {
      this.lastRestore = await takeRestoreResult()
      if (this.lastRestore !== null) {
        await this.store.log(`restore result: restored=${this.lastRestore.restored} removed=${this.lastRestore.removed} errors=${this.lastRestore.errors?.length ?? 0}`)
      }
    } catch {
      this.lastRestore = null
    }
    this.installHooks()
    this.installWatcher()
    this.timer = setInterval(() => { void this.sweep() }, 30 * 60 * 1000)
    this.timer.unref?.()
    this.draftTimer = setInterval(() => { void this.watchEmptyDrafts() }, 4000)
    this.draftTimer.unref?.()
    setTimeout(() => { void this.sweep() }, 20_000).unref?.()
  }

  stop() {
    if (this.timer !== null) clearInterval(this.timer)
    this.timer = null
    if (this.draftTimer !== null) clearInterval(this.draftTimer)
    this.draftTimer = null
    this.draftCandidates.clear()
    if (this.watcher !== null) {
      void this.watcher.stop().catch(() => {})
      this.watcher = null
    }
    void this.store.changes?.close?.().catch?.(() => {})
    for (const dispose of this.hooks) {
      try {
        dispose()
      } catch {
        /* already gone */
      }
    }
    this.hooks = []
  }

  /** 变更账本监听：对已建过快照的工作区挂 fs.watch；异常只警告，不影响其它功能。 */
  installWatcher() {
    if (this.watcher !== null) return
    if (this.store.settings.enabled !== true) return
    try {
      this.watcher = new WorkspaceWatchers({ ctx: this.ctx, store: this.store })
      void this.watcher.start().catch((error) => {
        void this.store.log(`watcher start: ${errorMessage(error)}`)
      })
    } catch (error) {
      this.watcher = null
      void this.store.log(`watcher init: ${errorMessage(error)}`)
    }
  }

  installHooks() {
    const on = (event, handler, label) => {
      try {
        const dispose = this.ctx.on(event, handler)
        if (typeof dispose === 'function') this.hooks.push(dispose)
      } catch (error) {
        void this.store.log(`hook ${label}: ${errorMessage(error)}`)
      }
    }
    on('session/created', (session) => { this.onSessionCreated(session) }, 'session/created')
    on('session/event', (session, event) => { this.onSessionEvent(session, event) }, 'session/event')
    on('tools/pre-execute', async (exec, next) => {
      try {
        const sid = exec?.agent?.id ?? exec?.agent?.session?.header?.id
        const session = exec?.agent?.session
        if (typeof sid === 'string' && session !== undefined
          && this.store.index.sessions[sid]?.snapshotId === undefined) {
          if (this.pendingSnapshots.has(sid)) {
            // Let a snapshot that is still waiting for workspace attach finish
            // with what is known now; the tool is about to touch the workspace.
            this.snapshotWaitStop.add(sid)
          } else if (this.eligible(session)) {
            this.ensureSnapshot(session, 'before-tool', { waitForWorkspace: true })
          }
        }
        const pending = sid === undefined ? undefined : this.pendingSnapshots.get(sid)
        if (pending !== undefined) await Promise.race([pending, new Promise(resolve => setTimeout(resolve, SNAPSHOT_WAIT_MS))])
      } catch {
        /* never block a tool on snapshot trouble */
      }
      return next()
    }, 'tools/pre-execute')
  }

  eligible(session) {
    if (this.store.settings.enabled !== true) return false
    const header = session?.header
    if (header === null || header === undefined) return false
    if (header.origin === 'subagent') return false
    const cwd = header.cwd
    if (typeof cwd !== 'string' || cwd === '') return false
    const value = normalizePath(cwd)
    const home = normalizePath(dshHome())
    if (value === home || value.toLowerCase().startsWith(home.toLowerCase() + '\\')) return false
    if (/^[a-z]:\\?$/i.test(value)) return false
    return existsSync(value)
  }

  onSessionCreated(session) {
    try {
      // Watch the Session's real writable roots even when a snapshot is not
      // eligible (e.g. a worktree cwd outside the workspace main directory).
      const rooted = this.watcher?.ensureSessionRoots?.(session)
      if (rooted !== undefined && typeof rooted.catch === 'function') void rooted.catch(() => {})
      if (!this.eligible(session)) return
      this.ensureSnapshot(session, 'conversation-start', { waitForWorkspace: true })
    } catch (error) {
      void this.store.log(`session/created: ${errorMessage(error)}`)
    }
  }

  onSessionEvent(session, event) {
    try {
      const id = session?.header?.id
      if (typeof id !== 'string') return
      const record = this.store.index.sessions[id]
      if (record !== undefined) {
        record.lastActivityAt = Date.now()
        void this.store.save()
      }
      if (event?.type === 'user/message' && this.eligible(session)) {
        const hadPending = this.pendingSnapshots.has(id)
        if (hadPending) this.snapshotWaitStop.add(id)
        this.ensureSnapshot(session, 'first-user-message', { waitForWorkspace: !hadPending })
      }
    } catch {
      /* ignore */
    }
  }

  ensureSnapshot(session, reason, options = {}) {
    const id = session?.header?.id
    if (typeof id !== 'string' || id === '') return null
    const existing = this.store.index.sessions[id]
    if (existing !== undefined && existing.snapshotId !== undefined) return this.pendingSnapshots.get(id) ?? null
    if (this.pendingSnapshots.has(id)) return this.pendingSnapshots.get(id)
    const promise = (this.openPromise ?? Promise.resolve())
      .then(() => captureSnapshot(this.ctx, this.store, this.jobs, session, {
        reason,
        waitForWorkspace: options.waitForWorkspace === true,
        waitForWorkspaceMs: WORKSPACE_ATTACH_WAIT_MS,
        shouldStopWaiting: () => this.snapshotWaitStop.has(id),
      }))
      .then((record) => {
        if (record !== null && this.watcher !== null) {
          const roots = Array.isArray(record.roots) && record.roots.length > 0
            ? record.roots.map(row => row.path ?? row)
            : [record.workspacePath]
          for (const root of roots) {
            if (typeof root === 'string' && root !== '') {
              void this.watcher.ensureWorkspace(root).catch(() => {})
            }
          }
        }
        return record
      })
      .catch(() => null)
      .finally(() => {
        this.pendingSnapshots.delete(id)
        this.snapshotWaitStop.delete(id)
      })
    this.pendingSnapshots.set(id, promise)
    return promise
  }

  async titleFor(sessionId) {
    const cached = this.titleCache.get(sessionId)
    if (cached !== undefined && Date.now() - cached.at < TITLE_TTL_MS) return cached.title
    let title = ''
    try {
      title = await readTitle(this.ctx, sessionId)
    } catch {
      title = ''
    }
    this.titleCache.set(sessionId, { title, at: Date.now() })
    return title
  }

  async sessionsForUi(sessionRows) {
    const sessions = Array.isArray(sessionRows) ? sessionRows : await listSessions(this.ctx)
    const registry = this.ctx.get('workspaceRegistry')
    const archived = Array.isArray(registry?.archivedSessionIds) ? registry.archivedSessionIds : []
    const pinned = Array.isArray(registry?.pinnedSessionIds) ? registry.pinnedSessionIds : []
    // Real membership: workspace accounts (sessionIds) plus resolveBySession.
    const membership = await workspaceMembership(this.ctx)
    const rows = []
    for (const session of sessions.slice(0, 2000)) {
      let workspace = membership.get(session.id)
      if (workspace === undefined) {
        try {
          workspace = (await workspaceForSession(this.ctx, session.id)) ?? undefined
        } catch {
          workspace = undefined
        }
      }
      const snapshot = this.store.index.sessions[session.id]
      const title = this.store.settings.hideTitles ? '' : await this.titleFor(session.id)
      rows.push({
        id: session.id,
        title: title === '' ? session.id : title,
        cwd: session.cwd,
        workspaceId: workspace?.id ?? '',
        workspaceTitle: workspace?.title ?? '',
        workspacePath: workspace?.mainPath ?? '',
        workspaceRoots: workspace?.roots ?? [],
        environmentId: workspace?.environmentId ?? null,
        createdAt: session.createdAt,
        sizeBytes: session.sizeBytes,
        origin: session.origin ?? null,
        parentSession: session.parentSession ?? null,
        isSubagent: session.origin === 'subagent',
        live: this.ctx.get('sessions')?.get?.(session.id) !== undefined,
        archived: archived.includes(session.id),
        pinned: pinned.includes(session.id),
        hasSnapshot: snapshot !== undefined && snapshot.snapshotId !== undefined,
        snapshotId: snapshot?.snapshotId ?? null,
      })
    }
    return rows
  }

  snapshotsForUi() {
    const rows = this.store.allSnapshots().slice(0, 500)
    return rows.map(row => ({
      id: row.id,
      sessionId: row.sessionId,
      title: typeof row.title === 'string' ? row.title : '',
      reason: typeof row.reason === 'string' ? row.reason : '',
      workspaceId: row.workspaceId ?? null,
      workspaceTitle: row.workspaceTitle ?? '',
      workspacePath: row.workspacePath,
      roots: Array.isArray(row.roots) ? row.roots : [],
      environmentId: row.environmentId ?? null,
      createdAt: row.createdAt,
      status: row.status,
      files: row.files,
      bytesRaw: row.bytesRaw,
      bytesStored: row.bytesStored,
      restoredAt: row.restoredAt ?? null,
      undoneAt: row.undoneAt ?? null,
      verify: row.verify ?? null,
      warnings: Array.isArray(row.warnings) ? row.warnings.slice(0, 5).map(item => String(item)) : [],
    }))
  }

  async state() {
    const settings = settingsForClient(this.store.settings)
    const sessionRows = await listSessions(this.ctx).catch(() => [])
    const sessions = await this.sessionsForUi(sessionRows)
    const workspaces = await listWorkspaces(this.ctx)
    const workspaceState = []
    for (const workspace of workspaces) {
      let safety = { roots: workspace.roots.map(path => ({ path, exclusive: true, sharedWith: [] })), protectedDirs: [] }
      try {
        safety = await workspaceDirectorySafety(this.ctx, workspace, { workspaces, sessions: sessionRows })
      } catch {
        /* UI safety hints are advisory; the delete route recomputes them */
      }
      workspaceState.push({
        id: workspace.id,
        title: workspace.title,
        environmentId: workspace.environmentId,
        mainPath: workspace.mainPath,
        roots: safety.roots,
        sessionCount: workspace.sessionIds.length,
        legacy: workspace.legacy === true,
      })
    }
    let ledger = null
    try {
      ledger = this.store.changes?.stats?.() ?? null
    } catch {
      ledger = null
    }
    let protectedList = []
    try {
      protectedList = protectedRoots().slice(0, 200)
    } catch {
      protectedList = []
    }
    return {
      ok: true,
      version: '2.0.1',
      settings,
      sessions,
      workspaces: workspaceState,
      snapshots: this.snapshotsForUi(),
      trash: await this.store.trashList(),
      cascadeLog: Array.isArray(this.store.index.cascadeLog)
        ? this.store.index.cascadeLog.slice(-20)
        : [],
      backups: listBackups(this.store).slice(0, 100),
      jobs: this.jobs.list().slice(0, 20),
      lastRestore: this.lastRestore,
      dataDir: this.store.root,
      backupRoot: this.store.settings.backupRoot,
      autoCleanupHours: this.store.settings.emptyHours,
      ledger,
      protectedRoots: protectedList,
    }
  }

  /** 回滚/删除期间暂停账本，避免把插件自己的写/删记到对话名下。 */
  /**
   * 回滚/删除期间暂停账本。`fn` 收到一个 touched 集合：把本次操作自己写入/
   * 删除的绝对路径加进去（小写），监听器恢复时只丢弃这些，其它并发变化补记。
   */
  async withLedgerPaused(fn) {
    const changes = this.store.changes
    const touched = new Set()
    changes?.pause?.(touched)
    try {
      return await fn(touched)
    } finally {
      changes?.resume?.()
    }
  }

  /** Undo the newest conversation of a workspace (context-menu action). */
  async undoWorkspace(ref, options = {}) {
    const workspaceId = typeof ref === 'string' ? '' : String(ref?.workspaceId ?? '')
    const workspacePath = typeof ref === 'string' ? ref : String(ref?.workspacePath ?? '')
    const workspaces = await listWorkspaces(this.ctx)
    let workspace = workspaceId === '' ? null : workspaces.find(item => item.id === workspaceId) ?? null
    if (workspace === null && workspacePath !== '') {
      const matches = workspaces.filter(item => item.roots.some(root => samePath(root, workspacePath))
        || samePath(item.mainPath, workspacePath))
      if (matches.length > 1) throw new Error('多个工作区共用这个目录，请从工作区菜单重试')
      if (matches.length === 1) workspace = matches[0]
    }
    try {
      await this.store.migrateLegacyBuckets()
    } catch {
      /* legacy buckets remain usable */
    }
    let snapshot = null
    if (workspace !== null) {
      snapshot = latestUndoableSnapshot(this.store, workspace.id, workspace.mainPath)
      if (snapshot === null) {
        // Legacy path buckets stay usable only when no other workspace
        // overlaps this workspace's roots (otherwise ownership is ambiguous).
        const overlapsOther = workspaces.some(other => other.id !== workspace.id
          && other.roots.some(root => workspace.roots.some(mine => pathsOverlap(root, mine))))
        if (!overlapsOther) {
          const legacyRows = this.store.allSnapshots().filter(item => item.workspaceId == null
            && (item.undoneAt === undefined || item.undoneAt === null)
            && (workspace.sessionIds.includes(item.sessionId)
              || workspace.roots.some(root => typeof item.workspacePath === 'string' && samePath(root, item.workspacePath))))
          if (legacyRows.length > 0) {
            snapshot = legacyRows.sort((a, b) => b.createdAt - a.createdAt)[0]
          }
        }
      }
    } else if (workspaceId === '' && workspacePath !== '') {
      // Legacy route without a workspace id: keep the path-bucket behaviour.
      snapshot = latestUndoableSnapshot(this.store, workspacePath)
    }
    if (snapshot === null) throw new Error('没有可撤销的新对话')
    if (this.jobs.runningCount() > 0) throw new Error('有任务正在运行，请稍后再试')
    const session = this.store.index.sessions[snapshot.sessionId]
    if (session !== undefined && await this.isLive(snapshot.sessionId)) {
      await this.ensureStopped(snapshot.sessionId)
    }
    return undoSession(this.ctx, this.store, this.jobs, snapshot.id, options)
  }

  /** Items the AI repair deferred to the next start. */
  async applyPendingCleanup() {
    const file = join(dataDir(), 'pending-cleanup.json')
    const rows = await readJson(file, [])
    if (!Array.isArray(rows) || rows.length === 0) return
    const left = []
    for (const row of rows) {
      try {
        if (typeof row?.path !== 'string' || !existsSync(row.path)) continue
        await this.store.trashAdd(row.path, 'deferred', { name: `deferred-${row.path.split(/[\\/]/).pop()}` })
        await this.store.log(`deferred cleanup: ${row.path}`)
      } catch {
        left.push(row)
      }
    }
    await writeJsonAtomic(file, left.slice(-200))
  }

  async isLive(sessionId) {
    try {
      return this.ctx.get('sessions')?.get?.(sessionId) !== undefined
    } catch {
      return false
    }
  }

  async ensureStopped(sessionId) {
    try {
      const agents = this.ctx.get('agents')
      if (agents?.get?.(sessionId)?.status === 'running') await agents.get(sessionId).abort?.()
    } catch {
      /* best effort */
    }
  }

  /**
   * DSH 0.4 deletes a subagent only together with the Session that created it.
   * Refuse a standalone request before scanning, retaining, or deleting
   * anything, and point the user at the main conversation instead.
   */
  async assertStandaloneSubagentAllowed(sessionId) {
    let sessions = []
    try {
      sessions = await listSessions(this.ctx)
    } catch {
      sessions = []
    }
    const blocker = subagentParentBlocker(sessions, sessionId)
    if (blocker === null) return
    if (blocker.parentTitle === '') {
      try {
        blocker.parentTitle = await readTitle(this.ctx, blocker.parentSession)
      } catch {
        blocker.parentTitle = ''
      }
    }
    throw subagentStandaloneDeleteError(blocker)
  }

  async scan(sessionId) {
    await this.assertStandaloneSubagentAllowed(sessionId)
    const job = this.jobs.create('scan', ['records', 'events', 'files', 'attachments'], { sessionId })
    try {
      this.jobs.begin(job, 'records')
      const plan = await buildDeletionPlan(this.ctx, this.store, sessionId, {
        timeWindowScan: this.store.settings.timeWindowScan,
      })
      this.jobs.begin(job, 'events')
      this.jobs.begin(job, 'files', plan.files.created.length + plan.files.scanned.length)
      this.jobs.begin(job, 'attachments', plan.attachments.objects.length)
      let suggestion = null
      if (this.store.settings.aiSuggest === true) {
        try {
          suggestion = await suggestSelections(this.ctx, this.store.settings, plan)
        } catch {
          suggestion = null
        }
      }
      const result = { plan, suggestion }
      this.jobs.finish(job, result)
      return { jobId: job.id, plan, suggestion }
    } catch (error) {
      this.jobs.fail(job, error)
      throw error
    }
  }

  async executeDelete(body) {
    const sessionId = String(body?.sessionId ?? '')
    if (sessionId === '') throw new Error('缺少会话 id')
    await this.assertStandaloneSubagentAllowed(sessionId)
    if (this.jobs.runningCount() > 0) throw new Error('有任务正在运行，请稍后再试')
    const operationId = typeof body?.operationId === 'string' ? body.operationId.trim().slice(0, 80) : ''
    // One outer job spans planning, the main conversation, every descendant
    // and finalisation. The inner jobs still expose fine-grained progress,
    // while this record guarantees there is never a "no running job" gap in
    // the middle of a composite delete.
    const operation = this.jobs.create('delete-operation', ['prepare', 'main', 'children', 'finish'], {
      sessionId,
      ...(operationId === '' ? {} : { operationId }),
    })
    try {
      this.jobs.begin(operation, 'prepare')
      const plan = await buildDeletionPlan(this.ctx, this.store, sessionId, {
        timeWindowScan: this.store.settings.timeWindowScan,
      })
      const allowed = new Set([
        ...plan.files.created.map(row => row.path),
        ...plan.files.scanned.map(row => row.path),
      ])
      const requested = Array.isArray(body?.files) ? body.files.filter(path => allowed.has(path)) : []
      const hasSnapshot = this.store.index.sessions[sessionId]?.snapshotId !== undefined
      // One official deletion unit: the root plus its subagent/side
      // descendants. purgeSession builds child plans before removing records,
      // retains recoverable copies, then calls workspaceRegistry.deleteSession.
      this.jobs.begin(operation, 'main', 1)
      const result = await this.withLedgerPaused(async (touched) => {
        const purged = await purgeSession(this.ctx, this.store, this.jobs, plan, {
          files: requested,
          attachments: body?.attachments !== false,
          schedules: body?.schedules !== false,
          timeWindowScan: this.store.settings.timeWindowScan,
        })
        for (const row of purged.removed ?? []) {
          if (typeof row?.path === 'string' && row.path !== '') touched.add(normalizePath(row.path).toLowerCase())
        }
        return purged
      })
      this.jobs.bump(operation, 0, '')

      const cascade = result.cascade ?? { count: 0, removed: 0, errors: 0, children: [] }
      this.jobs.begin(operation, 'children', Math.max(1, Number(cascade.count) || 0))
      operation.done = operation.total
      this.jobs.bump(operation, 0, '')

      this.jobs.begin(operation, 'finish', 1)
      if (hasSnapshot && body?.deleteSnapshot === true) {
        const id = this.store.index.sessions[sessionId]?.snapshotId
        if (typeof id === 'string') await this.store.removeSnapshot(id)
      }
      this.jobs.bump(operation, 0, '')
      if (result.counts !== undefined) result.counts.children = cascade.count
      const errorCount = Number(result.counts?.errors) || 0
      this.jobs.finish(operation, {
        ok: errorCount === 0,
        removed: Number(result.counts?.removed) || 0,
        children: Number(cascade.count) || 0,
        errors: errorCount,
      })
      return { ...result, cascade }
    } catch (error) {
      this.jobs.fail(operation, error)
      throw error
    }
  }

  /**
   * Remove tasks that target this workspace or any Session in its deletion
   * trees. DSH's own session-stop handler removes active tasks for concrete
   * Sessions; this also catches workspace-target `new`/`new_once` tasks and
   * paused/ended leftovers. Returns false when any removal failed.
   */
  async removeSchedulesForWorkspace(workspaceId, sessionIds, report) {
    let schedule
    try {
      schedule = this.ctx.get('schedule')
    } catch {
      schedule = undefined
    }
    if (schedule === undefined || typeof schedule.list !== 'function' || typeof schedule.edit !== 'function') return true
    let tasks = []
    try {
      tasks = await listScheduleTasks(this.ctx)
    } catch (error) {
      report.errors.push({ id: 'schedule', message: `读取定时任务失败：${errorMessage(error)}` })
      return false
    }
    let ok = true
    for (const task of tasks) {
      if (!scheduleTargetsWorkspace(task, workspaceId) && !scheduleTargetsSession(task, sessionIds)) continue
      const id = String(task?.id ?? '')
      if (id === '') continue
      try {
        const result = await schedule.edit({ id, action: 'delete' })
        if (result?.code !== 'schedule_not_found') {
          report.schedulesRemoved.push({ id, title: String(task.title ?? '') })
        }
      } catch (error) {
        report.errors.push({ id: 'schedule', scheduleId: id, message: `删除定时任务 ${id} 失败：${errorMessage(error)}` })
        ok = false
      }
    }
    return ok
  }

  async deleteWorkspace(body) {
    const workspaceId = String(body?.workspaceId ?? '')
    if (workspaceId === '') throw new Error('缺少工作区 id')
    if (body?.ack !== true) throw new Error('缺少风险确认')
    if (this.jobs.runningCount() > 0) throw new Error('有任务正在运行，请稍后再试')
    const registry = this.ctx.get('workspaceRegistry')
    const workspaces = await listWorkspaces(this.ctx)
    const workspace = workspaces.find(item => item.id === workspaceId) ?? null
    if (workspace === null) throw new Error('找不到这个工作区')
    const allSessions = await listSessions(this.ctx)
    const sessionById = new Map(allSessions.map(row => [row.id, row]))
    // Real membership: workspace.sessionIds. A path/cwd guess is used only for
    // a legacy registry that exposes no sessionIds field at all.
    let members
    if (workspace.raw !== null && typeof workspace.raw === 'object' && Array.isArray(workspace.raw.sessionIds)) {
      members = workspace.sessionIds.map(id => sessionById.get(id)).filter(row => row !== undefined)
    } else {
      members = allSessions.filter(session => typeof session.cwd === 'string'
        && workspace.roots.some(root => samePath(root, session.cwd)))
    }
    const memberIds = new Set(members.map(row => row.id))
    // Process only the top conversation of each tree; the official deleteSession
    // removes its subagent/side descendants as one unit.
    const topLevel = members.filter(row => {
      if ((row.origin === 'subagent' || row.origin === 'side')
        && typeof row.parentSession === 'string' && memberIds.has(row.parentSession)) return false
      return true
    }).sort((left, right) => {
      const rank = (row) => (row.origin === 'subagent' ? 1 : row.origin === 'side' ? 2 : 0)
      return rank(left) - rank(right) || left.createdAt - right.createdAt
    })

    const safety = await workspaceDirectorySafety(this.ctx, workspace, { workspaces, sessions: allSessions })
    const protectedDirs = safety.protectedDirs
    const anySharedRoot = safety.roots.some(row => !row.exclusive)
    const canRollback = body?.rollbackFirst === true && !anySharedRoot
    const job = this.jobs.create('workspace-delete', ['sessions', 'workspace', 'verify'], { workspaceId })
    const report = {
      workspaceId,
      title: workspace.title,
      environmentId: workspace.environmentId,
      roots: workspace.roots,
      sessions: [],
      errors: [],
      warnings: [],
      skippedShared: [],
      sharedRoots: safety.roots.filter(row => !row.exclusive).map(row => ({
        path: row.path,
        sharedWith: row.sharedWith,
      })),
      folderMoved: false,
      folderMovedPaths: [],
      folderSkipped: [],
      official: false,
      aborted: false,
      schedulesRemoved: [],
    }
    if (body?.rollbackFirst === true && anySharedRoot) {
      report.warnings.push('工作区目录与其他工作区/会话共享，已跳过「先回滚」以避免动到共享目录里的文件')
    }
    const handled = new Set()
    const internalIds = new Set(memberIds)
    try {
      this.jobs.begin(job, 'sessions', topLevel.length)
      const preflightPlans = new Map()
      const isSessionRunning = (id) => {
        try {
          return this.ctx.get('agents')?.get?.(id)?.status === 'running'
        } catch {
          return false
        }
      }

      // Preflight every member tree before mutating anything. A running
      // Session (or a tree that cannot even be scanned) aborts the whole
      // workspace deletion while the workspace and every folder still exist.
      for (const session of topLevel) {
        const tree = deletionSetOf(allSessions, session.id)
        for (const id of tree) internalIds.add(id)
        const runningId = tree.find(id => isSessionRunning(id))
        if (runningId !== undefined) {
          report.errors.push({
            id: session.id,
            message: `预检失败：对话 ${runningId === session.id ? session.id : `${session.id}（子对话 ${runningId}）`} 仍在运行，未删除工作区或文件夹`,
          })
          continue
        }
        try {
          const treeIds = new Set(tree)
          const plan = await buildDeletionPlan(this.ctx, this.store, session.id, { timeWindowScan: false, treeIds })
          const childPlans = []
          for (const child of descendantsOf(allSessions, session.id)) {
            try {
              childPlans.push(await buildDeletionPlan(this.ctx, this.store, child.id, {
                timeWindowScan: false, treeIds, cascadeChildren: false,
              }))
            } catch (error) {
              report.errors.push({ id: child.id, message: `预检子对话失败：${errorMessage(error)}` })
            }
          }
          if (canRollback) {
            const snapshot = this.store.index.sessions[session.id]?.snapshotId
            if (typeof snapshot === 'string' && this.store.getSnapshot(snapshot) === null) {
              report.errors.push({ id: session.id, message: `预检失败：找不到快照 ${snapshot}，未删除工作区` })
            }
          }
          preflightPlans.set(session.id, { plan, childPlans, tree })
        } catch (error) {
          report.errors.push({ id: session.id, message: `预检失败：${errorMessage(error)}` })
        }
      }
      if (report.errors.length > 0) {
        report.aborted = true
        report.ok = false
        report.residue = { clean: false, items: [{ kind: 'workspace-registration', path: workspace.mainPath ?? '' }] }
        this.jobs.finish(job, report)
        return report
      }

      for (const session of topLevel) {
        if (handled.has(session.id)) continue
        const preflight = preflightPlans.get(session.id)
        const tree = preflight?.tree ?? deletionSetOf(allSessions, session.id)
        try {
          const snapshot = this.store.index.sessions[session.id]?.snapshotId
          if (canRollback && typeof snapshot === 'string') {
            const undone = await undoSession(this.ctx, this.store, this.jobs, snapshot)
            report.sessions.push({ id: session.id, ok: true, removed: undone.cleanup?.removed?.length ?? 0 })
            for (const child of undone.cascade?.children ?? []) {
              if (typeof child?.id !== 'string' || handled.has(child.id)) continue
              handled.add(child.id)
              report.sessions.push({ id: child.id, ok: child.ok !== false, cascade: true })
            }
          } else {
            const treeIds = new Set(tree)
            const plan = preflight?.plan ?? await buildDeletionPlan(this.ctx, this.store, session.id, { timeWindowScan: false, treeIds })
            const childPlans = preflight?.childPlans ?? []
            const result = await this.withLedgerPaused(async (touched) => {
              const purged = await purgeSession(this.ctx, this.store, this.jobs, plan, {
                files: plan.files.created.map(row => row.path),
                attachments: true,
                schedules: true,
                childPlans,
                protectedDirs,
              })
              for (const row of purged.removed ?? []) {
                if (typeof row?.path === 'string' && row.path !== '') touched.add(normalizePath(row.path).toLowerCase())
              }
              return purged
            })
            report.sessions.push({
              id: session.id,
              ok: result.ok !== false,
              removed: result.counts?.removed ?? 0,
              errors: result.counts?.errors ?? 0,
              cascade: result.cascade,
            })
            report.official = report.official || result.official === true
            for (const child of result.cascade?.children ?? []) {
              if (typeof child?.id !== 'string' || handled.has(child.id)) continue
              handled.add(child.id)
              report.sessions.push({
                id: child.id, ok: child.ok !== false, cascade: true,
                removed: child.removed ?? 0, errors: child.errors ?? 0,
              })
            }
            for (const row of result.skippedShared ?? []) report.skippedShared.push(row)
          }
          for (const id of tree) handled.add(id)
        } catch (error) {
          report.errors.push({ id: session.id, message: errorMessage(error) })
          report.sessions.push({ id: session.id, ok: false, errors: 1 })
          report.aborted = true
          this.jobs.bump(job, 0, session.cwd ?? '')
          break
        }
        this.jobs.bump(job, 0, session.cwd ?? '')
      }
      if (report.errors.length > 0) {
        report.aborted = true
        report.ok = false
        report.residue = { clean: false, items: [{ kind: 'workspace-registration', path: workspace.mainPath ?? '' }] }
        this.jobs.finish(job, report)
        return report
      }

      this.jobs.begin(job, 'workspace')
      if (registry === undefined || typeof registry.delete !== 'function') throw new Error('DSH 工作区注册表不支持删除工作区')
      if (!await this.removeSchedulesForWorkspace(workspaceId, internalIds, report)) {
        report.aborted = true
        report.ok = false
        report.residue = { clean: false, items: [{ kind: 'workspace-registration', path: workspace.mainPath ?? '' }] }
        this.jobs.finish(job, report)
        return report
      }
      await registry.delete(workspaceId)

      // Folder-to-trash: explicit opt-in and exclusive directories only. A
      // directory that is shared with, contains, or is contained by another
      // workspace's root (or any non-member Session's cwd) is never moved.
      const label = workspace.title || workspace.mainPath || workspaceId
      if (body?.removeFolder === true) {
        const ordered = [...safety.roots].sort((left, right) => left.path.length - right.path.length)
        const movedRoots = []
        for (const root of ordered) {
          if (!root.exclusive) {
            report.folderSkipped.push({ path: root.path, reason: 'shared', sharedWith: root.sharedWith })
            continue
          }
          if (movedRoots.some(parent => isInsideOrSame(parent, root.path))) {
            report.folderSkipped.push({ path: root.path, reason: 'covered-by-parent' })
            continue
          }
          if (samePath(root.path, dshHome()) || isInsideOrSame(dshHome(), root.path)
            || isPluginPath(root.path) || isProtectedPath(root.path) || isFilesystemRoot(root.path)) {
            report.folderSkipped.push({ path: root.path, reason: 'policy' })
            continue
          }
          const info = await lstatSafe(root.path)
          if (info === null) {
            report.folderSkipped.push({ path: root.path, reason: 'missing' })
            continue
          }
          if (info.isSymbolicLink() || !info.isDirectory()) {
            report.folderSkipped.push({ path: root.path, reason: info.isSymbolicLink() ? 'symlink' : 'not-directory' })
            continue
          }
          try {
            await this.store.trashAdd(root.path, 'workspace-folder', {
              name: `workspace-${workspaceId}`,
              workspaceId,
              groupKind: 'workspace',
              workspaceTitle: String(label).trim().slice(0, 120),
            })
            report.folderMoved = true
            report.folderMovedPaths.push(root.path)
            movedRoots.push(root.path)
          } catch (error) {
            report.errors.push({ id: 'folder', path: root.path, message: errorMessage(error) })
          }
        }
      } else {
        for (const root of safety.roots) {
          report.folderSkipped.push({
            path: root.path,
            reason: root.exclusive ? 'not-requested' : 'shared',
            ...(root.exclusive ? {} : { sharedWith: root.sharedWith }),
          })
        }
      }
      if (body?.deleteSnapshots !== false) {
        const rows = [...this.store.snapshotsForWorkspace(workspaceId, workspace.mainPath)]
        // Legacy path buckets still owned by this workspace's sessions can be
        // removed too; snapshots of other workspaces sharing the directory are
        // never touched.
        for (const row of this.store.allSnapshots()) {
          if (row.workspaceId == null && memberIds.has(row.sessionId)) rows.push(row)
        }
        const seen = new Set()
        for (const row of rows) {
          if (seen.has(row.id)) continue
          seen.add(row.id)
          await this.store.removeSnapshot(row.id)
        }
      }

      this.jobs.begin(job, 'verify')
      const stillThere = typeof registry?.list === 'function'
        && registry.list().some(item => String(item.id) === workspaceId)
      report.residue = {
        clean: !stillThere && (report.errors.length === 0),
        items: stillThere ? [{ kind: 'workspace-registration', path: workspace.mainPath ?? '' }] : [],
      }
      report.ok = report.errors.length === 0
      this.jobs.finish(job, report)
      return report
    } catch (error) {
      this.jobs.fail(job, error)
      throw error
    }
  }

  /**
   * Put a restored session back into the workspace recorded in its trash meta.
   * Without a recorded workspaceId the recorded environment id is used, and
   * only then a cwd match when exactly one workspace owns that directory.
   */
  async reattachSession(sessionId, workspaceId) {
    const registry = this.ctx.get('workspaceRegistry')
    if (registry === undefined || typeof registry.list !== 'function') {
      return { ok: false, attached: null, reason: 'no-registry', message: '没有工作区注册表，对话留在未分组' }
    }
    const workspaces = await listWorkspaces(this.ctx)
    const recorded = typeof workspaceId === 'string' ? workspaceId : ''
    let target = null
    let source = ''
    let reason = ''
    let message = ''
    if (recorded !== '') {
      target = workspaces.find(item => item.id === recorded) ?? null
      if (target === null) {
        return { ok: false, attached: null, reason: 'workspace-missing', message: '记录的原工作区已不存在，对话留在未分组' }
      }
      source = 'recorded-workspace'
    } else {
      // Old trash entries: the Session log may still name its environment.
      let envId = ''
      try {
        envId = await recordedEnvironmentId(this.ctx, sessionId)
      } catch {
        envId = ''
      }
      if (envId !== '') {
        const matches = workspaces.filter(item => item.environmentId === envId)
        if (matches.length === 1) {
          target = matches[0]
          source = 'recorded-environment'
        }
      }
      if (target === null) {
        let cwd = ''
        try {
          const session = (await listSessions(this.ctx)).find(item => item.id === sessionId)
          if (typeof session?.cwd === 'string' && session.cwd !== '') {
            const info = await sessionRoots(this.ctx, { header: session }).catch(() => ({ cwd: '' }))
            cwd = info.cwd || normalizePath(session.cwd)
          }
        } catch {
          cwd = ''
        }
        if (cwd !== '') {
          const matches = workspaces.filter(item => item.roots.some(root => samePath(root, cwd))
            || samePath(item.mainPath, cwd))
          if (matches.length === 1) {
            target = matches[0]
            source = 'legacy-path'
          } else if (matches.length > 1) {
            reason = 'ambiguous'
            message = '多个工作区共用这个目录，无法确定原工作区，对话留在未分组'
          }
        }
      }
    }
    if (target === null) {
      return {
        ok: false,
        attached: null,
        reason: reason || 'no-workspace',
        message: message || '找不到原工作区，对话留在未分组',
      }
    }
    const existing = workspaces.find(item => item.sessionIds.includes(sessionId)) ?? null
    if (existing !== null && existing.id !== target.id) {
      return {
        ok: false,
        attached: null,
        reason: 'owned-by-other',
        message: `这个对话已属于另一个工作区（${existing.title || existing.id}），未改挂`,
      }
    }
    const attach = target.raw?.attachSession
    if (typeof attach !== 'function') {
      return { ok: false, attached: null, reason: 'unsupported', message: '工作区不支持重新挂载会话' }
    }
    try {
      if (existing === null) await attach.call(target.raw, sessionId)
    } catch (error) {
      return { ok: false, attached: null, reason: 'attach-failed', message: `重新挂回工作区失败：${errorMessage(error)}` }
    }
    return {
      ok: true,
      attached: {
        id: target.id,
        workspaceId: target.id,
        path: target.mainPath,
        title: target.title,
        roots: target.roots,
        environmentId: target.environmentId,
        source,
        alreadyAttached: existing !== null,
      },
      reason: '',
      message: '',
    }
  }

  /** Delete a conversation draft that was abandoned with no messages. */
  async watchEmptyDrafts() {
    if (this.started !== true || this.draftTick === true) return
    if (this.store.settings.autoDeleteEmptyDrafts !== true) {
      this.draftCandidates.clear()
      return
    }
    this.draftTick = true
    try {
      const sessions = await listSessions(this.ctx)
      const now = Date.now()
      const seen = new Set()
      for (const session of sessions) {
        if (session.origin === 'subagent') {
          this.draftCandidates.delete(session.id)
          continue
        }
        if (this.ctx.get('sessions')?.get?.(session.id) !== undefined || session.live === true) {
          this.draftCandidates.delete(session.id)
          continue
        }
        if (session.persisted === false || !(session.createdAt > 0)) continue
        if ((session.sizeBytes ?? 0) > 4096) {
          this.draftCandidates.delete(session.id)
          continue
        }
        if (now - session.createdAt < 6000) continue
        seen.add(session.id)
        const first = this.draftCandidates.get(session.id)
        if (first === undefined) {
          this.draftCandidates.set(session.id, now)
          continue
        }
        if (now - first < 4000) continue
        const events = await readEvents(this.ctx, session.id)
        if (events.length === 0 || hasSessionContent(events)) {
          this.draftCandidates.delete(session.id)
          continue
        }
        if (this.jobs.runningCount() > 0) return
        try {
          await removeEmptyDraft(this.ctx, this.store, session.id)
          await this.store.log(`auto-delete empty draft ${session.id}`)
        } catch (error) {
          await this.store.log(`auto-delete empty draft failed ${session.id}: ${errorMessage(error)}`)
        }
        this.draftCandidates.delete(session.id)
      }
      for (const id of [...this.draftCandidates.keys()]) {
        if (!seen.has(id)) this.draftCandidates.delete(id)
      }
    } catch {
      /* watcher is best effort */
    } finally {
      this.draftTick = false
    }
  }

  async applySettings(body) {
    const patch = {}
    const source = body?.settings ?? body ?? {}
    const keys = [
      'enabled', 'excludes', 'includeAll', 'maxFileBytes', 'maxWorkspaceBytes', 'keepSnapshots',
      'keepDays', 'emptyHours', 'autoDeleteEmptyDrafts', 'trashDays', 'autoDeleteSnapshotAfterRestore', 'aiSuggest',
      'aiRepair', 'hideTitles', 'timeWindowScan', 'aiProvider', 'aiModel', 'backupRoot',
      'includeCredentials', 'ledgerMaxBytes', 'ledgerGraceSeconds', 'lineRollback',
      'oldSnapshotPolicy', 'restoreWarnFiles',
    ]
    for (const key of keys) {
      if (source[key] !== undefined) patch[key] = source[key]
    }
    await this.store.updateSettings(patch)
    // 总开关切换时同步挂/停监听。
    if (this.store.settings.enabled === true) this.installWatcher()
    else if (this.watcher !== null) {
      void this.watcher.stop().catch(() => {})
      this.watcher = null
    }
    return settingsForClient(this.store.settings)
  }

  /** Auto-clean empty conversations older than the configured hours. */
  async sweep() {
    try {
      if (this.store.settings.enabled !== true) return
      await this.applyPendingCleanup()
      const hours = toNumber(this.store.settings.emptyHours, 0)
      if (!(hours > 0)) return
      const cutoff = Date.now() - hours * 60 * 60 * 1000
      const sessions = await listSessions(this.ctx)
      for (const session of sessions) {
        const record = this.store.index.sessions[session.id]
        if (record === undefined) continue
        const created = session.createdAt || record.createdAt
        if (!(created > 0) || created > cutoff) continue
        if (session.live === true) continue
        if ((session.sizeBytes ?? 0) > 4096) continue
        const events = await readEvents(this.ctx, session.id)
        if (events.length === 0 || hasSessionContent(events)) continue
        if (this.jobs.runningCount() > 0) return
        try {
          // 空对话自动清理没有预览/确认：绝不能触发老快照的旧版删除。
          await undoSession(this.ctx, this.store, this.jobs, record.snapshotId, {
            legacyAck: false,
          })
          await this.store.log(`auto-clean empty session ${session.id}`)
        } catch (error) {
          await this.store.log(`auto-clean failed ${session.id}: ${errorMessage(error)}`)
        }
      }
      await this.store.pruneTrash(toNumber(this.store.settings.trashDays, 7))
    } catch {
      /* sweep is best effort */
    }
  }
}

function jsonRoute(handler) {
  return (req, res) => {
    void (async () => {
      try {
        const rejected = trustRejection(req)
        if (rejected !== undefined) {
          sendJson(res, rejected, { ok: false, error: 'forbidden' })
          return
        }
        if (req.method !== 'POST' && req.method !== 'GET') {
          sendJson(res, 405, { ok: false, error: 'method' })
          return
        }
        if (req.method === 'POST' && String(req.headers[HEADER] ?? '') !== '1') {
          sendJson(res, 403, { ok: false, error: 'missing-header' })
          return
        }
        let body = {}
        if (req.method === 'POST') {
          const text = await readBody(req)
          body = text.trim() === '' ? {} : JSON.parse(text)
        }
        const result = await handler(req, body, res)
        if (!res.headersSent) sendJson(res, 200, result ?? { ok: true })
      } catch (error) {
        if (!res.headersSent) {
          sendJson(res, 400, { ok: false, error: errorMessage(error), code: error?.code ?? null })
        } else {
          res.end()
        }
      }
    })()
  }
}

export function apply(ctx) {
  const runtime = new Runtime(ctx)
  try {
    ctx.effect(() => {
      void runtime.start().catch((error) => {
        void runtime.store.log(`start failed: ${errorMessage(error)}`)
      })
      return () => runtime.stop()
    }, 'conversation-snapshot: runtime')
  } catch {
    void runtime.start().catch(() => {})
  }

  const routes = [
    ['/state', jsonRoute(async () => runtime.state())],
    ['/snapshot/create', jsonRoute(async (req, body) => {
      const sessionId = String(body?.sessionId ?? '')
      const session = runtime.ctx.get('sessions')?.get?.(sessionId)
      if (session === undefined) throw new Error('会话未打开')
      const record = await captureSnapshot(runtime.ctx, runtime.store, runtime.jobs, session, { reason: 'manual' })
      if (record === null) throw new Error('无法为这个会话创建快照')
      return { ok: true, snapshotId: record.id }
    })],
    ['/restore/preview', jsonRoute(async (req, body) => {
      const snapshotId = String(body?.snapshotId ?? '')
      if (snapshotId === '') throw new Error('缺少快照 id')
      const plan = await previewRestore(runtime.ctx, runtime.store, snapshotId, {
        deleteSession: body?.deleteSession === true,
        legacyAck: body?.legacyAck === true,
      })
      return { ok: true, plan }
    })],
    ['/snapshot/restore', jsonRoute(async (req, body) => {
      const snapshotId = String(body?.snapshotId ?? '')
      if (snapshotId === '') throw new Error('缺少快照 id')
      if (body?.confirmed !== true) throw new Error('缺少确认')
      if (runtime.jobs.runningCount() > 0) throw new Error('有任务正在运行，请稍后再试')
      const options = restoreOptions(body)
      if (body?.deleteSession === true) {
        const undone = await undoSession(runtime.ctx, runtime.store, runtime.jobs, snapshotId, options)
        const restore = undone.restore
        const cascade = undone.cascade ?? { count: 0, children: [], errors: 0 }
        const sessionDeleted = restore?.cancelled !== true && undone.cleanup?.cancelled !== true
        return {
          ok: true,
          sessionDeleted,
          ...restorePayload(restore),
          counts: {
            ...restoreCounts(restore),
            errors: restore.errors.length + (undone.cleanup?.errors?.length ?? 0) + (cascade.errors ?? 0),
            children: cascade.count ?? 0,
          },
          cleanup: {
            removed: undone.cleanup?.removed?.length ?? 0,
            errors: undone.cleanup?.errors?.length ?? 0,
            cancelled: undone.cleanup?.cancelled === true,
          },
          cascade: {
            count: cascade.count ?? 0,
            errors: cascade.errors ?? 0,
            children: Array.isArray(cascade.children) ? cascade.children : [],
          },
        }
      }
      const report = await restoreSnapshot(runtime.ctx, runtime.store, runtime.jobs, snapshotId, options)
      return { ok: true, ...restorePayload(report) }
    })],
    ['/snapshot/delete', jsonRoute(async (req, body) => {
      const snapshotId = String(body?.snapshotId ?? '')
      if (snapshotId === '') throw new Error('缺少快照 id')
      await runtime.store.removeSnapshot(snapshotId)
      return { ok: true }
    })],
    ['/undo', jsonRoute(async (req, body) => {
      const options = restoreOptions(body)
      const snapshotId = typeof body?.snapshotId === 'string' ? body.snapshotId : ''
      if (snapshotId !== '') {
        if (body?.confirmed !== true) throw new Error('缺少确认')
        if (runtime.jobs.runningCount() > 0) throw new Error('有任务正在运行，请稍后再试')
        const report = await undoSession(runtime.ctx, runtime.store, runtime.jobs, snapshotId, options)
        const cascade = report.cascade ?? { count: 0, children: [], errors: 0 }
        const sessionDeleted = report.restore?.cancelled !== true && report.cleanup?.cancelled !== true
        return {
          ok: true,
          sessionDeleted,
          ...restorePayload(report.restore),
          counts: {
            ...restoreCounts(report.restore),
            errors: report.restore.errors.length + (cascade.errors ?? 0),
            children: cascade.count ?? 0,
          },
          cleanup: {
            removed: report.cleanup?.removed?.length ?? 0,
            errors: report.cleanup?.errors?.length ?? 0,
            cancelled: report.cleanup?.cancelled === true,
          },
          cascade: {
            count: cascade.count ?? 0,
            errors: cascade.errors ?? 0,
            children: Array.isArray(cascade.children) ? cascade.children : [],
          },
        }
      }
      const workspaceId = String(body?.workspaceId ?? '')
      const workspacePath = String(body?.workspacePath ?? '')
      if (workspaceId === '' && workspacePath === '') throw new Error('缺少工作区 id')
      if (body?.confirmed !== true) throw new Error('缺少确认')
      const report = await runtime.undoWorkspace({ workspaceId, workspacePath }, options)
      const cascade = report.cascade ?? { count: 0, children: [], errors: 0 }
      const sessionDeleted = report.restore?.cancelled !== true && report.cleanup?.cancelled !== true
      return {
        ok: true,
        sessionDeleted,
        ...restorePayload(report.restore),
        counts: {
          ...restoreCounts(report.restore),
          errors: report.restore.errors.length + (cascade.errors ?? 0),
          children: cascade.count ?? 0,
        },
        cleanup: {
          removed: report.cleanup?.removed?.length ?? 0,
          errors: report.cleanup?.errors?.length ?? 0,
          cancelled: report.cleanup?.cancelled === true,
        },
        cascade: {
          count: cascade.count ?? 0,
          errors: cascade.errors ?? 0,
          children: Array.isArray(cascade.children) ? cascade.children : [],
        },
      }
    })],
    ['/delete/scan', jsonRoute(async (req, body) => {
      const sessionId = String(body?.sessionId ?? '')
      if (sessionId === '') throw new Error('缺少会话 id')
      if (runtime.jobs.runningCount() > 0) throw new Error('有任务正在运行，请稍后再试')
      const scanned = await runtime.scan(sessionId)
      return { ok: true, jobId: scanned.jobId, plan: scanned.plan, suggestion: scanned.suggestion }
    })],
    ['/delete/execute', jsonRoute(async (req, body) => {
      if (body?.confirmed !== true) throw new Error('缺少确认')
      const result = await runtime.executeDelete(body)
      return { ok: true, result }
    })],
    ['/workspace/delete', jsonRoute(async (req, body) => {
      const report = await runtime.deleteWorkspace(body)
      return { ok: true, report }
    })],
    ['/trash/list', jsonRoute(async () => ({ ok: true, items: await runtime.store.trashList() }))],
    ['/trash/restore', jsonRoute(async (req, body) => {
      const id = String(body?.id ?? '')
      if (id === '') throw new Error('缺少条目 id')
      const meta = await runtime.store.trashRestore(id)
      let attached = null
      let attachReport = null
      if (meta?.kind === 'session-log' && meta?.isSubagent !== true && typeof meta.sessionId === 'string') {
        attachReport = await runtime.reattachSession(meta.sessionId,
          typeof meta.workspaceId === 'string' ? meta.workspaceId : '')
        attached = attachReport.attached ?? null
      }
      return { ok: true, meta, attached, attachReport }
    })],
    ['/session/attach', jsonRoute(async (req, body) => {
      const sessionId = String(body?.sessionId ?? '')
      if (sessionId === '') throw new Error('缺少会话 id')
      const attachReport = await runtime.reattachSession(sessionId, String(body?.workspaceId ?? ''))
      return { ok: true, attached: attachReport.attached ?? null, attachReport }
    })],
    ['/trash/purge', jsonRoute(async (req, body) => {
      const id = String(body?.id ?? '')
      if (id !== '') await runtime.store.trashPurge(id)
      else await runtime.store.trashPurgeAll()
      return { ok: true }
    })],
    ['/backup/create', jsonRoute(async (req, body) => {
      if (runtime.jobs.runningCount() > 0) throw new Error('有任务正在运行，请稍后再试')
      const record = await createBackup(runtime.ctx, runtime.store, runtime.jobs, {
        name: body?.name, includeApp: body?.includeApp === true,
      })
      return { ok: true, backup: record }
    })],
    ['/backup/restore', jsonRoute(async (req, body) => {
      const backupId = String(body?.backupId ?? '')
      if (backupId === '') throw new Error('缺少备份 id')
      if (body?.confirmed !== true) throw new Error('缺少确认')
      const result = await startRestore(runtime.store, backupId, {
        allowRemigration: body?.allowRemigration === true,
      })
      return { ok: true, ...result }
    })],
    ['/backup/check', jsonRoute(async (req, body) => {
      const backupId = String(body?.backupId ?? '')
      if (backupId === '') throw new Error('缺少备份 id')
      const result = await inspectBackupRestore(runtime.store, backupId)
      return { ok: true, ...result }
    })],
    ['/backup/delete', jsonRoute(async (req, body) => {
      const backupId = String(body?.backupId ?? '')
      if (backupId === '') throw new Error('缺少备份 id')
      await deleteBackup(runtime.store, backupId)
      return { ok: true }
    })],
    ['/settings', jsonRoute(async (req, body) => ({ ok: true, settings: await runtime.applySettings(body) }))],
    ['/job', jsonRoute(async (req) => {
      const id = new URL(req.url, 'http://local').searchParams.get('id') ?? ''
      const job = runtime.jobs.get(id)
      if (job === null) throw new Error('任务不存在')
      return { ok: true, job }
    })],
    ['/jobs', jsonRoute(async (req) => {
      const operationId = (new URL(req.url, 'http://local').searchParams.get('operationId') ?? '').trim().slice(0, 80)
      let jobs = runtime.jobs.list()
      if (operationId !== '') jobs = jobs.filter(job => job?.meta?.operationId === operationId)
      return { ok: true, jobs: jobs.slice(0, 10) }
    })],
    ['/job/cancel', jsonRoute(async (req, body) => ({ ok: runtime.jobs.cancel(String(body?.id ?? '')) }))],
    ['/repair', jsonRoute(async (req, body) => {
      if (runtime.store.settings.aiRepair !== true) throw new Error('AI 修复未开启')
      const item = body?.item ?? null
      if (item === null) throw new Error('缺少失败项')
      const result = await repairItem(runtime.ctx, runtime.store, runtime.jobs, item)
      return { ok: true, result }
    })],
  ]

  try {
    ctx.inject(['webServer'], (scope) => {
      const server = scope?.webServer ?? ctx.get?.('webServer')
      if (server === undefined || typeof server.register !== 'function') return
      const disposers = []
      for (const [path, handler] of routes) {
        try {
          disposers.push(server.register({ kind: 'exact', path: `${ROUTE}${path}`, handler }))
        } catch (error) {
          void runtime.store.log(`route ${path}: ${errorMessage(error)}`)
        }
      }
      ctx.effect(() => () => {
        for (const dispose of disposers) {
          try {
            dispose()
          } catch {
            /* gone */
          }
        }
      }, 'conversation-snapshot: routes')
    })
  } catch (error) {
    try {
      ctx.effect(() => () => {}, 'conversation-snapshot: routes-fallback')
    } catch {
      /* ignore */
    }
    void runtime.store.log(`routes: ${errorMessage(error)}`)
  }
}

export { CancelledError }
