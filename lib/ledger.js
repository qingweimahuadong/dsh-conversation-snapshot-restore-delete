/**
 * The "DSH ledger": a small, text-only record of the harness state that a
 * conversation can change — workspace membership, archive/pin sets, scheduled
 * tasks, profile configuration files, and directory inventories.
 *
 * It is deliberately NOT a copy of the session logs or attachments: those are
 * append-only content-addressed stores handled by the deletion engine. The
 * ledger is what lets the undo remove a conversation's side effects without
 * overwriting live storage while the host holds it in memory.
 */
import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  dshHome, ensureDir, errorMessage, listDirs, readText, writeTextAtomic,
} from './util.js'
import { listWorkspaces } from './workspace.js'

const PROFILE_FILES = ['package.json', 'cordis.patch.yml', 'cordis.yml', 'settings.yaml', 'pnpm-workspace.yaml']
const MAX_CONFIG_BYTES = 1024 * 1024
const NODE_MODULES_IGNORE = new Set(['.bin', '.pnpm', '.modules.yaml', '.pnpm-workspace-state-v1.json'])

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

function targetSessionId(task) {
  const candidates = [
    task?.target?.sessionId,
    task?.targetSessionId,
    task?.sessionId,
    task?.target?.session,
  ]
  for (const value of candidates) {
    if (typeof value === 'string' && value !== '') return value
  }
  return null
}

function targetKind(task) {
  return task?.target?.kind ?? task?.targetKind ?? null
}

function targetWorkspaceId(task) {
  const candidates = [task?.target?.create?.workspaceId, task?.target?.workspaceId, task?.workspaceId, task?.destination?.workspaceId]
  for (const value of candidates) {
    if (typeof value === 'string' && value !== '') return value
  }
  return null
}

/** Capture the ledger. Never throws: each section degrades to empty. */
export async function captureLedger(ctx) {
  const home = dshHome()
  const ledger = {
    capturedAt: Date.now(),
    home,
    workspace: { workspaces: [], archived: [], pinned: [] },
    schedules: [],
    profiles: {},
    inventory: { skills: [], pluginDirs: {}, dataDirs: {}, projcache: [] },
    warnings: [],
  }

  try {
    const registry = registryOf(ctx)
    if (registry !== undefined) {
      const list = await listWorkspaces(ctx)
      ledger.workspace.workspaces = list.map(workspace => ({
        id: String(workspace.id ?? ''),
        environmentId: workspace.environmentId ?? null,
        roots: workspace.roots.map(path => ({ kind: 'dir', path })),
        // `path` stays as a convenience for old readers; v3 owns directories
        // through defaultEnvironmentId -> environments.require(id).resources.
        path: workspace.mainPath,
        title: String(workspace.title ?? ''),
        sessionIds: Array.isArray(workspace.sessionIds) ? workspace.sessionIds.map(String) : [],
      }))
      if (Array.isArray(registry.archivedSessionIds)) ledger.workspace.archived = registry.archivedSessionIds.map(String)
      if (Array.isArray(registry.pinnedSessionIds)) ledger.workspace.pinned = registry.pinnedSessionIds.map(String)
    }
  } catch (error) {
    ledger.warnings.push(`workspace: ${errorMessage(error)}`)
  }

  try {
    const schedule = scheduleOf(ctx)
    if (schedule !== undefined && typeof schedule.list === 'function') {
      const result = await schedule.list({ active: false, limit: 500 })
      const tasks = Array.isArray(result) ? result : Array.isArray(result?.tasks) ? result.tasks : []
      ledger.schedules = tasks.map(task => ({
        id: String(task?.id ?? ''),
        title: String(task?.title ?? ''),
        targetSessionId: targetSessionId(task),
        targetWorkspaceId: targetWorkspaceId(task),
        targetKind: targetKind(task),
        status: String(task?.status ?? ''),
        createdAt: typeof task?.createdAt === 'string' ? task.createdAt : null,
      })).filter(task => task.id !== '')
    }
  } catch (error) {
    ledger.warnings.push(`schedule: ${errorMessage(error)}`)
  }

  try {
    const profilesDir = join(home, 'profiles')
    for (const profile of await listDirs(profilesDir)) {
      const files = {}
      for (const name of PROFILE_FILES) {
        const filePath = join(profilesDir, profile, name)
        const info = await stat(filePath).catch(() => null)
        if (info === null || !info.isFile() || info.size > MAX_CONFIG_BYTES) continue
        const text = await readText(filePath, null)
        if (text !== null) files[name] = text
      }
      ledger.profiles[profile] = { files }
    }
  } catch (error) {
    ledger.warnings.push(`profiles: ${errorMessage(error)}`)
  }

  try {
    ledger.inventory.skills = await listDirs(join(home, 'skills'))
    const profilesDir = join(home, 'profiles')
    for (const profile of await listDirs(profilesDir)) {
      const modules = join(profilesDir, profile, 'node_modules')
      const entries = await readdir(modules, { withFileTypes: true }).catch(() => [])
      ledger.inventory.pluginDirs[profile] = entries
        .filter(entry => entry.isDirectory() || entry.isSymbolicLink())
        .map(entry => entry.name)
        .filter(name => !NODE_MODULES_IGNORE.has(name) && !name.startsWith('.') && !name.startsWith('@'))
      const data = await listDirs(join(profilesDir, profile, 'data'))
      ledger.inventory.dataDirs[profile] = data
    }
    const projcache = join(home, 'storages', 'session_projcache', 'sessions')
    const files = await readdir(projcache).catch(() => [])
    ledger.inventory.projcache = files.filter(name => name.endsWith('.json')).map(name => name.replace(/\.json$/, ''))
  } catch (error) {
    ledger.warnings.push(`inventory: ${errorMessage(error)}`)
  }

  return ledger
}

