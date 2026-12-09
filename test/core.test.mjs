import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'dsh-cs-home-'))

const { Store } = await import('../lib/store.js')
const { Jobs } = await import('../lib/jobs.js')
const { captureSnapshot, restoreSnapshot } = await import('../lib/snapshot.js')
const { walkTree } = await import('../lib/walk.js')
const { descendantsOf, extractTraces, ownershipFor } = await import('../lib/sessions.js')
const { buildDeletionPlan } = await import('../lib/scan.js')
const { cleanupDescendants, purgeDescendants, purgeSession, undoSession } = await import('../lib/purge.js')
const {
  inside, invalidateProtectedRoots, isProtectedPath, isPluginPath, pluginRoot, protectedRoots,
  resolveInside, sha256,
} = await import('../lib/util.js')
const { restoreAssets } = await import('../lib/backup.js')

const fakeCtx = { get: () => undefined, emit: () => {} }

/** Run a test against a private DSH_HOME, then restore the shared one. */
async function withTempHome(fn) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-cs-home-iso-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    return await fn(home)
  } finally {
    process.env.DSH_HOME = previous
  }
}

/** Fake host ctx: session list + readable events, nothing else. */
function sessionCtx(rows, eventsById = {}) {
  return {
    get(name) {
      if (name === 'sessionPersistence') {
        return {
          list: async () => rows.map(row => ({
            header: row,
            sizeBytes: 128,
            location: { path: join(process.env.DSH_HOME, 'sessions', 'proj', row.id, 'session.v4.jsonl.zstd') },
          })),
          open: async (id) => ({
            read: async () => ({ events: eventsById[id] ?? [] }),
            close: async () => {},
          }),
        }
      }
      return undefined
    },
    emit() {},
  }
}

async function seedSessions(home, rows, titles = {}) {
  for (const row of rows) {
    await mkdir(join(home, 'sessions', 'proj', row.id), { recursive: true })
    await writeFile(join(home, 'sessions', 'proj', row.id, 'session.v4.jsonl.zstd'), 'placeholder')
    if (typeof titles[row.id] === 'string') {
      await mkdir(join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true })
      await writeFile(
        join(home, 'storages', 'session_projcache', 'sessions', `${row.id}.json`),
        JSON.stringify({ version: 7, record: { rows: { title: { val: titles[row.id] } } } }),
      )
    }
  }
}

function writeEvent(absPath, time) {
  return {
    type: 'tool/call',
    time,
    data: { name: 'write', arguments: JSON.stringify({ file_path: absPath }) },
  }
}

async function makeWorkspace() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-cs-ws-'))
  await mkdir(join(root, 'sub'), { recursive: true })
  await writeFile(join(root, 'a.txt'), 'original-a')
  await writeFile(join(root, 'sub', 'b.txt'), 'original-b')
  await mkdir(join(root, 'node_modules'), { recursive: true })
  await writeFile(join(root, 'node_modules', 'dep.js'), 'dep')
  await mkdir(join(root, '.git'), { recursive: true })
  await writeFile(join(root, '.git', 'config'), 'git')
  return root
}

test('plugin own files are excluded from snapshots and backups', () => {
  assert.equal(isPluginPath(pluginRoot() + '\\client.js'), true)
  assert.equal(isPluginPath('C:\\work\\node_modules\\dsh-conversation-snapshot-restore-delete\\client.js'), true)
  assert.equal(isPluginPath('C:\\work\\notes.txt'), false)
})

test('offline restore assets resolve beside the package', () => {
  const assets = restoreAssets()
  assert.equal(existsSync(assets.helper), true)
  assert.equal(existsSync(assets.runner), true)
  assert.equal(existsSync(assets.progress), true)
})

test('walkTree honours excludes and reports dirs', async () => {
  const root = await makeWorkspace()
  const tree = await walkTree(root, { excludes: ['node_modules', '.git'], includeAll: false, maxFileBytes: 0 })
  const rels = tree.files.map(file => file.rel).sort()
  assert.deepEqual(rels, ['a.txt', 'sub/b.txt'])
  assert.ok(tree.dirs.includes('sub'))
  await rm(root, { recursive: true, force: true })
})

test('inside / resolveInside reject escapes', () => {
  const root = 'D:\\work\\demo'
  assert.equal(inside(root, 'D:\\work\\demo\\a.txt'), true)
  assert.equal(inside(root, 'D:\\work\\other\\a.txt'), false)
  assert.equal(resolveInside(root, '..\\other\\a.txt'), null)
  assert.equal(resolveInside(root, 'sub\\a.txt'), 'D:\\work\\demo\\sub\\a.txt')
})

test('store dedupes blobs by content hash', async () => {
  const store = new Store(fakeCtx)
  await store.open()
  const buffer = Buffer.from('same-content')
  const first = await store.putBlob(buffer)
  const second = await store.putBlob(buffer)
  assert.equal(first.hash, sha256(buffer))
  assert.equal(first.reused, false)
  assert.equal(second.reused, true)
  const back = await store.readBlob(first.hash)
  assert.equal(back.toString('utf8'), 'same-content')
})

test('snapshot capture and restore round-trips files', async () => {
  const root = await makeWorkspace()
  const store = new Store(fakeCtx)
  await store.open()
  const jobs = new Jobs()
  const session = { header: { id: 'session-test', cwd: root, createdAt: Date.now() } }
  const record = await captureSnapshot(fakeCtx, store, jobs, session, { reason: 'test' })
  assert.ok(record !== null)
  assert.equal(record.status, 'ready')
  assert.ok(record.files >= 2)
  assert.ok(!existsSync(join(store.root, 'manifests', `${record.id}.json`)) === false)

  await writeFile(join(root, 'a.txt'), 'changed-a')
  await rm(join(root, 'sub', 'b.txt'))
  await writeFile(join(root, 'created.txt'), 'new-file')

  const report = await restoreSnapshot(fakeCtx, store, jobs, record.id, { deleteCreated: true })
  assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'original-a')
  assert.equal(await readFile(join(root, 'sub', 'b.txt'), 'utf8'), 'original-b')
  assert.equal(existsSync(join(root, 'created.txt')), false)
  assert.equal(report.verified, true)
  await rm(root, { recursive: true, force: true })
})

