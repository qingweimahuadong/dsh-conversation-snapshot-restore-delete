/**
 * DSH 0.4 workspace / environment compatibility layer.
 *
 * DSH 0.4 moved a workspace's directory into an environment record
 * (`workspace.defaultEnvironmentId` -> `environments.require(id).resources`)
 * and made workspace membership an explicit account (`workspace.sessionIds`).
 * Several workspaces may share one directory, and a Session can follow its
 * workspace's environment while working in a different main folder (a worktree).
 *
 * Everything in the plugin that needs "which workspace is this Session in,
 * which directories may it write, which directories are shared" goes through
 * this module so it never guesses membership from `header.cwd` or reads a
 * removed `workspace.path` field.
 */
import { stat } from 'node:fs/promises'
import {
  dshHome, inside, isAbsolutePath, isFilesystemRoot, isInsideOrSame, isPluginPath, isProtectedPath,
  normalizePath, pathsOverlap, realpathSafe, samePath, sleep,
} from './util.js'
import { deletionSetOf, readEvents } from './sessions.js'

function service(ctx, name) {
  try {
    return ctx?.get?.(name)
  } catch {
    return undefined
  }
}

function uniquePaths(values) {
  const seen = new Set()
  const out = []
  for (const value of Array.isArray(values) ? values : []) {
    if (typeof value !== 'string' || value.trim() === '') continue
    const normalized = normalizePath(value)
    if (!isAbsolutePath(normalized)) continue
    const key = normalized.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(normalized)
  }
  return out
}

/** The workspace registry service, if this composition mounts it. */
export function registryOf(ctx) {
  return service(ctx, 'workspaceRegistry')
}

/** Ordered resource directories of one environment. Unknown ids yield []. */
export function environmentResourcePaths(environments, environmentId, options = {}) {
  if (environments === undefined || environments === null || typeof environmentId !== 'string' || environmentId === '') return []
  let environment
  try {
    if (typeof environments.require === 'function') environment = environments.require(environmentId)
    else if (typeof environments.get === 'function') environment = environments.get(environmentId)
  } catch {
    environment = undefined
  }
  if (environment === undefined || environment === null || !Array.isArray(environment.resources)) return []
  const paths = []
  for (const resource of environment.resources) {
    if (resource?.kind !== 'dir' || typeof resource.path !== 'string' || resource.path === '') continue
    paths.push(resource.path)
  }
  if (options.physical === true) return paths.filter(path => isAbsolutePath(path))
  return paths
}

/**
 * Normalise a DSH 0.4 workspace entity (or a legacy `{ path }` fixture) into a
 * plain record: id, title, environment id, ordered roots, membership ids.
 */
export function normalizeWorkspace(workspace, environments) {
  if (workspace === null || typeof workspace !== 'object') return null
  const environmentId = typeof workspace.defaultEnvironmentId === 'string' ? workspace.defaultEnvironmentId : null
  let roots = environmentResourcePaths(environments, environmentId)
  let legacy = false
  if (roots.length === 0 && typeof workspace.path === 'string' && workspace.path !== '') {
    roots = [workspace.path]
    legacy = true
  }
  roots = uniquePaths(roots)
  const mainPath = roots[0] ?? (typeof workspace.path === 'string' ? normalizePath(workspace.path) : '')
  return {
    id: typeof workspace.id === 'string' ? workspace.id : String(workspace.id ?? ''),
    title: typeof workspace.title === 'string' ? workspace.title : String(workspace.displayTitle ?? ''),
    environmentId,
    roots,
    mainPath,
    sessionIds: Array.isArray(workspace.sessionIds) ? workspace.sessionIds.map(String) : [],
    legacy,
    raw: workspace,
  }
}

/** All registered workspaces, ordered as the registry orders them. */
export async function listWorkspaces(ctx) {
  const registry = registryOf(ctx)
  if (registry === undefined || typeof registry.list !== 'function') return []
  let raw = []
  try {
    raw = registry.list() ?? []
  } catch {
    return []
  }
  const environments = registry.environments
  const out = []
  for (const workspace of Array.isArray(raw) ? raw : []) {
    const normalized = normalizeWorkspace(workspace, environments)
    if (normalized !== null) out.push(normalized)
  }
  return out
}

/** Look up one workspace by id. */
export async function workspaceById(ctx, workspaceId) {
  if (typeof workspaceId !== 'string' || workspaceId === '') return null
  const registry = registryOf(ctx)
  if (registry === undefined) return null
  try {
    if (typeof registry.get === 'function') {
      const workspace = registry.get(workspaceId)
      if (workspace !== undefined) return normalizeWorkspace(workspace, registry.environments)
    }
  } catch {
    /* fall through to the ordered list */
  }
  const listed = await listWorkspaces(ctx)
  return listed.find(row => row.id === workspaceId) ?? null
}

