import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, rmdir, symlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'dsh-cs-home-'))

const { Store } = await import('../lib/store.js')
const { Jobs } = await import('../lib/jobs.js')
const { captureSnapshot, restoreSnapshot, previewRestore } = await import('../lib/snapshot.js')
const { walkTree } = await import('../lib/walk.js')
const { descendantsOf, extractTraces, ownershipFor } = await import('../lib/sessions.js')
const { buildDeletionPlan } = await import('../lib/scan.js')
const { cleanupDescendants, purgeDescendants, undoSession } = await import('../lib/purge.js')
const {
  inside, resolveInside, sha256, isPluginPath, pluginRoot, protectedRoots, isProtectedPath,
  normalizePath, workspaceKey, pruneEmptyParents,
} = await import('../lib/util.js')
const { restoreAssets } = await import('../lib/backup.js')
const { resolveRootSessionId, parseRecord } = await import('../lib/changes.js')
const { Attribution, WorkspaceWatchers } = await import('../lib/watch.js')
const {
  diffLines, remapSegs, commentStyle, formatRanges, LineLedger, MAX_LINE_BYTES,
} = await import('../lib/lines.js')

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
  assert.equal(record.ledgerEra, true)
  assert.ok(record.files >= 2)
  assert.ok(!existsSync(join(store.root, 'manifests', `${record.id}.json`)) === false)

  await writeFile(join(root, 'a.txt'), 'changed-a')
  await rm(join(root, 'sub', 'b.txt'))
  await writeFile(join(root, 'created.txt'), 'new-file')
  // 新版快照按账本归属回滚：测试里手动补上「本对话改过/新建」的记录。
  const now = Date.now()
  await (await store.changes.ledger(root)).append([
    { t: now, p: 'a.txt', s: 'session-test', o: 'm', h: '', z: 9 },
    { t: now, p: 'created.txt', s: 'session-test', o: 'c', h: '', z: 8 },
  ])

  const report = await restoreSnapshot(fakeCtx, store, jobs, record.id, {})
  assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'original-a')
  assert.equal(await readFile(join(root, 'sub', 'b.txt'), 'utf8'), 'original-b')
  assert.equal(existsSync(join(root, 'created.txt')), false)
  assert.equal(report.verified, true)
  assert.equal(report.deleted.length, 1)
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