/** Restore profile configuration files that differ from the ledger. */
export async function restoreProfileConfigs(ledger, report) {
  const home = dshHome()
  for (const [profile, entry] of Object.entries(ledger?.profiles ?? {})) {
    for (const [name, expected] of Object.entries(entry?.files ?? {})) {
      const filePath = join(home, 'profiles', profile, name)
      const current = await readText(filePath, null)
      if (current === expected) continue
      try {
        await ensureDir(join(home, 'profiles', profile))
        await writeTextAtomic(filePath, expected)
        report.restored.push({ kind: 'config', path: filePath })
      } catch (error) {
        report.errors.push({ kind: 'config', path: filePath, error: errorMessage(error) })
      }
    }
  }
}

/** Delete scheduled tasks created by this conversation (target or direct binding). */
export async function removeSessionSchedules(ctx, sessionId, ledger, report) {
  const schedule = scheduleOf(ctx)
  if (schedule === undefined || typeof schedule.list !== 'function') return
  try {
    const result = await schedule.list({ active: false, limit: 500 })
    const tasks = Array.isArray(result) ? result : Array.isArray(result?.tasks) ? result.tasks : []
    for (const task of tasks) {
      if (targetSessionId(task) !== sessionId) continue
      if (ledger !== null && ledger !== undefined) {
        const existed = (ledger.schedules ?? []).some(item => item.id === task.id)
        if (existed) continue
      }
      if (typeof schedule.edit === 'function') {
        await schedule.edit({ id: task.id, action: 'delete' })
      }
      report.removed.push({ kind: 'schedule', id: task.id, title: String(task.title ?? '') })
    }
  } catch (error) {
    report.errors.push({ kind: 'schedule', error: errorMessage(error) })
  }
}

/** Inventory differences added after the ledger was captured. */
export async function inventoryDiff(ledger) {
  const home = dshHome()
  const result = { skills: [], pluginDirs: {}, dataDirs: {}, projcache: [] }
  const before = ledger?.inventory ?? { skills: [], pluginDirs: {}, dataDirs: {}, projcache: [] }
  try {
    const nowSkills = await listDirs(join(home, 'skills'))
    result.skills = nowSkills.filter(name => !(before.skills ?? []).includes(name))
    for (const profile of await listDirs(join(home, 'profiles'))) {
      const modules = join(home, 'profiles', profile, 'node_modules')
      const entries = await readdir(modules, { withFileTypes: true }).catch(() => [])
      const names = entries
        .filter(entry => entry.isDirectory() || entry.isSymbolicLink())
        .map(entry => entry.name)
        .filter(name => !NODE_MODULES_IGNORE.has(name) && !name.startsWith('.') && !name.startsWith('@'))
      const known = before.pluginDirs?.[profile] ?? []
      result.pluginDirs[profile] = names.filter(name => !known.includes(name))
      const nowData = await listDirs(join(home, 'profiles', profile, 'data'))
      const knownData = before.dataDirs?.[profile] ?? []
      result.dataDirs[profile] = nowData.filter(name => !knownData.includes(name))
    }
    const projcache = join(home, 'storages', 'session_projcache', 'sessions')
    const files = await readdir(projcache).catch(() => [])
    result.projcache = files
      .filter(name => name.endsWith('.json'))
      .map(name => name.replace(/\.json$/, ''))
      .filter(id => !(before.projcache ?? []).includes(id))
  } catch {
    /* an unreadable home yields an empty diff */
  }
  return result
}

/** Remove one plugin directory added by the conversation (backed up to trash). */
export async function removePluginDir(store, profile, name, report) {
  const home = dshHome()
  const target = join(home, 'profiles', profile, 'node_modules', name)
  try {
    await store.trashAdd(target, 'plugin', { name: `plugin-${profile}-${name}` })
    report.removed.push({ kind: 'plugin', profile, name })
  } catch (error) {
    report.errors.push({ kind: 'plugin', profile, name, error: errorMessage(error) })
  }
  try {
    const manifestPath = join(home, 'profiles', profile, 'package.json')
    const text = await readText(manifestPath, null)
    if (text === null) return
    const json = JSON.parse(text)
    let changed = false
    for (const field of ['dependencies', 'devDependencies']) {
      if (json[field] !== undefined && json[field][name] !== undefined) {
        delete json[field][name]
        changed = true
      }
    }
    if (changed) {
      await ensureDir(join(home, 'profiles', profile))
      await writeTextAtomic(manifestPath, `${JSON.stringify(json, null, 2)}\n`)
      report.removed.push({ kind: 'plugin-manifest', profile, name })
    }
  } catch (error) {
    report.errors.push({ kind: 'plugin-manifest', profile, name, error: errorMessage(error) })
  }
}

export async function removeInventoryItem(store, kind, payload, report) {
  const home = dshHome()
  try {
    if (kind === 'skill') {
      await store.trashAdd(join(home, 'skills', payload), 'skill', { name: `skill-${payload}` })
      report.removed.push({ kind: 'skill', name: payload })
    } else if (kind === 'data') {
      await store.trashAdd(join(home, 'profiles', payload.profile, 'data', payload.name), 'plugin-data', { name: `data-${payload.name}` })
      report.removed.push({ kind: 'data', profile: payload.profile, name: payload.name })
    }
  } catch (error) {
    report.errors.push({ kind, error: errorMessage(error) })
  }
}
