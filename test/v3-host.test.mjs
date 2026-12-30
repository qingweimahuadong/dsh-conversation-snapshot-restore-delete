import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

// Private DSH home for this file; no real profile or storage is touched.
const home = await mkdtemp(join(tmpdir(), 'dsh-cs-v3-host-'))
const installDir = await mkdtemp(join(tmpdir(), 'dsh-cs-v3-host-install-'))
await writeFile(join(installDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.4.0-rc.2' }))
await mkdir(join(home, 'storages'), { recursive: true })
await writeFile(join(home, 'storages', 'workspace.json'), JSON.stringify({ unit: { name: 'workspace', version: 3 }, global: {}, tables: {} }))
await writeFile(join(home, 'storages', 'schedule.json'), JSON.stringify({ unit: { name: 'schedule', version: 3 }, global: null, tables: {} }))
const previousHome = process.env.DSH_HOME
const previousInstall = process.env.DSH_INSTALL_DIR

const { apply } = await import('../index.js')
const { Store } = await import('../lib/store.js')
const { Jobs } = await import('../lib/jobs.js')
const { captureSnapshot } = await import('../lib/snapshot.js')
const { deletionSetOf } = await import('../lib/sessions.js')
const { normalizePath, samePath } = await import('../lib/util.js')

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

async function seedSession(row, title = '') {
  const dir = join(home, 'sessions', 'proj', row.id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'session.v4.jsonl.zstd'), 'placeholder')
  if (title !== '') {
    await mkdir(join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true })
    await writeFile(join(home, 'storages', 'session_projcache', 'sessions', `${row.id}.json`),
      JSON.stringify({ version: 7, record: { rows: { title: { val: title } } } }))
  }
}

function writeEvent(absPath, time) {
  return {
    type: 'tool/call',
    time,
    data: { name: 'write', arguments: JSON.stringify({ file_path: absPath }) },
  }
}