test('index.json migrates from version 1 to version 3 and keeps legacy path buckets', async () => {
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
    assert.equal(store.index.version, 3)
    assert.equal(store.index.settings.keepDays, 3)
    assert.deepEqual(store.index.settings.excludes, ['.git'])
    assert.deepEqual(store.index.cascadeLog, [])
    assert.equal(store.index.workspaces.w1.snapshots[0].id, 'snap-1')
    assert.equal(store.index.sessions['session-1'].snapshotId, 'snap-1')
    const raw = JSON.parse(await readFile(join(dataRoot, 'index.json'), 'utf8'))
    assert.equal(raw.version, 3)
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
    const progress = []
    const report = await purgeDescendants(ctx, store, jobs, 'session-main', {
      rootTitle: '主对话',
      onProgress: entry => progress.push(entry),
    })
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
    assert.deepEqual(progress, [{ done: 1, total: 1, sessionId: 'session-child' }])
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
    // 新版快照按账本归属回滚：补上「本对话新建了这个文件」的记录。
    await (await store.changes.ledger(cwd)).append([
      { t: Date.now(), p: 'created-after.txt', s: 'session-main', o: 'c', h: '', z: 22 },
    ])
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
    assert.ok(client.__test !== undefined)
    const operationJob = {
      id: 'outer', status: 'running', phase: 'children', done: 2, total: 7,
      meta: { operationId: 'delete-test' },
    }
    assert.equal(client.__test.selectProgressJob([], 'delete-test'), undefined)
    assert.equal(client.__test.selectProgressJob([
      { id: 'inner', status: 'running', meta: {} },
      { id: 'other', status: 'running', meta: { operationId: 'delete-other' } },
    ], 'delete-test'), undefined)
    assert.equal(client.__test.selectProgressJob([
      { ...operationJob, status: 'done' },
      { id: 'inner', status: 'running', meta: {} },
    ], 'delete-test'), undefined)
    assert.equal(client.__test.selectProgressJob([
      { id: 'inner', status: 'running', meta: {} }, operationJob,
    ], 'delete-test'), operationJob)
    const childProgress = client.__test.progressTextForJob(operationJob)
    assert.ok(childProgress.includes('正在清理子对话'), childProgress)
    assert.ok(childProgress.includes('2/7'), childProgress)
    assert.equal(childProgress.includes('完成'), false)
    assert.match(client.__test.newOperationId('delete'), /^delete-[a-z0-9]+-[a-z0-9]+$/)
    const clientSource = await readFile(new URL('../client.js', import.meta.url), 'utf8')
    const progressSource = clientSource.slice(
      clientSource.indexOf('function openProgress('),
      clientSource.indexOf('function confirmDialog('),
    )
    assert.equal(/line\.textContent\s*=\s*T\.done/.test(progressSource), false)
    assert.match(progressSource, /showPending\(\)/)
    assert.match(progressSource, /selectProgressJob\(jobs, operationId\)/)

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

// ── 变更账本 / 监听归属 / 按归属回滚 / 行级回滚 / 受保护目录 ────────────────

/** 假 host：同时提供 agents 与 sessionPersistence，供监听/账本测试用。 */
function hostCtx(rows, agents = []) {
  const list = Array.isArray(agents) ? agents : []
  return {
    get(name) {
      if (name === 'agents') {
        return {
          list: () => list,
          get: id => list.find(agent => agent.id === id),
        }
      }
      if (name === 'sessionPersistence') {
        return {
          list: async () => (Array.isArray(rows) ? rows : []).map(row => ({ header: row, sizeBytes: 1 })),
          open: async () => ({ read: async () => ({ events: [] }), close: async () => {} }),
        }
      }
      return undefined
    },
    emit() {},
  }
}

/** 在临时工作区里拍一份快照，返回 { root, store, jobs, record }。 */
async function snapshotWorkspace(extraFiles = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-cs-ledger-ws-'))
  await writeFile(join(root, 'a.txt'), 'orig-a')
  await writeFile(join(root, 'b.txt'), 'orig-b')
  for (const [name, content] of Object.entries(extraFiles)) await writeFile(join(root, name), content)
  const store = new Store(fakeCtx)
  await store.open()
  const jobs = new Jobs()
  const session = { header: { id: 'session-main', cwd: root, createdAt: Date.now() } }
  const record = await captureSnapshot(fakeCtx, store, jobs, session, { reason: 'test' })
  assert.ok(record !== null)
  return { root, store, jobs, record }
}

test('change ledger loads, keeps the last writer, marks shared and skips corrupt lines', async () => {
  await withTempHome(async (home) => {
    const ws = await mkdtemp(join(tmpdir(), 'dsh-cs-ledger-'))
    const store = new Store(fakeCtx)
    await store.open()
    const ledger = await store.changes.ledger(ws)
    await ledger.append([
      { t: 1000, p: 'src/a.js', s: 'session-main', o: 'c', h: 'aa', z: 10 },
      { t: 2000, p: 'src/a.js', s: 'session-child', o: 'm', h: 'bb', z: 11 },
      { t: 3000, p: 'notes.md', s: 'session-main', o: 'm', h: 'cc', z: 5 },
    ])
    const dir = join(home, 'conversation-snapshot', 'changes')
    const shards = (await readdir(dir)).filter(name => name.endsWith('.jsonl'))
    assert.equal(shards.length, 1)
    assert.match(shards[0], /^[0-9a-f]{16}-\d{4}-\d{2}-\d{2}\.jsonl$/)
    // 插入一行坏 JSON，模拟写一半崩溃：加载时要跳过。
    await writeFile(join(dir, shards[0]), `${await readFile(join(dir, shards[0]), 'utf8')}{broken json\n`)
    const store2 = new Store(fakeCtx) // 新 store = 模拟重启
    await store2.open()
    const loaded = await store2.changes.ledger(ws)
    assert.equal(loaded.loaded, true)
    const entry = loaded.info('src/a.js')
    assert.equal(entry.s, 'session-child')
    assert.equal(entry.shared, true)
    assert.equal(loaded.info('notes.md').o, 'm')
    assert.equal(loaded.hasRecordsFor(['session-main']), true)
    assert.deepEqual(loaded.sessionsFor('src/a.js').sort(), ['session-child', 'session-main'])
    assert.deepEqual(loaded.ownedPaths(['session-child']), [])
    assert.equal(parseRecord({ p: 'x', s: 'y', o: '?' }).o, 'm')
    assert.equal(parseRecord({ p: '', s: 'y' }), null)
    await rm(ws, { recursive: true, force: true })
  })
})

test('change ledger trims oldest records over its byte budget and logs a notice', async () => {
  await withTempHome(async () => {
    const ws = await mkdtemp(join(tmpdir(), 'dsh-cs-ledger-trim-'))
    const store = new Store(fakeCtx)
    await store.open()
    store.index.settings.ledgerMaxBytes = 3000
    const ledger = await store.changes.ledger(ws)
    const rows = []
    for (let index = 0; index < 120; index += 1) {
      rows.push({
        t: 1000 + index,
        p: `f-${String(index).padStart(3, '0')}.txt`,
        s: 'session-main',
        o: 'c',
        h: 'h'.repeat(32),
        z: index,
      })
    }
    await ledger.append(rows)
    assert.equal(ledger.trimmed, true)
    assert.ok(ledger.totalBytes <= Math.max(1, Math.floor(3000 * 0.8)) + 32)
    assert.ok(ledger.index.size > 0 && ledger.index.size < 120)
    assert.equal(ledger.info('f-000.txt'), undefined)
    assert.ok(ledger.info('f-119.txt') !== undefined)
    const log = await readFile(join(store.root, 'plugin.log'), 'utf8').catch(() => '')
    assert.ok(log.includes('ledger full'))
    await rm(ws, { recursive: true, force: true })
  })
})

test('subagent sessions resolve to their root conversation with cycle safety', () => {
  const byId = new Map([
    ['main', { origin: null, parentSession: null }],
    ['child', { origin: 'subagent', parentSession: 'main' }],
    ['grand', { origin: 'subagent', parentSession: 'child' }],
    ['loop-a', { origin: 'subagent', parentSession: 'loop-b' }],
    ['loop-b', { origin: 'subagent', parentSession: 'loop-a' }],
  ])
  assert.equal(resolveRootSessionId(byId, 'grand'), 'main')
  assert.equal(resolveRootSessionId(byId, 'main'), 'main')
  assert.equal(resolveRootSessionId(byId, 'child'), 'main')
  assert.ok(['loop-a', 'loop-b'].includes(resolveRootSessionId(byId, 'loop-a')))
  assert.equal(resolveRootSessionId(byId, 'missing'), 'missing')
  assert.equal(resolveRootSessionId(byId, ''), '')
})

test('end-grace ends after the configured seconds and 0 means strict running only', () => {
  let clock = 1000
  const attribution = new Attribution({ graceSeconds: () => 120, now: () => clock })
  attribution.update('ws', ['session-main'])
  clock = 2000
  attribution.update('ws', [])
  assert.deepEqual(attribution.ownersFor('ws'), ['session-main'])
  clock = 2000 + 120_000
  assert.deepEqual(attribution.ownersFor('ws'), [])
  const strictClock = { value: 5000 }
  const strict = new Attribution({ graceSeconds: () => 0, now: () => strictClock.value })
  strict.update('ws', ['session-main'])
  strictClock.value = 5001
  strict.update('ws', [])
  assert.deepEqual(strict.ownersFor('ws'), [])
  strictClock.value = 5002
  strict.update('ws', ['a', 'b'])
  assert.deepEqual(strict.ownersFor('ws').sort(), ['a', 'b'])
})

test('watcher records hash, size, op and the resolved root conversation', async () => {
  await withTempHome(async () => {
    const ws = await mkdtemp(join(tmpdir(), 'dsh-cs-watch-'))
    const store = new Store(fakeCtx)
    await store.open()
    const file = join(ws, 'created.txt')
    await writeFile(file, 'hello watch')
    const rows = [
      { id: 'session-main', cwd: ws, createdAt: 1, origin: null, parentSession: null },
      { id: 'session-child', cwd: ws, createdAt: 2, origin: 'subagent', parentSession: 'session-main' },
    ]
    const agents = [{ id: 'session-child', status: 'running', session: { header: rows[1] } }]
    const ctx = hostCtx(rows, agents)
    const watcher = new WorkspaceWatchers({ ctx, store })
    const key = workspaceKey(ws)
    watcher.watchers.set(key, { root: ws, watcher: { close() {} }, paused: false })
    try {
      await watcher.record(ws, key, [file])
      const ledger = await store.changes.ledger(ws)
      const entry = ledger.info('created.txt')
      assert.ok(entry !== undefined)
      assert.equal(entry.s, 'session-main')
      assert.equal(entry.o, 'c')
      assert.equal(entry.z, Buffer.byteLength('hello watch'))
      assert.equal(entry.h, sha256(Buffer.from('hello watch')))
      // 宽限期设为 0（严格只认正在跑）+ 没有 running：不记账。
      store.index.settings.ledgerGraceSeconds = 0
      watcher.attribution.update(key, [])
      const before = ledger.index.size
      await watcher.record(ws, key, [file])
      assert.equal(ledger.index.size, before)
      // 宽限期内的变化仍记在刚结束的会话名下。
      store.index.settings.ledgerGraceSeconds = 120
      const graceFile = join(ws, 'grace.txt')
      await writeFile(graceFile, 'grace')
      watcher.attribution.update(key, ['session-main'])
      watcher.attribution.update(key, [])
      await watcher.record(ws, key, [graceFile])
      const ledger2 = await store.changes.ledger(ws)
      assert.equal(ledger2.info('grace.txt').s, 'session-main')
      // 忽略规则：快照 excludes、DSH_HOME 内部、插件自身目录。
      assert.equal(watcher.ignored('node_modules/dep.js', join(ws, 'node_modules', 'dep.js')), true)
      assert.equal(watcher.ignored('.git/config', join(ws, '.git', 'config')), true)
      assert.equal(watcher.ignored('src/app.js', join(ws, 'src', 'app.js')), false)
      assert.equal(watcher.ignored('plugin.js', join(pluginRoot(), 'plugin.js')), true)
    } finally {
      await watcher.stop()
      await rm(ws, { recursive: true, force: true })
    }
  })
})

test('rollback deletes only files attributed to this conversation tree', async () => {
  await withTempHome(async () => {
    const { root, store, jobs, record } = await snapshotWorkspace()
    const ledger = await store.changes.ledger(root)
    const now = Date.now()
    await ledger.append([
      { t: now, p: 'own.txt', s: 'session-main', o: 'c', h: '', z: 3 },
      { t: now, p: 'other.txt', s: 'session-other', o: 'c', h: '', z: 5 },
      { t: now, p: 'shared.txt', s: 'session-main', o: 'c', h: '', z: 6 },
      { t: now + 1, p: 'shared.txt', s: 'session-other', o: 'm', h: '', z: 6 },
      { t: now, p: 'a.txt', s: 'session-main', o: 'm', h: '', z: 9 },
      { t: now, p: 'b.txt', s: 'session-other', o: 'm', h: '', z: 9 },
      { t: now, p: 'gone.txt', s: 'session-main', o: 'c', h: '', z: 4 },
    ])
    await writeFile(join(root, 'own.txt'), 'own')
    await writeFile(join(root, 'other.txt'), 'other')
    await writeFile(join(root, 'shared.txt'), 'shared')
    await writeFile(join(root, 'unowned.txt'), 'unowned')
    await writeFile(join(root, 'a.txt'), 'changed-a')
    await writeFile(join(root, 'b.txt'), 'changed-b')
    const report = await restoreSnapshot(fakeCtx, store, jobs, record.id, {})
    assert.equal(report.oldSnapshot, false)
    assert.equal(report.legacy, false)
    assert.equal(existsSync(join(root, 'own.txt')), false)
    assert.equal(existsSync(join(root, 'other.txt')), true)
    assert.equal(existsSync(join(root, 'shared.txt')), true)
    assert.equal(existsSync(join(root, 'unowned.txt')), true)
    assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'orig-a')
    assert.equal(await readFile(join(root, 'b.txt'), 'utf8'), 'changed-b')
    assert.equal(report.deleted.length, 1)
    assert.equal(report.restored.length, 1)
    assert.ok(report.shared.includes('shared.txt'))
    assert.ok(report.unowned.includes('unowned.txt'))
    assert.ok(report.keptByOthers.some(row => row.rel === 'b.txt'))
    assert.ok(report.keptByOthers.some(row => row.rel === 'other.txt'))
    assert.equal(report.errors.length, 0)
    const trash = await store.trashList()
    assert.equal(trash.filter(row => row.kind === 'restore-created').length, 1)
    await rm(root, { recursive: true, force: true })
  })
})

test('old snapshots default to restore-only; legacy needs policy plus explicit ack', async () => {
  await withTempHome(async () => {
    const { root, store, jobs, record } = await snapshotWorkspace()
    // 模拟旧版本拍的快照：记录上没有 ledgerEra。
    await store.patchSnapshot(record.id, { ledgerEra: undefined })
    await writeFile(join(root, 'created-after.txt'), 'created after')
    const first = await restoreSnapshot(fakeCtx, store, jobs, record.id, {})
    assert.equal(first.oldSnapshot, true)
    assert.equal(first.policy, 'restore-only')
    assert.equal(first.legacy, false)
    assert.equal(first.deleted.length, 0)
    assert.ok(first.unowned.includes('created-after.txt'))
    assert.equal(existsSync(join(root, 'created-after.txt')), true)
    // 设置了 legacy-delete 但这次没有勾选 legacyAck：仍然只恢复。
    await store.updateSettings({ oldSnapshotPolicy: 'legacy-delete' })
    const second = await restoreSnapshot(fakeCtx, store, jobs, record.id, {})
    assert.equal(second.legacy, false)
    assert.equal(second.deleted.length, 0)
    assert.equal(existsSync(join(root, 'created-after.txt')), true)
    // 带 deleteCreated / legacyDelete 但没 legacyAck：服务端拒绝（不能被旧参数绕过）。
    await assert.rejects(
      () => restoreSnapshot(fakeCtx, store, jobs, record.id, { legacyDelete: true }),
      /二次确认/,
    )
    await assert.rejects(
      () => restoreSnapshot(fakeCtx, store, jobs, record.id, { deleteCreated: true }),
      /二次确认/,
    )
    // 策略 + 显式 legacyAck 才按旧版时间窗删除。
    const third = await restoreSnapshot(fakeCtx, store, jobs, record.id, { legacyAck: true })
    assert.equal(third.legacy, true)
    assert.equal(third.deleted.length, 1)
    assert.equal(existsSync(join(root, 'created-after.txt')), false)
    await rm(root, { recursive: true, force: true })
  })
})

test('line ledger tracks per-line ownership and cuts only own lines with backup and marker', async () => {
  await withTempHome(async () => {
    const ws = await mkdtemp(join(tmpdir(), 'dsh-cs-lines-'))
    const store = new Store(fakeCtx)
    await store.open()
    const lines = await store.changes.lineLedger(ws)
    const abs = join(ws, 'app.js')
    await writeFile(abs, 'line1\nline2\nline3\n')
    await lines.note({ rel: 'app.js', abs, op: 'c', owners: ['session-main'], size: 18 })
    assert.deepEqual(lines.rangesFor('app.js', ['session-main']), [{ from: 1, to: 3 }])
    await writeFile(abs, 'line1\nline2\nline3\nline4\n')
    await lines.note({ rel: 'app.js', abs, op: 'm', owners: ['session-main'], size: 24 })
    assert.deepEqual(lines.rangesFor('app.js', ['session-main']), [{ from: 1, to: 4 }])
    // 另一个对话插入一行：那行归它，其余仍归本对话。
    await writeFile(abs, 'line1\nother-line\nline2\nline3\nline4\n')
    await lines.note({ rel: 'app.js', abs, op: 'm', owners: ['session-other'], size: 35 })
    const mainRanges = lines.rangesFor('app.js', ['session-main'])
    assert.deepEqual(lines.rangesFor('app.js', ['session-other']), [{ from: 2, to: 2 }])
    assert.equal(mainRanges.length, 2)
    const result = await lines.rollback({
      rel: 'app.js', abs, ownerIds: ['session-main'], sessionId: 'session-main',
    })
    assert.equal(result.ok, true)
    assert.equal(result.cut, 2)
    assert.ok(result.backupPath.endsWith('.bak'))
    assert.ok(result.backupPath.includes('.rollback-'))
    assert.equal(existsSync(result.backupPath), true)
    const next = await readFile(abs, 'utf8')
    assert.ok(next.includes('other-line'))
    assert.ok(next.includes('// 删除于回滚（对话 main'))
    assert.ok(next.includes('备份'))
    assert.deepEqual(lines.recordFor('app.js').segs, [])
    // 持久化后重载仍然能读回结构完整的 JSON。
    await lines.flush()
    const store2 = new Store(fakeCtx)
    await store2.open()
    const reloaded = await store2.changes.lineLedger(ws)
    assert.equal(reloaded.recordFor('app.js').reset, 'rollback')
    await rm(ws, { recursive: true, force: true })
  })
})

test('line rollback backs up but never cuts unsupported formats and helper diff works', async () => {
  await withTempHome(async () => {
    const ws = await mkdtemp(join(tmpdir(), 'dsh-cs-lines-json-'))
    const store = new Store(fakeCtx)
    await store.open()
    const lines = await store.changes.lineLedger(ws)
    const abs = join(ws, 'data.json')
    const original = '{"a": 1}\n'
    await writeFile(abs, original)
    await lines.note({ rel: 'data.json', abs, op: 'c', owners: ['session-main'], size: Buffer.byteLength(original) })
    const result = await lines.rollback({
      rel: 'data.json', abs, ownerIds: ['session-main'], sessionId: 'session-main',
    })
    assert.equal(result.ok, true)
    assert.equal(result.cut, 0)
    assert.equal(result.reason, 'unsupported-format')
    assert.equal(existsSync(result.backupPath), true)
    assert.equal(await readFile(abs, 'utf8'), original)
    assert.equal(commentStyle('a.js').prefix, '//')
    assert.equal(commentStyle('a.py').prefix, '#')
    assert.equal(commentStyle('a.html').kind, 'block')
    assert.equal(commentStyle('a.json'), null)
    assert.equal(formatRanges([{ from: 12, to: 17 }, { from: 40, to: 42 }]), '12-17、40-42')
    const ops = diffLines(['a', 'b', 'c'], ['a', 'x', 'b', 'c'])
    assert.ok(Array.isArray(ops))
    assert.deepEqual(remapSegs([{ from: 1, to: 3, s: 'A' }], ops, 'B'), [
      { from: 1, to: 1, s: 'A' },
      { from: 2, to: 2, s: 'B' },
      { from: 3, to: 4, s: 'A' },
    ])
    assert.ok(MAX_LINE_BYTES >= 2 * 1024 * 1024)
    await rm(ws, { recursive: true, force: true })
  })
})

test('protected roots cover profile link/file targets and the profiles directory', async () => {
  await withTempHome(async (home) => {
    const profileDir = join(home, 'profiles', 'desktop')
    await mkdir(profileDir, { recursive: true })
    await writeFile(join(profileDir, 'package.json'), JSON.stringify({
      dependencies: {
        'linked-plugin': 'link:D:/dshworkpatition/dsh-approval-brief',
        'local-plugin': 'file:../local-plugin',
        'registry-plugin': '1.2.3',
      },
    }))
    const roots = protectedRoots({ force: true })
    const lower = value => value.toLowerCase()
    assert.ok(roots.some(root => lower(root) === lower(normalizePath(join(home, 'profiles')))))
    assert.ok(roots.some(root => lower(root) === lower(resolve('D:/dshworkpatition/dsh-approval-brief'))))
    assert.ok(roots.some(root => lower(root) === lower(resolve(profileDir, '../local-plugin'))))
    assert.equal(isProtectedPath(join(home, 'profiles', 'desktop', 'package.json')), true)
    assert.equal(isProtectedPath(resolve('D:/dshworkpatition/dsh-approval-brief', 'src', 'index.js')), true)
    assert.equal(isProtectedPath(resolve('D:/dshworkpatition/other', 'file.js')), false)
    // mklink /J 安装方式：profiles/<p>/node_modules/<plugin> 是 junction/symlink，
    // 也要把链接目标的真实目录加入受保护清单。
    const modulesDir = join(profileDir, 'node_modules')
    await mkdir(modulesDir, { recursive: true })
    const linkedTarget = await mkdtemp(join(tmpdir(), 'dsh-cs-protected-target-'))
    await mkdir(join(linkedTarget, 'src'), { recursive: true })
    await writeFile(join(linkedTarget, 'src', 'index.js'), 'source')
    const linkPath = join(modulesDir, 'linked-by-junction')
    let linked = false
    try {
      await symlink(linkedTarget, linkPath, 'junction')
      linked = true
    } catch {
      linked = false // 沙箱不支持创建 junction 时跳过这条断言
    }
    if (linked) {
      const withLinks = protectedRoots({ force: true })
      assert.ok(withLinks.some(root => lower(root) === lower(normalizePath(linkedTarget))))
      assert.equal(isProtectedPath(join(linkedTarget, 'src', 'index.js')), true)
      // junction 用 rmdir 摘掉（不跟随、不碰目标），避免递归清理误入目标目录。
      try {
        await rmdir(linkPath)
      } catch {
        /* 清理失败不影响断言 */
      }
    }
    await rm(linkedTarget, { recursive: true, force: true })
    await rm(join(home, 'profiles'), { recursive: true, force: true })
  })
})

test('restore preview reports counts and large deletions need a second confirmation', async () => {
  await withTempHome(async () => {
    const { root, store, jobs, record } = await snapshotWorkspace()
    const ledger = await store.changes.ledger(root)
    const now = Date.now()
    const rows = [1, 2, 3].map(index => (
      { t: now, p: `src/file-${index}.js`, s: 'session-main', o: 'c', h: '', z: 2 }
    ))
    await ledger.append(rows)
    await mkdir(join(root, 'src'), { recursive: true })
    for (const index of [1, 2, 3]) await writeFile(join(root, 'src', `file-${index}.js`), `x${index}`)
    await store.updateSettings({ restoreWarnFiles: 2 })
    const preview = await previewRestore(fakeCtx, store, record.id, {})
    assert.equal(preview.counts.delete, 3)
    assert.equal(preview.counts.restore, 0)
    assert.equal(preview.counts.protected, 0)
    assert.equal(preview.needsWarn, true)
    assert.equal(preview.warnFiles, 2)
    assert.equal(preview.groups.length, 1)
    assert.equal(preview.groups[0].dir, 'src')
    assert.equal(preview.groups[0].files.length, 3)
    assert.equal(preview.lineRollbackEnabled, false)
    await assert.rejects(
      () => restoreSnapshot(fakeCtx, store, jobs, record.id, {}),
      /再次确认/,
    )
    assert.equal(existsSync(join(root, 'src', 'file-1.js')), true)
    const report = await restoreSnapshot(fakeCtx, store, jobs, record.id, { acknowledgeDelete: true })
    assert.equal(report.deleted.length, 3)
    assert.equal(existsSync(join(root, 'src', 'file-1.js')), false)
    await rm(root, { recursive: true, force: true })
  })
})

test('deletion plan skips protected link targets and counts them', async () => {
  await withTempHome(async (home) => {
    const cwd = await mkdtemp(join(tmpdir(), 'dsh-cs-protected-ws-'))
    const own = join(cwd, 'own.txt')
    const protectedTarget = join(cwd, 'linked-plugin')
    const protectedFile = join(protectedTarget, 'source.js')
    await mkdir(protectedTarget, { recursive: true })
    await writeFile(own, 'own')
    await writeFile(protectedFile, 'source')
    const profileDir = join(home, 'profiles', 'desktop')
    await mkdir(profileDir, { recursive: true })
    await writeFile(join(profileDir, 'package.json'), JSON.stringify({
      dependencies: { linked: `link:${protectedTarget}` },
    }))
    protectedRoots({ force: true })
    const now = Date.now()
    const rows = [{ id: 'session-main', cwd, createdAt: now - 3000, origin: null, parentSession: null }]
    await seedSessions(home, rows, { 'session-main': '主对话' })
    const events = {
      'session-main': [writeEvent(own, now), writeEvent(protectedFile, now)],
    }
    const ctx = sessionCtx(rows, events)
    const store = new Store(ctx)
    await store.open()
    const plan = await buildDeletionPlan(ctx, store, 'session-main')
    assert.ok(plan.files.created.some(row => row.path.toLowerCase() === own.toLowerCase()))
    assert.equal(plan.files.created.some(row => row.path.toLowerCase() === protectedFile.toLowerCase()), false)
    assert.equal(plan.protected.length, 1)
    assert.equal(plan.totals.protected, 1)
    assert.ok(plan.protected[0].path.toLowerCase().endsWith('source.js'))
    await rm(cwd, { recursive: true, force: true })
  })
})

test('rollback can be stopped and keeps already processed items', async () => {
  await withTempHome(async () => {
    const { root, store, jobs, record } = await snapshotWorkspace()
    const ledger = await store.changes.ledger(root)
    const now = Date.now()
    const rows = []
    for (let index = 0; index < 300; index += 1) {
      rows.push({ t: now, p: `bulk/f-${String(index).padStart(3, '0')}.txt`, s: 'session-main', o: 'c', h: '', z: 2 })
    }
    await ledger.append(rows)
    await mkdir(join(root, 'bulk'), { recursive: true })
    for (let index = 0; index < 300; index += 1) {
      await writeFile(join(root, 'bulk', `f-${String(index).padStart(3, '0')}.txt`), 'x')
    }
    const promise = restoreSnapshot(fakeCtx, store, jobs, record.id, {})
    let job = null
    for (let attempt = 0; attempt < 400 && job === null; attempt += 1) {
      await new Promise(resolve => setImmediate(resolve))
      job = jobs.list().find(item => item.status === 'running' && item.kind === 'restore') ?? null
    }
    assert.ok(job !== null)
    assert.equal(jobs.cancel(job.id), true)
    const report = await promise
    assert.equal(report.cancelled, true)
    const finished = jobs.list().find(item => item.kind === 'restore' && item.id === job.id)
    assert.ok(finished !== undefined)
    assert.equal(finished.result?.cancelled, true)
    const left = (await readdir(join(root, 'bulk'))).length
    assert.ok(left > 0, '已处理的保持、未处理的文件还在')
    assert.ok(report.deleted.length < 300)
    await rm(root, { recursive: true, force: true })
  })
})

test('preview for an old snapshot reports restore-only and protected count', async () => {
  await withTempHome(async (home) => {
    const { root, store, jobs, record } = await snapshotWorkspace()
    // 模拟旧版本拍的快照：记录上没有 ledgerEra。
    await store.patchSnapshot(record.id, { ledgerEra: undefined })
    await writeFile(join(root, 'made-later.txt'), 'later')
    const preview = await previewRestore(fakeCtx, store, record.id, {})
    assert.equal(preview.oldSnapshot, true)
    assert.equal(preview.policy, 'restore-only')
    assert.equal(preview.legacyEligible, false)
    assert.equal(preview.counts.delete, 0)
    assert.ok(preview.counts.unowned >= 1)
    // 受保护目录里的路径不参与计数/删除。
    const profileDir = join(home, 'profiles', 'desktop')
    await mkdir(profileDir, { recursive: true })
    await writeFile(join(profileDir, 'package.json'), JSON.stringify({
      dependencies: { demo: `link:${root}/protected-target` },
    }))
    protectedRoots({ force: true })
    await mkdir(join(root, 'protected-target'), { recursive: true })
    await writeFile(join(root, 'protected-target', 'keep.js'), 'keep')
    const second = await previewRestore(fakeCtx, store, record.id, {})
    assert.ok(second.counts.protected >= 1)
    assert.equal(second.counts.delete, 0)
    assert.ok(!second.unownedSample.includes('protected-target/keep.js'))
    // 场景：账本里有本对话记录后，受保护路径也不会进入删除候选。
    const ledger = await store.changes.ledger(root)
    await ledger.append([
      { t: Date.now(), p: 'protected-target/keep.js', s: 'session-main', o: 'c', h: '', z: 4 },
    ])
    const third = await previewRestore(fakeCtx, store, record.id, {})
    assert.equal(third.counts.delete, 0)
    assert.ok(third.counts.protected >= 1)
    await rm(root, { recursive: true, force: true })
    void jobs
  })
})

// ── 审查修复回归：时代标记 / 覆盖不完整 / 哈希校验 / realpath / 运行冲突 ──────

test('new-era snapshot without ledger writes never legacy-deletes other files', async () => {
  await withTempHome(async () => {
    const { root, store, jobs, record } = await snapshotWorkspace()
    assert.equal(record.ledgerEra, true)
    await writeFile(join(root, 'other-created.txt'), 'other work')
    // 本对话没有任何账本记录；/undo 不得按旧版时间窗把别人的文件删掉。
    const undone = await undoSession(fakeCtx, store, jobs, record.id)
    assert.equal(undone.restore.oldSnapshot, false)
    assert.equal(undone.restore.legacy, false)
    assert.equal(undone.restore.totals.deleted, 0)
    assert.equal(undone.restore.deleted.length, 0)
    assert.equal(existsSync(join(root, 'other-created.txt')), true)
    assert.equal(await readFile(join(root, 'other-created.txt'), 'utf8'), 'other work')
    await rm(root, { recursive: true, force: true })
  })
})

test('partial snapshot (files skipped from manifest) never deletes anything', async () => {
  await withTempHome(async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-cs-partial-ws-'))
    await writeFile(join(root, 'pre.txt'), 'hello')
    const store = new Store(fakeCtx)
    await store.open()
    await store.updateSettings({ maxFileBytes: 1 })
    const jobs = new Jobs()
    const session = { header: { id: 'session-main', cwd: root, createdAt: Date.now() } }
    const record = await captureSnapshot(fakeCtx, store, jobs, session, { reason: 'test' })
    assert.ok(record !== null)
    assert.equal(record.status, 'partial')
    const manifest = await store.readManifest(record.id)
    assert.equal(manifest.coverage, 'partial')
    assert.ok(manifest.skippedTotal >= 1)
    assert.ok(manifest.skipped.some(row => row.rel === 'pre.txt'))
    await (await store.changes.ledger(root)).append([
      { t: Date.now(), p: 'pre.txt', s: 'session-main', o: 'm', h: '', z: 5 },
    ])
    await writeFile(join(root, 'pre.txt'), 'hello2')
    const preview = await previewRestore(fakeCtx, store, record.id, {})
    assert.equal(preview.incomplete, true)
    assert.equal(preview.counts.delete, 0)
    const report = await restoreSnapshot(fakeCtx, store, jobs, record.id, {})
    assert.equal(report.incomplete, true)
    assert.equal(report.totals.deleted, 0)
    assert.equal(report.deleted.length, 0)
    assert.equal(await readFile(join(root, 'pre.txt'), 'utf8'), 'hello2')
    await rm(root, { recursive: true, force: true })
  })
})

