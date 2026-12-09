import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

const home = await mkdtemp(join(tmpdir(), 'dsh-cs-host-'))
process.env.DSH_HOME = home
await mkdir(join(home, 'storages'), { recursive: true })
await mkdir(join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true })
await mkdir(join(home, 'sessions', '--demo--', 'session-1'), { recursive: true })
await mkdir(join(home, 'sessions', '--demo--', 'session-subagent'), { recursive: true })
await writeFile(join(home, 'storages', 'workspace.json'), JSON.stringify({
  unit: { name: 'workspace', version: 2 },
  global: { workspaceIds: ['w1'], archivedSessionIds: [], pinnedSessionIds: [] },
  tables: { workspaces: { w1: { path: 'C:\\\\demo', sessionIds: ['session-1'] } } },
}))
await writeFile(join(home, 'storages', 'session_projcache', 'sessions', 'session-1.json'), JSON.stringify({
  version: 7,
  record: { rows: { title: { val: 'Demo conversation' } } },
}))
await writeFile(join(home, 'storages', 'session_projcache', 'sessions', 'session-subagent.json'), JSON.stringify({
  version: 7,
  record: { rows: { title: { val: 'Subagent conversation' } } },
}))

const { apply } = await import('../index.js')

const routes = new Map()
const webServer = {
  register(route) {
    routes.set(route.path, route.handler)
    return () => routes.delete(route.path)
  },
}
const sessions = [{
  header: { id: 'session-1', cwd: 'C:\\demo', createdAt: Date.now() - 86400000 },
  sizeBytes: 123,
  location: { path: join(home, 'sessions', '--demo--', 'session-1', 'session.v4.jsonl.zstd') },
}, {
  header: {
    id: 'session-subagent',
    cwd: 'C:\\demo',
    createdAt: Date.now() - 43200000,
    origin: 'subagent',
    parentSession: 'session-1',
  },
  sizeBytes: 64,
  location: { path: join(home, 'sessions', '--demo--', 'session-subagent', 'session.v4.jsonl.zstd') },
}]
const ctx = {
  get(name) {
    if (name === 'webServer') return webServer
    if (name === 'sessionPersistence') {
      return {
        list: async () => sessions,
        open: async () => ({ read: async () => ({ events: [] }), close: async () => {} }),
      }
    }
    return undefined
  },
  inject(_deps, callback) {
    callback({ webServer })
    return () => {}
  },
  effect(fn) {
    try { return fn() } catch { return () => {} }
  },
  on() { return () => {} },
  emit() {},
}

apply(ctx)
await new Promise(resolve => setTimeout(resolve, 200))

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
    setTimeout(() => { clearInterval(timer); reject(new Error('timeout')) }, 5000)
  })
}

test('routes are registered', () => {
  assert.ok(routes.has('/conversation-snapshot/state'))
  assert.ok(routes.has('/conversation-snapshot/jobs'))
  assert.ok(routes.has('/conversation-snapshot/delete/scan'))
  assert.ok(routes.has('/conversation-snapshot/snapshot/preview'))
})

test('state lists sessions and snapshots without event text', async () => {
  const result = await request('GET', '/conversation-snapshot/state')
  assert.equal(result.status, 200)
  assert.equal(result.body.ok, true)
  assert.equal(result.body.sessions.length, 2)
  const main = result.body.sessions.find(row => row.id === 'session-1')
  assert.ok(main !== undefined)
  assert.equal(main.isSubagent, false)
  assert.equal(main.parentSession, null)
  const subagent = result.body.sessions.find(row => row.id === 'session-subagent')
  assert.ok(subagent !== undefined)
  assert.equal(subagent.origin, 'subagent')
  assert.equal(subagent.parentSession, 'session-1')
  assert.equal(subagent.isSubagent, true)
  assert.equal(JSON.stringify(result.body).includes('user/message'), false)
  // Trash metadata carries the newest entries only and the total count.
  assert.ok(result.body.trashMeta !== undefined)
  assert.equal(typeof result.body.trashMeta.total, 'number')
  assert.equal(result.body.trashMeta.truncated, false)
  assert.equal(result.body.trashMeta.shown, (result.body.trash ?? []).length)
  // Rollback safety defaults travel to the client.
  assert.equal(result.body.settings.restoreMaxDelete, 300)
  assert.equal(result.body.settings.restoreMaxDeleteBytes, 500 * 1024 * 1024)
})