/** Official-lifecycle fake registry for the route tests. */
function makeHost({
  workspaceSpecs, sessionRows, events = {}, liveSessionIds = [],
  runningSessionIds = [], failDeleteSessionIds = [], scheduleTasks = [],
}) {
  const handlers = new Map()
  const calls = { delete: [], stop: [], detach: [], workspaceDelete: [] }
  const rows = sessionRows.map(row => ({ ...row }))
  const knownRows = new Map(sessionRows.map(row => [row.id, { ...row }]))
  const agents = rows
    .filter(row => runningSessionIds.includes(row.id))
    .map(row => ({ id: row.id, status: 'running', session: { header: row } }))
  const failDelete = new Set(failDeleteSessionIds)
  const live = new Set(liveSessionIds)
  const envs = new Map()
  const entities = []
  const tasks = scheduleTasks.map(task => ({ ...task }))
  const scheduleCalls = { list: [], edit: [] }
  const schedule = {
    async list(request = {}) {
      scheduleCalls.list.push({ ...request })
      const limit = Math.max(1, Math.min(500, Number(request.limit) || 100))
      const offset = Math.max(0, Number(request.offset) || 0)
      const filtered = tasks.filter(task => request.active === undefined
        || (task.status === 'active') === request.active)
      const items = filtered.slice(offset, offset + limit)
      return { items, shown: items.length, total: filtered.length, limit, offset }
    },
    async edit(request) {
      scheduleCalls.edit.push({ ...request })
      if (request.action !== 'delete') throw new Error('unsupported schedule edit')
      const index = tasks.findIndex(task => task.id === request.id)
      if (index < 0) return { id: request.id, deleted: false, code: 'schedule_not_found' }
      tasks.splice(index, 1)
      return { id: request.id, deleted: true }
    },
  }
  for (const spec of workspaceSpecs) {
    const environmentId = spec.environmentId
    envs.set(environmentId, {
      id: environmentId,
      resources: spec.roots.map(path => ({ kind: 'dir', path: normalizePath(path) })),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
    let ids = [...(spec.sessionIds ?? [])]
    const entity = {
      id: spec.id,
      title: spec.title ?? spec.id,
      defaultEnvironmentId: environmentId,
      get sessionIds() { return [...ids] },
      getSessionHeaders() { return rows.filter(row => ids.includes(row.id)) },
      async attachSession(id) {
        const owner = entities.find(other => other !== entity && other.sessionIds.includes(id))
        if (owner !== undefined) throw new Error(`workspace ${owner.id} already accounts ${id}`)
        if (!rows.some(row => row.id === id) && !existsSync(join(home, 'sessions', 'proj', id))) {
          throw new Error(`unknown session ${id}`)
        }
        if (!ids.includes(id)) ids = [id, ...ids]
      },
      async detachSession(id) { calls.detach.push(id); ids = ids.filter(item => item !== id) },
      _removeMembers(idsToRemove) { ids = ids.filter(id => !idsToRemove.includes(id)) },
    }
    entities.push(entity)
  }
  const registry = {
    environments: {
      get: id => envs.get(id),
      require: (id) => {
        const env = envs.get(id)
        if (env === undefined) throw new Error(`EnvironmentUnknownError: ${id}`)
        return env
      },
      mainDirectory: id => envs.get(id)?.resources[0]?.path ?? '',
      async setResources() {},
      async unavailable() { return [] },
    },
    list: () => [...entities],
    get: id => entities.find(row => row.id === id),
    resolveBySession: id => entities.find(row => row.sessionIds.includes(id)),
    get archivedSessionIds() { return [] },
    get pinnedSessionIds() { return [] },
    async unarchiveSession() {},
    async unpinSession() {},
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
      if (failDelete.has(rootId)) {
        const error = new Error(`simulated write-lock failure for ${rootId}`)
        error.code = 'WorkspaceSessionDeleteFailedError'
        throw error
      }
      const set = deletionSetOf(rows, rootId)
      calls.stop.push([...set])
      for (const listener of handlers.get('workspace/session-stop') ?? []) {
        await listener({ sessionIds: [...set] })
      }
      for (const id of set) {
        await rm(join(home, 'sessions', 'proj', id), { recursive: true, force: true })
        await rm(join(home, 'storages', 'session_projcache', 'sessions', `${id}.json`), { force: true })
        live.delete(id)
      }
      for (let index = rows.length - 1; index >= 0; index -= 1) {
        if (set.includes(rows[index].id)) rows.splice(index, 1)
      }
      for (const entity of entities) entity._removeMembers(set)
      return set
    },
  }
  const ctx = {
    get(name) {
      if (name === 'workspaceRegistry') return registry
      if (name === 'sessionPersistence') {
        return {
          list: async () => {
            // Scan the temp session store like DSH would: deleting removes a
            // log from the list, restoring the trash copy brings it back.
            const root = join(home, 'sessions', 'proj')
            const names = await readdir(root).catch(() => [])
            return names
              .filter(id => existsSync(join(root, id, 'session.v4.jsonl.zstd')))
              .map(id => ({
                header: { ...(rows.find(row => row.id === id) ?? knownRows.get(id) ?? { id, cwd: null, createdAt: 0, origin: null, parentSession: null }) },
                sizeBytes: 128,
                location: { path: join(root, id, 'session.v4.jsonl.zstd') },
              }))
          },
          open: async (id) => ({ read: async () => ({ events: events[id] ?? [] }), close: async () => {} }),
        }
      }
      if (name === 'sessions') {
        return {
          get: id => (live.has(id) ? { header: rows.find(row => row.id === id) } : undefined),
          list: () => rows.filter(row => live.has(row.id)).map(row => ({ header: row })),
        }
      }
      if (name === 'schedule') return schedule
      if (name === 'agents') return { list: () => agents, get: id => agents.find(agent => agent.id === id) }
      return undefined
    },
    on(event, listener) {
      const list = handlers.get(event) ?? []
      list.push(listener)
      handlers.set(event, list)
      return () => handlers.set(event, (handlers.get(event) ?? []).filter(item => item !== listener))
    },
    emit(event, ...args) {
      for (const listener of handlers.get(event) ?? []) {
        try {
          const pending = listener(...args)
          if (pending !== null && typeof pending?.catch === 'function') pending.catch(() => {})
        } catch {
          /* a test listener failure must not break fixture dispatch */
        }
      }
    },
  }
  return {
    ctx, registry, calls, entities, handlers, schedule, scheduleCalls, emit: ctx.emit,
    getScheduleTasks: () => tasks.map(task => ({ ...task })),
  }
}

const routes = new Map()
const webServer = {
  register(route) {
    routes.set(route.path, route.handler)
    return () => routes.delete(route.path)
  },
}

function request(method, path, body, headers = {}) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  req.method = method
  req.url = path
  req.headers = { host: '127.0.0.1:1', 'sec-fetch-site': 'same-origin', ...headers }
  const chunks = []
  const res = {
    headersSent: false,
    statusCode: 0,
    writeHead(status) { this.statusCode = status; this.headersSent = true },
    end(value) { if (value !== undefined) chunks.push(Buffer.from(value)); this.finished = true },
  }
  return new Promise((resolve, reject) => {
    const handler = routes.get(path.split('?')[0])
    if (handler === undefined) { reject(new Error(`no route ${path}`)); return }
    try { handler(req, res) } catch (error) { reject(error); return }
    const timer = setInterval(() => {
      if (res.finished === true) {
        clearInterval(timer)
        resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
      }
    }, 10)
    setTimeout(() => { clearInterval(timer); reject(new Error('timeout')) }, 8000)
  })
}