test('extractTraces finds written paths, presentations and attachments', () => {
  const events = [
    { type: 'tool/call', time: 1000, data: { name: 'write', arguments: JSON.stringify({ file_path: 'a.txt' }) } },
    { type: 'tool/call', time: 2000, data: { name: 'edit', arguments: JSON.stringify({ file_path: 'b.txt', old_string: 'x', new_string: 'y' }) } },
    { type: 'tool/call', time: 2500, data: { name: 'bash', arguments: '{"command":"ls"}' } },
    { type: 'deliverables/presented', time: 3000, data: { path: 'out/report.md' } },
    { type: 'tool/call', time: 3100, data: { name: 'read', arguments: JSON.stringify({ file_path: 'a.txt', attachmentId: 'sha256:abcdefabcdefabcdef' }) } },
  ]
  const traces = extractTraces(events)
  assert.deepEqual(traces.writes.map(row => row.path).sort(), ['a.txt', 'b.txt'])
  assert.deepEqual(traces.presents, ['out/report.md'])
  assert.ok(traces.attachments.has('sha256:abcdefabcdefabcdef'))
  assert.equal(traces.shellCalls, 1)
  assert.equal(traces.endTime, 3100)
})

// ── subagent conversations / cascade / trash ownership ──────────────────────

test('descendantsOf builds the subagent tree and never loops', () => {
  const sessions = [
    { id: 'main', createdAt: 1, origin: null, parentSession: null },
    { id: 'child-a', createdAt: 2, origin: 'subagent', parentSession: 'main' },
    { id: 'child-b', createdAt: 3, origin: 'subagent', parentSession: 'main' },
    { id: 'grand', createdAt: 4, origin: 'subagent', parentSession: 'child-a' },
    { id: 'cycle-a', createdAt: 5, origin: 'subagent', parentSession: 'cycle-b' },
    { id: 'cycle-b', createdAt: 6, origin: 'subagent', parentSession: 'cycle-a' },
    { id: 'plain', createdAt: 7, origin: null, parentSession: null },
  ]
  const rows = descendantsOf(sessions, 'main')
  assert.deepEqual(rows.map(row => row.id), ['child-a', 'child-b', 'grand'])
  assert.equal(rows.find(row => row.id === 'grand').depth, 2)
  assert.deepEqual(descendantsOf(sessions, 'cycle-a').map(row => row.id), ['cycle-b'])
  assert.equal(descendantsOf(sessions, 'plain').length, 0)
})

test('ownershipFor reports the parent and root conversation of a subagent', async () => {
  await withTempHome(async (home) => {
    const rows = [
      { id: 'session-main', cwd: 'D:\\ws', createdAt: 1, origin: null, parentSession: null },
      { id: 'session-child', cwd: 'D:\\ws', createdAt: 2, origin: 'subagent', parentSession: 'session-main' },
      { id: 'session-grand', cwd: 'D:\\ws', createdAt: 3, origin: 'subagent', parentSession: 'session-child' },
    ]
    await seedSessions(home, rows, {
      'session-main': '主对话',
      'session-child': '子对话',
      'session-grand': '孙对话',
    })
    const ctx = sessionCtx(rows)
    const child = await ownershipFor(ctx, 'session-child')
    assert.equal(child.title, '子对话')
    assert.equal(child.isSubagent, true)
    assert.equal(child.parentSessionId, 'session-main')
    assert.equal(child.parentTitle, '主对话')
    assert.equal(child.rootSessionId, 'session-main')
    assert.equal(child.rootTitle, '主对话')
    assert.equal(child.depth, 1)
    const grand = await ownershipFor(ctx, 'session-grand')
    assert.equal(grand.parentTitle, '子对话')
    assert.equal(grand.rootTitle, '主对话')
    assert.equal(grand.depth, 2)
    const main = await ownershipFor(ctx, 'session-main')
    assert.equal(main.isSubagent, false)
    assert.equal(main.rootSessionId, 'session-main')
  })
})

test('index.json migrates from version 1 to version 2', async () => {
  await withTempHome(async (home) => {
    const dataRoot = join(home, 'conversation-snapshot')
    await mkdir(dataRoot, { recursive: true })
    await writeFile(join(dataRoot, 'index.json'), JSON.stringify({
      version: 1,
      settings: { keepDays: 3, excludes: ['.git'] },
      workspaces: {
        w1: {
          path: 'D:\\old-ws',
          snapshots: [{ id: 'snap-1', sessionId: 'session-1', workspacePath: 'D:\\old-ws', createdAt: 1 }],
        },
      },
      sessions: { 'session-1': { snapshotId: 'snap-1', createdAt: 1 } },
      backups: [],
    }))
    const store = new Store(fakeCtx)
    await store.open()
    assert.equal(store.index.version, 2)
    assert.equal(store.index.settings.keepDays, 3)
    assert.deepEqual(store.index.settings.excludes, ['.git'])
    assert.deepEqual(store.index.cascadeLog, [])
    assert.equal(store.index.workspaces.w1.snapshots[0].id, 'snap-1')
    assert.equal(store.index.sessions['session-1'].snapshotId, 'snap-1')
    const raw = JSON.parse(await readFile(join(dataRoot, 'index.json'), 'utf8'))
    assert.equal(raw.version, 2)
    assert.ok(Array.isArray(raw.cascadeLog))
  })
})

test('trash entries keep ownership fields and old entries still list', async () => {
  await withTempHome(async (home) => {
    const store = new Store(fakeCtx)
    await store.open()
    const file = join(home, 'created.txt')
    await writeFile(file, 'x')
    await store.trashAdd(file, 'created-file', {
      name: 'created',
      sessionId: 'session-child',
      title: '子对话',
      isSubagent: true,
      parentSessionId: 'session-main',
      parentTitle: '主对话',
      rootSessionId: 'session-main',
      rootTitle: '主对话',
      cascadeChildren: [{ id: 'session-child', title: '子对话' }],
    })
    const legacyDir = join(store.trashRoot, 't-legacy')
    await mkdir(legacyDir, { recursive: true })
    await writeFile(join(legacyDir, 'meta.json'), JSON.stringify({
      id: 't-legacy', kind: 'session-log', origin: 'D:\\old', at: '2020-01-01T00:00:00.000Z', size: 0, name: 'old',
    }))
    const rows = await store.trashList()
    assert.equal(rows.length, 2)
    const own = rows.find(row => row.sessionId === 'session-child')
    assert.equal(own.isSubagent, true)
    assert.equal(own.parentSessionId, 'session-main')
    assert.equal(own.parentTitle, '主对话')
    assert.equal(own.rootSessionId, 'session-main')
    assert.deepEqual(own.cascadeChildren, [{ id: 'session-child', title: '子对话' }])
    const legacy = rows.find(row => row.id === 't-legacy')
    assert.equal(legacy.sessionId, undefined)
    assert.equal(legacy.parentTitle, undefined)
  })
})

