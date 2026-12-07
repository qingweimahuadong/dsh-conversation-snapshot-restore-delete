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
await writeFile(join(home, 'storages', 'workspace.json'), JSON.stringify({
  unit: { name: 'workspace', version: 2 },
  global: { workspaceIds: ['w1'], archivedSessionIds: [], pinnedSessionIds: [] },
  tables: { workspaces: { w1: { path: 'C:\\\\demo', sessionIds: ['session-1'] } } },
}))
await writeFile(join(home, 'storages', 'session_projcache', 'sessions', 'session-1.json'), JSON.stringify({
  version: 7,
  record: { rows: { title: { val: 'Demo conversation' } } },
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
})

test('state lists sessions and snapshots without event text', async () => {
  const result = await request('GET', '/conversation-snapshot/state')
  assert.equal(result.status, 200)
  assert.equal(result.body.ok, true)
  assert.equal(result.body.sessions.length, 1)
  assert.equal(result.body.sessions[0].id, 'session-1')
  assert.equal(JSON.stringify(result.body).includes('user/message'), false)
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

test('POST without the marker header is rejected', async () => {
  const result = await request('POST', '/conversation-snapshot/settings', { settings: { keepDays: 9 } })
  assert.equal(result.status, 403)
  assert.equal(result.body.ok, false)
})

test('cross-site request is rejected', async () => {
  const result = await request('GET', '/conversation-snapshot/state', undefined, { 'sec-fetch-site': 'cross-site' })
  assert.equal(result.status, 403)
})
