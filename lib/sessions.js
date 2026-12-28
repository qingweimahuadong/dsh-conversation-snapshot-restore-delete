/**
 * Read-only session access for the deletion engine.
 *
 * Everything here goes through the host's own reading seams; the plugin never
 * decompresses a session log itself and never sends event text anywhere. The
 * extracted information is limited to tool names, file paths, attachment ids
 * and timestamps.
 */
import { readdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { dshHome, listDirs, readJson, statSafe } from './util.js'

const WRITE_TOOLS = new Map([
  ['write', ['file_path', 'path']],
  ['edit', ['file_path', 'path']],
  ['str_replace_editor', ['path', 'file_path']],
  ['create_file', ['file_path', 'path']],
  ['apply_patch', ['path', 'file_path']],
  ['multi_edit', ['file_path', 'path']],
])
const SHELL_TOOLS = new Set(['bash', 'pwsh', 'terminal_send', 'shell'])
const WRITE_TOOLS_NAMES = new Set(WRITE_TOOLS.keys())

function service(ctx, name) {
  try {
    return ctx.get(name)
  } catch {
    return undefined
  }
}

/** One snapshot per visible stored session. */
export async function listSessions(ctx) {
  const rows = []
  const persistence = service(ctx, 'sessionPersistence')
  if (persistence !== undefined && typeof persistence.list === 'function') {
    try {
      const list = await persistence.list()
      for (const item of Array.isArray(list) ? list : []) {
        const header = item?.header ?? item
        if (typeof header?.id !== 'string') continue
        rows.push({
          id: header.id,
          cwd: typeof header.cwd === 'string' ? header.cwd : null,
          createdAt: typeof header.createdAt === 'number' ? header.createdAt : 0,
          origin: header.origin ?? null,
          parentSession: header.parentSession ?? null,
          sizeBytes: typeof item?.sizeBytes === 'number' ? item.sizeBytes : null,
          location: item?.location?.path ?? null,
          live: item?.live === true,
          persisted: item?.persisted !== false,
        })
      }
    } catch {
      /* fall through to sessionQuery */
    }
  }
  if (rows.length === 0) {
    const query = service(ctx, 'sessionQuery')
    if (query !== undefined && typeof query.listSessions === 'function') {
      try {
        const list = await query.listSessions()
        for (const item of Array.isArray(list) ? list : []) {
          const header = item?.header ?? item
          if (typeof header?.id !== 'string') continue
          rows.push({
            id: header.id,
            cwd: typeof header.cwd === 'string' ? header.cwd : null,
            createdAt: typeof header.createdAt === 'number' ? header.createdAt : 0,
            origin: header.origin ?? null,
            parentSession: header.parentSession ?? null,
            sizeBytes: null,
            location: null,
            live: item?.live === true,
            persisted: item?.persisted !== false,
          })
        }
      } catch {
        /* empty list */
      }
    }
  }
  return rows.sort((a, b) => b.createdAt - a.createdAt)
}

/**
 * Every subagent session that belongs to `sessionId`, recursively.
 *
 * Agent Teams writes `header.origin === 'subagent'` and `header.parentSession`
 * on the child header, so the whole tree can be rebuilt without reading any
 * event text. The result is ordered oldest first (the order children were
 * started in) and cycle safe.
 *
 * @param {Array} sessions rows from listSessions()
 * @param {string} sessionId root session id
 */
export function descendantsOf(sessions, sessionId) {
  const byParent = new Map()
  for (const row of Array.isArray(sessions) ? sessions : []) {
    if (typeof row?.id !== 'string' || row.id === '') continue
    if (row.origin !== 'subagent') continue
    const parent = typeof row.parentSession === 'string' ? row.parentSession : ''
    if (parent === '') continue
    const list = byParent.get(parent)
    if (list === undefined) byParent.set(parent, [row])
    else list.push(row)
  }
  const out = []
  const seen = new Set([sessionId])
  let queue = [sessionId]
  let depth = 0
  while (queue.length > 0 && depth < 32) {
    depth += 1
    const next = []
    for (const id of queue) {
      for (const child of byParent.get(id) ?? []) {
        if (seen.has(child.id)) continue
        seen.add(child.id)
        out.push({ ...child, depth })
        next.push(child.id)
      }
    }
    queue = next
  }
  return out.sort((a, b) => a.createdAt - b.createdAt)
}

/**
 * The Session set DSH's official permanent deletion removes: the root, then
 * descendants reachable through `parentSession` whose origin is `subagent` or
 * `side` (ordinary forks and rewind children stay out). Mirrors
 * `dsh-workspace`'s `collectDeletionSet`, root first, breadth-first.
 */
export function deletionSetOf(sessions, sessionId) {
  const rows = Array.isArray(sessions) ? sessions : []
  const children = new Map()
  for (const row of rows) {
    if (typeof row?.id !== 'string' || row.id === '') continue
    if (row.origin !== 'subagent' && row.origin !== 'side') continue
    const parent = typeof row.parentSession === 'string' ? row.parentSession : ''
    if (parent === '') continue
    const list = children.get(parent)
    if (list === undefined) children.set(parent, [row.id])
    else if (!list.includes(row.id)) list.push(row.id)
  }
  if (typeof sessionId !== 'string' || sessionId === '') return []
  const collected = [sessionId]
  const seen = new Set(collected)
  for (let index = 0; index < collected.length; index += 1) {
    for (const child of children.get(collected[index]) ?? []) {
      if (seen.has(child)) continue
      seen.add(child)
      collected.push(child)
    }
  }
  return collected
}

/**
 * Return the parent details when DSH would refuse to delete this subagent on
 * its own because its creator still exists. DSH 0.4 allows deleting a subagent
 * only together with the Session that created it.
 *
 * @param {Array} sessions rows from listSessions()
 * @param {string} sessionId candidate standalone deletion root
 * @returns {{sessionId: string, parentSession: string, parentTitle: string}|null}
 */
export function subagentParentBlocker(sessions, sessionId) {
  const rows = Array.isArray(sessions) ? sessions : []
  const target = rows.find(row => row?.id === sessionId)
  if (target?.origin !== 'subagent') return null
  const parentSession = typeof target.parentSession === 'string' ? target.parentSession : ''
  if (parentSession === '') return null
  const parent = rows.find(row => row?.id === parentSession)
  if (parent === undefined) return null
  return {
    sessionId,
    parentSession,
    parentTitle: typeof parent.title === 'string' ? parent.title : '',
  }
}

/** Build the actionable refusal for a standalone subagent deletion. */
export function subagentStandaloneDeleteError(blocker) {
  const parentLabel = blocker.parentTitle !== '' ? `「${blocker.parentTitle}」` : blocker.parentSession
  const error = new Error(
    `不能单独删除子智能体对话：它的主对话${parentLabel}仍然存在。`
    + '请改为删除或回滚主对话，主对话会连同它的子对话一起删除。',
  )
  error.code = 'subagent-delete-parent-first'
  error.parentSession = blocker.parentSession
  return error
}

/** Same as descendantsOf, on a fresh session list. */
export async function listDescendantSessions(ctx, sessionId) {
  return descendantsOf(await listSessions(ctx), sessionId)
}

function cleanTitle(value, sessionId) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '' || text === sessionId) return ''
  return text
}