function post(path, body) {
  return request('POST', path, body, { 'x-dsh-conversation-snapshot': '1' })
}

// Shared fixture: two workspaces share sharedDir; w3/w4 have exclusive folders.
const sharedDir = await makeDir('dsh-cs-v3h-shared-')
const exclusiveA = await makeDir('dsh-cs-v3h-exca-')
const exclusiveB = await makeDir('dsh-cs-v3h-excb-')
const exclusiveC = await makeDir('dsh-cs-v3h-excc-')
const worktree = await makeDir('dsh-cs-v3h-worktree-')
const attachExtra = await makeDir('dsh-cs-v3h-attachextra-')
const teamsDir = await makeDir('dsh-cs-v3h-teams-')
const runningDir = await makeDir('dsh-cs-v3h-running-')
const failDir = await makeDir('dsh-cs-v3h-fail-')
await writeFiles(sharedDir, { 'shared.txt': 'shared', 'created-by-s1.txt': 's1', 'created-by-s2.txt': 's2' })
await writeFiles(exclusiveA, { 'created-by-s1.txt': 's1a', 'keep-a.txt': 'a' })
await writeFiles(exclusiveB, { 'b.txt': 'b', 'created-by-s3.txt': 's3' })
await writeFiles(exclusiveC, { 'c.txt': 'c', 'created-by-s4.txt': 's4' })
await writeFiles(worktree, { 'created-by-s1.txt': 's1w' })
await writeFiles(attachExtra, { 'extra.txt': 'extra' })
await writeFiles(teamsDir, { 'team-created.txt': 'team' })
await writeFiles(runningDir, { 'running-created.txt': 'running' })
await writeFiles(failDir, { 'fail-created.txt': 'fail' })

const now = Date.now()
const sessionRows = [
  { id: 's1', cwd: worktree, createdAt: now - 6000, origin: null, parentSession: null },
  { id: 's2', cwd: sharedDir, createdAt: now - 5000, origin: null, parentSession: null },
  { id: 's3', cwd: exclusiveB, createdAt: now - 4000, origin: null, parentSession: null },
  { id: 's4', cwd: exclusiveC, createdAt: now - 3000, origin: null, parentSession: null },
  { id: 's-alone', cwd: sharedDir, createdAt: now - 2000, origin: null, parentSession: null },
  { id: 's-insideA', cwd: exclusiveA, createdAt: now - 1500, origin: null, parentSession: null },
  { id: 's-legacy', cwd: sharedDir, createdAt: now - 1000, origin: null, parentSession: null },
  { id: 's-attach', cwd: sharedDir, createdAt: now - 900, origin: null, parentSession: null },
  { id: 's-team-root', cwd: teamsDir, createdAt: now - 800, origin: null, parentSession: null },
  { id: 's-team-child', cwd: teamsDir, createdAt: now - 700, origin: 'subagent', parentSession: 's-team-root' },
  { id: 's-running', cwd: runningDir, createdAt: now - 600, origin: null, parentSession: null },
  { id: 's-fail-1', cwd: failDir, createdAt: now - 500, origin: null, parentSession: null },
  { id: 's-fail-2', cwd: failDir, createdAt: now - 400, origin: null, parentSession: null },
]
for (const row of sessionRows) await seedSession(row, row.id)
const events = {
  s1: [
    writeEvent(join(sharedDir, 'created-by-s1.txt'), now),
    writeEvent(join(exclusiveA, 'created-by-s1.txt'), now),
    writeEvent(join(worktree, 'created-by-s1.txt'), now),
  ],
  s2: [writeEvent(join(sharedDir, 'created-by-s2.txt'), now)],
  s3: [writeEvent(join(exclusiveB, 'created-by-s3.txt'), now)],
  s4: [writeEvent(join(exclusiveC, 'created-by-s4.txt'), now)],
  's-team-root': [writeEvent(join(teamsDir, 'team-created.txt'), now)],
  's-fail-1': [writeEvent(join(failDir, 'fail-created.txt'), now)],
}
let host
let seedStore
let w1SnapshotId
let w2SnapshotId
const disposers = []

