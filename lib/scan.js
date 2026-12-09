/**
 * Deletion planning: turn one session's stored events into a reviewable plan.
 *
 * Classification is evidence-based and content-free:
 *   created   - a write tool named the path AND the file was born inside the
 *               conversation window;
 *   modified  - a write tool named the path but the file predates the session;
 *   shared    - another session in the same directory also names the path;
 *   scanned   - born inside the window with no tool record (opt-in);
 *   delivered - only a `present` delivery named it.
 */
import {
  exists, isPluginPath, isProtectedPath, normalizePath, protectedRoots, resolveInside, statSafe,
} from './util.js'
import { attachmentPaths } from './residue.js'
import {
  descendantsOf, extractTraces, listSessions, projectCacheFile, readEvents, readTitle, sessionDirectories,
} from './sessions.js'

const WINDOW_BEFORE_MS = 5000
const WINDOW_AFTER_MS = 5 * 60 * 1000
const MAX_CASCADE_LISTED = 100

function registryOf(ctx) {
  try {
    return ctx.get('workspaceRegistry')
  } catch {
    return undefined
  }
}

function scheduleOf(ctx) {
  try {
    return ctx.get('schedule')
  } catch {
    return undefined
  }
}

function isRunning(ctx, sessionId) {
  try {
    const agents = ctx.get('agents')
    return agents?.get?.(sessionId)?.status === 'running'
  } catch {
    return false
  }
}

function isLive(ctx, sessionId) {
  try {
    return ctx.get('sessions')?.get?.(sessionId) !== undefined
  } catch {
    return false
  }
}

function relativeTo(root, abs) {
  const rel = abs.slice(root.length).replace(/^[\\/]+/, '')
  return rel.split(/[\\/]/).join('/')
}

/**
 * Build the deletion plan for one session.
 *
 * `plan.cascade.children` lists the subagent conversations that follow this
 * one; deleting the session must delete them too. Sibling members of the same
 * cascade tree are excluded from the "still used by another conversation"
 * heuristic, otherwise a file shared inside one conversation tree would be
 * kept forever.
 *
 * @param {object} ctx host context
 * @param {object} store Store
 * @param {string} sessionId
 * @param {object} options { timeWindowScan, treeIds, cascadeChildren }
 */