async function titleSafe(ctx, sessionId) {
  try {
    return await readTitle(ctx, sessionId)
  } catch {
    return ''
  }
}

/**
 * Ownership fields attached to trash entries, so the trash UI can group items
 * by conversation and show that a subagent conversation followed its parent.
 *
 * @param {object} ctx host context
 * @param {string} sessionId the session the trashed item belonged to
 * @param {object} options { title, parentTitle, sessions }
 * @returns {Promise<object>} { sessionId, title, isSubagent, parentSessionId,
 *   parentTitle, rootSessionId, rootTitle, depth }
 */
export async function ownershipFor(ctx, sessionId, options = {}) {
  const sessions = Array.isArray(options.sessions) ? options.sessions : await listSessions(ctx)
  const byId = new Map()
  for (const row of sessions) {
    if (typeof row?.id === 'string' && row.id !== '') byId.set(row.id, row)
  }
  const target = byId.get(sessionId)
  const ownTitle = cleanTitle(options.title, sessionId) || cleanTitle(await titleSafe(ctx, sessionId), sessionId)
  const isSubagent = target?.origin === 'subagent'
  const chain = []
  const seen = new Set([sessionId])
  let parentId = isSubagent && typeof target?.parentSession === 'string' ? target.parentSession : ''
  while (parentId !== '' && !seen.has(parentId) && chain.length < 16) {
    seen.add(parentId)
    const row = byId.get(parentId)
    const hint = chain.length === 0 ? cleanTitle(options.parentTitle, parentId) : ''
    const title = hint || cleanTitle(await titleSafe(ctx, parentId), parentId)
    chain.push({ id: parentId, title })
    parentId = row?.origin === 'subagent' && typeof row.parentSession === 'string' ? row.parentSession : ''
  }
  if (chain.length === 0) {
    return {
      sessionId,
      title: ownTitle,
      isSubagent: false,
      parentSessionId: '',
      parentTitle: '',
      rootSessionId: sessionId,
      rootTitle: ownTitle,
      depth: 0,
    }
  }
  const root = chain[chain.length - 1]
  return {
    sessionId,
    title: ownTitle,
    isSubagent: true,
    parentSessionId: chain[0].id,
    parentTitle: chain[0].title,
    rootSessionId: root.id,
    rootTitle: root.title,
    depth: chain.length,
  }
}