test.before(async () => {
  // Pin the environment only while this file's tests run.
  process.env.DSH_HOME = home
  process.env.DSH_INSTALL_DIR = installDir
  host = makeHost({
    workspaceSpecs: [
      { id: 'w1', title: '共享工作区', environmentId: 'env-w1', roots: [sharedDir, exclusiveA], sessionIds: ['s1'] },
      { id: 'w2', title: '另一个工作区', environmentId: 'env-w2', roots: [sharedDir], sessionIds: ['s2'] },
      { id: 'w3', title: '独占 B', environmentId: 'env-w3', roots: [exclusiveB], sessionIds: ['s3'] },
      { id: 'w4', title: '独占 C', environmentId: 'env-w4', roots: [exclusiveC], sessionIds: ['s4'] },
      { id: 'w5', title: '共享第二工作区', environmentId: 'env-w5', roots: [sharedDir, attachExtra], sessionIds: [] },
      { id: 'w6', title: '队内工作区', environmentId: 'env-w6', roots: [teamsDir], sessionIds: ['s-team-root'] },
      { id: 'w7', title: '运行中工作区', environmentId: 'env-w7', roots: [runningDir], sessionIds: ['s-running'] },
      { id: 'w8', title: '删除失败工作区', environmentId: 'env-w8', roots: [failDir], sessionIds: ['s-fail-1', 's-fail-2'] },
    ],
    sessionRows,
    events,
    runningSessionIds: ['s-running'],
    failDeleteSessionIds: ['s-fail-1'],
    scheduleTasks: [
      { id: 'task-w4', title: 'w4 workspace target', target: { kind: 'new', create: { workspaceId: 'w4' } }, status: 'active', createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'task-s4', title: 's4 paused target', target: { kind: 'session', sessionId: 's4' }, status: 'paused', createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'task-w2', title: 'w2 control target', target: { kind: 'new', create: { workspaceId: 'w2' } }, status: 'active', createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'task-s-child', title: 'child paused target', target: { kind: 'session', sessionId: 's-team-child' }, status: 'paused', createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'task-s-fail-1', title: 'failing paused target', target: { kind: 'session', sessionId: 's-fail-1' }, status: 'paused', createdAt: '2026-01-01T00:00:00.000Z' },
    ],
  })
  // Seed snapshots for w1 and w2 to prove that deleting w1 never deletes w2's
  // snapshot of the same shared directory.
  seedStore = new Store(host.ctx)
  await seedStore.open()
  const seedJobs = new Jobs()
  assert.ok(await captureSnapshot(host.ctx, seedStore, seedJobs, { header: sessionRows[0] }, { reason: 'test' }) !== null)
  assert.ok(await captureSnapshot(host.ctx, seedStore, seedJobs, { header: sessionRows[1] }, { reason: 'test' }) !== null)
  w1SnapshotId = seedStore.snapshotsForWorkspace('w1')[0].id
  w2SnapshotId = seedStore.snapshotsForWorkspace('w2')[0].id
  assert.notEqual(w1SnapshotId, w2SnapshotId)

  apply({
    get(name) {
      if (name === 'webServer') return webServer
      return host.ctx.get(name)
    },
    inject(_deps, callback) { callback({ webServer }); return () => {} },
    effect(fn) {
      try {
        const dispose = fn()
        if (typeof dispose === 'function') disposers.push(dispose)
        return dispose
      } catch {
        return () => {}
      }
    },
    on: (...args) => host.ctx.on(...args),
    emit() {},
  })
  await new Promise(resolve => setTimeout(resolve, 250))
})

test.beforeEach(() => {
  // Files share a process under --test-isolation=none; pin our temp home.
  process.env.DSH_HOME = home
  process.env.DSH_INSTALL_DIR = installDir
})

test.after(async () => {
  for (const dispose of disposers.reverse()) {
    try { await dispose() } catch { /* already disposed */ }
  }
  await new Promise(resolve => setTimeout(resolve, 150))
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  if (previousInstall === undefined) delete process.env.DSH_INSTALL_DIR
  else process.env.DSH_INSTALL_DIR = previousInstall
})