/**
 * Real membership: `resolveBySession` first, then the ordered accounts. The
 * Session header cwd is never consulted.
 */
export async function workspaceForSession(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return null
  const registry = registryOf(ctx)
  if (registry === undefined) return null
  try {
    if (typeof registry.resolveBySession === 'function') {
      const workspace = registry.resolveBySession(sessionId)
      if (workspace !== undefined && workspace !== null) {
        return normalizeWorkspace(workspace, registry.environments)
      }
    }
  } catch {
    /* fall through to the ordered list */
  }
  const listed = await listWorkspaces(ctx)
  return listed.find(row => row.sessionIds.includes(sessionId)) ?? null
}

/**
 * Wait a bounded time for a just-created Session to be accounted by a
 * workspace. DSH 0.4 announces `session/created` while the Agent is still being
 * created and attaches the workspace only afterwards, so an immediate lookup
 * can miss the membership that decides the Session's environment roots.
 *
 * @param {object} ctx host context
 * @param {string} sessionId Session id
 * @param {object} [options] { timeoutMs, pollMs, shouldStop }
 * @returns {Promise<object|null>} the normalized workspace, or null when it did
 *   not appear in time / waiting was stopped / no registry is mounted
 */
export async function waitForSessionWorkspace(ctx, sessionId, options = {}) {
  const timeoutMs = Math.max(0, Number(options.timeoutMs) || 0)
  if (timeoutMs === 0 || registryOf(ctx) === undefined) return null
  const pollMs = Math.max(10, Math.min(250, Number(options.pollMs) || 50))
  const shouldStop = typeof options.shouldStop === 'function' ? options.shouldStop : null
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const workspace = await workspaceForSession(ctx, sessionId)
    if (workspace !== null) return workspace
    if (shouldStop !== null && shouldStop() === true) return null
    const remaining = deadline - Date.now()
    if (remaining <= 0) return null
    await sleep(Math.min(pollMs, remaining))
  }
}

/** Session membership map: sessionId -> workspace. */
export async function workspaceMembership(ctx) {
  const map = new Map()
  for (const workspace of await listWorkspaces(ctx)) {
    for (const id of workspace.sessionIds) {
      if (!map.has(id)) map.set(id, workspace)
    }
  }
  return map
}

/** The last `environment/change` id recorded in a Session log, if any. */
export async function recordedEnvironmentId(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return ''
  let events = []
  try {
    events = await readEvents(ctx, sessionId)
  } catch {
    events = []
  }
  let id = ''
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type === 'environment/change' && typeof event?.data?.id === 'string' && event.data.id !== '') {
      id = event.data.id
    }
  }
  return id
}

/**
 * The environment a Session follows.
 *
 * DSH records the environment id in an `environment/change` event at the
 * first step of a turn. Before that event exists, a Session accounted by a
 * workspace will follow that workspace's default environment; a subagent
 * follows its creator's environment. This mirrors `dsh-session-environment`.
 *
 * @returns {Promise<{id:string, source:'log'|'workspace'|'parent'|'none'}>}
 */
export async function sessionEnvironment(ctx, session, options = {}) {
  const header = session?.header ?? session ?? {}
  const sessionId = String(header.id ?? session?.id ?? '')
  const seen = options.seen instanceof Set ? options.seen : new Set()
  if (sessionId === '' || seen.has(sessionId)) return { id: '', source: 'none' }
  seen.add(sessionId)
  if (options.environmentCache instanceof Map && options.environmentCache.has(sessionId)) {
    return options.environmentCache.get(sessionId)
  }
  if (typeof options.environmentId === 'string') {
    const result = { id: options.environmentId, source: options.environmentId === '' ? 'none' : 'provided' }
    options.environmentCache?.set(sessionId, result)
    return result
  }
  let result
  const recorded = await recordedEnvironmentId(ctx, sessionId)
  if (recorded !== '') {
    result = { id: recorded, source: 'log' }
  } else {
    const workspace = options.workspace !== undefined ? options.workspace : await workspaceForSession(ctx, sessionId)
    if (workspace?.environmentId) {
      result = { id: workspace.environmentId, source: 'workspace' }
    } else if (header.origin === 'subagent' && typeof header.parentSession === 'string' && header.parentSession !== '' && (options.depth ?? 0) < 8) {
      result = await sessionEnvironment(ctx, { header: { id: header.parentSession } }, {
        seen,
        environmentCache: options.environmentCache,
        depth: (options.depth ?? 0) + 1,
      })
      if (result.id !== '') result = { id: result.id, source: 'parent' }
    } else {
      result = { id: '', source: 'none' }
    }
  }
  options.environmentCache?.set(sessionId, result)
  return result
}

