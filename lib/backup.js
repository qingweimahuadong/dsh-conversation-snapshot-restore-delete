/**
 * Full backup and restore.
 *
 * A backup captures the DSH home plus every registered workspace (optionally
 * the program directory) into a content-addressed store under
 * `%USERPROFILE%\dsh-backups\<id>`. Restore must happen while DSH is closed, so
 * the host only prepares a plan; a detached helper stops the app, asks the
 * bundled runner to apply the plan, and starts the app again.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CancelledError } from './jobs.js'
import {
  dataDir, dshHome, ensureDir, errorMessage, gzip, isInsideOrSame, isPluginPath, newId, normalizePath,
  pluginRoot, readJson, samePath, sha256, sleep, writeJsonAtomic,
} from './util.js'
import { walkTree } from './walk.js'
import { listWorkspaces } from './workspace.js'

const ARM_TIMEOUT_MS = 6000
const MAX_REPORTED = 500
const PLUGIN_ROOT = pluginRoot()
/** Backup manifest schema. v2 records DSH version + workspace/schedule storage versions. */
export const BACKUP_SCHEMA_VERSION = 2
/** Storage domain versions this plugin understands (DSH 0.4). */
export const SUPPORTED_STORAGE_VERSIONS = { workspace: 3, schedule: 3 }
// Workspace/schedule storage moved to version 3 at 0.4.0-alpha.1; every
// 0.4.0 prerelease already writes the new format, so only <0.4.0 is "pre-0.4".
const MIN_DSH_WITHOUT_REMIGRATION = '0.4.0-alpha.1'

function service(ctx, name) {
  try {
    return ctx.get(name)
  } catch {
    return undefined
  }
}

function dshSkip(store) {
  const root = normalizePath(join(dshHome()))
  const ourData = normalizePath(dataDir())
  return (abs) => {
    const value = normalizePath(abs)
    if (isPluginPath(value)) return true
    if (samePath(value, ourData)) return true
    if (value.toLowerCase().startsWith(ourData.toLowerCase() + '\\')) return true
    if (samePath(value, join(root, 'dsh-runtimes'))) return true
    if (value.toLowerCase().startsWith(join(root, 'dsh-market', 'catalog-served').toLowerCase())) return true
    if (samePath(value, join(root, '.credentials.yaml'))) return store.settings.includeCredentials === true ? false : true
    return false
  }
}

/** Compare two semantic versions (prerelease aware). Invalid input yields 0. */
export function compareVersions(left, right) {
  const parse = (value) => {
    const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(value ?? '').trim())
    if (match === null) return null
    return {
      core: [Number(match[1]), Number(match[2]), Number(match[3])],
      pre: match[4] === undefined ? [] : match[4].split('.'),
    }
  }
  const a = parse(left)
  const b = parse(right)
  if (a === null || b === null) return 0
  for (let index = 0; index < 3; index += 1) {
    if (a.core[index] !== b.core[index]) return a.core[index] < b.core[index] ? -1 : 1
  }
  if (a.pre.length === 0 && b.pre.length === 0) return 0
  if (a.pre.length === 0) return 1
  if (b.pre.length === 0) return -1
  const length = Math.max(a.pre.length, b.pre.length)
  for (let index = 0; index < length; index += 1) {
    const x = a.pre[index]
    const y = b.pre[index]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const nx = /^\d+$/.test(x)
    const ny = /^\d+$/.test(y)
    if (nx && ny) {
      const dx = Number(x)
      const dy = Number(y)
      if (dx !== dy) return dx < dy ? -1 : 1
    } else if (nx !== ny) {
      return nx ? -1 : 1
    } else if (x !== y) {
      return x < y ? -1 : 1
    }
  }
  return 0
}

