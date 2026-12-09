/**
 * Post-deletion residue scan. Every check is a direct look at durable state:
 * session directories, projection cache entries, workspace accounting,
 * scheduled tasks, attachment objects and the paths this plan claimed.
 */
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { dshHome, exists, readJson, statSafe } from './util.js'

export function attachmentPaths(attachmentId) {
  const raw = typeof attachmentId === 'string' ? attachmentId : ''
  const hash = raw.includes(':') ? raw.slice(raw.indexOf(':') + 1) : raw
  if (!/^[0-9a-fA-F]{16,128}$/.test(hash)) return []
  const digest = hash.toLowerCase()
  const base = join(dshHome(), 'attachments', 'v1')
  const prefix = digest.slice(0, 2)
  return [
    { path: join(base, 'objects', prefix, digest), kind: 'image-object' },
    { path: join(base, 'file-objects', prefix, digest), kind: 'file-object' },
    { path: join(base, 'files', prefix, digest), kind: 'file-reference' },
  ]
}

function sessionIdInWorkspaceUnit(unit, sessionId) {
  const found = []
  const global = unit?.global
  if (Array.isArray(global?.archivedSessionIds) && global.archivedSessionIds.includes(sessionId)) {
    found.push({ kind: 'archive-flag', path: 'workspace.json#archivedSessionIds' })
  }
  if (Array.isArray(global?.pinnedSessionIds) && global.pinnedSessionIds.includes(sessionId)) {
    found.push({ kind: 'pin-flag', path: 'workspace.json#pinnedSessionIds' })
  }
  for (const [key, record] of Object.entries(unit?.tables?.workspaces ?? {})) {
    if (Array.isArray(record?.sessionIds) && record.sessionIds.includes(sessionId)) {
      found.push({ kind: 'workspace-entry', path: `workspace.json#workspaces.${key}` })
    }
  }
  return found
}

function tasksForSession(unit, sessionId) {
  const rows = []
  const tasks = unit?.tables?.tasks ?? {}
  for (const [key, value] of Object.entries(tasks)) {
    const record = value?.record ?? {}
    const target = value?.target ?? {}
    if (target.sessionId === sessionId || record.sessionId === sessionId || value?.sessionId === sessionId) {
      rows.push({ kind: 'schedule-task', path: `schedule.json#tasks.${key}` })
    }
  }
  return rows
}

/**
 * @param {object} ctx
 * @param {object} store
 * @param {object} plan deletion plan
 */
export async function residueScan(ctx, store, plan) {
  const sessionId = plan.session?.id ?? ''
  const items = []
  const checked = {}

  // 1. session directories
  const root = join(dshHome(), 'sessions')
  let dirs = 0
  for (const project of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (!project.isDirectory()) continue
    if (await exists(join(root, project.name, sessionId))) {
      items.push({ kind: 'session-dir', path: join(root, project.name, sessionId) })
    }
    dirs += 1
  }
  checked.sessionProjects = dirs

  // 2. projection cache
  const cache = join(dshHome(), 'storages', 'session_projcache', 'sessions', `${sessionId}.json`)
  if (await exists(cache)) items.push({ kind: 'projcache', path: cache })

  // 3. workspace accounting (raw durable unit, not the in-memory cache)
  const workspaceFile = join(dshHome(), 'storages', 'workspace.json')
  const workspaceUnit = await readJson(workspaceFile, null)
  if (workspaceUnit !== null) {
    for (const hit of sessionIdInWorkspaceUnit(workspaceUnit, sessionId)) {
      items.push({ kind: hit.kind, path: workspaceFile, anchor: hit.path.split('#')[1] ?? '' })
    }
  }

  // 4. scheduled tasks
  const scheduleFile = join(dshHome(), 'storages', 'schedule.json')
  const scheduleUnit = await readJson(scheduleFile, null)
  if (scheduleUnit !== null) {
    for (const hit of tasksForSession(scheduleUnit, sessionId)) {
      items.push({ kind: hit.kind, path: scheduleFile, anchor: hit.path.split('#')[1] ?? '' })
    }
  }

  // 5. claimed files
  const claimed = [...(plan.files?.created ?? []), ...(plan.files?.scanned ?? [])]
  for (const row of claimed) {
    if (await exists(row.path)) items.push({ kind: 'file', path: row.path })
  }

  // 6. attachment objects that were not shared
  for (const object of plan.attachments?.objects ?? []) {
    if (object.shared === true) continue
    if (await exists(object.path)) items.push({ kind: 'attachment', path: object.path })
  }

  // 7. our own trash records (informational: proof that removals are recoverable)
  const trashCount = (await store.trashList()).length
  return {
    sessionId,
    checkedAt: new Date().toISOString(),
    items,
    trashEntries: trashCount,
    clean: items.length === 0,
  }
}

export { statSafe }