test('deletion plan lists cascade children and ignores the tree when judging shared files', async () => {
  await withTempHome(async (home) => {
    const cwd = await mkdtemp(join(tmpdir(), 'dsh-cs-cascade-ws-'))
    const mainFile = join(cwd, 'main.txt')
    const childFile = join(cwd, 'child.txt')
    await writeFile(mainFile, 'main')
    await writeFile(childFile, 'child')
    const now = Date.now()
    const rows = [
      { id: 'session-main', cwd, createdAt: now - 3000, origin: null, parentSession: null },
      { id: 'session-child', cwd, createdAt: now - 2000, origin: 'subagent', parentSession: 'session-main' },
      { id: 'session-other', cwd, createdAt: now - 1000, origin: null, parentSession: null },
    ]
    await seedSessions(home, rows, { 'session-main': '主对话', 'session-child': '子对话' })
    const events = {
      'session-main': [writeEvent(mainFile, now), writeEvent(childFile, now)],
      'session-child': [writeEvent(childFile, now)],
      'session-other': [writeEvent(mainFile, now)],
    }
    const ctx = sessionCtx(rows, events)
    const store = new Store(ctx)
    await store.open()
    const plan = await buildDeletionPlan(ctx, store, 'session-main')
    assert.equal(plan.cascade.count, 1)
    assert.equal(plan.cascade.children[0].id, 'session-child')
    assert.equal(plan.cascade.children[0].title, '子对话')
    assert.ok(plan.files.shared.some(row => row.path.toLowerCase().endsWith('main.txt')))
    assert.ok(plan.files.created.some(row => row.path.toLowerCase().endsWith('child.txt')))
    const treeIds = ['session-main', 'session-child']
    const childPlan = await buildDeletionPlan(ctx, store, 'session-child', { treeIds, cascadeChildren: false })
    assert.equal(childPlan.cascade.count, 0)
    assert.ok(childPlan.files.created.some(row => row.path.toLowerCase().endsWith('child.txt')))
    const withoutTree = await buildDeletionPlan(ctx, store, 'session-child', { cascadeChildren: false })
    assert.ok(withoutTree.files.shared.some(row => row.path.toLowerCase().endsWith('child.txt')))
    await rm(cwd, { recursive: true, force: true })
  })
})

test('purgeDescendants moves subagent records and files to owned trash entries', async () => {
  await withTempHome(async (home) => {
    const cwd = await mkdtemp(join(tmpdir(), 'dsh-cs-cascade-ws-'))
    const mainFile = join(cwd, 'main-created.txt')
    const childFile = join(cwd, 'child-created.txt')
    await writeFile(mainFile, 'main')
    await writeFile(childFile, 'child')
    const now = Date.now()
    const rows = [
      { id: 'session-main', cwd, createdAt: now - 3000, origin: null, parentSession: null },
      { id: 'session-child', cwd, createdAt: now - 2000, origin: 'subagent', parentSession: 'session-main' },
    ]
    await seedSessions(home, rows, { 'session-main': '主对话', 'session-child': '子对话' })
    const events = {
      'session-main': [writeEvent(mainFile, now)],
      'session-child': [writeEvent(childFile, now)],
    }
    const ctx = sessionCtx(rows, events)
    const store = new Store(ctx)
    await store.open()
    const jobs = new Jobs()
    const report = await purgeDescendants(ctx, store, jobs, 'session-main', { rootTitle: '主对话' })
    assert.equal(report.count, 1)
    assert.equal(report.children.length, 1)
    assert.equal(report.children[0].id, 'session-child')
    assert.equal(report.children[0].ok, true)
    assert.equal(existsSync(join(home, 'sessions', 'proj', 'session-child')), false)
    assert.equal(existsSync(join(home, 'storages', 'session_projcache', 'sessions', 'session-child.json')), false)
    assert.equal(existsSync(join(home, 'sessions', 'proj', 'session-main')), true)
    const trash = await store.trashList()
    const log = trash.find(row => row.kind === 'session-log' && row.sessionId === 'session-child')
    assert.ok(log !== undefined)
    assert.equal(log.isSubagent, true)
    assert.equal(log.title, '子对话')
    assert.equal(log.parentTitle, '主对话')
    assert.equal(log.rootSessionId, 'session-main')
    const file = trash.find(row => row.kind === 'created-file' && row.sessionId === 'session-child')
    assert.ok(file !== undefined)
    assert.equal(file.isSubagent, true)
    const audit = store.index.cascadeLog.at(-1)
    assert.equal(audit.rootSessionId, 'session-main')
    assert.equal(audit.reason, 'delete')
    assert.equal(audit.children.length, 1)
    await rm(cwd, { recursive: true, force: true })
  })
})

test('cleanupDescendants moves subagent records to trash with parent attribution', async () => {
  await withTempHome(async (home) => {
    const rows = [
      { id: 'session-main', cwd: 'D:\\ws', createdAt: 1, origin: null, parentSession: null },
      { id: 'session-child', cwd: 'D:\\ws', createdAt: 2, origin: 'subagent', parentSession: 'session-main' },
    ]
    await seedSessions(home, rows, { 'session-main': '主对话', 'session-child': '子对话' })
    const ctx = sessionCtx(rows)
    const store = new Store(ctx)
    await store.open()
    const jobs = new Jobs()
    const report = await cleanupDescendants(ctx, store, jobs, 'session-main', '主对话')
    assert.equal(report.count, 1)
    assert.equal(report.children[0].id, 'session-child')
    assert.equal(existsSync(join(home, 'sessions', 'proj', 'session-child')), false)
    assert.equal(existsSync(join(home, 'sessions', 'proj', 'session-main')), true)
    const trash = await store.trashList()
    const log = trash.find(row => row.kind === 'session-log' && row.sessionId === 'session-child')
    assert.ok(log !== undefined)
    assert.equal(log.isSubagent, true)
    assert.equal(log.parentTitle, '主对话')
    const audit = store.index.cascadeLog.at(-1)
    assert.equal(audit.reason, 'rollback')
    assert.equal(audit.rootSessionId, 'session-main')
    assert.equal(audit.children.length, 1)
  })
})