/** Running DSH version, from the Runtime service, DSH_INSTALL_DIR, or env. */
export async function runtimeDshVersion(ctx) {
  try {
    const runtime = ctx?.get?.('runtime')
    if (runtime !== undefined && runtime !== null) {
      let version = typeof runtime.getVersion === 'function' ? await runtime.getVersion() : runtime.version
      if (typeof version === 'string' && /^\d+\.\d+\.\d+/.test(version)) return version
    }
  } catch {
    /* fall through to the installation manifest */
  }
  const install = typeof process.env.DSH_INSTALL_DIR === 'string' ? process.env.DSH_INSTALL_DIR.trim() : ''
  if (install !== '') {
    for (const candidate of [join(install, 'package.json'), join(install, '..', 'dsh-app-boot', 'package.json')]) {
      const manifest = await readJson(candidate, null)
      if (manifest !== null && typeof manifest.version === 'string' && /^\d+\.\d+\.\d+/.test(manifest.version)) {
        return manifest.version
      }
    }
  }
  for (const key of ['DSH_RUNTIME_VERSION', 'DSH_VERSION']) {
    const value = typeof process.env[key] === 'string' ? process.env[key].trim() : ''
    if (/^\d+\.\d+\.\d+/.test(value)) return value
  }
  return ''
}

/** Unit version of a DSH storage domain file, or null when unreadable/absent. */
export async function storageVersion(name) {
  const unit = await readJson(join(dshHome(), 'storages', `${name}.json`), null)
  const version = Number(unit?.unit?.version)
  return Number.isFinite(version) && version > 0 ? version : null
}

/** Facts a backup manifest records, and restore compares against. */
export async function runtimeInfo(ctx) {
  const dshVersion = await runtimeDshVersion(ctx)
  return {
    dshVersion: dshVersion === '' ? null : dshVersion,
    storages: {
      workspace: await storageVersion('workspace'),
      schedule: await storageVersion('schedule'),
    },
    supportedStorages: { ...SUPPORTED_STORAGE_VERSIONS },
    minDshWithoutRemigration: MIN_DSH_WITHOUT_REMIGRATION,
  }
}

/**
 * Decide whether a backup may be restored into this runtime.
 *
 * Newer data is refused. A backup made before 0.4, or one that would make the
 * runtime remigrate workspace/schedule v2 data to v3, needs an explicit
 * confirmation (`allowRemigration`) instead of silently downgrading.
 */
export function backupCompatibility(manifest, runtime) {
  const issues = []
  const warnings = []
  let needsConfirm = false
  const schemaVersion = Number(manifest?.schemaVersion)
  const backupSchema = Number.isFinite(schemaVersion) && schemaVersion > 0 ? schemaVersion : 1
  const backupVersion = typeof manifest?.dshVersion === 'string' && manifest.dshVersion !== '' ? manifest.dshVersion : null
  const backupStorages = {
    workspace: Number.isFinite(Number(manifest?.storages?.workspace)) ? Number(manifest.storages.workspace) : null,
    schedule: Number.isFinite(Number(manifest?.storages?.schedule)) ? Number(manifest.storages.schedule) : null,
  }
  const runtimeVersion = typeof runtime?.dshVersion === 'string' && runtime.dshVersion !== '' ? runtime.dshVersion : null
  const supported = { ...SUPPORTED_STORAGE_VERSIONS, ...(runtime?.supportedStorages ?? {}) }

  if (backupVersion !== null && runtimeVersion !== null) {
    const order = compareVersions(backupVersion, runtimeVersion)
    if (order > 0) {
      issues.push({
        code: 'backup-newer-runtime',
        message: `备份来自更新的 DSH（${backupVersion}），当前运行的是 ${runtimeVersion}，拒绝还原避免降级数据`,
      })
    }
  }
  for (const name of ['workspace', 'schedule']) {
    const version = backupStorages[name]
    if (version !== null && version > supported[name]) {
      issues.push({
        code: `backup-${name}-newer`,
        message: `备份的 ${name} 存储版本是 ${version}，当前只支持到 ${supported[name]}，拒绝还原更新的数据`,
      })
    }
  }
  if (issues.length === 0) {
    if (backupVersion === null) {
      const storagesCurrent = backupStorages.workspace !== null && backupStorages.schedule !== null
        && backupStorages.workspace >= supported.workspace && backupStorages.schedule >= supported.schedule
      if (!storagesCurrent || backupSchema < 2) {
        needsConfirm = true
        warnings.push('备份清单没有记录 DSH 版本（很可能是旧版插件创建的），还原后首次启动会重新迁移数据')
      }
    } else if (compareVersions(backupVersion, MIN_DSH_WITHOUT_REMIGRATION) < 0) {
      needsConfirm = true
      warnings.push(`备份来自 0.4 之前的 DSH（${backupVersion}）；还原后首次启动会把 workspace/schedule 存储重新迁移到 0.4 的版本，而且不能退回旧版`)
    }
    if (backupStorages.workspace === null || backupStorages.schedule === null) {
      needsConfirm = true
      warnings.push('备份清单没有完整记录 workspace/schedule 存储版本，无法确认是否触发重新迁移')
    } else {
      for (const name of ['workspace', 'schedule']) {
        if (backupStorages[name] < supported[name]) {
          needsConfirm = true
          warnings.push(`备份的 ${name} 存储版本是 ${backupStorages[name]}，低于当前 ${supported[name]}；还原后首次启动会自动迁移，且不可逆`)
        }
      }
    }
    if (backupSchema < 2) {
      needsConfirm = true
      warnings.push('这是旧版备份清单（没有 DSH 版本与存储版本字段），请确认后再还原')
    }
  }
  return {
    backup: { schemaVersion: backupSchema, dshVersion: backupVersion, storages: backupStorages },
    runtime,
    refused: issues.length > 0,
    issues,
    warnings,
    needsConfirm: issues.length === 0 && needsConfirm,
  }
}