test('settings round-trip persists', async () => {
  const before = await request('GET', '/conversation-snapshot/state')
  const updated = await request('POST', '/conversation-snapshot/settings', { settings: { keepDays: 3 } }, { 'x-dsh-conversation-snapshot': '1' })
  assert.equal(updated.status, 200)
  assert.equal(updated.body.settings.keepDays, 3)
  const after = await request('GET', '/conversation-snapshot/state')
  assert.equal(after.body.settings.keepDays, 3)
  assert.notEqual(before.body.settings.keepDays, 3)
})

test('rollback limits round-trip through settings', async () => {
  const updated = await request('POST', '/conversation-snapshot/settings', {
    settings: { restoreMaxDelete: 42, restoreMaxDeleteBytes: 1024 * 1024 },
  }, { 'x-dsh-conversation-snapshot': '1' })
  assert.equal(updated.status, 200)
  assert.equal(updated.body.settings.restoreMaxDelete, 42)
  assert.equal(updated.body.settings.restoreMaxDeleteBytes, 1024 * 1024)
  const state = await request('GET', '/conversation-snapshot/state')
  assert.equal(state.body.settings.restoreMaxDelete, 42)
})

test('POST without the marker header is rejected', async () => {
  const result = await request('POST', '/conversation-snapshot/settings', { settings: { keepDays: 9 } })
  assert.equal(result.status, 403)
  assert.equal(result.body.ok, false)
})

test('cross-site request is rejected', async () => {
  const result = await request('GET', '/conversation-snapshot/state', undefined, { 'sec-fetch-site': 'cross-site' })
  assert.equal(result.status, 403)
})

test('deleting a conversation cascades its subagent conversations into the trash', async () => {
  const deleted = await request('POST', '/conversation-snapshot/delete/execute', {
    sessionId: 'session-1',
    confirmed: true,
    files: [],
    attachments: true,
    schedules: true,
  }, { 'x-dsh-conversation-snapshot': '1' })
  assert.equal(deleted.status, 200)
  assert.equal(deleted.body.ok, true)
  assert.equal(deleted.body.result.cascade.count, 1)
  assert.equal(deleted.body.result.cascade.children[0].id, 'session-subagent')
  assert.equal(deleted.body.result.counts.children, 1)

  const state = await request('GET', '/conversation-snapshot/state')
  const entries = state.body.trash ?? []
  const mainLog = entries.find(row => row.kind === 'session-log' && row.sessionId === 'session-1')
  assert.ok(mainLog !== undefined)
  assert.equal(mainLog.isSubagent, undefined)
  assert.equal(mainLog.cascadeChildren.length, 1)
  assert.equal(mainLog.cascadeChildren[0].id, 'session-subagent')
  const subLog = entries.find(row => row.kind === 'session-log' && row.sessionId === 'session-subagent')
  assert.ok(subLog !== undefined)
  assert.equal(subLog.isSubagent, true)
  assert.equal(subLog.parentSessionId, 'session-1')
  assert.equal(subLog.parentTitle, 'Demo conversation')
  assert.equal(subLog.rootSessionId, 'session-1')
  const audit = state.body.cascadeLog.at(-1)
  assert.equal(audit.reason, 'delete')
  assert.equal(audit.rootSessionId, 'session-1')
  assert.equal(audit.children.length, 1)
})

test('rollback preview requires a snapshot id', async () => {
  const result = await request('POST', '/conversation-snapshot/snapshot/preview', {}, { 'x-dsh-conversation-snapshot': '1' })
  assert.equal(result.status, 400)
  assert.equal(result.body.ok, false)
  assert.match(result.body.error, /快照 id/)
})

test('trash list returns the newest entries plus page metadata', async () => {
  const result = await request('GET', '/conversation-snapshot/trash/list')
  assert.equal(result.status, 200)
  assert.equal(result.body.ok, true)
  assert.ok(Array.isArray(result.body.items))
  assert.ok(result.body.meta.total >= result.body.items.length)
  assert.equal(result.body.meta.shown, result.body.items.length)
  assert.equal(typeof result.body.meta.bytes, 'number')
  for (const row of result.body.items) assert.equal(typeof row.kind, 'string')
})
