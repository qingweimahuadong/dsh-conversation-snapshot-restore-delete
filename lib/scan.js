/**
 * Deletion planning: turn one session's stored events into a reviewable plan.
 *
 * DSH 0.4: a Session may write under its header cwd and under the usable
 * directories of the environment it follows. Every candidate path is resolved
 * against the session's real writable roots, not only `header.cwd`.
 *
 * Classification is evidence-based and content-free:
 *   created   - a write tool named the path AND the file was born inside the
 *               conversation window;
 *   modified  - a write tool named the path but the file predates the session;
 *   shared    - another session also names the path;
 *   scanned   - born inside the window with no tool record (opt-in);
 *   delivered - only a `present` delivery named it.
 */
import { relative, resolve } from 'node:path'
import {
  dshHome, exists, isAbsolutePath, isInsideOrSame, isPluginPath, isProtectedPath, normalizePath, samePath,
  statSafe,
} from './util.js'
import { attachmentPaths } from './residue.js'
import {
  deletionSetOf, descendantsOf, extractTraces, listSessions, projectCacheFile, readEvents, readTitle, sessionDirectories,
} from './sessions.js'
import { listWorkspaces, sessionRoots } from './workspace.js'

const WINDOW_BEFORE_MS = 5000
const WINDOW_AFTER_MS = 5 * 60 * 1000
const MAX_CASCADE_LISTED = 100

/** 扫描/时间窗也要跳过插件自身、受保护目录和 DSH home。 */
function skippedByPolicy(abs) {
  return isPluginPath(abs) || isProtectedPath(abs) || isInsideOrSame(dshHome(), abs)
}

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
  return relative(root, abs).split(/[\\/]/).join('/')
}

/**
 * Resolve a trace path against a Session's writable roots. Absolute paths must
 * fall inside one of the roots; relative paths are tried against the main
 * cwd first and then each other root.
 */
function locateInRoots(raw, roots, cwd) {
  if (typeof raw !== 'string' || raw.trim() === '') return null
  const value = raw.trim()
  const candidateAbs = []
  if (isAbsolutePath(value)) {
    candidateAbs.push(normalizePath(value))
  } else {
    const bases = [cwd, ...roots].filter(base => typeof base === 'string' && base !== '')
    for (const base of bases) {
      try {
        candidateAbs.push(normalizePath(resolve(base, value)))
      } catch {
        /* ignore an unresolvable spelling */
      }
    }
  }
  for (const abs of candidateAbs) {
    for (const root of roots) {
      if (samePath(root, abs) || isInsideOrSame(root, abs)) {
        return { root, abs, rel: relativeTo(root, abs) }
      }
    }
  }
  return null
}

