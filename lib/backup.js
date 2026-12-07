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
  dataDir, dshHome, ensureDir, errorMessage, gzip, isPluginPath, newId, normalizePath, pluginRoot,
  readJson, samePath, sha256, sleep, writeJsonAtomic,
} from './util.js'
import { walkTree } from './walk.js'

const ARM_TIMEOUT_MS = 6000
const MAX_REPORTED = 500
const PLUGIN_ROOT = pluginRoot()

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

async function gatherSources(ctx, store, includeApp) {
  const sources = []
  sources.push({ kind: 'dsh-home', path: dshHome(), excludes: [], includeAll: true, skip: dshSkip(store) })
  const registry = service(ctx, 'workspaceRegistry')
  if (registry !== undefined && typeof registry.list === 'function') {
    for (const workspace of registry.list()) {
      if (typeof workspace?.path !== 'string') continue
      if ((await stat(workspace.path).catch(() => null)) === null) continue
      sources.push({ kind: 'workspace', path: workspace.path, excludes: store.settings.excludes, includeAll: store.settings.includeAll, skip: isPluginPath })
    }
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
  const manifest = { id, name, createdAt: Date.now(), includeApp: options.includeApp === true, sources: [], entries: [], bytesRaw: 0, bytesStored: 0 }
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
      manifest.sources.push({ kind: source.kind, path: source.path, excludes: source.excludes ?? [], includeAll: source.includeAll !== false })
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
export async function startRestore(store, backupId) {
  const record = (store.index.backups ?? []).find(item => item.id === backupId)
  if (record === undefined) throw new Error('备份不存在')
  const manifest = await readJson(join(record.dir, 'manifest.json'), null)
  if (manifest === null) throw new Error('备份清单缺失')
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
