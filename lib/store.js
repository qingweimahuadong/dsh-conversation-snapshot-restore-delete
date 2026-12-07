/**
 * Durable store for the plugin: index, manifests, gzip blobs, ledgers and trash.
 *
 * Layout under <DSH_HOME>/conversation-snapshot:
 *   index.json                 settings + workspace/snapshot records + backups
 *   manifests/<snapshot>.json  relative path -> {s,m,b} (size, mtime, blob)
 *   ledger/<snapshot>.json     DSH state captured before the conversation
 *   blobs/<aa>/<sha256>.gz     content-addressed payloads
 *   trash/<entry>/payload      moved files/dirs
 *   trash/<entry>/meta.json    origin + size + kind
 *   plugin.log                 structural log only (paths and counts)
 */
import { appendFile, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  dataPath, defaultBackupRoot, ensureDir, errorMessage, exists, gzip, gunzip, listDirs, moveInto,
  newId, nowIso, readJson, sha256, statSafe, writeJsonAtomic,
} from './util.js'

export const INDEX_VERSION = 1

export const DEFAULT_SETTINGS = {
  enabled: true,
  excludes: [
    '.git', 'node_modules', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache',
    'dist', 'build', 'target', '.next', '.cache', '.tmp', '.idea', '.turbo', 'coverage',
  ],
  includeAll: false,
  maxFileBytes: 50 * 1024 * 1024,
  maxWorkspaceBytes: 2 * 1024 * 1024 * 1024,
  keepSnapshots: 20,
  keepDays: 30,
  emptyHours: 24,
  autoDeleteEmptyDrafts: true,
  trashDays: 7,
  autoDeleteSnapshotAfterRestore: false,
  aiSuggest: true,
  aiRepair: true,
  aiProvider: '',
  aiModel: '',
  hideTitles: false,
  timeWindowScan: false,
  includeCredentials: false,
  backupRoot: defaultBackupRoot(),
}

function freshIndex() {
  return {
    version: INDEX_VERSION,
    settings: { ...DEFAULT_SETTINGS },
    workspaces: {},
    sessions: {},
    backups: [],
    pendingRestoreReport: null,
  }
}

function mergeSettings(raw) {
  const merged = { ...DEFAULT_SETTINGS }
  if (raw !== null && typeof raw === 'object') {
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      if (Object.prototype.hasOwnProperty.call(raw, key) && raw[key] !== undefined) {
        merged[key] = raw[key]
      }
    }
  }
  if (!Array.isArray(merged.excludes)) merged.excludes = [...DEFAULT_SETTINGS.excludes]
  merged.excludes = merged.excludes.map(item => String(item)).filter(item => item.trim() !== '')
  merged.keepSnapshots = Math.max(1, Math.min(500, Math.floor(Number(merged.keepSnapshots) || 20)))
  merged.keepDays = Math.max(0, Math.min(3650, Math.floor(Number(merged.keepDays) || 30)))
  merged.emptyHours = Math.max(0, Math.min(24 * 365, Number(merged.emptyHours) || 0))
  merged.trashDays = Math.max(0, Math.min(3650, Number(merged.trashDays) || 7))
  merged.maxFileBytes = Math.max(0, Number(merged.maxFileBytes) || DEFAULT_SETTINGS.maxFileBytes)
  merged.maxWorkspaceBytes = Math.max(0, Number(merged.maxWorkspaceBytes) || DEFAULT_SETTINGS.maxWorkspaceBytes)
  return merged
}

export class Store {
  constructor(ctx) {
    this.ctx = ctx
    this.root = dataPath()
    this.blobRoot = join(this.root, 'blobs')
    this.manifestRoot = join(this.root, 'manifests')
    this.ledgerRoot = join(this.root, 'ledger')
    this.trashRoot = join(this.root, 'trash')
    this.logPath = join(this.root, 'plugin.log')
    this.indexPath = join(this.root, 'index.json')
    this.index = freshIndex()
    this.saveChain = Promise.resolve()
    this.loggedAt = 0
  }

  get settings() {
    return this.index.settings
  }

  async open() {
    await ensureDir(this.root)
    await ensureDir(this.blobRoot)
    await ensureDir(this.manifestRoot)
    await ensureDir(this.ledgerRoot)
    await ensureDir(this.trashRoot)
    const raw = await readJson(this.indexPath, null)
    if (raw === null) {
      this.index = freshIndex()
      await this.save()
      return
    }
    this.index = {
      ...freshIndex(),
      ...(raw && typeof raw === 'object' ? raw : {}),
      settings: mergeSettings(raw?.settings ?? {}),
      workspaces: raw?.workspaces && typeof raw.workspaces === 'object' ? raw.workspaces : {},
      sessions: raw?.sessions && typeof raw.sessions === 'object' ? raw.sessions : {},
      backups: Array.isArray(raw?.backups) ? raw.backups : [],
    }
    if (!Array.isArray(this.index.backups)) this.index.backups = []
  }