test('snapshot rollback deletes the subagent conversations too', async () => {
  await withTempHome(async (home) => {
    const cwd = await mkdtemp(join(tmpdir(), 'dsh-cs-rollback-ws-'))
    await writeFile(join(cwd, 'keep.txt'), 'original')
    const store = new Store(fakeCtx)
    await store.open()
    const jobs = new Jobs()
    const session = { header: { id: 'session-main', cwd, createdAt: Date.now() } }
    const record = await captureSnapshot(fakeCtx, store, jobs, session, { reason: 'test' })
    assert.ok(record !== null)
    await writeFile(join(cwd, 'created-after.txt'), 'created after snapshot')
    const rows = [
      { id: 'session-main', cwd, createdAt: Date.now() - 3000, origin: null, parentSession: null },
      { id: 'session-child', cwd, createdAt: Date.now() - 2000, origin: 'subagent', parentSession: 'session-main' },
    ]
    await seedSessions(home, rows, { 'session-main': '主对话', 'session-child': '子对话' })
    const ctx = sessionCtx(rows)
    const undone = await undoSession(ctx, store, jobs, record.id)
    assert.equal(undone.cascade.count, 1)
    assert.equal(undone.cascade.children[0].id, 'session-child')
    assert.equal(existsSync(join(home, 'sessions', 'proj', 'session-child')), false)
    assert.equal(existsSync(join(home, 'sessions', 'proj', 'session-main')), false)
    assert.equal(existsSync(join(cwd, 'created-after.txt')), false)
    assert.equal(await readFile(join(cwd, 'keep.txt'), 'utf8'), 'original')
    const trash = await store.trashList()
    const created = trash.find(row => row.kind === 'restore-created')
    assert.ok(created !== undefined)
    assert.equal(created.sessionId, 'session-main')
    assert.equal(created.title, '主对话')
    const childLog = trash.find(row => row.kind === 'session-log' && row.sessionId === 'session-child')
    assert.ok(childLog !== undefined)
    assert.equal(childLog.isSubagent, true)
    assert.equal(childLog.parentTitle, '主对话')
    const audit = store.index.cascadeLog.at(-1)
    assert.equal(audit.reason, 'rollback')
    assert.equal(audit.children.length, 1)
    await rm(cwd, { recursive: true, force: true })
  })
})

// ── client UI: mini React renderer (no browser needed) ─────────────────────