/** Trash metadata fragment for one conversation owner (no undefined keys). */
export function ownerMeta(owner) {
  if (owner === null || typeof owner !== 'object') return {}
  const meta = {}
  if (typeof owner.sessionId === 'string' && owner.sessionId !== '') meta.sessionId = owner.sessionId
  if (typeof owner.title === 'string' && owner.title.trim() !== '') meta.title = owner.title.trim()
  if (owner.isSubagent === true) {
    meta.isSubagent = true
    if (typeof owner.parentSessionId === 'string' && owner.parentSessionId !== '') meta.parentSessionId = owner.parentSessionId
    if (typeof owner.parentTitle === 'string' && owner.parentTitle.trim() !== '') meta.parentTitle = owner.parentTitle.trim()
    if (typeof owner.rootSessionId === 'string' && owner.rootSessionId !== '') meta.rootSessionId = owner.rootSessionId
    if (typeof owner.rootTitle === 'string' && owner.rootTitle.trim() !== '') meta.rootTitle = owner.rootTitle.trim()
  }
  return meta
}

/** Read the full event list through the host seam. */
export async function readEvents(ctx, sessionId) {
  const query = service(ctx, 'sessionQuery')
  if (query !== undefined && typeof query.readSession === 'function') {
    try {
      const result = await query.readSession(sessionId)
      const events = Array.isArray(result) ? result : Array.isArray(result?.events) ? result.events : []
      if (events.length > 0) return events
    } catch {
      /* fall through to persistence */
    }
  }
  const persistence = service(ctx, 'sessionPersistence')
  if (persistence === undefined || typeof persistence.open !== 'function') return []
  let handle
  try {
    handle = await persistence.open(sessionId, 'read')
    const result = await handle.read()
    return Array.isArray(result?.events) ? result.events : []
  } catch {
    return []
  } finally {
    try {
      await handle?.close?.()
    } catch {
      /* ignore */
    }
  }
}

