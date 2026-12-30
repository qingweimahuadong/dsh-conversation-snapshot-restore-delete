import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Never touch the real DSH home: every test below runs inside withTempHome().

const { Store } = await import('../lib/store.js')
const { Jobs } = await import('../lib/jobs.js')
const {
  captureSnapshot, restoreSnapshot, previewRestore, manifestRoots, snapshotIncomplete,
} = await import('../lib/snapshot.js')
const { buildDeletionPlan } = await import('../lib/scan.js')
const { purgeSession, undoSession } = await import('../lib/purge.js')
const { deletionSetOf, descendantsOf } = await import('../lib/sessions.js')
const {
  workspaceDirectorySafety, sessionRoots, listWorkspaces, normalizeWorkspace,
} = await import('../lib/workspace.js')
const { captureLedger } = await import('../lib/ledger.js')
const { WorkspaceWatchers } = await import('../lib/watch.js')
const {
  createBackup, inspectBackupRestore, startRestore, backupCompatibility, runtimeInfo,
  compareVersions, listBackups,
} = await import('../lib/backup.js')
const {
  workspaceKey, sha256, normalizePath, samePath, isInsideOrSame,
} = await import('../lib/util.js')

const fakeCtx = { get: () => undefined, emit: () => {} }

async function withTempHome(fn) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-cs-v3-iso-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    return await fn(home)
  } finally {
    process.env.DSH_HOME = previous
  }
}

async function makeDir(prefix) {
  return mkdtemp(join(tmpdir(), prefix))
}

async function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files ?? {})) {
    const abs = join(root, rel)
    await mkdir(join(abs, '..'), { recursive: true })
    await writeFile(abs, content)
  }
}

function writeEvent(absPath, time) {
  return {
    type: 'tool/call',
    time,
    data: { name: 'write', arguments: JSON.stringify({ file_path: absPath }) },
  }
}

async function seedSession(home, row, title = '') {
  const dir = join(home, 'sessions', 'proj', row.id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'session.v4.jsonl.zstd'), 'placeholder')
  if (title !== '') {
    await mkdir(join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true })
    await writeFile(join(home, 'storages', 'session_projcache', 'sessions', `${row.id}.json`),
      JSON.stringify({ version: 7, record: { rows: { title: { val: title } } } }))
  }
}

/**
 * Build a small DSH 0.4 host fixture with a real v3-shaped workspace registry:
 * workspace.defaultEnvironmentId -> environments.require(id).resources,
 * membership = workspace.sessionIds, and an official deleteSession lifecycle
 * that dispatches workspace/session-stop before taking locks/removing logs.
 */