test('files changed after the ledger record (or last deleted) are kept', async () => {
  await withTempHome(async () => {
    const { root, store, jobs, record } = await snapshotWorkspace()
    const ledger = await store.changes.ledger(root)
    await ledger.append([
      { t: Date.now(), p: 'changed.txt', s: 'session-main', o: 'c', h: sha256(Buffer.from('v1')), z: 2 },
      { t: Date.now(), p: 'recreated.txt', s: 'session-main', o: 'd', h: '', z: 0 },
    ])
    await writeFile(join(root, 'changed.txt'), 'v2')
    await writeFile(join(root, 'recreated.txt'), 'recreated after delete')
    const report = await restoreSnapshot(fakeCtx, store, jobs, record.id, {})
    assert.equal(report.totals.deleted, 0)
    assert.equal(existsSync(join(root, 'changed.txt')), true)
    assert.equal(await readFile(join(root, 'changed.txt'), 'utf8'), 'v2')
    assert.ok(report.changedAfterLedger.some(row => row.rel === 'changed.txt'))
    assert.ok(report.totals.changedAfterLedger >= 1)
    // 账本最后一次操作是删除的路径一律不删（即使文件被重建）。
    assert.equal(existsSync(join(root, 'recreated.txt')), true)
    assert.equal(await readFile(join(root, 'recreated.txt'), 'utf8'), 'recreated after delete')
    await rm(root, { recursive: true, force: true })
  })
})