test('client UI nests subagent conversations in the dropdown and groups the trash by conversation', async () => {
  const sessionsFixture = [
    {
      id: 'm1', title: '主对话', cwd: 'D:/ws', workspacePath: 'D:/ws', createdAt: 3,
      sizeBytes: 200, origin: null, parentSession: null, isSubagent: false, live: false, archived: false,
    },
    {
      id: 'c1', title: '子对话一', cwd: 'D:/ws', workspacePath: 'D:/ws', createdAt: 4,
      sizeBytes: 100, origin: 'subagent', parentSession: 'm1', isSubagent: true, live: false, archived: false,
    },
    {
      id: 'c2', title: '子对话二', cwd: 'D:/ws', workspacePath: 'D:/ws', createdAt: 5,
      sizeBytes: 90, origin: 'subagent', parentSession: 'm1', isSubagent: true, live: false, archived: false,
    },
    {
      id: 'o1', title: '孤立子对话', cwd: 'D:/ws', workspacePath: 'D:/ws', createdAt: 6,
      sizeBytes: 80, origin: 'subagent', parentSession: 'gone-parent', isSubagent: true, live: false, archived: false,
    },
  ]
  const trashFixture = [
    {
      id: 't1', kind: 'session-log', sessionId: 'm1', title: '主对话', origin: 'C:/home/sessions/m1',
      at: '2026-01-01T00:00:00.000Z', size: 0, cascadeChildren: [{ id: 'c1', title: '子对话一' }],
    },
    {
      id: 't2', kind: 'created-file', sessionId: 'm1', title: '主对话', origin: 'D:/ws/a.txt',
      at: '2026-01-01T00:00:01.000Z', size: 10,
    },
    {
      id: 't3', kind: 'session-log', sessionId: 'c1', title: '子对话一', isSubagent: true,
      parentSessionId: 'm1', parentTitle: '主对话', rootSessionId: 'm1', rootTitle: '主对话',
      origin: 'C:/home/sessions/c1', at: '2026-01-01T00:00:02.000Z', size: 0,
    },
    {
      id: 't4', kind: 'attachment', sessionId: 'c1', title: '子对话一', isSubagent: true,
      parentTitle: '主对话', rootSessionId: 'm1', rootTitle: '主对话',
      origin: 'C:/home/attachments/x', at: '2026-01-01T00:00:03.000Z', size: 5,
    },
    {
      id: 't5', kind: 'session-log', origin: 'D:/old/session', at: '2020-01-01T00:00:00.000Z', size: 0,
    },
    {
      id: 't6', kind: 'workspace-folder', groupKind: 'workspace', workspaceId: 'w1',
      workspaceTitle: '演示工作区', origin: 'D:/ws', at: '2026-01-01T00:00:04.000Z', size: 0,
    },
  ]
  const statePayload = {
    ok: true, version: '0.1.0', settings: {}, sessions: sessionsFixture, snapshots: [],
    trash: trashFixture,
    cascadeLog: [{
      at: '2026-01-01T00:00:00.000Z', reason: 'delete', rootSessionId: 'm1', rootTitle: '主对话',
      children: [{ id: 'c1', title: '子对话一' }], removed: 2, errors: 0,
    }],
    backups: [], jobs: [], lastRestore: null, dataDir: '', backupRoot: '', autoCleanupHours: 24,
  }
  const planPayload = {
    session: { id: 'm1', title: '主对话', cwd: 'D:/ws', createdAt: 3, origin: null, parentSession: null },
    cascade: {
      count: 2,
      children: [
        { id: 'c1', title: '子对话一', createdAt: 4, parentSession: 'm1', depth: 1 },
        { id: 'c2', title: '子对话二', createdAt: 5, parentSession: 'm1', depth: 1 },
      ],
    },
    records: { directories: ['dir'], projcache: null, workspaceIds: [], schedules: [] },
    files: { created: [], modified: [], shared: [], delivered: [], scanned: [] },
    attachments: { ids: [], objects: [] },
    totals: { files: 0, bytes: 0, records: 1, attachments: 0 },
    warnings: [],
  }
  const jsonResponse = (body) => ({ ok: true, status: 200, statusText: 'OK', json: async () => body })

  const previousWindow = globalThis.window
  const previousDocument = globalThis.document
  const previousFetch = globalThis.fetch
  const previousInterval = globalThis.setInterval
  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const registered = new Map()
  const instances = new Map()
  let dirty = true
  let currentInstance = null
  let hookIndex = 0
  let pendingEffects = []
  let tree = null

  const depsEqual = (a, b) => Array.isArray(a) && Array.isArray(b)
    && a.length === b.length && a.every((value, index) => Object.is(value, b[index]))
  const ReactStub = {
    createElement(type, props, ...children) {
      const flat = []
      for (const child of children) {
        if (Array.isArray(child)) flat.push(...child)
        else flat.push(child)
      }
      return {
        type,
        key: props?.key,
        props: {
          ...(props ?? {}),
          children: flat.filter(child => child !== null && child !== undefined && typeof child !== 'boolean'),
        },
      }
    },
    useState(initial) {
      const instance = currentInstance
      const index = hookIndex++
      let slot = instance.slots[index]
      if (slot === undefined) {
        slot = { kind: 'state', value: typeof initial === 'function' ? initial() : initial }
        instance.slots[index] = slot
      }
      if (slot.kind !== 'state') throw new Error(`hook kind mismatch at ${index}`)
      const set = (next) => {
        const value = typeof next === 'function' ? next(slot.value) : next
        if (Object.is(value, slot.value)) return
        slot.value = value
        dirty = true
      }
      return [slot.value, set]
    },
    useEffect(fn, deps) {
      const instance = currentInstance
      const index = hookIndex++
      const slot = instance.slots[index]
      if (slot === undefined) {
        instance.slots[index] = { kind: 'effect', deps, fn }
        pendingEffects.push(fn)
      } else {
        if (slot.kind !== 'effect') throw new Error(`hook kind mismatch at ${index}`)
        if (!depsEqual(slot.deps, deps)) {
          slot.deps = deps
          slot.fn = fn
          pendingEffects.push(fn)
        }
      }
    },
    useCallback(fn, deps) {
      const instance = currentInstance
      const index = hookIndex++
      const slot = instance.slots[index]
      if (slot === undefined) {
        instance.slots[index] = { kind: 'callback', deps, fn }
        return fn
      }
      if (slot.kind !== 'callback') throw new Error(`hook kind mismatch at ${index}`)
      if (!depsEqual(slot.deps, deps)) {
        slot.deps = deps
        slot.fn = fn
      }
      return slot.fn
    },
  }

  const expand = (node, path) => {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return node
    if (Array.isArray(node)) return node.map((child, index) => expand(child, `${path}[${index}]`))
    if (typeof node.type === 'function') {
      const name = node.type.name || node.type.displayName || 'Anonymous'
      const key = `${path}|${name}`
      const instance = instances.get(key) ?? { slots: [] }
      instances.set(key, instance)
      const previous = currentInstance
      currentInstance = instance
      hookIndex = 0
      let rendered
      try {
        rendered = node.type(node.props)
      } finally {
        currentInstance = previous
      }
      return expand(rendered, `${path}>${name}`)
    }
    const children = node.props?.children
    if (children !== undefined) {
      return { ...node, props: { ...node.props, children: expand(children, `${path}<`) } }
    }
    return node
  }

  const render = () => {
    let guard = 0
    while (dirty) {
      dirty = false
      pendingEffects = []
      tree = expand({ type: registered.get('settings.section'), props: {} }, 'root')
      const effects = pendingEffects
      pendingEffects = []
      for (const effect of effects) effect()
      guard += 1
      if (guard > 80) throw new Error('render loop did not settle')
    }
    return tree
  }
  const textOf = (node) => {
    if (node === null || node === undefined || typeof node === 'boolean') return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(textOf).join('')
    return textOf(node.props?.children)
  }
  const findAll = (node, predicate, out = []) => {
    if (node === null || node === undefined || typeof node !== 'object') return out
    if (Array.isArray(node)) {
      for (const child of node) findAll(child, predicate, out)
      return out
    }
    if (predicate(node)) out.push(node)
    findAll(node.props?.children, predicate, out)
    return out
  }
  const findButton = (text) => findAll(tree, node => node?.type === 'button' && textOf(node).trim() === text)[0]
  const click = (text) => {
    const button = findButton(text)
    assert.ok(button !== undefined, `button not found: ${text}`)
    button.props.onClick({})
  }
  const waitFor = async (predicate, label) => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      render()
      if (predicate(tree)) return
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    throw new Error(`UI did not reach: ${label}`)
  }

  const makeElement = (tagName) => ({
    tagName, style: {}, dataset: {}, children: [], isConnected: false, className: '', textContent: '',
    appendChild(child) { this.children.push(child) },
    append(...items) { this.children.push(...items) },
    remove() {},
    setAttribute() {},
    focus() {},
  })
  const documentStub = {
    head: makeElement('head'),
    body: makeElement('body'),
    createElement: tag => makeElement(tag),
    querySelector: () => null,
  }
  let client = null
  const fakeWindow = {
    __ModuleLoader__: {
      load(definition) {
        client = definition.factory((name) => {
          if (name === 'react') return ReactStub
          throw new Error(`unexpected require: ${name}`)
        })
      },
    },
    setTimeout: () => 0,
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false }),
    location: { reload() {} },
    dispatchEvent() { return true },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  }
  try {
    Object.defineProperty(globalThis, 'window', { value: fakeWindow, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'navigator', { value: { language: 'zh-CN' }, configurable: true })
    globalThis.document = documentStub
    globalThis.setInterval = () => 0
    globalThis.fetch = async (url) => {
      const target = String(url)
      if (target.endsWith('/conversation-snapshot/state')) return jsonResponse(statePayload)
      if (target.endsWith('/conversation-snapshot/jobs')) return jsonResponse({ ok: true, jobs: [] })
      if (target.endsWith('/conversation-snapshot/delete/scan')) {
        return jsonResponse({ ok: true, jobId: 'job-1', plan: planPayload, suggestion: null })
      }
      return jsonResponse({ ok: false, error: `unexpected ${target}` })
    }
    const clientUrl = new URL('../client.js', import.meta.url)
    clientUrl.searchParams.set('ui-test', String(Date.now()))
    await import(clientUrl.href)
    assert.ok(client !== null && typeof client.apply === 'function')

    const slots = {
      inject(_name, fn) { fn(); return () => {} },
      register(spec, component) { registered.set(spec.name, component); return () => {} },
    }
    client.apply({
      slots,
      contextMenus: { register: () => () => {} },
      shortcuts: { register: () => () => {} },
      effect(fn) {
        const dispose = fn()
        return () => { try { dispose?.() } catch { /* gone */ } }
      },
    })
    assert.equal(typeof registered.get('settings.section'), 'function')

    await waitFor(root => findButton('删除对话') !== undefined, 'settings tabs')
    click('删除对话')
    await waitFor(root => findAll(root, node => node?.type === 'select').length === 1, 'delete tab')

    const select = findAll(tree, node => node?.type === 'select')[0]
    const options = findAll(select, node => node?.type === 'option')
    const byValue = (value) => options.find(option => option.props.value === value)
    const mainOption = byValue('m1')
    const childOne = byValue('c1')
    const childTwo = byValue('c2')
    assert.ok(mainOption !== undefined)
    assert.ok(childOne !== undefined)
    assert.ok(childTwo !== undefined)
    assert.ok(textOf(mainOption).includes('2 个子对话'), textOf(mainOption))
    assert.ok(textOf(childOne).startsWith('　└─ 子对话：'), textOf(childOne))
    assert.ok(textOf(childOne).includes('子对话一'))
    assert.ok(options.indexOf(mainOption) < options.indexOf(childOne))
    assert.ok(options.indexOf(childOne) < options.indexOf(childTwo))
    const orphanGroups = findAll(tree, node => node?.type === 'optgroup')
    assert.equal(orphanGroups.length, 1)
    assert.equal(orphanGroups[0].props.label, '孤立子对话（原父对话已不在列表）')
    const orphanOption = findAll(orphanGroups[0], node => node?.type === 'option')[0]
    assert.ok(orphanOption !== undefined)
    assert.ok(textOf(orphanOption).includes('原父对话已不在列表'))

    select.props.onChange({ target: { value: 'c1' } })
    await waitFor(root => textOf(root).includes('这是子智能体对话，跟随主对话'), 'subagent relation hint')

    const selectAgain = findAll(tree, node => node?.type === 'select')[0]
    selectAgain.props.onChange({ target: { value: 'm1' } })
    await waitFor(root => findAll(root, node => node?.type === 'select').length === 1, 'selection reset')
    click('扫描')
    await waitFor(root => textOf(root).includes('跟随本对话的子对话'), 'cascade list in delete plan')
    assert.ok(textOf(tree).includes('将同时删除 2 个子对话'))

    click('对话回收站')
    await waitFor(root => findAll(root, node => node?.type === 'tr').length > 0, 'trash tab')
    const groupRows = findAll(tree, node => node?.type === 'tr'
      && String(node.props?.className ?? '').includes('dcs-trashGroup'))
    const groupTexts = groupRows.map(textOf)
    assert.ok(groupTexts.some(text => text.includes('已删除的对话《主对话》')), groupTexts.join(' | '))
    assert.ok(groupTexts.some(text => text.includes('工作区《演示工作区》')))
    assert.ok(groupTexts.some(text => text.includes('未知对话')))
    const subRows = findAll(tree, node => node?.type === 'tr'
      && String(node.props?.className ?? '').includes('dcs-trashSubGroup'))
    assert.equal(subRows.length, 1)
    assert.ok(textOf(subRows[0]).includes('子对话《子对话一》 · 属于《主对话》'), textOf(subRows[0]))
    const subItemRows = findAll(tree, node => node?.type === 'tr'
      && String(node.props?.className ?? '').includes('dcs-trashItemSub'))
    assert.ok(subItemRows.length >= 1)
    assert.ok(textOf(tree).includes('删除这个对话时，一并删除了 1 个子对话'))
    assert.ok(textOf(tree).includes('最近级联'))
  } finally {
    Object.defineProperty(globalThis, 'window', { value: previousWindow, configurable: true, writable: true })
    globalThis.document = previousDocument
    globalThis.fetch = previousFetch
    globalThis.setInterval = previousInterval
    if (previousNavigator === undefined) delete globalThis.navigator
    else Object.defineProperty(globalThis, 'navigator', previousNavigator)
  }
})