function makeV3Host(options = {}) {
  const { home, workspaceSpecs = [], sessionRows = [], events = {}, runningAgents = [] } = options
  const handlers = new Map()
  const calls = { delete: [], stop: [], detach: [], unarchive: [], unpin: [], workspaceDelete: [] }
  let sessions = sessionRows.map(row => ({ ...row }))
  let agents = runningAgents.map(row => (row?.session?.header !== undefined
    ? { ...row }
    : { id: row.id, status: 'running', session: { header: row } }))
  const liveIds = new Set(options.liveSessionIds ?? [])
  const archived = new Set(options.archived ?? [])
  const pinned = new Set(options.pinned ?? [])
  const envs = new Map()
  const entities = []

  const entityFor = (spec) => {
    const environmentId = spec.environmentId ?? `env-${spec.id}`
    envs.set(environmentId, {
      id: environmentId,
      resources: (spec.roots ?? spec.resources ?? []).map(path => ({ kind: 'dir', path: normalizePath(path) })),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
    let sessionIds = [...(spec.sessionIds ?? [])]
    const entity = {
      id: spec.id,
      title: spec.title ?? spec.id,
      defaultEnvironmentId: environmentId,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      get sessionIds() { return [...sessionIds] },
      getSessionHeaders() {
        return sessions.filter(row => sessionIds.includes(row.id))
      },
      async attachSession(id) {
        const owner = entities.find(other => other !== entity && other.sessionIds.includes(id))
        if (owner !== undefined) throw new Error(`workspace ${owner.id} already accounts ${id}`)
        if (!sessions.some(row => row.id === id) && !liveIds.has(id)) throw new Error(`unknown session ${id}`)
        if (!sessionIds.includes(id)) sessionIds = [id, ...sessionIds]
      },
      async detachSession(id) {
        calls.detach.push(id)
        sessionIds = sessionIds.filter(item => item !== id)
      },
      async setTitle(title) { entity.title = title },
      _removeMembers(ids) { sessionIds = sessionIds.filter(id => !ids.includes(id)) },
    }
    entities.push(entity)
    return entity
  }
  for (const spec of workspaceSpecs) entityFor(spec)

  const registry = {
    environments: {
      get(id) { return envs.get(id) },
      require(id) {
        const env = envs.get(id)
        if (env === undefined) throw new Error(`EnvironmentUnknownError: ${id}`)
        return env
      },
      mainDirectory(id) { return registry.environments.require(id).resources[0]?.path ?? '' },
      async setResources(id, resources) {
        const env = registry.environments.require(id)
        env.resources = resources.map(row => ({ kind: 'dir', path: normalizePath(row.path) }))
        env.updatedAt = new Date().toISOString()
        return env
      },
      async unavailable() { return [] },
    },
    list() { return [...entities] },
    get(id) { return entities.find(row => row.id === id) },
    resolveBySession(id) { return entities.find(row => row.sessionIds.includes(id)) },
    async resolveByPath(path) {
      return entities.find(row => samePath(registry.environments.mainDirectory(row.defaultEnvironmentId), path))
    },
    async findByMainDirectory(path) {
      return entities.filter(row => samePath(registry.environments.mainDirectory(row.defaultEnvironmentId), path))
    },
    get archivedSessionIds() { return [...archived] },
    get pinnedSessionIds() { return [...pinned] },
    async archiveSession(id) { archived.add(id) },
    async unarchiveSession(id) { calls.unarchive.push(id); archived.delete(id) },
    async pinSession(id) { pinned.add(id) },
    async unpinSession(id) { calls.unpin.push(id); pinned.delete(id) },
    async delete(id) {
      calls.workspaceDelete.push(id)
      const index = entities.findIndex(row => row.id === id)
      if (index >= 0) {
        const [removed] = entities.splice(index, 1)
        envs.delete(removed.defaultEnvironmentId)
      }
      return true
    },
    async deleteSession(rootId) {
      calls.delete.push(rootId)
      if (options.failDelete === true) {
        const error = new Error('still held by another process')
        error.code = 'WorkspaceSessionReleaseTimeoutError'
        throw error
      }
      if (!sessions.some(row => row.id === rootId)) {
        const error = new Error(`unknown session ${rootId}`)
        error.code = 'WorkspaceUnknownSessionError'
        throw error
      }
      const set = deletionSetOf(sessions, rootId)
      const listeners = handlers.get('workspace/session-stop') ?? []
      await Promise.all(listeners.map(listener => listener({ sessionIds: [...set] })))
      if (options.lock !== undefined && options.lock.held === true) {
        const error = new Error('write lock still held after session-stop')
        error.code = 'WorkspaceSessionReleaseTimeoutError'
        throw error
      }
      for (const id of set) {
        await rm(join(home, 'sessions', 'proj', id), { recursive: true, force: true })
        await rm(join(home, 'storages', 'session_projcache', 'sessions', `${id}.json`), { force: true })
        liveIds.delete(id)
      }
      sessions = sessions.filter(row => !set.includes(row.id))
      agents = agents.filter(agent => !set.includes(agent.id))
      for (const entity of entities) entity._removeMembers(set)
      for (const id of set) { archived.delete(id); pinned.delete(id) }
      return set
    },
  }

  const ctx = {
    get(name) {
      if (name === 'workspaceRegistry') return registry
      if (name === 'sessionPersistence') {
        return {
          list: async () => sessions.map(row => ({
            header: { ...row },
            sizeBytes: 128,
            location: { path: join(home, 'sessions', 'proj', row.id, 'session.v4.jsonl.zstd') },
          })),
          open: async (id) => ({
            read: async () => ({ events: events[id] ?? [] }),
            close: async () => {},
          }),
        }
      }
      if (name === 'sessionQuery') return undefined
      if (name === 'sessions') {
        return {
          get(id) {
            if (!liveIds.has(id)) return undefined
            const row = sessions.find(item => item.id === id)
            return row === undefined ? undefined : { header: row }
          },
          list: () => sessions.filter(row => liveIds.has(row.id)).map(row => ({ header: row })),
        }
      }
      if (name === 'agents') {
        return {
          list: () => agents,
          get: id => agents.find(agent => agent.id === id),
        }
      }
      if (name === 'schedule') return options.schedule
      return undefined
    },
    on(event, handler) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => {
        const current = handlers.get(event) ?? []
        handlers.set(event, current.filter(item => item !== handler))
      }
    },
    emit() {},
  }

  return {
    ctx,
    registry,
    calls,
    entities,
    envs,
    home,
    handlers,
    addAgent(agent) { agents.push(agent) },
    setAgents(next) { agents = next },
    getAgents() { return agents },
    setLive(id, live) { if (live) liveIds.add(id); else liveIds.delete(id) },
    getSessions() { return sessions },
  }
}

async function seedRows(home, rows, titles = {}) {
  for (const row of rows) await seedSession(home, row, titles[row.id] ?? '')
}

async function captureFor(host, store, jobs, row, reason = 'test') {
  return captureSnapshot(host.ctx, store, jobs, { header: row }, { reason })
}

// ── multi-root capture / rollback ───────────────────────────────────────────

test('v3 multi-root snapshot captures cwd + environment roots and rolls them back', async () => {
  await withTempHome(async (home) => {
    const main = await makeDir('dsh-cs-v3-main-')
    const extra = await makeDir('dsh-cs-v3-extra-')
    await writeFiles(main, { 'a.txt': 'orig-a', 'sub/b.txt': 'orig-b' })
    await writeFiles(extra, { 'only-extra.txt': 'extra-orig', 'nested/keep.txt': 'keep' })
    const now = Date.now()
    const row = { id: 'session-main', cwd: main, createdAt: now - 5000, origin: null, parentSession: null }
    await seedRows(home, [row], { 'session-main': '多根对话' })
    const host = makeV3Host({
      home,
      workspaceSpecs: [{ id: 'w1', title: '项目一', environmentId: 'env-1', roots: [main, extra], sessionIds: [row.id] }],
      sessionRows: [row],
    })
    const store = new Store(host.ctx)
    await store.open()
    const jobs = new Jobs()
    const record = await captureFor(host, store, jobs, row)
    assert.ok(record !== null)
    assert.equal(record.workspaceId, 'w1')
    assert.equal(record.environmentId, 'env-1')
    assert.equal(record.roots.length, 2)
    assert.equal(record.status, 'ready')

    const manifest = await store.readManifest(record.id)
    assert.equal(manifest.formatVersion, 2)
    assert.equal(manifest.workspaceId, 'w1')
    assert.equal(manifest.environmentId, 'env-1')
    assert.equal(manifest.roots.length, 2)
    const extraRoot = manifest.roots.find(root => samePath(root.path, extra))
    assert.ok(extraRoot !== undefined)
    assert.ok(extraRoot.files['only-extra.txt'] !== undefined)
    assert.ok(extraRoot.files['nested/keep.txt'] !== undefined)
    assert.equal(manifestRoots(manifest).length, 2)
    assert.equal(snapshotIncomplete(record, manifest), '')

    // Changes on both roots, attributed through the ledger of each root.
    await writeFile(join(main, 'a.txt'), 'changed-a')
    await rm(join(extra, 'only-extra.txt'))
    await writeFile(join(extra, 'created-extra.txt'), 'new')
    await writeFile(join(main, 'a.txt'), 'changed-a')
    await (await store.changes.ledger(extra)).append([
      { t: Date.now(), p: 'created-extra.txt', s: 'session-main', o: 'c', h: sha256(Buffer.from('new')), z: 3 },
    ])
    await (await store.changes.ledger(main)).append([
      { t: Date.now(), p: 'a.txt', s: 'session-main', o: 'm', h: sha256(Buffer.from('changed-a')), z: 9 },
    ])
    const preview = await previewRestore(host.ctx, store, record.id, {})
    assert.equal(preview.counts.delete, 1)
    assert.equal(preview.counts.restore, 2)
    assert.equal(preview.roots.length, 2)
    assert.ok(preview.groups.some(group => samePath(group.root, extra)))

    const report = await restoreSnapshot(host.ctx, store, jobs, record.id, {})
    assert.equal(report.verified, true)
    assert.equal(await readFile(join(main, 'a.txt'), 'utf8'), 'orig-a')
    assert.equal(await readFile(join(extra, 'only-extra.txt'), 'utf8'), 'extra-orig')
    assert.equal(existsSync(join(extra, 'created-extra.txt')), false)
    assert.equal(report.deleted.length, 1)
    assert.ok(samePath(report.deleted[0].root, extra))
    const trash = await store.trashList()
    const moved = trash.find(item => item.kind === 'restore-created')
    assert.ok(moved !== undefined)
    assert.equal(moved.origin, normalizePath(join(extra, 'created-extra.txt')))
    await rm(main, { recursive: true, force: true })
    await rm(extra, { recursive: true, force: true })
  })
})

test('v3 environment roots added after the snapshot are unbaselined; removed roots still restore', async () => {
  await withTempHome(async (home) => {
    const main = await makeDir('dsh-cs-v3-env-main-')
    const oldExtra = await makeDir('dsh-cs-v3-env-old-')
    const newExtra = await makeDir('dsh-cs-v3-env-new-')
    await writeFiles(main, { 'a.txt': 'a-orig' })
    await writeFiles(oldExtra, { 'old.txt': 'old-orig' })
    const now = Date.now()
    const row = { id: 'session-env', cwd: main, createdAt: now - 5000, origin: null, parentSession: null }
    await seedRows(home, [row])
    const host = makeV3Host({
      home,
      workspaceSpecs: [{ id: 'w-env', title: '环境变化', environmentId: 'env-env', roots: [main, oldExtra], sessionIds: [row.id] }],
      sessionRows: [row],
    })
    const store = new Store(host.ctx)
    await store.open()
    const jobs = new Jobs()
    const record = await captureFor(host, store, jobs, row)
    assert.ok(record !== null)

    // Environment replaces oldExtra with newExtra.
    await host.registry.environments.setResources('env-env', [
      { kind: 'dir', path: main }, { kind: 'dir', path: newExtra },
    ])
    // oldExtra is still on disk: its captured file must still be restorable.
    await rm(join(oldExtra, 'old.txt'))
    // newExtra has a pre-existing unowned file, a pre-existing modified file
    // and a file this conversation created.
    await writeFiles(newExtra, { 'pre.txt': 'pre', 'modified-old.txt': 'v2', 'created-new.txt': 'new' })
    await (await store.changes.ledger(newExtra)).append([
      { t: Date.now(), p: 'modified-old.txt', s: 'session-env', o: 'm', h: sha256(Buffer.from('v2')), z: 2 },
      { t: Date.now(), p: 'created-new.txt', s: 'session-env', o: 'c', h: sha256(Buffer.from('new')), z: 3 },
    ])
    const preview = await previewRestore(host.ctx, store, record.id, {})
    assert.equal(preview.unbaselinedRoots.length, 1)
    assert.ok(samePath(preview.unbaselinedRoots[0], newExtra))
    assert.equal(preview.counts.unbaselinedRoots, 1)
    // created-new.txt is the only delete; modified-old is conservatively kept.
    assert.equal(preview.counts.delete, 1)
    assert.ok(preview.counts.unbaselinedKept >= 1)

    const report = await restoreSnapshot(host.ctx, store, jobs, record.id, {})
    assert.equal(await readFile(join(oldExtra, 'old.txt'), 'utf8'), 'old-orig')
    assert.equal(existsSync(join(newExtra, 'created-new.txt')), false)
    assert.equal(await readFile(join(newExtra, 'pre.txt'), 'utf8'), 'pre')
    assert.equal(await readFile(join(newExtra, 'modified-old.txt'), 'utf8'), 'v2')
    assert.equal(report.unbaselinedRoots.length, 1)
    assert.ok(report.unbaselinedKept.some(item => item.rel === 'modified-old.txt'))
    assert.equal(report.deleted.length, 1)
    await rm(main, { recursive: true, force: true })
    await rm(oldExtra, { recursive: true, force: true })
    await rm(newExtra, { recursive: true, force: true })
  })
})

// ── shared directories between workspaces ───────────────────────────────────

test('v3 same-directory workspaces keep separate workspaceId snapshot buckets and retention', async () => {
  await withTempHome(async (home) => {
    const shared = await makeDir('dsh-cs-v3-shared-')
    await writeFiles(shared, { 'common.txt': 'common' })
    const now = Date.now()
    const rows = [
      { id: 'session-a', cwd: shared, createdAt: now - 4000, origin: null, parentSession: null },
      { id: 'session-b', cwd: shared, createdAt: now - 3000, origin: null, parentSession: null },
    ]
    await seedRows(home, rows)
    const host = makeV3Host({
      home,
      workspaceSpecs: [
        { id: 'w-a', title: '工作区 A', environmentId: 'env-a', roots: [shared], sessionIds: ['session-a'] },
        { id: 'w-b', title: '工作区 B', environmentId: 'env-b', roots: [shared], sessionIds: ['session-b'] },
      ],
      sessionRows: rows,
    })
    const store = new Store(host.ctx)
    await store.open()
    const jobs = new Jobs()
    const recordA = await captureFor(host, store, jobs, rows[0])
    const recordB = await captureFor(host, store, jobs, rows[1])
    assert.equal(recordA.workspaceId, 'w-a')
    assert.equal(recordB.workspaceId, 'w-b')
    assert.equal(store.snapshotsForWorkspace('w-a').length, 1)
    assert.equal(store.snapshotsForWorkspace('w-b').length, 1)
    assert.equal(store.allSnapshots().filter(row => row.workspaceId === 'w-a').length, 1)
    assert.equal(store.allSnapshots().filter(row => row.workspaceId === 'w-b').length, 1)
    // The same directory must not leave a shared legacy path bucket behind.
    assert.equal(store.index.workspaces[workspaceKey(shared)], undefined)
    await rm(shared, { recursive: true, force: true })
  })
})

test('v3 legacy path bucket migrates by session membership, ambiguous buckets stay', async () => {
  await withTempHome(async (home) => {
    const shared = await makeDir('dsh-cs-v3-legacy-')
    const now = Date.now()
    const rows = [
      { id: 'session-a', cwd: shared, createdAt: now - 4000, origin: null, parentSession: null },
      { id: 'session-b', cwd: shared, createdAt: now - 3000, origin: null, parentSession: null },
      { id: 'session-unknown', cwd: shared, createdAt: now - 2000, origin: null, parentSession: null },
    ]
    await seedRows(home, rows)
    const dataRoot = join(home, 'conversation-snapshot')
    await mkdir(dataRoot, { recursive: true })
    const legacyKey = workspaceKey(shared)
    await writeFile(join(dataRoot, 'index.json'), JSON.stringify({
      version: 2,
      settings: {},
      workspaces: {
        [legacyKey]: {
          path: shared,
          snapshots: [
            { id: 'snap-a', sessionId: 'session-a', workspacePath: shared, createdAt: now - 3000 },
            { id: 'snap-b', sessionId: 'session-b', workspacePath: shared, createdAt: now - 2000 },
            { id: 'snap-unknown', sessionId: 'session-unknown', workspacePath: shared, createdAt: now - 1000 },
          ],
        },
      },
      sessions: {},
      backups: [],
    }))
    const host = makeV3Host({
      home,
      workspaceSpecs: [
        { id: 'w-a', title: 'A', environmentId: 'env-a', roots: [shared], sessionIds: ['session-a'] },
        { id: 'w-b', title: 'B', environmentId: 'env-b', roots: [shared], sessionIds: ['session-b'] },
      ],
      sessionRows: rows,
    })
    const store = new Store(host.ctx)
    await store.open()
    assert.equal(store.index.version, 3)
    assert.deepEqual(store.snapshotsForWorkspace('w-a').map(row => row.id), ['snap-a'])
    assert.deepEqual(store.snapshotsForWorkspace('w-b').map(row => row.id), ['snap-b'])
    assert.equal(store.snapshotsForWorkspace('w-a')[0].workspaceId, 'w-a')
    assert.equal(store.getSnapshot('snap-a').workspaceId, 'w-a')
    // The snapshot of an unaccounted session cannot be attributed: it stays in
    // the legacy bucket instead of guessing between A and B.
    assert.deepEqual(store.index.workspaces[legacyKey].snapshots.map(row => row.id), ['snap-unknown'])
    assert.equal(store.getSnapshot('snap-unknown').workspaceId, null)
    await rm(shared, { recursive: true, force: true })
  })
})

// ── session cwd different from workspace main dir / watcher attribution ─────

test('v3 session cwd outside workspace main dir captures both and attributes changes by writable roots', async () => {
  await withTempHome(async (home) => {
    const mainDir = await makeDir('dsh-cs-v3-maindir-')
    const worktree = await makeDir('dsh-cs-v3-worktree-')
    const extra = await makeDir('dsh-cs-v3-extra-root-')
    await writeFiles(mainDir, { 'main.txt': 'main' })
    await writeFiles(worktree, { 'work.txt': 'work' })
    await writeFiles(extra, { 'extra.txt': 'extra' })
    const now = Date.now()
    const row = { id: 'session-worktree', cwd: worktree, createdAt: now - 4000, origin: null, parentSession: null }
    await seedRows(home, [row])
    const host = makeV3Host({
      home,
      workspaceSpecs: [{ id: 'w-wt', title: 'Worktree', environmentId: 'env-wt', roots: [mainDir, extra], sessionIds: [row.id] }],
      sessionRows: [row],
    })
    // Even without an environment/change event, a member follows the default
    // environment of its workspace and its header cwd may be elsewhere.
    const roots = await sessionRoots(host.ctx, { header: row })
    assert.deepEqual(roots.roots.map(item => item.path).sort(), [mainDir, extra, worktree].sort())

    const store = new Store(host.ctx)
    await store.open()
    const jobs = new Jobs()
    const record = await captureFor(host, store, jobs, row)
    assert.ok(record !== null)
    assert.deepEqual(record.roots.map(item => item.path).sort(), [mainDir, extra, worktree].sort())

    // A write tool pointing at the environment root is scanned as created.
    const createdInMain = join(mainDir, 'created-from-worktree.txt')
    await writeFile(createdInMain, 'created')
    const events = { [row.id]: [writeEvent(createdInMain, now)] }
    const host2 = makeV3Host({
      home,
      workspaceSpecs: [{ id: 'w-wt', title: 'Worktree', environmentId: 'env-wt', roots: [mainDir, extra], sessionIds: [row.id] }],
      sessionRows: [row],
      events,
    })
    const plan = await buildDeletionPlan(host2.ctx, store, row.id)
    assert.ok(plan.roots.some(item => samePath(item.path, mainDir)))
    assert.ok(plan.roots.some(item => samePath(item.path, worktree)))
    assert.ok(plan.files.created.some(item => samePath(item.path, createdInMain)))

    // Watcher attribution: a running agent whose cwd is the worktree still owns
    // changes under the followed environment root.
    const agents = [{ id: row.id, status: 'running', session: { header: row } }]
    const wctx = makeV3Host({
      home,
      workspaceSpecs: [{ id: 'w-wt', title: 'Worktree', environmentId: 'env-wt', roots: [mainDir, extra], sessionIds: [row.id] }],
      sessionRows: [row],
      runningAgents: agents,
    }).ctx
    const watcher = new WorkspaceWatchers({ ctx: wctx, store })
    const key = workspaceKey(mainDir)
    watcher.watchers.set(key, { root: mainDir, watcher: { close() {} }, paused: false })
    try {
      const fromMain = join(mainDir, 'watched-main.txt')
      await writeFile(fromMain, 'watched')
      await watcher.record(mainDir, key, [fromMain])
      const ledger = await store.changes.ledger(mainDir)
      const entry = ledger.info('watched-main.txt')
      assert.ok(entry !== undefined)
      assert.equal(entry.s, row.id)
    } finally {
      await watcher.stop()
    }
    await rm(mainDir, { recursive: true, force: true })
    await rm(worktree, { recursive: true, force: true })
    await rm(extra, { recursive: true, force: true })
  })
})

test('v3 snapshot acquisition waits for workspace attach before capturing environment roots', async () => {
  await withTempHome(async (home) => {
    const main = await makeDir('dsh-cs-v3-wait-main-')
    const extra = await makeDir('dsh-cs-v3-wait-extra-')
    await writeFiles(main, { 'main.txt': 'main' })
    await writeFiles(extra, { 'extra.txt': 'extra' })
    const now = Date.now()
    const row = { id: 'session-wait', cwd: main, createdAt: now - 1000, origin: null, parentSession: null }
    await seedRows(home, [row])
    const host = makeV3Host({
      home,
      workspaceSpecs: [{ id: 'w-wait', title: '等待挂载', environmentId: 'env-wait', roots: [main, extra], sessionIds: [] }],
      sessionRows: [row],
    })
    const store = new Store(host.ctx)
    await store.open()
    const jobs = new Jobs()
    // This is the real session/created order: membership is attached later.
    const pending = captureSnapshot(host.ctx, store, jobs, { header: row }, {
      reason: 'session-created',
      waitForWorkspace: true,
      waitForWorkspaceMs: 2000,
      waitForWorkspacePollMs: 20,
    })
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(store.allSnapshots().length, 0)
    await host.entities[0].attachSession(row.id)
    const record = await pending
    assert.ok(record !== null)
    assert.equal(record.workspaceId, 'w-wait')
    assert.equal(record.environmentId, 'env-wait')
    assert.deepEqual(record.roots.map(item => item.path).sort(), [main, extra].sort())
    assert.equal(store.snapshotsForWorkspace('w-wait').some(item => item.id === record.id), true)
    const manifest = await store.readManifest(record.id)
    assert.deepEqual(manifestRoots(manifest).map(item => item.path).sort(), [main, extra].sort())
    await rm(main, { recursive: true, force: true })
    await rm(extra, { recursive: true, force: true })
  })
})

// ── official deletion lifecycle, trash retention, undo ──────────────────────

test('v3 deletion retains records then uses official deleteSession; session-stop releases handles', async () => {
  await withTempHome(async (home) => {
    const root = await makeDir('dsh-cs-v3-delete-')
    await writeFiles(root, { 'main-created.txt': 'main', 'keep.txt': 'keep' })
    const now = Date.now()
    const rows = [
      { id: 'session-main', cwd: root, createdAt: now - 4000, origin: null, parentSession: null },
      { id: 'session-child', cwd: root, createdAt: now - 3000, origin: 'subagent', parentSession: 'session-main' },
      { id: 'session-side', cwd: root, createdAt: now - 2000, origin: 'side', parentSession: 'session-main' },
    ]
    await seedRows(home, rows, { 'session-main': '主对话', 'session-child': '子对话', 'session-side': '旁支' })
    const events = {
      'session-main': [writeEvent(join(root, 'main-created.txt'), now)],
      'session-child': [],
      'session-side': [],
    }
    const lock = { held: true }
    const stopCalls = []
    const host = makeV3Host({
      home,
      workspaceSpecs: [{ id: 'w-del', title: '删除测试', environmentId: 'env-del', roots: [root], sessionIds: rows.map(row => row.id) }],
      sessionRows: rows,
      events,
      liveSessionIds: ['session-main'],
      archived: ['session-main'],
      pinned: ['session-main'],
      lock,
      runningAgents: [],
    })
    host.ctx.on('workspace/session-stop', async ({ sessionIds }) => {
      stopCalls.push([...sessionIds])
      assert.equal(lock.held, true)
      lock.held = false
    })
    const store = new Store(host.ctx)
    await store.open()
    const jobs = new Jobs()
    const plan = await buildDeletionPlan(host.ctx, store, 'session-main')
    assert.deepEqual([...deletionSetOf(rows, 'session-main')].sort(), ['session-child', 'session-main', 'session-side'])
    const result = await purgeSession(host.ctx, store, jobs, plan, {
      files: plan.files.created.map(item => item.path),
      attachments: true,
      schedules: true,
    })
    assert.equal(result.official, true)
    assert.deepEqual(host.calls.delete, ['session-main'])
    assert.deepEqual(stopCalls, [['session-main', 'session-child', 'session-side']])
    assert.equal(lock.held, false)
    // The plugin never detached/archived on its own before the official stop.
    assert.deepEqual(host.calls.detach, [])
    assert.deepEqual(host.calls.unarchive, [])
    assert.deepEqual(host.calls.unpin, [])
    assert.equal(existsSync(join(home, 'sessions', 'proj', 'session-main')), false)
    assert.equal(existsSync(join(home, 'sessions', 'proj', 'session-child')), false)
    assert.equal(existsSync(join(home, 'sessions', 'proj', 'session-side')), false)
    assert.equal(existsSync(join(root, 'main-created.txt')), false)
    assert.equal(existsSync(join(root, 'keep.txt')), true)
    // Records were copied to trash before deletion and can be restored.
    const trash = await store.trashList()
    const mainLog = trash.find(item => item.kind === 'session-log' && item.sessionId === 'session-main')
    assert.ok(mainLog !== undefined)
    assert.equal(mainLog.retainedCopy, true)
    assert.equal(mainLog.workspaceId, 'w-del')
    assert.deepEqual(mainLog.cascadeChildren, [{ id: 'session-child', title: '子对话' }])
    const childLog = trash.find(item => item.kind === 'session-log' && item.sessionId === 'session-child')
    assert.ok(childLog !== undefined)
    assert.equal(childLog.isSubagent, true)
    assert.equal(childLog.parentTitle, '主对话')
    const sideLog = trash.find(item => item.kind === 'session-log' && item.sessionId === 'session-side')
    assert.ok(sideLog !== undefined)
    // membership / archive / pin cleaned by the official lifecycle
    assert.equal(host.entities[0].sessionIds.length, 0)
    assert.equal(host.registry.archivedSessionIds.length, 0)
    assert.equal(host.registry.pinnedSessionIds.length, 0)
    // restoring the retained records puts the logs back where they were
    await store.trashRestore(mainLog.id)
    assert.equal(existsSync(join(home, 'sessions', 'proj', 'session-main', 'session.v4.jsonl.zstd')), true)
    await rm(root, { recursive: true, force: true })
  })
})

test('v3 official deletion failure keeps originals and files, drops retained copies', async () => {
  await withTempHome(async (home) => {
    const root = await makeDir('dsh-cs-v3-fail-')
    await writeFiles(root, { 'created.txt': 'created' })
    const now = Date.now()
    const rows = [
      { id: 'session-main', cwd: root, createdAt: now - 3000, origin: null, parentSession: null },
      { id: 'session-child', cwd: root, createdAt: now - 2000, origin: 'subagent', parentSession: 'session-main' },
    ]
    await seedRows(home, rows, { 'session-main': '主对话', 'session-child': '子对话' })
    const host = makeV3Host({
      home,
      workspaceSpecs: [{ id: 'w-fail', title: '失败', environmentId: 'env-fail', roots: [root], sessionIds: rows.map(row => row.id) }],
      sessionRows: rows,
      events: { 'session-main': [writeEvent(join(root, 'created.txt'), now)], 'session-child': [] },
      failDelete: true,
    })
    const store = new Store(host.ctx)
    await store.open()
    const jobs = new Jobs()
    const plan = await buildDeletionPlan(host.ctx, store, 'session-main')
    await assert.rejects(
      () => purgeSession(host.ctx, store, jobs, plan, { files: plan.files.created.map(item => item.path) }),
      /still held|占用|lock/i,
    )
    assert.deepEqual(host.calls.delete, ['session-main'])
    assert.equal(existsSync(join(home, 'sessions', 'proj', 'session-main')), true)
    assert.equal(existsSync(join(home, 'sessions', 'proj', 'session-child')), true)
    assert.equal(existsSync(join(root, 'created.txt')), true)
    assert.equal(host.entities[0].sessionIds.length, 2)
    // Nothing may be left duplicated in trash when the originals still exist.
    const trash = await store.trashList()
    assert.equal(trash.filter(item => item.kind === 'session-log' || item.kind === 'projcache').length, 0)
    await rm(root, { recursive: true, force: true })
  })
})

test('v3 deletion without a registry refuses a live session (never bypasses locks)', async () => {
  await withTempHome(async (home) => {
    const root = await makeDir('dsh-cs-v3-nolock-')
    await writeFiles(root, { 'created.txt': 'x' })
    const now = Date.now()
    const rows = [{ id: 'session-live', cwd: root, createdAt: now - 2000, origin: null, parentSession: null }]
    await seedRows(home, rows)
    const host = makeV3Host({ home, workspaceSpecs: [], sessionRows: rows, liveSessionIds: ['session-live'] })
    // Remove the registry so the fallback path is exercised.
    const bare = { ...host.ctx, get(name) { return name === 'workspaceRegistry' ? undefined : host.ctx.get(name) } }
    const store = new Store(bare)
    await store.open()
    const jobs = new Jobs()
    const plan = await buildDeletionPlan(bare, store, 'session-live')
    await assert.rejects(
      () => purgeSession(bare, store, jobs, plan, { files: plan.files.created.map(item => item.path) }),
      /官方会话删除接口|打开/,
    )
    assert.equal(existsSync(join(home, 'sessions', 'proj', 'session-live')), true)
    await rm(root, { recursive: true, force: true })
  })
})

test('v3 schedule discovery reads DSH 0.4 items across active and paused states', async () => {
  await withTempHome(async (home) => {
    const root = await makeDir('dsh-cs-v3-schedule-')
    const now = Date.now()
    const rows = [{ id: 'session-main', cwd: root, createdAt: now - 2000, origin: null, parentSession: null }]
    await seedRows(home, rows)
    const tasks = [
      { id: 'task-active', title: 'active', status: 'active', target: { kind: 'session', sessionId: 'session-main' } },
      { id: 'task-paused', title: 'paused', status: 'paused', target: { kind: 'session', sessionId: 'session-main' } },
      { id: 'task-new', title: 'new', status: 'active', target: { kind: 'new', create: { workspaceId: 'w-sched' } } },
      { id: 'task-once', title: 'once', status: 'paused', target: { kind: 'new_once', sessionId: 'reserved-session', create: { workspaceId: 'w-sched' } } },
      { id: 'task-other', title: 'other', status: 'active', target: { kind: 'session', sessionId: 'someone-else' } },
    ]
    const calls = { list: [], edit: [] }
    const schedule = {
      async list(request = {}) {
        calls.list.push({ ...request })
        const limit = request.limit ?? 100
        const offset = request.offset ?? 0
        const filtered = tasks.filter(task => request.active === undefined
          || (task.status === 'active') === request.active)
        const items = filtered.slice(offset, offset + limit)
        return { items, shown: items.length, total: filtered.length, limit, offset }
      },
      async edit(request) {
        calls.edit.push({ ...request })
        return { id: request.id, deleted: true }
      },
    }
    const host = makeV3Host({
      home,
      workspaceSpecs: [{ id: 'w-sched', title: '定时', environmentId: 'env-sched', roots: [root], sessionIds: ['session-main'] }],
      sessionRows: rows,
      schedule,
    })
    const store = new Store(host.ctx)
    await store.open()
    const plan = await buildDeletionPlan(host.ctx, store, 'session-main')
    assert.deepEqual(plan.records.schedules.map(row => row.id).sort(), ['task-active', 'task-paused'])
    assert.equal(calls.list.length, 1)
    assert.equal('active' in calls.list[0], false)
    assert.equal(calls.list[0].limit, 500)
    const ledger = await captureLedger(host.ctx)
    assert.deepEqual(ledger.schedules.map(row => row.id).sort(), tasks.map(task => task.id).sort())
    const workspaceTask = ledger.schedules.find(row => row.id === 'task-new')
    assert.equal(workspaceTask.targetWorkspaceId, 'w-sched')
    const reservedTask = ledger.schedules.find(row => row.id === 'task-once')
    assert.equal(reservedTask.targetSessionId, 'reserved-session')
    assert.equal(reservedTask.targetWorkspaceId, 'w-sched')
    await rm(root, { recursive: true, force: true })
  })
})

test('v3 session schedule cleanup waits for successful official deletion', async () => {
  await withTempHome(async (home) => {
    const root = await makeDir('dsh-cs-v3-sched-fail-')
    const now = Date.now()
    const rows = [{ id: 'session-main', cwd: root, createdAt: now - 2000, origin: null, parentSession: null }]
    await seedRows(home, rows)
    const tasks = [
      { id: 'task-a', title: 'a', status: 'active', target: { kind: 'session', sessionId: 'session-main' } },
      { id: 'task-p', title: 'p', status: 'paused', target: { kind: 'session', sessionId: 'session-main' } },
    ]
    const edits = []
    const host = makeV3Host({
      home,
      workspaceSpecs: [{ id: 'w-sched-fail', title: '失败', environmentId: 'env-sf', roots: [root], sessionIds: ['session-main'] }],
      sessionRows: rows,
      failDelete: true,
      schedule: {
        async list(request = {}) {
          const limit = request.limit ?? 100
          const offset = request.offset ?? 0
          const filtered = tasks.filter(task => request.active === undefined
            || (task.status === 'active') === request.active)
          const items = filtered.slice(offset, offset + limit)
          return { items, shown: items.length, total: filtered.length, limit, offset }
        },
        async edit(request) { edits.push({ ...request }); return { id: request.id, deleted: true } },
      },
    })
    const store = new Store(host.ctx)
    await store.open()
    const jobs = new Jobs()
    const plan = await buildDeletionPlan(host.ctx, store, 'session-main')
    assert.equal(plan.records.schedules.length, 2)
    await assert.rejects(
      () => purgeSession(host.ctx, store, jobs, plan, { files: [], attachments: false, schedules: true }),
      /still held|write-lock|locks/i,
    )
    assert.equal(edits.length, 0)
    assert.equal(tasks.length, 2)
    assert.equal(existsSync(join(home, 'sessions', 'proj', 'session-main', 'session.v4.jsonl.zstd')), true)
    await rm(root, { recursive: true, force: true })
  })
})

test('v3 purgeSession refuses standalone subagent deletion before records or schedules', async () => {
  await withTempHome(async (home) => {
    const root = await makeDir('dsh-cs-v3-child-block-')
    const now = Date.now()
    const rows = [
      { id: 'session-main', cwd: root, createdAt: now - 3000, origin: null, parentSession: null },
      { id: 'session-child', cwd: root, createdAt: now - 2000, origin: 'subagent', parentSession: 'session-main' },
    ]
    await seedRows(home, rows, { 'session-main': '主对话', 'session-child': '子对话' })
    const edits = []
    const host = makeV3Host({
      home,
      workspaceSpecs: [],
      sessionRows: rows,
      schedule: {
        async list() {
          return {
            items: [{ id: 'task-child', title: 'child', status: 'paused', target: { kind: 'session', sessionId: 'session-child' } }],
            shown: 1, total: 1, limit: 500, offset: 0,
          }
        },
        async edit(request) { edits.push({ ...request }); return { id: request.id, deleted: true } },
      },
    })
    const store = new Store(host.ctx)
    await store.open()
    const jobs = new Jobs()
    const plan = await buildDeletionPlan(host.ctx, store, 'session-child')
    await assert.rejects(
      () => purgeSession(host.ctx, store, jobs, plan, { files: [], attachments: false, schedules: true }),
      /不能单独删除子智能体对话/,
    )
    assert.equal(host.calls.delete.length, 0)
    assert.equal(edits.length, 0)
    assert.equal(existsSync(join(home, 'sessions', 'proj', 'session-child', 'session.v4.jsonl.zstd')), true)
    await rm(root, { recursive: true, force: true })
  })
})

test('v3 undo restores files and deletes the session tree through the official lifecycle', async () => {
  await withTempHome(async (home) => {
    const root = await makeDir('dsh-cs-v3-undo-')
    await writeFiles(root, { 'a.txt': 'orig', 'keep.txt': 'keep' })
    const now = Date.now()
    const rows = [
      { id: 'session-main', cwd: root, createdAt: now - 4000, origin: null, parentSession: null },
      { id: 'session-child', cwd: root, createdAt: now - 3000, origin: 'subagent', parentSession: 'session-main' },
    ]
    await seedRows(home, rows, { 'session-main': '主对话', 'session-child': '子对话' })
    const host = makeV3Host({
      home,
      workspaceSpecs: [{ id: 'w-undo', title: '回滚', environmentId: 'env-undo', roots: [root], sessionIds: rows.map(row => row.id) }],
      sessionRows: rows,
    })
    const store = new Store(host.ctx)
    await store.open()
    const jobs = new Jobs()
    const record = await captureFor(host, store, jobs, rows[0])
    assert.ok(record !== null)
    await writeFile(join(root, 'a.txt'), 'changed')
    await writeFile(join(root, 'created.txt'), 'new')
    await (await store.changes.ledger(root)).append([
      { t: Date.now(), p: 'created.txt', s: 'session-main', o: 'c', h: sha256(Buffer.from('new')), z: 3 },
      { t: Date.now(), p: 'a.txt', s: 'session-main', o: 'm', h: sha256(Buffer.from('changed')), z: 7 },
    ])
    const undone = await undoSession(host.ctx, store, jobs, record.id)
    assert.equal(undone.restore.verified, true)
    assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'orig')
    assert.equal(existsSync(join(root, 'created.txt')), false)
    assert.deepEqual(host.calls.delete, ['session-main'])
    assert.equal(existsSync(join(home, 'sessions', 'proj', 'session-main')), false)
    assert.equal(existsSync(join(home, 'sessions', 'proj', 'session-child')), false)
    assert.equal(undone.cascade.count, 1)
    assert.equal(undone.cascade.children[0].id, 'session-child')
    assert.equal(store.getSnapshot(record.id).undoneAt > 0, true)
    const trash = await store.trashList()
    assert.ok(trash.some(item => item.kind === 'session-log' && item.sessionId === 'session-main' && item.retainedCopy === true))
    assert.ok(trash.some(item => item.kind === 'session-log' && item.sessionId === 'session-child'))
    const audit = store.index.cascadeLog.at(-1)
    assert.equal(audit.reason, 'rollback')
    assert.equal(audit.rootSessionId, 'session-main')
    await rm(root, { recursive: true, force: true })
  })
})