test('v3 state carries workspaceId, title and multiple roots; membership is not cwd', async () => {
  const state = await request('GET', '/conversation-snapshot/state')
  assert.equal(state.status, 200)
  assert.equal(state.body.version, '2.0.2')
  const workspaces = state.body.workspaces ?? []
  const w1 = workspaces.find(row => row.id === 'w1')
  assert.ok(w1 !== undefined)
  assert.equal(w1.title, '共享工作区')
  assert.equal(w1.roots.length, 2)
  const sharedRoot = w1.roots.find(row => samePath(row.path, sharedDir))
  assert.ok(sharedRoot !== undefined)
  assert.equal(sharedRoot.exclusive, false)
  assert.ok(sharedRoot.sharedWith.some(row => row.workspaceId === 'w2'))
  // exclusiveA overlaps s-alone's cwd (not a member of w1): still unsafe.
  assert.equal(w1.roots.find(row => samePath(row.path, exclusiveA)).exclusive, false)

  const sessions = state.body.sessions ?? []
  const s1 = sessions.find(row => row.id === 's1')
  assert.equal(s1.workspaceId, 'w1')
  assert.equal(s1.workspaceTitle, '共享工作区')
  assert.equal(s1.workspaceRoots.length, 2)
  assert.equal(samePath(s1.cwd, worktree), true)
  assert.equal(s1.workspacePath, normalizePath(sharedDir))
  const s2 = sessions.find(row => row.id === 's2')
  assert.equal(s2.workspaceId, 'w2')
  const alone = sessions.find(row => row.id === 's-alone')
  assert.equal(alone.workspaceId, '')
  assert.equal(alone.workspacePath, '')
  // Snapshots carry the v3 identity and roots.
  const snapshots = state.body.snapshots ?? []
  const snapW1 = snapshots.find(row => row.id === w1SnapshotId)
  assert.equal(snapW1.workspaceId, 'w1')
  assert.equal(snapW1.workspaceTitle, '共享工作区')
  assert.equal(snapW1.roots.length, 3)
})

test('v3 session/created snapshot waits for workspace attach and keeps environment roots', async () => {
  const row = sessionRows.find(item => item.id === 's-attach')
  const w5 = host.entities.find(item => item.id === 'w5')
  assert.ok(row !== undefined && w5 !== undefined)
  assert.equal(w5.sessionIds.includes('s-attach'), false)
  host.emit('session/created', { id: row.id, header: row })
  // The snapshot must not finalize while workspace membership is missing.
  await new Promise(resolve => setTimeout(resolve, 200))
  const before = await request('GET', '/conversation-snapshot/state')
  assert.equal((before.body.snapshots ?? []).some(snap => snap.sessionId === 's-attach'), false)
  await w5.attachSession('s-attach')
  let snapshot
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const state = await request('GET', '/conversation-snapshot/state')
    snapshot = (state.body.snapshots ?? []).find(snap => snap.sessionId === 's-attach')
    if (snapshot !== undefined) break
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.ok(snapshot !== undefined, 'snapshot was not created after attach')
  assert.equal(snapshot.workspaceId, 'w5')
  assert.equal(snapshot.environmentId, 'env-w5')
  const roots = (snapshot.roots ?? []).map(item => item.path)
  assert.ok(roots.some(path => samePath(path, sharedDir)))
  assert.ok(roots.some(path => samePath(path, attachExtra)))
  assert.ok(w5.sessionIds.includes('s-attach'))
})

test('v3 standalone subagent deletion is refused before scanning or schedule cleanup', async () => {
  const editsBefore = host.scheduleCalls.edit.length
  const deletesBefore = host.calls.delete.length
  const scan = await post('/conversation-snapshot/delete/scan', { sessionId: 's-team-child' })
  assert.equal(scan.status, 400)
  assert.match(scan.body.error, /不能单独删除子智能体对话/)
  assert.match(scan.body.error, /主对话/)
  assert.match(scan.body.error, /删除或回滚主对话/)
  assert.equal(host.scheduleCalls.edit.length, editsBefore)
  const executed = await post('/conversation-snapshot/delete/execute', {
    sessionId: 's-team-child', confirmed: true, files: [], attachments: true, schedules: true,
  })
  assert.equal(executed.status, 400)
  assert.match(executed.body.error, /主对话/)
  assert.equal(host.scheduleCalls.edit.length, editsBefore)
  assert.equal(host.calls.delete.length, deletesBefore)
  assert.equal(existsSync(join(home, 'sessions', 'proj', 's-team-child', 'session.v4.jsonl.zstd')), true)
  assert.equal(host.getScheduleTasks().some(task => task.id === 'task-s-child'), true)
})