  save() {
    const snapshot = JSON.parse(JSON.stringify(this.index))
    this.saveChain = this.saveChain.then(() => writeJsonAtomic(this.indexPath, snapshot)).catch(() => {})
    return this.saveChain
  }

  updateSettings(patch) {
    this.index.settings = mergeSettings({ ...this.index.settings, ...patch })
    return this.save()
  }

  // ── snapshots ────────────────────────────────────────────────────────────

  workspaceRecord(path) {
    const key = sha256Key(path)
    if (this.index.workspaces[key] === undefined) {
      this.index.workspaces[key] = { path, snapshots: [] }
    }
    return { key, record: this.index.workspaces[key] }
  }

  addSnapshot(snapshot) {
    const { record } = this.workspaceRecord(snapshot.workspacePath)
    record.snapshots = record.snapshots.filter(item => item.id !== snapshot.id)
    record.snapshots.push(snapshot)
    record.snapshots.sort((a, b) => b.createdAt - a.createdAt)
    this.index.sessions[snapshot.sessionId] = {
      snapshotId: snapshot.id,
      createdAt: snapshot.createdAt,
      lastActivityAt: snapshot.lastActivityAt ?? snapshot.createdAt,
    }
    return this.save()
  }

  patchSnapshot(id, patch) {
    for (const workspace of Object.values(this.index.workspaces)) {
      const target = workspace.snapshots.find(item => item.id === id)
      if (target !== undefined) Object.assign(target, patch)
    }
    return this.save()
  }

  allSnapshots() {
    const rows = []
    for (const [key, workspace] of Object.entries(this.index.workspaces)) {
      for (const snapshot of workspace.snapshots ?? []) rows.push({ ...snapshot, workspaceKey: key, workspacePath: workspace.path })
    }
    return rows.sort((a, b) => b.createdAt - a.createdAt)
  }

  snapshotsForWorkspace(path) {
    const key = sha256Key(path)
    return this.index.workspaces[key]?.snapshots ?? []
  }

  latestSnapshotForWorkspace(path) {
    const rows = this.snapshotsForWorkspace(path).filter(item => item.undoneAt === undefined || item.undoneAt === null)
    return rows.length === 0 ? null : rows[0]
  }

  getSnapshot(id) {
    for (const workspace of Object.values(this.index.workspaces)) {
      const target = (workspace.snapshots ?? []).find(item => item.id === id)
      if (target !== undefined) return { ...target, workspacePath: workspace.path }
    }
    return null
  }

  async removeSnapshot(id) {
    for (const workspace of Object.values(this.index.workspaces)) {
      workspace.snapshots = (workspace.snapshots ?? []).filter(item => item.id !== id)
    }
    for (const [sessionId, record] of Object.entries(this.index.sessions)) {
      if (record.snapshotId === id) delete this.index.sessions[sessionId]
    }
    await rm(join(this.manifestRoot, `${id}.json`), { force: true })
    await rm(join(this.ledgerRoot, `${id}.json`), { force: true })
    await this.save()
    void this.gcBlobs()
  }

  async writeManifest(id, manifest) {
    await writeJsonAtomic(join(this.manifestRoot, `${id}.json`), manifest)
  }

  async readManifest(id) {
    return readJson(join(this.manifestRoot, `${id}.json`), null)
  }

  async writeLedger(id, ledger) {
    await writeJsonAtomic(join(this.ledgerRoot, `${id}.json`), ledger)
  }

  async readLedger(id) {
    return readJson(join(this.ledgerRoot, `${id}.json`), null)
  }

  // ── blobs ────────────────────────────────────────────────────────────────

  blobPath(hash) {
    return join(this.blobRoot, hash.slice(0, 2), `${hash}.gz`)
  }

  async hasBlob(hash) {
    return (await statSafe(this.blobPath(hash))) !== null
  }

  async readBlob(hash) {
    const compressed = await readFile(this.blobPath(hash))
    return gunzip(compressed)
  }

  async putBlob(buffer) {
    const hash = sha256(buffer)
    const target = this.blobPath(hash)
    const existing = await statSafe(target)
    if (existing !== null) return { hash, storedBytes: existing.size, reused: true }
    await ensureDir(dirname(target))
    const compressed = gzip(buffer)
    await writeFile(target, compressed)
    return { hash, storedBytes: compressed.length, reused: false }
  }

  async putBlobFromFile(hash, buffer) {
    const target = this.blobPath(hash)
    if ((await statSafe(target)) !== null) return 0
    await ensureDir(dirname(target))
    const compressed = gzip(buffer)
    await writeFile(target, compressed)
    return compressed.length
  }