// ── workspace directory safety ──────────────────────────────────────────────

test('v3 workspaceDirectorySafety marks shared/containing roots as non-exclusive', async () => {
  await withTempHome(async (home) => {
    const shared = await makeDir('dsh-cs-v3-safe-shared-')
    const exclusive = await makeDir('dsh-cs-v3-safe-excl-')
    const nested = await makeDir('dsh-cs-v3-safe-nested-')
    const rows = [
      { id: 's1', cwd: shared, createdAt: 1, origin: null, parentSession: null },
      { id: 's2', cwd: shared, createdAt: 2, origin: null, parentSession: null },
      { id: 's3', cwd: nested, createdAt: 3, origin: null, parentSession: null },
    ]
    const host = makeV3Host({
      home,
      workspaceSpecs: [
        { id: 'w1', title: 'A', environmentId: 'e1', roots: [shared, exclusive], sessionIds: ['s1'] },
        { id: 'w2', title: 'B', environmentId: 'e2', roots: [shared], sessionIds: ['s2'] },
        { id: 'w3', title: 'C', environmentId: 'e3', roots: [nested], sessionIds: ['s3'] },
      ],
      sessionRows: rows,
    })
    // A Session cwd nested inside w1's exclusive root also protects it.
    const workspaces = await listWorkspaces(host.ctx)
    const w1 = workspaces.find(item => item.id === 'w1')
    const safety = await workspaceDirectorySafety(host.ctx, w1, { workspaces, sessions: rows })
    const sharedInfo = safety.roots.find(item => samePath(item.path, shared))
    const exclusiveInfo = safety.roots.find(item => samePath(item.path, exclusive))
    assert.equal(sharedInfo.exclusive, false)
    assert.ok(sharedInfo.sharedWith.some(item => item.workspaceId === 'w2'))
    assert.equal(exclusiveInfo.exclusive, true)
    // A non-member Session whose cwd is inside a root makes it non-exclusive.
    const withForeign = [...rows, { id: 's-inside', cwd: exclusive, createdAt: 5, origin: null, parentSession: null }]
    const safety2 = await workspaceDirectorySafety(host.ctx, w1, { workspaces, sessions: withForeign })
    assert.equal(safety2.roots.find(item => samePath(item.path, exclusive)).exclusive, false)
    await rm(shared, { recursive: true, force: true })
    await rm(exclusive, { recursive: true, force: true })
    await rm(nested, { recursive: true, force: true })
  })
})