test('junction inside the workspace cannot move files outside it', async () => {
  await withTempHome(async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-cs-junction-ws-'))
    await writeFile(join(root, 'keep.txt'), 'keep')
    const outside = await mkdtemp(join(tmpdir(), 'dsh-cs-junction-outside-'))
    await mkdir(join(outside, 'linked'), { recursive: true })
    await writeFile(join(outside, 'linked', 'evil.txt'), 'outside')
    const store = new Store(fakeCtx)
    await store.open()
    const jobs = new Jobs()
    const session = { header: { id: 'session-main', cwd: root, createdAt: Date.now() } }
    const record = await captureSnapshot(fakeCtx, store, jobs, session, { reason: 'test' })
    assert.ok(record !== null)
    const linkPath = join(root, 'linked')
    let linked = false
    try {
      await symlink(join(outside, 'linked'), linkPath, 'junction')
      linked = true
    } catch {
      linked = false
    }
    if (linked) {
      const ledger = await store.changes.ledger(root)
      await ledger.append([
        {
          t: Date.now(),
          p: 'linked/evil.txt',
          s: 'session-main',
          o: 'c',
          h: sha256(Buffer.from('outside')),
          z: 7,
        },
      ])
      const preview = await previewRestore(fakeCtx, store, record.id, {})
      assert.equal(preview.counts.delete, 0)
      assert.ok(preview.counts.unsafe >= 1)
      const report = await restoreSnapshot(fakeCtx, store, jobs, record.id, {})
      assert.equal(report.deleted.length, 0)
      assert.ok(report.totals.unsafe >= 1)
      assert.equal(await readFile(join(outside, 'linked', 'evil.txt'), 'utf8'), 'outside')
      try {
        await rmdir(linkPath)
      } catch {
        /* junction 清理失败不影响断言 */
      }
    }
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  })
})

