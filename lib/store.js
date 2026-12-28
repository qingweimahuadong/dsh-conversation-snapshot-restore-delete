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
 *   changes/<workspaceKey>-<day>.jsonl   变更账本（append-only，按天分片）
 *   changes/<workspaceKey>.lines.json    行级归属
 *   plugin.log                 structural log only (paths and counts)
 */
import { appendFile, cp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { ChangesHub } from './changes.js'
import {
  dataPath, defaultBackupRoot, ensureDir, errorMessage, exists, gzip, gunzip, listDirs, moveInto,
  newId, nowIso, readJson, sha256, statSafe, writeJsonAtomic,
} from './util.js'
import { listWorkspaces } from './workspace.js'

export const INDEX_VERSION = 3
const MAX_CASCADE_LOG = 100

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
  // ── 变更账本 / 按归属回滚 ────────────────────────────────────────────────
  ledgerMaxBytes: 32 * 1024 * 1024,
  ledgerGraceSeconds: 120,
  lineRollback: false,
  oldSnapshotPolicy: 'restore-only',
  restoreWarnFiles: 500,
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

/** Ordered `{ path, role }` roots as stored on a v2 workspace bucket or record. */
export function normalizeBucketRoots(value) {
  const out = []
  const seen = new Set()
  for (const row of Array.isArray(value) ? value : []) {
    const path = typeof row === 'string' ? row : typeof row?.path === 'string' ? row.path : ''
    if (path === '') continue
    const key = path.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      path,
      role: typeof row?.role === 'string' ? row.role : out.length === 0 ? 'cwd' : 'environment',
    })
  }
  return out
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
    const workspaceId = typeof workspace.workspaceId === 'string' && workspace.workspaceId !== '' ? workspace.workspaceId : ''
    if (workspaceId !== '') {
      // v2 layout: one bucket per workspace id, keyed by the workspace id.
      const bucket = {
        ...workspace,
        workspaceId,
        workspacePath: typeof workspace.workspacePath === 'string'
          ? workspace.workspacePath
          : typeof workspace.path === 'string' ? workspace.path : '',
        environmentId: typeof workspace.environmentId === 'string' ? workspace.environmentId : null,
        roots: normalizeBucketRoots(workspace.roots),
        snapshots: Array.isArray(workspace.snapshots) ? workspace.snapshots : [],
      }
      delete bucket.path
      if (key !== workspaceId && index.workspaces[key] !== undefined) {
        // A bucket was hand-keyed by path but already carried a workspace id.
        index.workspaces[workspaceId] = bucket
        delete index.workspaces[key]
      } else {
        index.workspaces[workspaceId] = bucket
        if (key !== workspaceId) delete index.workspaces[key]
      }
      continue
    }
    // Legacy single-directory bucket kept as-is so nothing is lost. It is
    // migrated lazily by migrateLegacyBuckets() once the registry is readable
    // and the owning workspace can be identified without guessing.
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
  merged.ledgerMaxBytes = Math.max(
    1024 * 1024,
    Math.min(4096 * 1024 * 1024, Math.floor(Number(merged.ledgerMaxBytes) || DEFAULT_SETTINGS.ledgerMaxBytes)),
  )
  merged.ledgerGraceSeconds = Math.max(0, Math.min(24 * 60 * 60, Number(merged.ledgerGraceSeconds) || 0))
  merged.restoreWarnFiles = Math.max(0, Math.min(100000, Math.floor(Number(merged.restoreWarnFiles) || 0)))
  merged.lineRollback = merged.lineRollback === true
  merged.oldSnapshotPolicy = merged.oldSnapshotPolicy === 'legacy-delete' ? 'legacy-delete' : 'restore-only'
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
    this.legacyMigrationPromise = null
    // 变更账本/行级归属挂在 store 上，适合被 snapshot / watch / index 共用。
    this.changes = new ChangesHub(this)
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
    } else {
      this.index = migrateIndex(raw)
      if (plainObject(raw).version !== INDEX_VERSION) await this.save()
    }
    // Once the workspace registry is readable, move legacy path buckets to
    // workspace-id buckets where membership makes the owner unambiguous. A
    // later call (Runtime.start) retries when the registry was not ready yet.
    await this.migrateLegacyBuckets()
    try {
      await this.changes.open()
    } catch {
      /* 账本打不开不影响快照/删除等其它功能 */
    }
  }

  /**
   * Migrate legacy `{path, snapshots}` buckets to `{workspaceId, ...}` buckets.
   *
   * Ownership is decided per snapshot: the session account first, then the
   * bucket path only when exactly one workspace owns it. Snapshots that cannot
   * be attributed stay in their legacy bucket (still readable/restorable) — we
   * never guess between two workspaces sharing a directory.
   */
  async migrateLegacyBuckets() {
    if (this.legacyMigrationPromise !== null) return this.legacyMigrationPromise
    this.legacyMigrationPromise = this.#migrateLegacyBuckets().catch(() => ({ moved: 0 }))
    try {
      return await this.legacyMigrationPromise
    } finally {
      this.legacyMigrationPromise = null
    }
  }

  async #migrateLegacyBuckets() {
    let workspaces = []
    try {
      workspaces = await listWorkspaces(this.ctx)
    } catch {
      workspaces = []
    }
    if (workspaces.length === 0) return { moved: 0 }
    const bySession = new Map()
    const byPath = new Map()
    for (const workspace of workspaces) {
      for (const id of workspace.sessionIds) {
        if (!bySession.has(id)) bySession.set(id, workspace)
      }
      for (const root of workspace.roots) {
        const key = root.toLowerCase()
        const rows = byPath.get(key) ?? []
        rows.push(workspace)
        byPath.set(key, rows)
      }
    }
    let moved = 0
    let dirty = false
    for (const [key, bucket] of [...Object.entries(this.index.workspaces)]) {
      if (bucket === null || typeof bucket !== 'object') continue
      if (typeof bucket.workspaceId === 'string' && bucket.workspaceId !== '') {
        for (const snapshot of bucket.snapshots ?? []) {
          if (snapshot === null || typeof snapshot !== 'object') continue
          if (snapshot.workspaceId !== bucket.workspaceId) {
            snapshot.workspaceId = bucket.workspaceId
            dirty = true
          }
          if (typeof snapshot.workspacePath !== 'string' || snapshot.workspacePath === '') {
            snapshot.workspacePath = bucket.workspacePath ?? ''
            dirty = true
          }
        }
        continue
      }
      const legacyPath = typeof bucket.path === 'string' ? bucket.path : ''
      const keep = []
      for (const snapshot of Array.isArray(bucket.snapshots) ? bucket.snapshots : []) {
        if (snapshot === null || typeof snapshot !== 'object') continue
        let target = bySession.get(snapshot.sessionId)
        if (target === undefined && legacyPath !== '') {
          const candidates = byPath.get(legacyPath.toLowerCase()) ?? []
          if (candidates.length === 1) target = candidates[0]
        }
        if (target === undefined) {
          keep.push(snapshot)
          continue
        }
        const storage = this.ensureWorkspaceBucket({
          workspaceId: target.id,
          title: target.title,
          environmentId: target.environmentId,
          workspacePath: target.mainPath || legacyPath,
          roots: target.roots,
        })
        const migrated = {
          ...snapshot,
          workspaceId: target.id,
          workspacePath: typeof snapshot.workspacePath === 'string' && snapshot.workspacePath !== ''
            ? snapshot.workspacePath
            : legacyPath !== '' ? legacyPath : target.mainPath,
          workspaceTitle: snapshot.workspaceTitle ?? target.title,
          roots: Array.isArray(snapshot.roots) && snapshot.roots.length > 0
            ? normalizeBucketRoots(snapshot.roots)
            : normalizeBucketRoots(target.roots),
          environmentId: snapshot.environmentId ?? target.environmentId ?? null,
        }
        storage.snapshots = storage.snapshots.filter(item => item.id !== migrated.id)
        storage.snapshots.push(migrated)
        storage.snapshots.sort((a, b) => b.createdAt - a.createdAt)
        moved += 1
        dirty = true
      }
      if (keep.length === 0) {
        delete this.index.workspaces[key]
        dirty = true
      } else if (keep.length !== (bucket.snapshots ?? []).length) {
        bucket.snapshots = keep
        dirty = true
      }
    }
    if (dirty) await this.save()
    return { moved }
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

  /** Legacy path-keyed bucket (`<16-hex path hash>`). */
  workspaceRecord(path) {
    const key = sha256Key(path)
    if (this.index.workspaces[key] === undefined) {
      this.index.workspaces[key] = { path, snapshots: [] }
    }
    return { key, record: this.index.workspaces[key] }
  }

  /**
   * v2 workspace-id bucket. Metadata (title, environment, roots) is refreshed
   * on every capture so a renamed workspace or a changed environment is shown
   * correctly without rewriting the snapshots themselves.
   */
  ensureWorkspaceBucket(meta) {
    const workspaceId = String(meta?.workspaceId ?? '')
    if (workspaceId === '') throw new Error('workspaceId required for a workspace bucket')
    let bucket = this.index.workspaces[workspaceId]
    if (bucket === undefined || bucket === null || typeof bucket !== 'object'
      || typeof bucket.workspaceId !== 'string' || bucket.workspaceId === '') {
      bucket = { workspaceId, snapshots: [], workspacePath: '', environmentId: null, roots: [] }
      this.index.workspaces[workspaceId] = bucket
    }
    if (typeof meta.workspacePath === 'string' && meta.workspacePath !== '') bucket.workspacePath = meta.workspacePath
    if (typeof meta.title === 'string' && meta.title !== '') bucket.title = meta.title
    if (typeof meta.environmentId === 'string' && meta.environmentId !== '') bucket.environmentId = meta.environmentId
    if (Array.isArray(meta.roots) && meta.roots.length > 0) bucket.roots = normalizeBucketRoots(meta.roots)
    if (!Array.isArray(bucket.snapshots)) bucket.snapshots = []
    return bucket
  }

  addSnapshot(snapshot) {
    const workspaceId = typeof snapshot?.workspaceId === 'string' ? snapshot.workspaceId : ''
    let record
    let key
    if (workspaceId !== '') {
      record = this.ensureWorkspaceBucket({
        workspaceId,
        title: snapshot.workspaceTitle,
        environmentId: snapshot.environmentId,
        workspacePath: snapshot.workspacePath,
        roots: snapshot.roots,
      })
      key = workspaceId
    } else {
      const legacy = this.workspaceRecord(snapshot.workspacePath)
      record = legacy.record
      key = legacy.key
    }
    record.snapshots = record.snapshots.filter(item => item.id !== snapshot.id)
    record.snapshots.push(snapshot)
    record.snapshots.sort((a, b) => b.createdAt - a.createdAt)
    this.index.sessions[snapshot.sessionId] = {
      snapshotId: snapshot.id,
      createdAt: snapshot.createdAt,
      lastActivityAt: snapshot.lastActivityAt ?? snapshot.createdAt,
    }
    this.lastSnapshotKey = key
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
      const bucketId = typeof workspace?.workspaceId === 'string' ? workspace.workspaceId : null
      const bucketPath = typeof workspace?.workspacePath === 'string' && workspace.workspacePath !== ''
        ? workspace.workspacePath
        : typeof workspace?.path === 'string' ? workspace.path : ''
      for (const snapshot of workspace.snapshots ?? []) {
        rows.push({
          ...snapshot,
          workspaceKey: key,
          workspaceId: snapshot.workspaceId ?? bucketId,
          workspaceTitle: snapshot.workspaceTitle ?? workspace.title ?? '',
          workspacePath: snapshot.workspacePath ?? bucketPath,
          environmentId: snapshot.environmentId ?? workspace.environmentId ?? null,
          roots: Array.isArray(snapshot.roots) && snapshot.roots.length > 0
            ? normalizeBucketRoots(snapshot.roots)
            : normalizeBucketRoots(workspace.roots),
        })
      }
    }
    return rows.sort((a, b) => b.createdAt - a.createdAt)
  }

  /**
   * Snapshot rows for a workspace. Accepts a workspace id (preferred) with an
   * optional legacy path, or only a legacy path for old callers/fixtures.
   */
  snapshotsForWorkspace(workspaceIdOrPath, legacyPath = '') {
    const first = typeof workspaceIdOrPath === 'string' ? workspaceIdOrPath : ''
    let bucket = first !== '' ? this.index.workspaces[first] : undefined
    if (bucket === undefined || bucket === null || typeof bucket !== 'object') {
      const path = legacyPath !== '' ? legacyPath : first
      bucket = this.index.workspaces[sha256Key(path)]
    }
    return Array.isArray(bucket?.snapshots) ? bucket.snapshots : []
  }

  latestSnapshotForWorkspace(workspaceIdOrPath, legacyPath = '') {
    const rows = this.snapshotsForWorkspace(workspaceIdOrPath, legacyPath)
      .filter(item => item.undoneAt === undefined || item.undoneAt === null)
    return rows.length === 0 ? null : rows[0]
  }

  getSnapshot(id) {
    for (const [key, workspace] of Object.entries(this.index.workspaces)) {
      const target = (workspace.snapshots ?? []).find(item => item.id === id)
      if (target === undefined) continue
      const bucketId = typeof workspace.workspaceId === 'string' ? workspace.workspaceId : null
      const bucketPath = typeof workspace.workspacePath === 'string' && workspace.workspacePath !== ''
        ? workspace.workspacePath
        : typeof workspace.path === 'string' ? workspace.path : ''
      return {
        ...target,
        workspaceKey: key,
        workspaceId: target.workspaceId ?? bucketId,
        workspaceTitle: target.workspaceTitle ?? workspace.title ?? '',
        workspacePath: target.workspacePath ?? bucketPath,
        environmentId: target.environmentId ?? workspace.environmentId ?? null,
        roots: Array.isArray(target.roots) && target.roots.length > 0
          ? normalizeBucketRoots(target.roots)
          : normalizeBucketRoots(workspace.roots),
      }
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

  /** Build the bounded metadata document stored beside a trash payload. */
  buildTrashMeta(id, kind, source, meta, size, extra = {}) {
    const text = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : '')
    return {
      id, kind, origin: source, at: nowIso(), size,
      name: meta?.name ?? source.split(/[\\/]/).pop(),
      sessionId: text(meta?.sessionId) || null,
      ...(text(meta?.workspaceId) === '' ? {} : { workspaceId: text(meta.workspaceId) }),
      ...(text(meta?.title) === '' ? {} : { title: text(meta.title) }),
      // Ownership fields (v2): which conversation an item belongs to. A trash
      // item of a subagent conversation keeps its parent title, so the UI can
      // show the "follows its main conversation" relation even after the
      // parent session log itself was purged.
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
      ...extra,
    }
  }

  async trashAdd(source, kind, meta) {
    const id = newId('t')
    const entryDir = join(this.trashRoot, id)
    await ensureDir(entryDir)
    const info = await statSafe(source)
    const payload = join(entryDir, 'payload')
    const size = info === null ? 0 : info.isDirectory() ? 0 : info.size
    await moveInto(source, payload)
    const record = this.buildTrashMeta(id, kind, source, meta, size)
    await writeJsonAtomic(join(entryDir, 'meta.json'), record)
    return record
  }

  /**
   * Retain a *copy* of a session record in the plugin trash while the original
   * stays in place for DSH's official deletion lifecycle (which releases live
   * holders and takes write locks). The copy is what makes the deletion
   * recoverable if the official lifecycle fails or the records are removed.
   */
  async trashCopyAdd(source, kind, meta) {
    const id = newId('t')
    const entryDir = join(this.trashRoot, id)
    await ensureDir(entryDir)
    const info = await statSafe(source)
    if (info === null) throw new Error('要保留的记录不存在')
    const payload = join(entryDir, 'payload')
    const size = info.isDirectory() ? 0 : info.size
    await cp(source, payload, { recursive: true, force: true, errorOnExist: false, dereference: false })
    const record = this.buildTrashMeta(id, kind, source, meta, size, { retainedCopy: true })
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
    ledgerMaxBytes: settings.ledgerMaxBytes,
    ledgerGraceSeconds: settings.ledgerGraceSeconds,
    lineRollback: settings.lineRollback,
    oldSnapshotPolicy: settings.oldSnapshotPolicy,
    restoreWarnFiles: settings.restoreWarnFiles,
  }
}

export { errorMessage, mkdir }