/**
 * Build the deletion plan for one session.
 *
 * `plan.cascade.children` lists the subagent conversations that follow this
 * one; deleting the session must delete them too. Sibling members of the same
 * cascade tree are excluded from the "still used by another conversation"
 * heuristic, otherwise a file shared inside one conversation tree would be
 * kept forever. Side conversations in DSH's official deletion set are also
 * excluded from shared detection even though the UI lists only subagents.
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
  for (const id of deletionSetOf(sessions, sessionId)) treeIds.add(id)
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
  const rootInfo = await sessionRoots(ctx, { header: target }).catch(() => ({ roots: [], cwd: '', workspace: null, environmentId: null }))
  const roots = rootInfo.roots.map(row => row.path)
  const workspace = rootInfo.workspace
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
      workspaceId: workspace?.id ?? null,
      workspaceTitle: workspace?.title ?? '',
      environmentId: rootInfo.environmentId ?? null,
    },
    roots: roots.map(path => ({ path, role: path === rootInfo.cwd ? 'cwd' : 'environment' })),
    cascade: { count: descendants.length, children: cascadeChildren },
    records: { directories: [], projcache: null, workspaceIds: [], schedules: [] },
    files: { created: [], modified: [], shared: [], delivered: [], scanned: [] },
    attachments: { ids: [...traces.attachments], objects: [] },
    protected: [],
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
      const workspaces = await listWorkspaces(ctx)
      for (const item of workspaces) {
        if (item.sessionIds.includes(sessionId)) {
          plan.records.workspaceIds.push({
            id: item.id,
            path: item.mainPath,
            title: item.title,
            environmentId: item.environmentId,
            roots: item.roots,
          })
        }
      }
      // Legacy registry without explicit membership: only a path fallback for
      // a workspace that exposes no sessionIds at all.
      if (plan.records.workspaceIds.length === 0 && cwd !== null) {
        for (const item of workspaces) {
          if (item.raw && Array.isArray(item.raw.sessionIds)) continue
          if (item.roots.some(root => samePath(root, cwd))) {
            plan.records.workspaceIds.push({ id: item.id, path: item.mainPath, title: item.title, roots: item.roots })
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
  const sharedPaths = await collectSharedPaths(ctx, sessionId, roots, rootInfo.cwd || cwd, treeIds)
  if (roots.length > 0) {
    const classify = async (raw, tool, deliveredOnly) => {
      const located = locateInRoots(raw, roots, rootInfo.cwd || cwd)
      if (located === null) {
        plan.warnings.push(`已跳过工作目录之外的路径：${raw}`)
        return
      }
      const { root, abs, rel } = located
      if (skippedByPolicy(abs)) {
        if (plan.protected.length < 400) plan.protected.push({ path: abs, rel, root })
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
        rel,
        root,
        size: info.size,
        btime: Math.round(info.birthtimeMs || 0),
        mtime: Math.round(info.mtimeMs || 0),
        tool,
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
      const known = new Set([
        ...plan.files.created.map(row => row.path.toLowerCase()),
        ...plan.files.modified.map(row => row.path.toLowerCase()),
        ...plan.files.delivered.map(row => row.path.toLowerCase()),
        ...plan.files.shared.map(row => row.path.toLowerCase()),
      ])
      for (const root of roots) {
        const nested = roots.filter(other => other !== root && isInsideOrSame(root, other))
        const tree = await walkTree(root, {
          excludes: store.settings.excludes,
          includeAll: store.settings.includeAll,
          maxFileBytes: store.settings.maxFileBytes,
          maxEntries: 20000,
          skip: (abs, rel) => {
            if (nested.some(other => isInsideOrSame(other, abs))) return true
            if (skippedByPolicy(abs)) {
              if (plan.protected.length < 400) plan.protected.push({ path: abs, rel, root })
              return true
            }
            return false
          },
        })
        for (const entry of tree.files) {
          if (known.has(entry.abs.toLowerCase())) continue
          if (!(entry.btimeMs >= windowStart && entry.btimeMs <= windowEnd)) continue
          if (sharedPaths.has(entry.abs.toLowerCase())) continue
          plan.files.scanned.push({
            path: entry.abs,
            rel: entry.rel,
            root,
            size: entry.size,
            btime: entry.btimeMs,
            mtime: entry.mtimeMs,
            tool: null,
            confidence: 'low',
          })
        }
      }
    }
  } else {
    plan.warnings.push('这个对话没有记录可用的工作目录，无法扫描它创建的文件')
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
  plan.totals.protected = plan.protected.length
  return plan
}

/** Lowercase absolute paths written or delivered by conversations outside this tree. */
async function collectSharedPaths(ctx, sessionId, roots, cwd, excludeIds) {
  const shared = new Set()
  if (!Array.isArray(roots) || roots.length === 0) return shared
  try {
    const others = (await listSessions(ctx)).filter(item =>
      item.id !== sessionId
      && !excludeIds?.has(item.id)
      && (item.cwd !== null || item.origin === 'subagent'))
    for (const other of others.slice(0, 60)) {
      const otherInfo = await sessionRoots(ctx, { header: other }).catch(() => ({ roots: [], cwd: '' }))
      const otherRoots = otherInfo.roots.map(row => row.path)
      const otherCwd = otherInfo.cwd || (other.cwd === null ? '' : normalizePath(other.cwd))
      if (otherRoots.length === 0 && otherCwd !== '') otherRoots.push(otherCwd)
      if (otherRoots.length === 0) continue
      const events = await readEvents(ctx, other.id)
      const traces = extractTraces(events)
      const collect = (raw) => {
        const located = locateInRoots(raw, otherRoots, otherCwd)
        if (located !== null && roots.some(root => samePath(root, located.abs) || isInsideOrSame(root, located.abs))) {
          shared.add(located.abs.toLowerCase())
        }
      }
      for (const write of traces.writes) collect(write.path)
      for (const delivered of traces.presents) collect(delivered)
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