test('restore refuses while another conversation runs in the same workspace', async () => {
  await withTempHome(async () => {
    const { root, store, jobs, record } = await snapshotWorkspace()
    const rows = [
      { id: 'session-main', cwd: root, createdAt: Date.now() - 3000, origin: null, parentSession: null },
      { id: 'session-other', cwd: root, createdAt: Date.now() - 2000, origin: null, parentSession: null },
    ]
    const agents = [{ id: 'session-other', status: 'running', session: { header: rows[1] } }]
    const ctx = hostCtx(rows, agents)
    await assert.rejects(
      () => restoreSnapshot(ctx, store, jobs, record.id, {}),
      /还有对话在运行/,
    )
    // 正在运行的恰好是本快照的对话：也拒绝。
    agents[0].status = 'idle'
    agents.push({ id: 'session-main', status: 'running', session: { header: rows[0] } })
    await assert.rejects(
      () => restoreSnapshot(ctx, store, jobs, record.id, {}),
      /这个对话正在运行/,
    )
    await rm(root, { recursive: true, force: true })
  })
})

test('missing files deleted by another conversation are not restored', async () => {
  await withTempHome(async () => {
    const { root, store, jobs, record } = await snapshotWorkspace()
    await rm(join(root, 'a.txt'))
    await (await store.changes.ledger(root)).append([
      { t: Date.now(), p: 'a.txt', s: 'session-other', o: 'd', h: '', z: 0 },
    ])
    const report = await restoreSnapshot(fakeCtx, store, jobs, record.id, {})
    assert.equal(existsSync(join(root, 'a.txt')), false)
    assert.ok(report.totals.deletedByOthers >= 1)
    assert.ok(report.deletedByOthers.some(row => row.rel === 'a.txt'))
    await rm(root, { recursive: true, force: true })
  })
})