test('v3 workspaceDirectorySafety treats own subagent and side descendants as internal', async () => {
  const root = await makeDir('dsh-cs-v3-safe-own-')
  try {
    const workspace = {
      id: 'w-own', title: 'Own', roots: [root], sessionIds: ['s-root'], raw: { sessionIds: ['s-root'] },
    }
    const rows = [
      { id: 's-root', cwd: root, createdAt: 1, origin: null, parentSession: null },
      { id: 's-sub', cwd: root, createdAt: 2, origin: 'subagent', parentSession: 's-root' },
      { id: 's-side', cwd: root, createdAt: 3, origin: 'side', parentSession: 's-root' },
    ]
    const own = await workspaceDirectorySafety(fakeCtx, workspace, { workspaces: [workspace], sessions: rows })
    assert.equal(own.roots[0].exclusive, true)
    assert.deepEqual(own.roots[0].sharedWith, [])
    assert.deepEqual(own.protectedDirs, [])
    // A Session outside that tree still protects the root.
    const foreign = { id: 's-foreign', cwd: root, createdAt: 4, origin: null, parentSession: null }
    const shared = await workspaceDirectorySafety(fakeCtx, workspace, {
      workspaces: [workspace], sessions: [...rows, foreign],
    })
    assert.equal(shared.roots[0].exclusive, false)
    assert.ok(shared.roots[0].sharedWith.some(item => item.sessionId === 's-foreign'))
    assert.ok(shared.protectedDirs.some(item => item.sessionId === 's-foreign'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ── backup schema / version behavior ────────────────────────────────────────

test('v3 backup manifest records DSH/storage versions and deduped environment roots', async () => {
  await withTempHome(async (home) => {
    const install = await makeDir('dsh-cs-v3-install-')
    await writeFile(join(install, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.4.0-rc.2' }))
    const previousInstall = process.env.DSH_INSTALL_DIR
    process.env.DSH_INSTALL_DIR = install
    const rootA = await makeDir('dsh-cs-v3-backup-a-')
    const rootB = await makeDir('dsh-cs-v3-backup-b-')
    const shared = await makeDir('dsh-cs-v3-backup-shared-')
    await writeFiles(rootA, { 'a.txt': 'a' })
    await writeFiles(rootB, { 'b.txt': 'b' })
    await writeFiles(shared, { 's.txt': 's' })
    await mkdir(join(home, 'storages'), { recursive: true })
    await writeFile(join(home, 'storages', 'workspace.json'), JSON.stringify({ unit: { name: 'workspace', version: 3 }, global: {}, tables: {} }))
    await writeFile(join(home, 'storages', 'schedule.json'), JSON.stringify({ unit: { name: 'schedule', version: 3 }, global: null, tables: {} }))
    const backupRoot = await makeDir('dsh-cs-v3-backups-')
    const host = makeV3Host({
      home,
      workspaceSpecs: [
        { id: 'w1', title: 'A', environmentId: 'e1', roots: [rootA, shared], sessionIds: [] },
        { id: 'w2', title: 'B', environmentId: 'e2', roots: [rootB, shared], sessionIds: [] },
      ],
      sessionRows: [],
    })
    const store = new Store(host.ctx)
    await store.open()
    await store.updateSettings({ backupRoot })
    const jobs = new Jobs()
    const record = await createBackup(host.ctx, store, jobs, { name: 'v3 backup' })
    const manifest = JSON.parse(await readFile(join(record.dir, 'manifest.json'), 'utf8'))
    assert.equal(manifest.schemaVersion, 2)
    assert.equal(manifest.dshVersion, '0.4.0-rc.2')
    assert.deepEqual(manifest.storages, { workspace: 3, schedule: 3 })
    assert.equal(record.dshVersion, '0.4.0-rc.2')
    assert.deepEqual(record.storages, { workspace: 3, schedule: 3 })
    // Shared directory is backed up once; every environment root is present.
    const workspacePaths = manifest.sources.filter(source => source.kind === 'workspace').map(source => normalizePath(source.path).toLowerCase())
    assert.equal(workspacePaths.filter(path => path === normalizePath(shared).toLowerCase()).length, 1)
    assert.ok(workspacePaths.includes(normalizePath(rootA).toLowerCase()))
    assert.ok(workspacePaths.includes(normalizePath(rootB).toLowerCase()))
    const sharedSource = manifest.sources.find(source => source.kind === 'workspace' && samePath(source.path, shared))
    assert.deepEqual([...sharedSource.workspaceIds].sort(), ['w1', 'w2'])
    const info = await inspectBackupRestore(store, record.id)
    assert.equal(info.compatibility.refused, false)
    assert.equal(info.compatibility.needsConfirm, false)
    // cleanup
    await rm(install, { recursive: true, force: true })
    await rm(rootA, { recursive: true, force: true })
    await rm(rootB, { recursive: true, force: true })
    await rm(shared, { recursive: true, force: true })
    await rm(backupRoot, { recursive: true, force: true })
    if (previousInstall === undefined) delete process.env.DSH_INSTALL_DIR
    else process.env.DSH_INSTALL_DIR = previousInstall
  })
})

test('v3 backup restore refuses newer data and requires confirmation for pre-0.4 remigration', async () => {
  await withTempHome(async (home) => {
    const previousVersion = process.env.DSH_RUNTIME_VERSION
    process.env.DSH_RUNTIME_VERSION = '0.4.0-rc.2'
    const root = await makeDir('dsh-cs-v3-version-')
    const backupRoot = await makeDir('dsh-cs-v3-version-backups-')
    const host = makeV3Host({ home, workspaceSpecs: [{ id: 'w', title: 'W', environmentId: 'e', roots: [root], sessionIds: [] }], sessionRows: [] })
    const store = new Store(host.ctx)
    await store.open()
    await store.updateSettings({ backupRoot })
    const runtime = {
      dshVersion: '0.4.0-rc.2',
      storages: { workspace: 3, schedule: 3 },
      supportedStorages: { workspace: 3, schedule: 3 },
      minDshWithoutRemigration: '0.4.0',
    }
    const current = { schemaVersion: 2, dshVersion: '0.4.0-rc.2', storages: { workspace: 3, schedule: 3 } }
    assert.equal(backupCompatibility(current, runtime).needsConfirm, false)
    assert.equal(backupCompatibility(current, runtime).refused, false)
    const rc1Backup = { ...current, dshVersion: '0.4.0-rc.1' }
    assert.equal(backupCompatibility(rc1Backup, runtime).needsConfirm, false)
    assert.equal(backupCompatibility(rc1Backup, runtime).refused, false)
    assert.equal(compareVersions('0.4.0-rc.2', '0.4.0-rc.1'), 1)
    assert.equal(compareVersions('0.4.0', '0.4.0-rc.1'), 1)
    assert.equal(compareVersions('0.3.0-rc.5', '0.4.0'), -1)

    const newerVersion = backupCompatibility({ ...current, dshVersion: '0.5.0' }, runtime)
    assert.equal(newerVersion.refused, true)
    assert.ok(newerVersion.issues.some(issue => issue.code === 'backup-newer-runtime'))
    const newerStorage = backupCompatibility({ ...current, storages: { workspace: 4, schedule: 3 } }, runtime)
    assert.equal(newerStorage.refused, true)
    assert.ok(newerStorage.issues.some(issue => issue.code === 'backup-workspace-newer'))

    const old = backupCompatibility({ schemaVersion: 1, dshVersion: '0.3.0-rc.5', storages: { workspace: 2, schedule: 2 } }, runtime)
    assert.equal(old.refused, false)
    assert.equal(old.needsConfirm, true)
    assert.ok(old.warnings.some(line => line.includes('0.4 之前')))
    assert.ok(old.warnings.some(line => line.includes('storage') || line.includes('存储')))
    const legacyManifest = backupCompatibility({ schemaVersion: 1 }, runtime)
    assert.equal(legacyManifest.needsConfirm, true)

    // startRestore gates on compatibility before touching the desktop helper.
    const record = { id: 'bk-test', name: 'test', dir: join(backupRoot, 'bk-test'), createdAt: Date.now() }
    await mkdir(record.dir, { recursive: true })
    store.index.backups = [record]
    await writeFile(join(record.dir, 'manifest.json'), JSON.stringify({ ...current, dshVersion: '0.5.0', entries: [], sources: [] }))
    await assert.rejects(() => startRestore(store, record.id), error => error.code === 'backup-incompatible')
    await writeFile(join(record.dir, 'manifest.json'), JSON.stringify({
      schemaVersion: 1, dshVersion: '0.3.0-rc.5', storages: { workspace: 2, schedule: 2 }, entries: [], sources: [],
    }))
    await assert.rejects(() => startRestore(store, record.id), error => error.code === 'backup-confirm-required')
    // With explicit confirmation the gate passes and the next check is the
    // desktop-only helper (not available under node --test).
    await assert.rejects(
      () => startRestore(store, record.id, { allowRemigration: true }),
      error => error.code !== 'backup-confirm-required' && error.code !== 'backup-incompatible',
    )
    const info = await inspectBackupRestore(store, record.id)
    assert.equal(info.compatibility.needsConfirm, true)
    await rm(root, { recursive: true, force: true })
    await rm(backupRoot, { recursive: true, force: true })
    if (previousVersion === undefined) delete process.env.DSH_RUNTIME_VERSION
    else process.env.DSH_RUNTIME_VERSION = previousVersion
  })
})

// ── legacy manifest + legacy trash restore ──────────────────────────────────

test('v3 legacy single-workspacePath manifest is still readable and restorable', async () => {
  await withTempHome(async (home) => {
    const root = await makeDir('dsh-cs-v3-legacy-manifest-')
    await writeFiles(root, { 'a.txt': 'orig-a' })
    const store = new Store(fakeCtx)
    await store.open()
    const jobs = new Jobs()
    // Write a v1.3-style legacy snapshot record + manifest by hand.
    const buffer = Buffer.from('orig-a')
    const stored = await store.putBlob(buffer)
    const { stat } = await import('node:fs/promises')
    const info = await stat(join(root, 'a.txt'))
    await store.writeManifest('snap-legacy', {
      id: 'snap-legacy', sessionId: 'session-legacy', workspacePath: root, createdAt: 1,
      includeAll: false, excludes: ['.git'], status: 'ready', coverage: 'full',
      files: { 'a.txt': { s: buffer.length, m: Math.round(info.mtimeMs), b: stored.hash, bt: 0 } },
      dirs: [], skipped: [], skippedTotal: 0, bytesRaw: buffer.length, bytesStored: stored.storedBytes,
    })
    await store.addSnapshot({
      id: 'snap-legacy', sessionId: 'session-legacy', workspacePath: root, createdAt: 1,
      status: 'ready', ledgerEra: false, coverage: 'full', files: 1, bytesRaw: buffer.length, bytesStored: stored.storedBytes,
    })
    await writeFile(join(root, 'a.txt'), 'changed')
    const preview = await previewRestore(fakeCtx, store, 'snap-legacy', {})
    assert.equal(preview.snapshot.formatVersion, 1)
    assert.equal(preview.oldSnapshot, true)
    assert.equal(preview.counts.restore, 1)
    const report = await restoreSnapshot(fakeCtx, store, jobs, 'snap-legacy', {})
    assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'orig-a')
    assert.equal(report.oldSnapshot, true)
    await rm(root, { recursive: true, force: true })
  })
})