test('v3 workspace delete enumerates sessionIds, never touches shared folders/files, moves exclusive folders only on opt-in', async () => {
  const deleted = await post('/conversation-snapshot/workspace/delete', {
    workspaceId: 'w1', ack: true, removeFolder: true, deleteSnapshots: true, rollbackFirst: true,
  })
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body))
  const report = deleted.body.report
  assert.equal(report.ok, true, JSON.stringify(report.errors))
  assert.equal(report.official, true)
  // Only w1's accounted session is deleted: s-alone has its cwd inside w1's
  // root but belongs to no workspace, and s2 belongs to w2.
  assert.deepEqual(host.calls.delete, ['s1'])
  assert.ok(report.sessions.some(row => row.id === 's1'))
  assert.equal(existsSync(join(home, 'sessions', 'proj', 's1')), false)
  assert.equal(existsSync(join(home, 'sessions', 'proj', 's2')), true)
  assert.equal(existsSync(join(home, 'sessions', 'proj', 's-alone')), true)
  // Shared directory: folder not moved and files inside not touched.
  assert.equal(existsSync(sharedDir), true)
  assert.equal(await readFile(join(sharedDir, 'shared.txt'), 'utf8'), 'shared')
  assert.equal(await readFile(join(sharedDir, 'created-by-s1.txt'), 'utf8'), 's1')
  assert.equal(await readFile(join(sharedDir, 'created-by-s2.txt'), 'utf8'), 's2')
  assert.equal(report.folderMoved, false)
  assert.deepEqual(report.folderMovedPaths, [])
  assert.ok(report.folderSkipped.some(row => samePath(row.path, sharedDir) && row.reason === 'shared'))
  assert.ok(report.folderSkipped.some(row => samePath(row.path, exclusiveA) && row.reason === 'shared'))
  assert.ok(report.skippedShared.some(row => samePath(row.path, join(sharedDir, 'created-by-s1.txt'))))
  assert.ok(report.skippedShared.some(row => samePath(row.path, join(exclusiveA, 'created-by-s1.txt'))))
  // s1's file in its own worktree (not a workspace root / other session cwd) moved.
  assert.equal(existsSync(join(worktree, 'created-by-s1.txt')), false)
  assert.ok(host.calls.stop.length >= 1)
  assert.deepEqual(host.calls.stop[0], ['s1'])
  // w2 and its snapshot survive; w1 snapshot is gone.
  assert.ok(host.entities.some(row => row.id === 'w2'))
  assert.equal(seedStore.snapshotsForWorkspace('w2').some(row => row.id === w2SnapshotId), true)
  const afterState = await request('GET', '/conversation-snapshot/state')
  assert.equal(afterState.body.snapshots.some(row => row.id === w1SnapshotId), false)
  assert.equal(afterState.body.snapshots.some(row => row.id === w2SnapshotId), true)

  // w3: exclusive folder, explicit opt-in -> folder goes to trash.
  const w3 = await post('/conversation-snapshot/workspace/delete', {
    workspaceId: 'w3', ack: true, removeFolder: true, deleteSnapshots: false,
  })
  assert.equal(w3.status, 200, JSON.stringify(w3.body))
  assert.equal(w3.body.report.folderMoved, true)
  assert.ok(w3.body.report.folderMovedPaths.some(path => samePath(path, exclusiveB)))
  assert.equal(existsSync(exclusiveB), false)
  assert.deepEqual(host.calls.delete.at(-1), 's3')

  // w4: exclusive folder, no opt-in -> folder stays and the report says why.
  const w4 = await post('/conversation-snapshot/workspace/delete', {
    workspaceId: 'w4', ack: true, removeFolder: false, deleteSnapshots: false,
  })
  assert.equal(w4.status, 200, JSON.stringify(w4.body))
  assert.equal(w4.body.report.folderMoved, false)
  assert.equal(existsSync(exclusiveC), true)
  assert.ok(w4.body.report.folderSkipped.some(row => samePath(row.path, exclusiveC) && row.reason === 'not-requested'))
  assert.deepEqual(host.calls.delete.at(-1), 's4')
  // DSH 0.4 list shape: the paused session task and the workspace-target task
  // are both removed; a different workspace's task is left alone.
  const remainingTasks = host.getScheduleTasks()
  assert.equal(remainingTasks.some(task => task.id === 'task-s4'), false)
  assert.equal(remainingTasks.some(task => task.id === 'task-w4'), false)
  assert.equal(remainingTasks.some(task => task.id === 'task-w2'), true)
})

