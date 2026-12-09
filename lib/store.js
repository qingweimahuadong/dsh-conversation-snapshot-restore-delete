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
  newId, normalizePath, nowIso, readJson, resolveInside, sha256, statSafe, writeJsonAtomic,
  yieldToEventLoop, YIELD_EVERY,
} from './util.js'

export const INDEX_VERSION = 2
const MAX_CASCADE_LOG = 100
const TRASH_PAGE_LIMIT = 500
const TRASH_CACHE_TTL_MS = 5000
const MAX_BATCH_ITEMS_META = 500
/** Batch kinds that keep `payload/<relative path>` so a restore puts files back. */
const BATCH_KINDS = new Set(['restore-created-batch', 'delete-created-batch'])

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
  // A rollback may only move this many files (and this many bytes) into the
  // trash in one run; above the cap it refuses instead of freezing the host.
  restoreMaxDelete: 300,
  restoreMaxDeleteBytes: 500 * 1024 * 1024,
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
    cascadeLog: [],
    pendingRestoreReport: null,
  }
}

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

/**
 * Upgrade an index.json written by any earlier version.
 *
 * v1 had no `cascadeLog` and no ownership fields on trash entries; both are
 * additive, so nothing is dropped. Unknown keys survive the spread, and the
 * caller rewrites the file exactly once when the version moved.
 */