export async function buildDeletionPlan(ctx, store, sessionId, options = {}) {
  const sessions = await listSessions(ctx)
  const target = sessions.find(item => item.id === sessionId)
  if (target === undefined) throw new Error('找不到这个对话')
  if (isRunning(ctx, sessionId)) throw new Error('这个对话正在运行，请先停止')

  const descendants = options.cascadeChildren === false ? [] : descendantsOf(sessions, sessionId)
  const treeIds = new Set([sessionId, ...descendants.map(row => row.id)])
  for (const id of Array.isArray(options.treeIds) ? options.treeIds : []) {
    if (typeof id === 'string' && id !== '') treeIds.add(id)
  }
  const cascadeChildren = []
  for (const child of descendants.slice(0, MAX_CASCADE_LISTED)) {
    let title = ''
    try {
      title = await readTitle(ctx, child.id)
      if (title === child.id) title = ''
    } catch {
      title = ''
    }
    cascadeChildren.push({
      id: child.id,
      title,
      createdAt: child.createdAt,
      origin: child.origin ?? 'subagent',
      parentSession: child.parentSession ?? sessionId,
      depth: child.depth ?? 1,
    })
  }

  const title = await readTitle(ctx, sessionId)
  const events = await readEvents(ctx, sessionId)
  const traces = extractTraces(events)
  const cwd = target.cwd === null ? null : normalizePath(target.cwd)
  const windowStart = target.createdAt - WINDOW_BEFORE_MS
  const windowEnd = (traces.endTime > 0 ? traces.endTime : Date.now()) + WINDOW_AFTER_MS

  const plan = {
    session: {
      id: sessionId,
      title,
      cwd,
      createdAt: target.createdAt,
      sizeBytes: target.sizeBytes,
      live: isLive(ctx, sessionId),
      running: false,
      archived: false,
      pinned: false,
      origin: target.origin ?? null,
      parentSession: target.parentSession ?? null,
    },
    cascade: { count: descendants.length, children: cascadeChildren },
    records: { directories: [], projcache: null, workspaceIds: [], schedules: [] },
    files: { created: [], modified: [], shared: [], delivered: [], scanned: [], protected: [] },
    attachments: { ids: [...traces.attachments], objects: [] },
    totals: { files: 0, bytes: 0, records: 0, attachments: 0, protected: 0 },
    warnings: [],
  }

  // ── records ──────────────────────────────────────────────────────────────
  plan.records.directories = await sessionDirectories(ctx, sessionId, target.location)
  const cacheFile = await projectCacheFile(sessionId)
  if (await exists(cacheFile)) plan.records.projcache = cacheFile

  const registry = registryOf(ctx)
  if (registry !== undefined) {
    try {
      if (Array.isArray(registry.archivedSessionIds)) plan.session.archived = registry.archivedSessionIds.includes(sessionId)
      if (Array.isArray(registry.pinnedSessionIds)) plan.session.pinned = registry.pinnedSessionIds.includes(sessionId)
      if (typeof registry.list === 'function') {
        for (const workspace of registry.list()) {
          if (Array.isArray(workspace?.sessionIds) && workspace.sessionIds.includes(sessionId)) {
            plan.records.workspaceIds.push({ id: String(workspace.id ?? ''), path: String(workspace.path ?? '') })
          }
        }
      }
    } catch (error) {
      plan.warnings.push(`workspace: ${error?.message ?? error}`)
    }
  }

  const schedule = scheduleOf(ctx)
  if (schedule !== undefined && typeof schedule.list === 'function') {
    try {
      const result = await schedule.list({ active: false, limit: 500 })
      const tasks = Array.isArray(result) ? result : Array.isArray(result?.tasks) ? result.tasks : []
      for (const task of tasks) {
        const bound = task?.target?.sessionId === sessionId || task?.targetSessionId === sessionId || task?.sessionId === sessionId
        if (bound) plan.records.schedules.push({ id: String(task.id ?? ''), title: String(task.title ?? '') })
      }
    } catch (error) {
      plan.warnings.push(`schedule: ${error?.message ?? error}`)
    }
  }

  // ── files ────────────────────────────────────────────────────────────────
  const protectedList = await protectedRoots()
  const sharedPaths = await collectSharedPaths(ctx, sessionId, cwd, treeIds)
  if (cwd !== null) {
    const insideCwd = (raw) => {
      const abs = resolveInside(cwd, raw)
      return abs === null ? null : normalizePath(abs)
    }
    const classify = async (raw, tool, deliveredOnly) => {
      const abs = insideCwd(raw)
      if (abs === null) {
        plan.warnings.push(`已跳过工作目录之外的路径：${raw}`)
        return
      }
      if (isPluginPath(abs)) {
        plan.warnings.push(`已跳过插件自身目录：${raw}`)
        return
      }
      const info = await statSafe(abs)
      if (info === null) {
        plan.warnings.push(`已跳过不存在的路径：${raw}`)
        return
      }
      if (!info.isFile()) return
      const row = {
        path: abs,
        rel: relativeTo(cwd, abs),
        size: info.size,
        btime: Math.round(info.birthtimeMs || 0),
        mtime: Math.round(info.mtimeMs || 0),
        tool,
      }
      if (isProtectedPath(abs, protectedList)) {
        // Installed plugin sources are never deletion candidates.
        plan.files.protected.push({ ...row, reason: 'protected-root' })
        return
      }
      if (sharedPaths.has(abs.toLowerCase())) {
        plan.files.shared.push(row)
        return
      }
      if (deliveredOnly === true) {
        plan.files.delivered.push(row)
        return
      }
      const bornInWindow = row.btime >= windowStart && row.btime <= windowEnd
      if (bornInWindow) plan.files.created.push({ ...row, confidence: 'high' })
      else plan.files.modified.push({ ...row, confidence: 'high' })
    }

    for (const write of traces.writes) await classify(write.path, write.tool, false)
    for (const delivered of traces.presents) await classify(delivered, 'present', true)

    if (options.timeWindowScan === true) {
      const { walkTree } = await import('./walk.js')
      const tree = await walkTree(cwd, {
        excludes: store.settings.excludes,
        includeAll: store.settings.includeAll,
        maxFileBytes: store.settings.maxFileBytes,
        maxEntries: 20000,
        skip: abs => isPluginPath(abs) || isProtectedPath(abs, protectedList),
      })
      const known = new Set([
        ...plan.files.created.map(row => row.path.toLowerCase()),
        ...plan.files.modified.map(row => row.path.toLowerCase()),
        ...plan.files.delivered.map(row => row.path.toLowerCase()),
        ...plan.files.shared.map(row => row.path.toLowerCase()),
      ])
      for (const entry of tree.files) {
        if (known.has(entry.abs.toLowerCase())) continue
        if (!(entry.btimeMs >= windowStart && entry.btimeMs <= windowEnd)) continue
        if (sharedPaths.has(entry.abs.toLowerCase())) continue
        plan.files.scanned.push({
          path: entry.abs,
          rel: entry.rel,
          size: entry.size,
          btime: entry.btimeMs,
          mtime: entry.mtimeMs,
          tool: null,
          confidence: 'low',
        })
      }
    }
  } else {
    plan.warnings.push('这个对话没有记录工作目录，无法扫描它创建的文件')
  }

  // ── attachments ──────────────────────────────────────────────────────────
  if (plan.attachments.ids.length > 0) {
    const sharedAttachments = await collectSharedAttachments(ctx, sessionId, treeIds)
    for (const id of plan.attachments.ids) {
      const candidates = attachmentPaths(id)
      let any = false
      for (const candidate of candidates) {
        if (await exists(candidate.path)) {
          any = true
          plan.attachments.objects.push({
            id,
            path: candidate.path,
            kind: candidate.kind,
            shared: sharedAttachments.has(id),
          })
        }
      }
      if (!any) plan.warnings.push(`附件对象不存在：${id}`)
    }
  }

  const allFiles = [...plan.files.created, ...plan.files.scanned]
  plan.totals.files = allFiles.length
  plan.totals.bytes = allFiles.reduce((sum, row) => sum + row.size, 0)
  plan.totals.records = plan.records.directories.length + (plan.records.projcache === null ? 0 : 1)
  plan.totals.attachments = plan.attachments.objects.filter(row => row.shared !== true).length
  plan.totals.protected = plan.files.protected.length
  if (plan.files.protected.length > 0) {
    plan.warnings.push(`已跳过 ${plan.files.protected.length} 个位于已安装插件目录的文件`)
  }
  return plan
}