test('ledger pause buffers concurrent changes and only drops the rollback own writes', async () => {
  await withTempHome(async () => {
    const ws = await mkdtemp(join(tmpdir(), 'dsh-cs-pause-ws-'))
    const touchedFile = join(ws, 'touched-by-rollback.txt')
    const freeFile = join(ws, 'concurrent-change.txt')
    await writeFile(touchedFile, 'rollback wrote this')
    await writeFile(freeFile, 'someone else changed this')
    const store = new Store(fakeCtx)
    await store.open()
    const rows = [{ id: 'session-main', cwd: ws, createdAt: Date.now() - 1000, origin: null, parentSession: null }]
    const agents = [{ id: 'session-main', status: 'running', session: { header: rows[0] } }]
    const ctx = hostCtx(rows, agents)
    const watcher = new WorkspaceWatchers({ ctx, store })
    const key = workspaceKey(ws)
    watcher.watchers.set(key, { root: ws, watcher: { close() {} }, paused: false })
    store.changes.attachWatcher(watcher)
    try {
      watcher.pausedBuffer.set(key, new Map([
        [normalizePath(touchedFile).toLowerCase(), touchedFile],
        [normalizePath(freeFile).toLowerCase(), freeFile],
      ]))
      const ledger = await store.changes.ledger(ws)
      store.changes.pause(new Set([normalizePath(touchedFile).toLowerCase()]))
      store.changes.resume()
      let entry = null
      for (let attempt = 0; attempt < 300 && entry === null; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 10))
        entry = ledger.info('concurrent-change.txt') ?? null
      }
      assert.ok(entry !== null, '暂停期间的并发变化要补记')
      assert.equal(entry.s, 'session-main')
      assert.equal(ledger.info('touched-by-rollback.txt'), undefined)
    } finally {
      store.changes.detachWatcher(watcher)
      await rm(ws, { recursive: true, force: true })
    }
  })
})