export function migrateIndex(raw) {
  const source = plainObject(raw)
  const index = {
    ...freshIndex(),
    ...source,
    version: INDEX_VERSION,
    settings: mergeSettings(source.settings ?? {}),
    workspaces: plainObject(source.workspaces),
    sessions: plainObject(source.sessions),
    backups: Array.isArray(source.backups) ? source.backups : [],
    cascadeLog: Array.isArray(source.cascadeLog) ? source.cascadeLog.slice(-MAX_CASCADE_LOG) : [],
  }
  for (const key of Object.keys(index.workspaces)) {
    const workspace = plainObject(index.workspaces[key])
    index.workspaces[key] = {
      ...workspace,
      path: typeof workspace.path === 'string' ? workspace.path : '',
      snapshots: Array.isArray(workspace.snapshots) ? workspace.snapshots : [],
    }
  }
  for (const key of Object.keys(index.sessions)) {
    if (index.sessions[key] === null || typeof index.sessions[key] !== 'object') delete index.sessions[key]
  }
  return index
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
  merged.restoreMaxDelete = Math.max(1, Math.min(100000, Math.floor(
    Number(merged.restoreMaxDelete) || DEFAULT_SETTINGS.restoreMaxDelete,
  )))
  merged.restoreMaxDeleteBytes = Math.max(1, Math.min(2 ** 44, Math.floor(
    Number(merged.restoreMaxDeleteBytes) || DEFAULT_SETTINGS.restoreMaxDeleteBytes,
  )))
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
    this.trashCache = null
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
    this.index = migrateIndex(raw)
    if (plainObject(raw).version !== INDEX_VERSION) await this.save()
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
      id,
      kind,
      origin: source,
      at: nowIso(),
      size,
      name: typeof meta?.name === 'string' && meta.name.trim() !== ''
        ? meta.name.trim()
        : source.split(/[\\/]/).pop(),
      ...trashOwnerMeta(meta),
    }
    await writeJsonAtomic(join(entryDir, 'meta.json'), record)
    return record
  }

  /**
   * Move many files into ONE trash entry, keeping the relative directory
   * structure under `payload/`. Restoring walks the payload back to
   * `origin/<relative path>`; thousands of files never become thousands of
   * `meta.json` files that the settings page has to read one by one.
   *
   * @param {Array<{abs:string,rel:string,size?:number}>} items
   * @param {string} kind 'restore-created-batch' | 'delete-created-batch'
   * @param {object} meta { origin, name, sessionId, title, snapshotId, ... }
   * @param {object} hooks { onItem(done, total, rel) } progress callback
   * @returns {Promise<object>} the trash meta record
   */
  async trashAddBatch(items, kind, meta, hooks = {}) {
    const rows = (Array.isArray(items) ? items : []).filter(row => row !== null
      && typeof row === 'object'
      && typeof row.abs === 'string' && row.abs !== '')
    if (rows.length === 0) throw new Error('没有需要移入回收站的文件')
    const id = newId('t')
    const entryDir = join(this.trashRoot, id)
    const payloadRoot = join(entryDir, 'payload')
    await ensureDir(payloadRoot)
    const origin = typeof meta?.origin === 'string' && meta.origin !== '' ? normalizePath(meta.origin) : ''
    const stored = []
    let count = 0
    let bytes = 0
    try {
      for (const row of rows) {
        const info = await statSafe(row.abs)
        if (info === null || !info.isFile()) continue
        const rel = typeof row.rel === 'string' && row.rel !== ''
          ? row.rel.split(/[\\/]+/).filter(Boolean).join('/')
          : ''
        const destination = rel === ''
          ? join(payloadRoot, `item-${count}-${Date.now().toString(36)}`)
          : resolveInside(payloadRoot, rel)
        if (destination === null) continue
        await moveInto(row.abs, destination)
        count += 1
        bytes += info.size
        const relative = rel === '' ? destination.slice(payloadRoot.length + 1).split('\\').join('/') : rel
        if (stored.length < MAX_BATCH_ITEMS_META) stored.push({ rel: relative, size: info.size })
        if (typeof hooks.onItem === 'function') hooks.onItem(count, rows.length, relative)
        if (count % YIELD_EVERY === 0) await yieldToEventLoop()
      }
    } catch (error) {
      // Never leave a half-filled entry without a meta: whatever did move has
      // to stay restorable.
      if (count > 0) {
        await this.writeBatchMeta(entryDir, id, kind, origin, stored, count, bytes, meta).catch(() => {})
      }
      throw error
    }
    if (count === 0) {
      await rm(entryDir, { recursive: true, force: true })
      throw new Error('没有文件需要移入回收站')
    }
    return this.writeBatchMeta(entryDir, id, kind, origin, stored, count, bytes, meta)
  }

  /** Write the single meta.json of a batch entry. */
  async writeBatchMeta(entryDir, id, kind, origin, stored, count, bytes, meta) {
    const record = {
      id,
      kind,
      origin,
      at: nowIso(),
      size: bytes,
      bytes,
      count,
      items: stored,
      name: typeof meta?.name === 'string' && meta.name.trim() !== '' ? meta.name.trim() : `batch-${count}`,
      ...(count > stored.length ? { itemsTruncated: count - stored.length } : {}),
      ...trashOwnerMeta(meta),
    }
    await writeJsonAtomic(join(entryDir, 'meta.json'), record)
    return record
  }

  /**
   * Persist one cascade audit row: which conversation was deleted and which
   * subagent conversations followed it. Kept small and bounded; plugin.log
   * carries the same facts in append-only form.
   */
  recordCascade(record) {
    const text = (value) => (typeof value === 'string' ? value.trim() : '')
    const row = {
      at: nowIso(),
      reason: record?.reason === 'rollback' ? 'rollback' : 'delete',
      rootSessionId: text(record?.rootSessionId),
      rootTitle: text(record?.rootTitle),
      children: Array.isArray(record?.children)
        ? record.children.slice(0, 100).map(child => ({ id: text(child?.id), title: text(child?.title) }))
        : [],
      removed: Number(record?.removed) || 0,
      errors: Number(record?.errors) || 0,
    }
    const current = Array.isArray(this.index.cascadeLog) ? this.index.cascadeLog : []
    this.index.cascadeLog = [...current, row].slice(-MAX_CASCADE_LOG)
    return this.save()
  }

  /**
   * Newest-first trash metadata with a five-second cache.
   *
   * Only the newest `limit` entries (500 by default) are read, so a trash full
   * of thousands of entries no longer makes `/state` read thousands of files.
   * The cache key is the trash directory mtime plus the entry count.
   *
   * @param {object} options { limit }
   * @returns {Promise<{rows:object[], total:number, truncated:boolean,
   *   bytes:number, signature:string}>}
   */
  async trashPage(options = {}) {
    const limit = Math.max(1, Math.min(2000, Math.floor(Number(options.limit) || TRASH_PAGE_LIMIT)))
    const dirs = await listDirs(this.trashRoot)
    const info = await statSafe(this.trashRoot)
    const key = `${info === null ? 0 : Math.round(info.mtimeMs)}:${dirs.length}:${limit}`
    const now = Date.now()
    if (this.trashCache !== null && this.trashCache.key === key && now - this.trashCache.at < TRASH_CACHE_TTL_MS) {
      return this.trashCache.page
    }
    const ordered = [...dirs].sort((a, b) => trashSortKey(b) - trashSortKey(a) || (a < b ? 1 : -1))
    const newest = ordered.slice(0, limit)
    const rows = []
    let bytes = 0
    let visited = 0
    for (const id of newest) {
      const meta = await readJson(join(this.trashRoot, id, 'meta.json'), null)
      visited += 1
      if (visited % YIELD_EVERY === 0) await yieldToEventLoop()
      if (meta === null) continue
      if (typeof meta.id !== 'string' || meta.id === '') meta.id = id
      rows.push(meta)
      bytes += Number(meta.bytes) || Number(meta.size) || 0
    }
    const page = {
      rows,
      total: dirs.length,
      truncated: dirs.length > rows.length,
      bytes,
      signature: `${dirs.length}:${newest[0] ?? ''}`,
    }
    this.trashCache = { key, at: now, page }
    return page
  }

  /** Legacy array view of the newest trash rows (same cache as trashPage). */
  async trashList() {
    const page = await this.trashPage()
    return page.rows
  }

  async trashRestore(id) {
    const entryDir = join(this.trashRoot, id)
    const meta = await readJson(join(entryDir, 'meta.json'), null)
    if (meta === null) throw new Error('回收站条目不存在')
    if (isBatchTrashMeta(meta)) return this.trashRestoreBatch(entryDir, meta)
    if (await exists(meta.origin)) throw new Error('原位置已存在同名文件，请先处理')
    await ensureDir(dirname(meta.origin))
    await moveInto(join(entryDir, 'payload'), meta.origin)
    await rm(entryDir, { recursive: true, force: true })
    return meta
  }

  /**
   * Put every payload file of a batch entry back to `origin/<relative path>`.
   * All targets are checked before the first move, so a conflict never leaves
   * the batch half restored.
   */
  async trashRestoreBatch(entryDir, meta) {
    const payloadRoot = join(entryDir, 'payload')
    const origin = normalizePath(meta.origin)
    if (origin === '') throw new Error('回收站条目缺少原位置')
    const files = await listPayloadFiles(payloadRoot)
    if (files.length === 0) throw new Error('回收站条目里没有文件')
    const targets = []
    const conflicts = []
    for (const file of files) {
      const target = resolveInside(origin, file.rel)
      if (target === null || (await exists(target))) conflicts.push(file.rel)
      else targets.push({ ...file, target })
    }
    if (conflicts.length > 0) throw new Error(`原位置已存在同名文件（${conflicts.length} 个），请先处理`)
    let restored = 0
    for (const row of targets) {
      await ensureDir(dirname(row.target))
      await moveInto(row.abs, row.target)
      restored += 1
      if (restored % YIELD_EVERY === 0) await yieldToEventLoop()
    }
    await rm(entryDir, { recursive: true, force: true })
    return { ...meta, restored }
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
    this.trashCache = null
    return count
  }

  /** Delete entries older than `days`; walks every entry (not just the page). */
  async pruneTrash(days) {
    if (!(days > 0)) return 0
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000
    let removed = 0
    let visited = 0
    for (const id of await listDirs(this.trashRoot)) {
      const meta = await readJson(join(this.trashRoot, id, 'meta.json'), null)
      visited += 1
      if (visited % YIELD_EVERY === 0) await yieldToEventLoop()
      if (meta === null) continue
      const at = Date.parse(typeof meta.at === 'string' ? meta.at : '')
      if (Number.isFinite(at) && at < cutoff) {
        await this.trashPurge(id)
        removed += 1
      }
    }
    if (removed > 0) this.trashCache = null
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

/** Ownership fields shared by single and batch trash entries (v2 format). */
function trashOwnerMeta(meta) {
  const text = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : '')
  return {
    // Which conversation an item belongs to. A trash item of a subagent
    // conversation keeps its parent title so the UI can show the "follows its
    // main conversation" relation even after the parent log was purged.
    sessionId: text(meta?.sessionId) || null,
    ...(text(meta?.workspaceId) === '' ? {} : { workspaceId: text(meta.workspaceId) }),
    ...(text(meta?.title) === '' ? {} : { title: text(meta.title) }),
    ...(meta?.isSubagent === true ? { isSubagent: true } : {}),
    ...(text(meta?.parentSessionId) === '' ? {} : { parentSessionId: text(meta.parentSessionId) }),
    ...(text(meta?.parentTitle) === '' ? {} : { parentTitle: text(meta.parentTitle) }),
    ...(text(meta?.rootSessionId) === '' ? {} : { rootSessionId: text(meta.rootSessionId) }),
    ...(text(meta?.rootTitle) === '' ? {} : { rootTitle: text(meta.rootTitle) }),
    ...(text(meta?.groupKind) === '' ? {} : { groupKind: text(meta.groupKind) }),
    ...(text(meta?.workspaceTitle) === '' ? {} : { workspaceTitle: text(meta.workspaceTitle) }),
    ...(text(meta?.snapshotId) === '' ? {} : { snapshotId: text(meta.snapshotId) }),
    ...(Array.isArray(meta?.cascadeChildren) && meta.cascadeChildren.length > 0
      ? {
        cascadeChildren: meta.cascadeChildren.slice(0, MAX_CASCADE_LOG).map(row => ({
          id: text(row?.id),
          title: text(row?.title),
        })),
      }
      : {}),
  }
}