// ── rollback safety: preview, traced files, caps, batches, protected roots ──

test('restore preview explains created files and keeps them by default', async () => {
  await withTempHome(async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'dsh-cs-keep-ws-'))
    await writeFile(join(cwd, 'keep.txt'), 'original')
    const store = new Store(fakeCtx)
    await store.open()
    const jobs = new Jobs()
    const session = { header: { id: 'session-keep', cwd, createdAt: Date.now() } }
    const record = await captureSnapshot(fakeCtx, store, jobs, session, { reason: 'test' })
    assert.ok(record !== null)
    await mkdir(join(cwd, 'sub'), { recursive: true })
    await writeFile(join(cwd, 'created-a.txt'), 'a')
    await writeFile(join(cwd, 'sub', 'created-b.txt'), 'b')

    const preview = await restoreSnapshot(fakeCtx, store, jobs, record.id, { previewOnly: true })
    assert.equal(preview.restoreCount, 0)
    assert.equal(preview.created.count, 2)
    assert.ok(preview.created.bytes > 0)
    assert.equal(preview.created.topDirs.length, 2)
    assert.deepEqual(preview.created.sample.slice().sort(), ['created-a.txt', 'sub/created-b.txt'])
    assert.equal(preview.deleted.length, 0)
    assert.ok(preview.created.limits.maxFiles > 0)
    assert.equal(preview.created.limits.exceeds, false)

    const report = await restoreSnapshot(fakeCtx, store, jobs, record.id)
    assert.equal(existsSync(join(cwd, 'created-a.txt')), true)
    assert.equal(existsSync(join(cwd, 'sub', 'created-b.txt')), true)
    assert.equal(report.deleted.length, 0)
    assert.equal(report.created.count, 2)
    assert.ok(report.skipped.some(row => row.reason === 'kept-created'))
    await rm(cwd, { recursive: true, force: true })
  })
})