test('cancelled undo keeps the conversation records (sessionDeleted must be false)', async () => {
  await withTempHome(async (home) => {
    const cwd = await mkdtemp(join(tmpdir(), 'dsh-cs-cancel-undo-'))
    const rows = [{ id: 'session-main', cwd, createdAt: Date.now() - 3000, origin: null, parentSession: null }]
    await seedSessions(home, rows, { 'session-main': '主对话' })
    await writeFile(join(cwd, 'keep.txt'), 'keep')
    const store = new Store(fakeCtx)
    await store.open()
    const jobs = new Jobs()
    const session = { header: { id: 'session-main', cwd, createdAt: Date.now() } }
    const record = await captureSnapshot(fakeCtx, store, jobs, session, { reason: 'test' })
    assert.ok(record !== null)
    const ledger = await store.changes.ledger(cwd)
    const bulk = []
    for (let index = 0; index < 300; index += 1) {
      bulk.push({ t: Date.now(), p: `bulk/f-${String(index).padStart(3, '0')}.txt`, s: 'session-main', o: 'c', h: '', z: 1 })
    }
    await ledger.append(bulk)
    await mkdir(join(cwd, 'bulk'), { recursive: true })
    for (let index = 0; index < 300; index += 1) {
      await writeFile(join(cwd, 'bulk', `f-${String(index).padStart(3, '0')}.txt`), 'x')
    }
    const ctx = sessionCtx(rows)
    const promise = undoSession(ctx, store, jobs, record.id)
    let job = null
    for (let attempt = 0; attempt < 400 && job === null; attempt += 1) {
      await new Promise(resolve => setImmediate(resolve))
      job = jobs.list().find(item => item.status === 'running' && item.kind === 'restore') ?? null
    }
    assert.ok(job !== null)
    jobs.cancel(job.id)
    const undone = await promise
    assert.equal(undone.restore.cancelled, true)
    assert.equal(undone.cleanup.cancelled, true)
    // 取消发生在清理记录之前：会话目录仍然在，路由必须报 sessionDeleted=false。
    assert.equal(existsSync(join(home, 'sessions', 'proj', 'session-main')), true)
    const sessionDeleted = undone.restore?.cancelled !== true && undone.cleanup?.cancelled !== true
    assert.equal(sessionDeleted, false)
    await rm(cwd, { recursive: true, force: true })
  })
})