  /** Delete blobs no manifest references. Runs only when no job is active. */
  async gcBlobs() {
    const referenced = new Set()
    let names = []
    try {
      names = await readdir(this.manifestRoot)
    } catch {
      return 0
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const manifest = await readJson(join(this.manifestRoot, name), null)
      for (const file of Object.values(manifest?.files ?? {})) {
        if (file !== null && typeof file.b === 'string') referenced.add(file.b)
      }
    }
    let removed = 0
    for (const shard of await listDirs(this.blobRoot)) {
      const shardDir = join(this.blobRoot, shard)
      let entries = []
      try {
        entries = await readdir(shardDir)
      } catch {
        continue
      }
      for (const entry of entries) {
        const hash = entry.replace(/\.gz$/, '')
        if (!referenced.has(hash)) {
          await rm(join(shardDir, entry), { force: true })
          removed += 1
        }
      }
    }
    return removed
  }

  // ── trash ────────────────────────────────────────────────────────────────

  async trashAdd(source, kind, meta) {
    const id = newId('t')
    const entryDir = join(this.trashRoot, id)
    await ensureDir(entryDir)
    const info = await statSafe(source)
    const payload = join(entryDir, 'payload')
    const size = info === null ? 0 : info.isDirectory() ? 0 : info.size
    await moveInto(source, payload)
    const record = {
      id, kind, origin: source, at: nowIso(), size,
      name: meta?.name ?? source.split(/[\\/]/).pop(), sessionId: meta?.sessionId ?? null,
      ...(typeof meta?.workspaceId === 'string' && meta.workspaceId !== '' ? { workspaceId: meta.workspaceId } : {}),
      ...(typeof meta?.title === 'string' && meta.title !== '' ? { title: meta.title } : {}),
    }
    await writeJsonAtomic(join(entryDir, 'meta.json'), record)
    return record
  }

  async trashList() {
    const rows = []
    for (const id of await listDirs(this.trashRoot)) {
      const meta = await readJson(join(this.trashRoot, id, 'meta.json'), null)
      if (meta !== null) rows.push(meta)
    }
    return rows.sort((a, b) => (a.at < b.at ? 1 : -1))
  }

  async trashRestore(id) {
    const entryDir = join(this.trashRoot, id)
    const meta = await readJson(join(entryDir, 'meta.json'), null)
    if (meta === null) throw new Error('回收站条目不存在')
    if (await exists(meta.origin)) throw new Error('原位置已存在同名文件，请先处理')
    await ensureDir(dirname(meta.origin))
    await moveInto(join(entryDir, 'payload'), meta.origin)
    await rm(entryDir, { recursive: true, force: true })
    return meta
  }

  async trashPurge(id) {
    await rm(join(this.trashRoot, id), { recursive: true, force: true })
  }

  async trashPurgeAll() {
    let count = 0
    for (const id of await listDirs(this.trashRoot)) {
      await this.trashPurge(id)
      count += 1
    }
    return count
  }

  async pruneTrash(days) {
    if (!(days > 0)) return 0
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000
    let removed = 0
    for (const row of await this.trashList()) {
      const at = Date.parse(row.at)
      if (Number.isFinite(at) && at < cutoff) {
        await this.trashPurge(row.id)
        removed += 1
      }
    }
    return removed
  }

  // ── log ──────────────────────────────────────────────────────────────────

  async log(line) {
    try {
      const text = `[${nowIso()}] ${line}\n`
      await appendFile(this.logPath, text, 'utf8')
      const info = await stat(this.logPath)
      if (info.size > 2 * 1024 * 1024) {
        const keep = (await readFile(this.logPath, 'utf8')).split('\n').slice(-2000).join('\n')
        await writeFile(this.logPath, keep, 'utf8')
      }
    } catch {
      /* logging never breaks an operation */
    }
  }
}

function sha256Key(path) {
  return sha256(Buffer.from(String(path).toLowerCase(), 'utf8')).slice(0, 16)
}

export function settingsForClient(settings) {
  return {
    enabled: settings.enabled,
    excludes: settings.excludes,
    includeAll: settings.includeAll,
    maxFileBytes: settings.maxFileBytes,
    maxWorkspaceBytes: settings.maxWorkspaceBytes,
    keepSnapshots: settings.keepSnapshots,
    keepDays: settings.keepDays,
    emptyHours: settings.emptyHours,
    autoDeleteEmptyDrafts: settings.autoDeleteEmptyDrafts,
    trashDays: settings.trashDays,
    autoDeleteSnapshotAfterRestore: settings.autoDeleteSnapshotAfterRestore,
    aiSuggest: settings.aiSuggest,
    aiRepair: settings.aiRepair,
    hideTitles: settings.hideTitles,
    timeWindowScan: settings.timeWindowScan,
    backupRoot: settings.backupRoot,
  }
}

export { errorMessage, mkdir }