test('v3 workspace delete treats its own subagent descendants as internal, not shared', async () => {
  const deleted = await post('/conversation-snapshot/workspace/delete', {
    workspaceId: 'w6', ack: true, removeFolder: true, deleteSnapshots: false, rollbackFirst: true,
  })
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body))
  const report = deleted.body.report
  assert.equal(report.ok, true, JSON.stringify(report.errors))
  assert.equal(report.aborted, false)
  assert.equal(report.folderMoved, true)
  assert.ok(report.folderMovedPaths.some(path => samePath(path, teamsDir)))
  assert.ok(report.sessions.some(row => row.id === 's-team-root'))
  assert.ok(report.sessions.some(row => row.id === 's-team-child' && row.cascade === true))
  assert.equal(existsSync(teamsDir), false)
  assert.equal(existsSync(join(home, 'sessions', 'proj', 's-team-root')), false)
  assert.equal(existsSync(join(home, 'sessions', 'proj', 's-team-child')), false)
  assert.equal(host.entities.some(row => row.id === 'w6'), false)
  assert.equal(host.getScheduleTasks().some(task => task.id === 'task-s-child'), false)
})

test('v3 workspace delete aborts before removing workspace or folder when a member is running', async () => {
  const deletesBefore = host.calls.delete.length
  const deleted = await post('/conversation-snapshot/workspace/delete', {
    workspaceId: 'w7', ack: true, removeFolder: true, deleteSnapshots: true,
  })
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body))
  const report = deleted.body.report
  assert.equal(report.ok, false)
  assert.equal(report.aborted, true)
  assert.ok(report.errors.some(error => /s-running/.test(error.message) && /运行/.test(error.message)))
  assert.equal(host.entities.some(row => row.id === 'w7'), true)
  assert.equal(host.calls.workspaceDelete.includes('w7'), false)
  assert.equal(host.calls.delete.length, deletesBefore)
  assert.equal(report.folderMoved, false)
  assert.equal(existsSync(runningDir), true)
  assert.equal(existsSync(join(home, 'sessions', 'proj', 's-running', 'session.v4.jsonl.zstd')), true)
})

test('v3 workspace delete failure preserves workspace, folder, untouched members and schedules', async () => {
  const deleted = await post('/conversation-snapshot/workspace/delete', {
    workspaceId: 'w8', ack: true, removeFolder: true, deleteSnapshots: true,
  })
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body))
  const report = deleted.body.report
  assert.equal(report.ok, false)
  assert.equal(report.aborted, true)
  assert.ok(report.errors.some(error => String(error.id) === 's-fail-1' && /simulated write-lock failure/.test(error.message)))
  assert.equal(host.entities.some(row => row.id === 'w8'), true)
  assert.equal(host.calls.workspaceDelete.includes('w8'), false)
  assert.equal(report.folderMoved, false)
  assert.equal(existsSync(failDir), true)
  assert.equal(existsSync(join(home, 'sessions', 'proj', 's-fail-1', 'session.v4.jsonl.zstd')), true)
  // The second member was preflighted but never touched after the first failure.
  assert.equal(existsSync(join(home, 'sessions', 'proj', 's-fail-2', 'session.v4.jsonl.zstd')), true)
  assert.equal(host.calls.delete.at(-1), 's-fail-1')
  assert.equal(host.calls.delete.includes('s-fail-2'), false)
  // Schedules are only removed after a successful official deletion.
  assert.equal(host.scheduleCalls.edit.some(call => call.id === 'task-s-fail-1'), false)
  assert.equal(host.getScheduleTasks().some(task => task.id === 'task-s-fail-1'), true)
})