test('rollback only deletes files traced from the conversation, not unrelated ones', async () => {
  await withTempHome(async (home) => {
    const cwd = await mkdtemp(join(tmpdir(), 'dsh-cs-tracked-ws-'))
    await writeFile(join(cwd, 'keep.txt'), 'original')
    const store = new Store(fakeCtx)
    await store.open()
    const jobs = new Jobs()
    const sessionId = 'session-tracked'
    const session = { header: { id: sessionId, cwd, createdAt: Date.now() } }
    const record = await captureSnapshot(fakeCtx, store, jobs, session, { reason: 'test' })
    assert.ok(record !== null)
    const created = join(cwd, 'report.md')
    const unrelated = join(cwd, 'unrelated.txt')
    await writeFile(created, 'report')
    await writeFile(unrelated, 'unrelated')

    const rows = [{ id: sessionId, cwd, createdAt: Date.now() - 1000, origin: null, parentSession: null }]
    await seedSessions(home, rows)
    const ctx = sessionCtx(rows, { [sessionId]: [writeEvent(created, Date.now())] })
    const trackingStore = new Store(ctx)
    await trackingStore.open()
    const report = await restoreSnapshot(ctx, trackingStore, new Jobs(), record.id, { deleteCreated: true })
    assert.equal(report.created.mode, 'tracked')
    assert.equal(report.created.count, 1)
    assert.equal(report.created.sample[0], 'report.md')
    assert.equal(existsSync(created), false)
    assert.equal(existsSync(unrelated), true)
    assert.ok(report.created.untracked >= 1)
    const trash = await trackingStore.trashList()
    assert.equal(trash.length, 1)
    assert.equal(trash[0].kind, 'restore-created')
    assert.equal(trash[0].sessionId, sessionId)
    await rm(cwd, { recursive: true, force: true })
  })
})

test('rollback keeps tracked files whose mtime predates the snapshot', async () => {
  await withTempHome(async (home) => {
    const cwd = await mkdtemp(join(tmpdir(), 'dsh-cs-gate-ws-'))
    const store = new Store(fakeCtx)
    await store.open()
    const jobs = new Jobs()
    const sessionId = 'session-old'
    const session = { header: { id: sessionId, cwd, createdAt: Date.now() } }
    const record = await captureSnapshot(fakeCtx, store, jobs, session, { reason: 'test' })
    assert.ok(record !== null)
    const old = join(cwd, 'old.txt')
    await writeFile(old, 'old')
    const stamp = new Date(record.createdAt - 60 * 60 * 1000)
    await utimes(old, stamp, stamp)

    const rows = [{ id: sessionId, cwd, createdAt: Date.now() - 1000 }]
    await seedSessions(home, rows)
    const ctx = sessionCtx(rows, { [sessionId]: [writeEvent(old, Date.now())] })
    const trackingStore = new Store(ctx)
    await trackingStore.open()
    const report = await restoreSnapshot(ctx, trackingStore, new Jobs(), record.id, { deleteCreated: true })
    assert.equal(report.created.count, 0)
    assert.equal(report.created.retainedOlder, 1)
    assert.equal(existsSync(old), true)
    assert.equal(report.deleted.length, 0)
    await rm(cwd, { recursive: true, force: true })
  })
})

test('rollback refuses to delete above the configured limit', async () => {
  await withTempHome(async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'dsh-cs-limit-ws-'))
    const store = new Store(fakeCtx)
    await store.open()
    await store.updateSettings({ restoreMaxDelete: 1 })
    assert.equal(store.settings.restoreMaxDelete, 1)
    const jobs = new Jobs()
    const session = { header: { id: 'session-limit', cwd, createdAt: Date.now() } }
    const record = await captureSnapshot(fakeCtx, store, jobs, session, { reason: 'test' })
    assert.ok(record !== null)
    const first = join(cwd, 'one.txt')
    const second = join(cwd, 'two.txt')
    await writeFile(first, '1')
    await writeFile(second, '2')

    await assert.rejects(
      restoreSnapshot(fakeCtx, store, jobs, record.id, { deleteCreated: true }),
      (error) => {
        assert.equal(error.code, 'restore-limit')
        assert.match(error.message, /上限/)
        assert.ok(error.details.created.count >= 2)
        return true
      },
    )
    assert.equal(existsSync(first), true)
    assert.equal(existsSync(second), true)
    assert.equal((await store.trashList()).length, 0)
    const report = await restoreSnapshot(fakeCtx, store, jobs, record.id)
    assert.equal(report.created.count, 2)
    await rm(cwd, { recursive: true, force: true })
  })
})

test('rollback batches many created files into one restorable trash entry', async () => {
  await withTempHome(async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'dsh-cs-batch-ws-'))
    const store = new Store(fakeCtx)
    await store.open()
    const jobs = new Jobs()
    const sessionId = 'session-batch'
    const session = { header: { id: sessionId, cwd, createdAt: Date.now() } }
    const record = await captureSnapshot(fakeCtx, store, jobs, session, { reason: 'test' })
    assert.ok(record !== null)
    await mkdir(join(cwd, 'out'), { recursive: true })
    for (let index = 0; index < 25; index += 1) {
      await writeFile(join(cwd, 'out', `f${index}.txt`), `data-${index}`)
    }
    const report = await restoreSnapshot(fakeCtx, store, jobs, record.id, { deleteCreated: true })
    assert.equal(report.created.count, 25)
    assert.equal(report.deleted.length, 25)
    assert.equal(existsSync(join(cwd, 'out', 'f0.txt')), false)
    const trash = await store.trashList()
    assert.equal(trash.length, 1)
    const entry = trash[0]
    assert.equal(entry.kind, 'restore-created-batch')
    assert.equal(entry.count, 25)
    assert.ok(entry.bytes > 0)
    assert.equal(entry.items.length, 25)
    assert.equal(entry.sessionId, sessionId)
    const restored = await store.trashRestore(entry.id)
    assert.equal(restored.restored, 25)
    for (let index = 0; index < 25; index += 1) {
      assert.equal(await readFile(join(cwd, 'out', `f${index}.txt`), 'utf8'), `data-${index}`)
    }
    assert.equal((await store.trashList()).length, 0)
    await rm(cwd, { recursive: true, force: true })
  })
})