/** Sort key for a trash directory id: newer ids sort higher. */
function trashSortKey(id) {
  const match = /^t-(\d{14})(?:-|$)/.exec(String(id))
  return match === null ? 0 : Number(match[1])
}

/** True for one-batch-many-files entries (new format) without a `restored` flag. */
function isBatchTrashMeta(meta) {
  if (meta === null || typeof meta !== 'object') return false
  if (typeof meta.kind === 'string' && BATCH_KINDS.has(meta.kind)) return true
  return Array.isArray(meta.items) || Number(meta.count) > 0
}

/** Recursively list files below a batch entry's payload directory. */
async function listPayloadFiles(root) {
  const out = []
  async function visit(directory, relDirectory) {
    let entries = []
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : 1))
    for (const entry of entries) {
      const rel = relDirectory === '' ? entry.name : `${relDirectory}/${entry.name}`
      const abs = join(directory, entry.name)
      if (entry.isDirectory()) {
        await visit(abs, rel)
      } else if (entry.isFile()) {
        out.push({ rel, abs })
        if (out.length % YIELD_EVERY === 0) await yieldToEventLoop()
      }
    }
  }
  await visit(root, '')
  return out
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
    restoreMaxDelete: settings.restoreMaxDelete,
    restoreMaxDeleteBytes: settings.restoreMaxDeleteBytes,
    aiSuggest: settings.aiSuggest,
    aiRepair: settings.aiRepair,
    hideTitles: settings.hideTitles,
    timeWindowScan: settings.timeWindowScan,
    backupRoot: settings.backupRoot,
  }
}

export { errorMessage, mkdir }