test('v3 trash restore reattaches by recorded workspaceId; ambiguous legacy fallback stays ungrouped', async () => {
  // Delete s2 (member of w2) through the route, then restore its retained log.
  const removed = await post('/conversation-snapshot/delete/execute', {
    sessionId: 's2', confirmed: true, files: [join(sharedDir, 'created-by-s2.txt')], attachments: true, schedules: true,
  })
  assert.equal(removed.status, 200, JSON.stringify(removed.body))
  assert.deepEqual(host.calls.delete.at(-1), 's2')
  // The file in the shared directory is protected in ordinary workspace
  // deletion; here it is an explicit single-conversation delete, so it moves.
  assert.equal(existsSync(join(sharedDir, 'created-by-s2.txt')), false)
  const state1 = await request('GET', '/conversation-snapshot/state')
  const s2Log = state1.body.trash.find(row => row.kind === 'session-log' && row.sessionId === 's2')
  assert.ok(s2Log !== undefined)
  assert.equal(s2Log.workspaceId, 'w2')
  assert.equal(s2Log.retainedCopy, true)
  const restored = await post('/conversation-snapshot/trash/restore', { id: s2Log.id })
  assert.equal(restored.status, 200, JSON.stringify(restored.body))
  assert.equal(restored.body.attachReport.ok, true)
  assert.equal(restored.body.attached.workspaceId, 'w2')
  assert.equal(restored.body.attachReport.attached.source, 'recorded-workspace')
  assert.ok(host.entities.find(row => row.id === 'w2').sessionIds.includes('s2'))

  // An ungrouped session whose cwd is the shared directory cannot be guessed:
  // two workspaces own it, so the fallback reports ambiguity and leaves it out.
  const ambiguous = await post('/conversation-snapshot/session/attach', { sessionId: 's-alone' })
  assert.equal(ambiguous.status, 200)
  assert.equal(ambiguous.body.attached, null)
  assert.equal(ambiguous.body.attachReport.ok, false)
  assert.equal(ambiguous.body.attachReport.reason, 'ambiguous')
  assert.equal(host.entities.some(row => row.sessionIds.includes('s-alone')), false)
  // With an explicit workspaceId the attach succeeds.
  const attached = await post('/conversation-snapshot/session/attach', { sessionId: 's-alone', workspaceId: 'w2' })
  assert.equal(attached.status, 200)
  assert.equal(attached.body.attachReport.ok, true)
  assert.equal(attached.body.attached.workspaceId, 'w2')
  assert.ok(host.entities.find(row => row.id === 'w2').sessionIds.includes('s-alone'))

  // Simulate a legacy trash entry (no recorded workspaceId) for s-legacy: its
  // log says sharedDir, which two remaining workspaces own, so it must stay
  // ungrouped instead of guessing.
  const removedLegacy = await post('/conversation-snapshot/delete/execute', {
    sessionId: 's-legacy', confirmed: true, files: [], attachments: true, schedules: true,
  })
  assert.equal(removedLegacy.status, 200, JSON.stringify(removedLegacy.body))
  const state2 = await request('GET', '/conversation-snapshot/state')
  const legacyLog = state2.body.trash.find(row => row.kind === 'session-log' && row.sessionId === 's-legacy')
  assert.ok(legacyLog !== undefined)
  const metaPath = join(home, 'conversation-snapshot', 'trash', legacyLog.id, 'meta.json')
  const meta = JSON.parse(await readFile(metaPath, 'utf8'))
  delete meta.workspaceId
  await writeFile(metaPath, JSON.stringify(meta))
  const legacyRestore = await post('/conversation-snapshot/trash/restore', { id: legacyLog.id })
  assert.equal(legacyRestore.status, 200, JSON.stringify(legacyRestore.body))
  assert.equal(legacyRestore.body.attached, null)
  assert.equal(legacyRestore.body.attachReport.ok, false)
  assert.equal(legacyRestore.body.attachReport.reason, 'ambiguous')
  assert.equal(host.entities.some(row => row.sessionIds.includes('s-legacy')), false)
  // The record itself was restored (only the grouping is unknown).
  assert.equal(existsSync(join(home, 'sessions', 'proj', 's-legacy', 'session.v4.jsonl.zstd')), true)
})

test('v3 backup check route reports compatibility', async () => {
  const backupRoot = await makeDir('dsh-cs-v3h-backups-')
  const settings = await post('/conversation-snapshot/settings', { settings: { backupRoot } })
  assert.equal(settings.status, 200)
  const created = await post('/conversation-snapshot/backup/create', { name: 'route backup', includeApp: false })
  assert.equal(created.status, 200, JSON.stringify(created.body))
  const id = created.body.backup.id
  const check = await post('/conversation-snapshot/backup/check', { backupId: id })
  assert.equal(check.status, 200, JSON.stringify(check.body))
  assert.equal(check.body.compatibility.refused, false)
  assert.equal(check.body.compatibility.needsConfirm, false)
  assert.equal(check.body.manifest.schemaVersion, 2)
  // Mutate the manifest into a "newer than runtime" backup and verify refusal.
  const manifestPath = join(backupRoot, id, 'manifest.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  manifest.dshVersion = '9.9.0'
  await writeFile(manifestPath, JSON.stringify(manifest))
  const newer = await post('/conversation-snapshot/backup/check', { backupId: id })
  assert.equal(newer.status, 200)
  assert.equal(newer.body.compatibility.refused, true)
  assert.ok(newer.body.compatibility.issues.some(issue => issue.code === 'backup-newer-runtime'))
  const refused = await post('/conversation-snapshot/backup/restore', { backupId: id, confirmed: true })
  assert.equal(refused.status, 400)
  assert.equal(refused.body.code, 'backup-incompatible')
})