/** Read a backup manifest and compare it with the running runtime. */
export async function inspectBackupRestore(store, backupId) {
  const record = (store.index.backups ?? []).find(item => item.id === backupId)
  if (record === undefined) throw new Error('备份不存在')
  const manifest = await readJson(join(record.dir, 'manifest.json'), null)
  if (manifest === null) throw new Error('备份清单缺失')
  const runtime = await runtimeInfo(store.ctx)
  const compatibility = backupCompatibility(manifest, runtime)
  return {
    backupId,
    name: record.name,
    manifest: {
      schemaVersion: compatibility.backup.schemaVersion,
      createdAt: manifest.createdAt ?? null,
      dshVersion: compatibility.backup.dshVersion,
      storages: compatibility.backup.storages,
      sourceCount: Array.isArray(manifest.sources) ? manifest.sources.length : 0,
      entryCount: Array.isArray(manifest.entries) ? manifest.entries.length : 0,
    },
    compatibility,
  }
}

async function gatherSources(ctx, store, includeApp) {
  const sources = []
  sources.push({ kind: 'dsh-home', path: dshHome(), excludes: [], includeAll: true, skip: dshSkip(store) })
  // Every environment directory across all workspaces, deduped by physical
  // path. Two workspaces sharing a directory produce one backup source.
  const roots = new Map()
  for (const workspace of await listWorkspaces(ctx)) {
    for (const root of workspace.roots) {
      const key = normalizePath(root).toLowerCase()
      if (key === '') continue
      if (samePath(root, dshHome()) || isInsideOrSame(dshHome(), root)) continue
      let entry = roots.get(key)
      if (entry === undefined) {
        const info = await stat(root).catch(() => null)
        if (info === null || !info.isDirectory()) continue
        entry = {
          kind: 'workspace',
          path: normalizePath(root),
          excludes: store.settings.excludes,
          includeAll: store.settings.includeAll,
          skip: isPluginPath,
          workspaceIds: new Set(),
          workspaceTitles: new Set(),
        }
        roots.set(key, entry)
      }
      entry.workspaceIds.add(workspace.id)
      if (workspace.title !== '') entry.workspaceTitles.add(workspace.title)
    }
  }
  for (const entry of roots.values()) {
    sources.push({
      ...entry,
      workspaceIds: [...entry.workspaceIds],
      workspaceTitles: [...entry.workspaceTitles],
    })
  }
  if (includeApp === true) {
    const exe = typeof process.execPath === 'string' ? process.execPath : ''
    if (exe !== '') {
      const appRoot = dirname(exe)
      if (existsSync(appRoot)) sources.push({ kind: 'app', path: appRoot, excludes: [], includeAll: true, skip: isPluginPath })
    }
  }
  return sources
}