/** Latest folded title, from the projection cache; falls back to the query service. */
export async function readTitle(ctx, sessionId) {
  const home = dshHome()
  const cache = await readJson(join(home, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`), null)
  const raw = cache?.record?.rows?.title?.val
  if (typeof raw === 'string' && raw.trim() !== '') return raw.trim()
  if (raw !== null && typeof raw === 'object' && typeof raw.text === 'string') return raw.text.trim()
  const query = service(ctx, 'sessionQuery')
  if (query !== undefined && typeof query.readTitleSnapshots === 'function') {
    try {
      const result = await query.readTitleSnapshots([sessionId])
      const rows = Array.isArray(result) ? result : []
      const title = rows[0]?.title?.text ?? rows[0]?.title ?? rows[0]?.text
      if (typeof title === 'string' && title.trim() !== '') return title.trim()
    } catch {
      /* no title */
    }
  }
  return ''
}

/** Directories that store one session (normally exactly one). */
export async function sessionDirectories(ctx, sessionId, hintPath) {
  const found = new Set()
  if (typeof hintPath === 'string' && hintPath !== '') found.add(dirname(hintPath))
  const root = join(dshHome(), 'sessions')
  for (const project of await listDirs(root)) {
    const candidate = join(root, project, sessionId)
    if ((await statSafe(candidate)) !== null) found.add(candidate)
  }
  return [...found]
}

export async function projectCacheFile(sessionId) {
  return join(dshHome(), 'storages', 'session_projcache', 'sessions', `${sessionId}.json`)
}

/** Walk and collect only structural fields from events. */
export function extractTraces(events) {
  const writes = new Map()
  const presents = new Set()
  const attachments = new Set()
  let shellCalls = 0
  let endTime = 0
  const addWrite = (absPath, tool) => {
    if (typeof absPath !== 'string' || absPath.trim() === '') return
    const key = absPath.trim()
    const entry = writes.get(key)
    if (entry === undefined) writes.set(key, { path: key, tool, ops: 1 })
    else entry.ops += 1
  }
  const collectAttachments = (value) => {
    if (value === null || typeof value !== 'object') return
    if (Array.isArray(value)) {
      for (const item of value) collectAttachments(item)
      return
    }
    for (const [key, child] of Object.entries(value)) {
      if (key === 'attachmentId' && typeof child === 'string' && child !== '') attachments.add(child)
      else if (typeof child === 'object') collectAttachments(child)
    }
  }

  for (const event of events) {
    if (typeof event?.time === 'number' && event.time > endTime) endTime = event.time
    if (event?.type === 'tool/call') {
      const data = event.data ?? {}
      const name = typeof data.name === 'string' ? data.name : ''
      let args = data.arguments
      if (typeof args === 'string') {
        try {
          args = JSON.parse(args)
        } catch {
          args = null
        }
      }
      if (args !== null && typeof args === 'object') collectAttachments(args)
      if (WRITE_TOOLS_NAMES.has(name) && args !== null && typeof args === 'object') {
        for (const key of WRITE_TOOLS.get(name)) {
          const value = args[key]
          if (typeof value === 'string' && value.trim() !== '') {
            addWrite(value, name)
            break
          }
        }
      }
      if (SHELL_TOOLS.has(name)) shellCalls += 1
    } else if (event?.type === 'tool/result') {
      const meta = event.data?.meta
      if (meta !== null && typeof meta === 'object' && typeof meta.path === 'string') {
        addWrite(meta.path, event.data?.name ?? 'tool')
      }
      collectAttachments(event.data)
    } else if (event?.type === 'deliverables/presented') {
      collectAttachments(event.data)
      const data = event.data ?? {}
      const candidates = [data.path, data.filePath, data.absolutePath, ...(Array.isArray(data.files) ? data.files : [])]
      for (const candidate of candidates) {
        if (typeof candidate === 'string' && candidate.trim() !== '') presents.add(candidate.trim())
      }
    }
  }
  return { writes: [...writes.values()], presents: [...presents], attachments, shellCalls, endTime }
}

export { WRITE_TOOLS_NAMES, SHELL_TOOLS, readFile, readdir }