/** Lowercase absolute paths written or delivered by conversations outside this tree. */
async function collectSharedPaths(ctx, sessionId, cwd, excludeIds) {
  const shared = new Set()
  if (cwd === null) return shared
  try {
    const others = (await listSessions(ctx)).filter(item =>
      item.id !== sessionId
      && !excludeIds?.has(item.id)
      && item.cwd !== null
      && normalizePath(item.cwd).toLowerCase() === cwd.toLowerCase())
    for (const other of others.slice(0, 60)) {
      const events = await readEvents(ctx, other.id)
      const traces = extractTraces(events)
      for (const write of traces.writes) {
        const abs = resolveInside(cwd, write.path)
        if (abs !== null) shared.add(normalizePath(abs).toLowerCase())
      }
      for (const delivered of traces.presents) {
        const abs = resolveInside(cwd, delivered)
        if (abs !== null) shared.add(normalizePath(abs).toLowerCase())
      }
    }
  } catch {
    /* shared detection is best-effort */
  }
  return shared
}

/** Attachment ids referenced by any conversation outside this tree. */
async function collectSharedAttachments(ctx, sessionId, excludeIds) {
  const shared = new Set()
  try {
    const others = (await listSessions(ctx)).filter(item => item.id !== sessionId && !excludeIds?.has(item.id))
    for (const other of others.slice(0, 200)) {
      const events = await readEvents(ctx, other.id)
      const traces = extractTraces(events)
      for (const id of traces.attachments) shared.add(id)
    }
  } catch {
    /* a failed read conservatively keeps everything shared */
  }
  return shared
}