/** Create a backup; returns its record. */
export async function createBackup(ctx, store, jobs, options = {}) {
  const id = newId('bk')
  const name = typeof options.name === 'string' && options.name.trim() !== '' ? options.name.trim().slice(0, 80) : `备份 ${new Date().toLocaleString()}`
  const backupRoot = store.settings.backupRoot || join(dshHome(), '..', 'dsh-backups')
  const dir = join(backupRoot, id)
  const blobRoot = join(dir, 'blobs')
  await ensureDir(blobRoot)
  const job = jobs.create('backup', ['walk', 'content', 'finish'], { id, name })
  const runtime = await runtimeInfo(ctx)
  const manifest = {
    id, name,
    schemaVersion: BACKUP_SCHEMA_VERSION,
    createdAt: Date.now(),
    dshVersion: runtime.dshVersion,
    storages: runtime.storages,
    includeApp: options.includeApp === true,
    sources: [], entries: [], bytesRaw: 0, bytesStored: 0,
  }
  try {
    jobs.begin(job, 'walk')
    const sources = await gatherSources(ctx, store, options.includeApp === true)
    const collected = []
    for (const source of sources) {
      job.step()
      const tree = await walkTree(source.path, {
        excludes: source.excludes ?? [],
        includeAll: source.includeAll !== false,
        maxFileBytes: 0,
        job,
        skip: source.skip,
        maxEntries: 500000,
      })
      manifest.sources.push({
        kind: source.kind,
        path: source.path,
        excludes: source.excludes ?? [],
        includeAll: source.includeAll !== false,
        ...(Array.isArray(source.workspaceIds) ? { workspaceIds: source.workspaceIds } : {}),
        ...(Array.isArray(source.workspaceTitles) ? { workspaceTitles: source.workspaceTitles } : {}),
      })
      for (const entry of tree.files) collected.push({ ...entry, kind: source.kind })
      job.total = collected.length
    }

    jobs.begin(job, 'content', collected.length)
    const entries = []
    for (const entry of collected) {
      job.step()
      let buffer
      try {
        buffer = await readFile(entry.abs)
      } catch (error) {
        job.errors.push({ path: entry.abs, message: errorMessage(error) })
        continue
      }
      const hash = sha256(buffer)
      const target = join(blobRoot, hash.slice(0, 2), `${hash}.gz`)
      if (!existsSync(target)) {
        const compressed = gzip(buffer)
        await ensureDir(dirname(target))
        await writeFile(target, compressed)
        manifest.bytesStored += compressed.length
      }
      manifest.bytesRaw += buffer.length
      entries.push({ path: normalizePath(entry.abs), kind: entry.kind, size: buffer.length, mtime: entry.mtimeMs, blob: hash })
      job.bump(job, buffer.length, entry.abs)
    }
    manifest.entries = entries
    await writeJsonAtomic(join(dir, 'manifest.json'), manifest)
    const record = {
      id, name, createdAt: manifest.createdAt, dir, includeApp: manifest.includeApp,
      schemaVersion: manifest.schemaVersion,
      dshVersion: manifest.dshVersion,
      storages: manifest.storages,
      sources: manifest.sources.map(source => source.path),
      files: entries.length, bytesRaw: manifest.bytesRaw, bytesStored: manifest.bytesStored,
    }
    store.index.backups = (store.index.backups ?? []).filter(item => item.id !== id)
    store.index.backups.push(record)
    await store.save()
    jobs.begin(job, 'finish')
    jobs.finish(job, { id, files: entries.length, bytesRaw: manifest.bytesRaw, name })
    await store.log(`backup ${id} files=${entries.length} raw=${manifest.bytesRaw}`)
    return record
  } catch (error) {
    if (error instanceof CancelledError) jobs.fail(job, new Error('cancelled'))
    else jobs.fail(job, error)
    throw error
  }
}

export function listBackups(store) {
  return [...(store.index.backups ?? [])].sort((a, b) => b.createdAt - a.createdAt)
}

export async function deleteBackup(store, id) {
  const record = (store.index.backups ?? []).find(item => item.id === id)
  if (record === undefined) throw new Error('备份不存在')
  if (typeof record.dir === 'string') await rm(record.dir, { recursive: true, force: true })
  store.index.backups = store.index.backups.filter(item => item.id !== id)
  await store.save()
  return true
}

/** App + process facts needed by the detached helper. */
export function desktopFacts() {
  const exe = typeof process.execPath === 'string' ? process.execPath : ''
  const mainPid = Number.isInteger(process.ppid) ? process.ppid : 0
  const electron = typeof process.versions.electron === 'string'
  const ipc = typeof process.send === 'function' && process.connected !== false
  const nodeMode = process.env.ELECTRON_RUN_AS_NODE === '1'
  const usableExe = exe !== '' && /\.exe$/i.test(exe) && existsSync(exe)
  return { desktop: electron && ipc && nodeMode && usableExe && mainPid > 1, exe, mainPid }
}

