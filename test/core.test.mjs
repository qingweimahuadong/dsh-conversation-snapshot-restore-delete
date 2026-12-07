import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'dsh-cs-home-'))

const { Store } = await import('../lib/store.js')
const { Jobs } = await import('../lib/jobs.js')
const { captureSnapshot, restoreSnapshot } = await import('../lib/snapshot.js')
const { walkTree } = await import('../lib/walk.js')
const { extractTraces } = await import('../lib/sessions.js')
const { inside, resolveInside, sha256, isPluginPath, pluginRoot } = await import('../lib/util.js')
const { restoreAssets } = await import('../lib/backup.js')

const fakeCtx = { get: () => undefined, emit: () => {} }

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