async function physicalDirectory(path) {
  const normalized = normalizePath(path)
  let info
  try {
    info = await stat(normalized)
  } catch {
    return { ok: false, reason: 'missing' }
  }
  if (!info.isDirectory()) return { ok: false, reason: 'not-directory' }
  const real = await realpathSafe(normalized)
  if (real === null) return { ok: false, reason: 'missing' }
  // DSH grants only a directory reached under its own physical path; a
  // symlink/junction resource is left out of the environment's usable roots.
  if (!samePath(real, normalized)) return { ok: false, reason: 'not-physical', real }
  return { ok: true, path: real }
}

function policySkipReason(root) {
  if (!isAbsolutePath(root) || isFilesystemRoot(root)) return 'filesystem-root'
  const home = dshHome()
  if (isInsideOrSame(home, root)) return 'dsh-home'
  if (isPluginPath(root) || isProtectedPath(root)) return 'protected'
  return ''
}

/**
 * Resolve an environment's directory list relative to a Session's physical
 * main folder using the same filters DSH's `session-environment` applies:
 * existing physical directories only, skip the main folder and directories
 * inside it, and keep only outermost directories. The plugin additionally
 * skips DSH home, plugin and protected paths and filesystem roots.
 *
 * @returns {Promise<{roots:Array<{path:string, role:string, source:string}>, skipped:Array<{path:string, reason:string}>, environmentId:string|null}>}
 */
export async function environmentRootsForMain(ctx, mainPath, environmentId, options = {}) {
  const environments = registryOf(ctx)?.environments
  const raw = environmentResourcePaths(environments, environmentId)
  const candidates = uniquePaths(raw)
  const skipped = []
  const present = []
  const main = normalizePath(mainPath)
  for (const candidate of candidates) {
    const policy = policySkipReason(candidate)
    if (policy !== '') {
      skipped.push({ path: candidate, reason: policy })
      continue
    }
    const physical = await physicalDirectory(candidate)
    if (!physical.ok) {
      skipped.push({ path: candidate, reason: physical.reason })
      continue
    }
    if (samePath(main, physical.path) || inside(main, physical.path)) {
      skipped.push({ path: candidate, reason: 'inside-cwd' })
      continue
    }
    present.push(physical.path)
  }
  // Keep only outermost directories (DSH: drop a root contained by another).
  const kept = present.filter(root => !present.some(other => other !== root && inside(other, root)))
  return {
    roots: kept.map(path => ({ path, role: 'environment', source: 'environment' })),
    skipped,
    environmentId: typeof environmentId === 'string' && environmentId !== '' ? environmentId : null,
  }
}

/**
 * Resolve every directory a Session may write, in DSH's order:
 * `header.cwd` first, then the followed environment's usable directories.
 *
 * `header.cwd` is canonicalised through realpath so snapshots and watchers
 * always use physical roots. Returns no roots when the main folder does not
 * exist or is not a directory.
 */
export async function sessionRoots(ctx, session, options = {}) {
  const header = session?.header ?? session ?? {}
  const sessionId = String(header.id ?? session?.id ?? '')
  const rawCwd = typeof header.cwd === 'string' ? header.cwd : ''
  if (!isAbsolutePath(rawCwd)) {
    return { sessionId, cwd: '', headerCwd: rawCwd, roots: [], environmentId: null, environmentSource: 'none', workspace: null, skipped: [] }
  }
  let cwdInfo
  try {
    cwdInfo = await stat(rawCwd)
  } catch {
    cwdInfo = null
  }
  if (cwdInfo === null || !cwdInfo.isDirectory()) {
    return { sessionId, cwd: '', headerCwd: normalizePath(rawCwd), roots: [], environmentId: null, environmentSource: 'none', workspace: null, skipped: [] }
  }
  const main = (await realpathSafe(rawCwd)) ?? normalizePath(rawCwd)
  const workspace = options.workspace !== undefined ? options.workspace : await workspaceForSession(ctx, sessionId)
  let environment
  if (typeof options.environmentId === 'string') {
    environment = { id: options.environmentId, source: options.environmentId === '' ? 'none' : 'provided' }
  } else if (options.environment !== undefined) {
    environment = options.environment
  } else {
    environment = await sessionEnvironment(ctx, session, {
      workspace,
      environmentCache: options.environmentCache,
    })
  }
  const env = await environmentRootsForMain(ctx, main, environment.id)
  const roots = [{ path: main, role: 'cwd', source: 'header' }, ...env.roots]
  return {
    sessionId,
    cwd: main,
    headerCwd: normalizePath(rawCwd),
    roots,
    environmentId: environment.id === '' ? null : environment.id,
    environmentSource: environment.source,
    workspace,
    skipped: env.skipped,
  }
}