/** Resolve the offline restore assets that ship beside the plugin. */
export function restoreAssets() {
  return {
    runner: fileURLToPath(new URL('../restore-runner.js', import.meta.url)),
    helper: fileURLToPath(new URL('../restore-helper.ps1', import.meta.url)),
    progress: fileURLToPath(new URL('../restore-progress.ps1', import.meta.url)),
  }
}

/**
 * Prepare and launch the offline restore.
 * The host will be killed by the helper, so this only returns once the helper
 * is armed.
 */
export async function startRestore(store, backupId, options = {}) {
  const record = (store.index.backups ?? []).find(item => item.id === backupId)
  if (record === undefined) throw new Error('备份不存在')
  const manifest = await readJson(join(record.dir, 'manifest.json'), null)
  if (manifest === null) throw new Error('备份清单缺失')
  const runtime = await runtimeInfo(store.ctx)
  const compatibility = backupCompatibility(manifest, runtime)
  if (compatibility.refused) {
    const error = new Error(compatibility.issues.map(issue => issue.message).join('；'))
    error.code = 'backup-incompatible'
    error.compatibility = compatibility
    throw error
  }
  const allowRemigration = options.allowRemigration === true || options.acknowledgeRemigration === true
  if (compatibility.needsConfirm && !allowRemigration) {
    const error = new Error(`这个备份需要确认后才会还原：${compatibility.warnings.join('；')}`)
    error.code = 'backup-confirm-required'
    error.compatibility = compatibility
    throw error
  }
  const facts = desktopFacts()
  if (!facts.desktop) throw new Error('整机还原仅支持 DSH Desktop')

  const workDir = dataDir()
  await ensureDir(workDir)
  const planPath = join(workDir, 'restore-plan.json')
  const resultPath = join(workDir, 'restore-result.json')
  const argsPath = join(workDir, 'restore-args.json')
  const armedPath = join(workDir, 'restore-armed.txt')
  const logPath = join(workDir, 'restore.log')
  const progressPath = join(workDir, 'restore-progress.json')
  await rm(resultPath, { force: true })
  await rm(armedPath, { force: true })
  await rm(progressPath, { force: true })

  const plan = {
    backupId,
    blobRoot: join(record.dir, 'blobs'),
    sources: manifest.sources,
    entries: manifest.entries,
    skip: { dshHome: dshHome(), ourData: workDir, pluginRoot: PLUGIN_ROOT },
    resultPath,
    progressPath,
    createdAt: Date.now(),
  }
  await writeJsonAtomic(planPath, plan)

  const runner = restoreAssets().runner
  const helper = restoreAssets().helper
  if (!existsSync(helper)) throw new Error('缺少 restore-helper.ps1')
  if (!existsSync(runner)) throw new Error('缺少 restore-runner.js')

  await writeJsonAtomic(argsPath, {
    mainPid: facts.mainPid,
    hostPid: process.pid,
    exe: facts.exe,
    runner,
    planPath,
    resultPath,
    armedPath,
    logPath,
  })

  const commandLine = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "'
    + helper + '" -ArgsFile "' + argsPath + '"'
  const script = [
    '$ErrorActionPreference = "Stop"',
    "$cl = '" + commandLine.replace(/'/g, "''") + "'",
    '$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cl }',
    'if ($r.ReturnValue -ne 0) { throw ("WMI Create failed: " + $r.ReturnValue) }',
  ].join('; ')
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout?.on('data', () => {})
  child.stderr?.on('data', () => {})
  child.unref?.()

  const deadline = Date.now() + ARM_TIMEOUT_MS
  while (Date.now() < deadline) {
    await sleep(120)
    if (existsSync(armedPath)) return { armed: true, planPath }
  }
  throw new Error('还原助手未就绪')
}

/** Read the result of the last offline restore, if any. */
export async function takeRestoreResult() {
  const resultPath = join(dataDir(), 'restore-result.json')
  const result = await readJson(resultPath, null)
  if (result === null) return null
  await rm(resultPath, { force: true })
  return result
}

export { MAX_REPORTED }