test('pruneEmptyParents only removes empty directories (non-recursive)', async () => {
  const outer = await mkdtemp(join(tmpdir(), 'dsh-cs-prune-'))
  const deep = join(outer, 'a', 'b')
  await mkdir(deep, { recursive: true })
  await writeFile(join(deep, 'x.txt'), 'x')
  await rm(join(deep, 'x.txt'))
  await pruneEmptyParents(outer, join(deep, 'x.txt'))
  assert.equal(existsSync(deep), false)
  assert.equal(existsSync(join(outer, 'a')), false)
  assert.equal(existsSync(outer), true)
  // 非空目录不能删。
  await mkdir(deep, { recursive: true })
  await writeFile(join(deep, 'keep.txt'), 'keep')
  await pruneEmptyParents(outer, join(deep, 'gone.txt'))
  assert.equal(existsSync(deep), true)
  assert.equal(existsSync(join(deep, 'keep.txt')), true)
  await rm(outer, { recursive: true, force: true })
})

test('report totals stay exact when sample lists are truncated', async () => {
  await withTempHome(async () => {
    const { root, store, jobs, record } = await snapshotWorkspace()
    const ledger = await store.changes.ledger(root)
    const now = Date.now()
    const total = 405
    const rows = []
    for (let index = 0; index < total; index += 1) {
      rows.push({ t: now, p: `bulk/f-${String(index).padStart(3, '0')}.txt`, s: 'session-main', o: 'c', h: '', z: 1 })
    }
    await ledger.append(rows)
    await mkdir(join(root, 'bulk'), { recursive: true })
    for (let index = 0; index < total; index += 1) {
      await writeFile(join(root, 'bulk', `f-${String(index).padStart(3, '0')}.txt`), 'x')
    }
    const preview = await previewRestore(fakeCtx, store, record.id, {})
    assert.equal(preview.counts.delete, total)
    assert.equal(preview.deleteSample.length, 400)
    assert.equal(preview.truncated.deletes, true)
    const report = await restoreSnapshot(fakeCtx, store, jobs, record.id, {})
    assert.equal(report.totals.deleted, total)
    assert.equal(report.deleted.length, 400)
    assert.equal(report.counts.deleted, total)
    assert.equal(existsSync(join(root, 'bulk')), false)
    await rm(root, { recursive: true, force: true })
  })
})