/**
 * Current roots for a snapshot's environment. Used at rollback time so an
 * environment root added or removed after the snapshot is handled explicitly.
 */
export async function rootsForEnvironment(ctx, environmentId, mainPath) {
  if (typeof environmentId !== 'string' || environmentId === '') {
    return { roots: [], skipped: [] }
  }
  const env = await environmentRootsForMain(ctx, mainPath, environmentId)
  return { roots: env.roots, skipped: env.skipped }
}

/** Running Agents with the Session's physical writable roots. */
export async function runningSessionRoots(ctx, options = {}) {
  let agents = []
  try {
    agents = service(ctx, 'agents')?.list?.() ?? []
  } catch {
    agents = []
  }
  const rows = []
  for (const agent of Array.isArray(agents) ? agents : []) {
    try {
      if (agent?.status !== 'running') continue
      const header = agent?.session?.header
      if (header === null || header === undefined) continue
      const id = String(header.id ?? agent.id ?? '')
      if (id === '') continue
      const info = await sessionRoots(ctx, agent.session ?? { header }, {
        environmentCache: options.environmentCache,
      })
      rows.push({
        id,
        header,
        cwd: info.cwd || (typeof header.cwd === 'string' ? normalizePath(header.cwd) : ''),
        roots: info.roots.map(root => root.path),
      })
    } catch {
      /* one bad Agent never breaks attribution or busy checks */
    }
  }
  return rows
}

function conflictKey(row) {
  return `${row.kind}:${row.workspaceId ?? row.sessionId ?? ''}:${normalizePath(row.path).toLowerCase()}`
}

/**
 * Directory safety for deleting one workspace's folder: which of its roots
 * are exclusive to it, and which overlap another workspace's roots or any
 * Session that is not a member of this workspace.
 *
 * @returns {Promise<{roots:Array<{path:string, exclusive:boolean, sharedWith:Array}>, protectedDirs:Array}>}
 */
export async function workspaceDirectorySafety(ctx, workspace, options = {}) {
  const workspaces = options.workspaces ?? await listWorkspaces(ctx)
  let sessions = options.sessions
  if (!Array.isArray(sessions)) {
    try {
      const { listSessions } = await import('./sessions.js')
      sessions = await listSessions(ctx)
    } catch {
      sessions = []
    }
  }
  const memberIds = new Set(Array.isArray(workspace?.sessionIds) ? workspace.sessionIds : [])
  // A workspace's own subagent/side conversations are part of the same
  // deletion unit even though DSH does not account them as workspace members.
  // They must not make the workspace's roots look shared with outsiders.
  const internalIds = new Set(memberIds)
  for (const memberId of memberIds) {
    for (const id of deletionSetOf(sessions, memberId)) internalIds.add(id)
  }
  const protectedDirs = []
  for (const other of workspaces) {
    if (other.id === workspace?.id) continue
    for (const root of other.roots) {
      protectedDirs.push({ path: root, kind: 'workspace-root', workspaceId: other.id, title: other.title })
    }
  }
  for (const session of sessions) {
    if (internalIds.has(session.id)) continue
    if (typeof session.cwd !== 'string' || session.cwd === '') continue
    protectedDirs.push({
      path: normalizePath(session.cwd),
      kind: 'session-cwd',
      sessionId: session.id,
      title: session.title ?? '',
    })
  }
  const seenProtected = new Set()
  const uniqueProtected = []
  for (const row of protectedDirs) {
    const key = conflictKey(row)
    if (seenProtected.has(key)) continue
    seenProtected.add(key)
    uniqueProtected.push(row)
  }
  const roots = []
  for (const root of workspace?.roots ?? []) {
    const conflicts = uniqueProtected.filter(row => pathsOverlap(row.path, root))
    roots.push({
      path: root,
      exclusive: conflicts.length === 0,
      sharedWith: conflicts.map(row => ({
        kind: row.kind,
        path: row.path,
        ...(row.workspaceId === undefined ? {} : { workspaceId: row.workspaceId }),
        ...(row.sessionId === undefined ? {} : { sessionId: row.sessionId }),
        ...(row.title === undefined || row.title === '' ? {} : { title: row.title }),
      })),
    })
  }
  return { roots, protectedDirs: uniqueProtected }
}

/**
 * Pick the namespace key a snapshot record should live under. New records
 * always use the workspace id, so two workspaces sharing a directory never
 * overwrite each other's snapshot list and keep their own retention budget.
 * Legacy callers without a workspace id retain the historical path bucket.
 */
export function snapshotNamespace(record) {
  if (record !== null && typeof record === 'object' && typeof record.workspaceId === 'string' && record.workspaceId !== '') {
    return { kind: 'workspace', key: record.workspaceId }
  }
  return { kind: 'legacy-path', key: null }
}