test('protected plugin roots are skipped by rollback and deletion scan', async () => {
  await withTempHome(async (home) => {
    const cwd = await mkdtemp(join(tmpdir(), 'dsh-cs-protected-ws-'))
    const pluginDir = join(cwd, 'installed-plugin')
    await mkdir(pluginDir, { recursive: true })
    await mkdir(join(home, 'profiles', 'desktop'), { recursive: true })
    await writeFile(join(home, 'profiles', 'desktop', 'package.json'), JSON.stringify({
      name: 'dsh-profile-desktop',
      dependencies: { 'installed-plugin': `link:${pluginDir.replace(/\\/g, '/')}` },
    }))
    invalidateProtectedRoots()
    const roots = await protectedRoots()
    assert.ok(roots.some(root => root.toLowerCase() === pluginDir.toLowerCase()))
    assert.equal(isProtectedPath(join(pluginDir, 'index.js'), roots), true)
    assert.equal(isProtectedPath(join(cwd, 'other.js'), roots), false)

    const store = new Store(fakeCtx)
    await store.open()
    const jobs = new Jobs()
    const sessionId = 'session-protected'
    const session = { header: { id: sessionId, cwd, createdAt: Date.now() } }
    const record = await captureSnapshot(fakeCtx, store, jobs, session, { reason: 'test' })
    assert.ok(record !== null)
    const pluginFile = join(pluginDir, 'index.js')
    const normalFile = join(cwd, 'normal.txt')
    await writeFile(pluginFile, 'plugin source')
    await writeFile(normalFile, 'normal')

    const rows = [{ id: sessionId, cwd, createdAt: Date.now() - 1000 }]
    await seedSessions(home, rows)
    const ctx = sessionCtx(rows, {
      [sessionId]: [writeEvent(pluginFile, Date.now()), writeEvent(normalFile, Date.now())],
    })
    const trackingStore = new Store(ctx)
    await trackingStore.open()
    const report = await restoreSnapshot(ctx, trackingStore, jobs, record.id, { deleteCreated: true })
    assert.equal(report.created.protected, 1)
    assert.equal(existsSync(pluginFile), true)
    assert.equal(await readFile(pluginFile, 'utf8'), 'plugin source')
    assert.equal(existsSync(normalFile), false)

    const plan = await buildDeletionPlan(ctx, trackingStore, sessionId, { cascadeChildren: false })
    assert.equal(plan.totals.protected, 1)
    assert.ok(plan.files.protected.some(row => row.path.toLowerCase() === pluginFile.toLowerCase()))
    assert.equal(plan.files.created.some(row => row.path.toLowerCase() === pluginFile.toLowerCase()), false)
    await rm(cwd, { recursive: true, force: true })
  })
})

test('trashPage truncates to the newest entries and caches the scan', async () => {
  await withTempHome(async (home) => {
    const store = new Store(fakeCtx)
    await store.open()
    for (let index = 0; index < 5; index += 1) {
      const file = join(home, `trash-${index}.txt`)
      await writeFile(file, `content-${index}`)
      await store.trashAdd(file, 'created-file', { name: `file-${index}` })
    }
    const page = await store.trashPage({ limit: 2 })
    assert.equal(page.total, 5)
    assert.equal(page.rows.length, 2)
    assert.equal(page.truncated, true)
    assert.ok(page.bytes > 0)
    assert.notEqual(page.rows[0].id, page.rows[1].id)
    assert.match(page.signature, /^5:/)
    const again = await store.trashPage({ limit: 2 })
    assert.deepEqual(again.rows.map(row => row.id), page.rows.map(row => row.id))
    assert.equal(again.signature, page.signature)
    const all = await store.trashList()
    assert.ok(Array.isArray(all))
    assert.equal(all.length, 5)
  })
})

test('deleting many created files becomes one restorable batch trash entry', async () => {
  await withTempHome(async (home) => {
    const cwd = await mkdtemp(join(tmpdir(), 'dsh-cs-delete-batch-ws-'))
    const sessionId = 'session-delete-batch'
    const files = []
    const now = Date.now()
    await mkdir(join(cwd, 'out'), { recursive: true })
    for (let index = 0; index < 25; index += 1) {
      const file = join(cwd, 'out', `n-${index}.txt`)
      await writeFile(file, `n-${index}`)
      files.push(file)
    }
    const rows = [{ id: sessionId, cwd, createdAt: now - 3000, origin: null, parentSession: null }]
    await seedSessions(home, rows, { [sessionId]: '批量删除对话' })
    const events = files.map(file => writeEvent(file, now))
    const ctx = sessionCtx(rows, { [sessionId]: events })
    const store = new Store(ctx)
    await store.open()
    const plan = await buildDeletionPlan(ctx, store, sessionId, { cascadeChildren: false })
    assert.equal(plan.files.created.length, 25)
    const result = await purgeSession(ctx, store, new Jobs(), plan, {
      files: plan.files.created.map(row => row.path),
      attachments: false,
      schedules: false,
    })
    assert.equal(result.counts.errors, 0)
    assert.ok(result.counts.removed >= 25)
    assert.equal(result.counts.protected, 0)
    const trash = await store.trashList()
    const batch = trash.find(row => row.kind === 'delete-created-batch')
    assert.ok(batch !== undefined)
    assert.equal(batch.count, 25)
    assert.equal(batch.sessionId, sessionId)
    assert.equal(batch.title, '批量删除对话')
    for (const file of files) assert.equal(existsSync(file), false)
    const restored = await store.trashRestore(batch.id)
    assert.equal(restored.restored, 25)
    for (const file of files) assert.equal(existsSync(file), true)
    await rm(cwd, { recursive: true, force: true })
  })
})
