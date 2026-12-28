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
let sessionListDelayMs = 0
const ctx = {
  get(name) {
    if (name === 'webServer') return webServer
    if (name === 'sessionPersistence') {
      return {
        list: async () => {
          if (sessionListDelayMs > 0) await new Promise(resolve => setTimeout(resolve, sessionListDelayMs))
          return sessions
        },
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

test.before(async () => {
  // Other test files loaded in the same process may have pointed DSH_HOME at
  // their own temp dirs; pin it back before the runtime opens its store.
  process.env.DSH_HOME = home
  apply(ctx)
  await new Promise(resolve => setTimeout(resolve, 200))
})
test.beforeEach(() => {
  // Test files share one process under --test-isolation=none; pin the home
  // before every case so another file's temporary home cannot leak in.
  process.env.DSH_HOME = home
})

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
  assert.ok(routes.has('/conversation-snapshot/restore/preview'))
  assert.ok(routes.has('/conversation-snapshot/job/cancel'))
})

test('state exposes the ledger budget and protected roots', async () => {
  const result = await request('GET', '/conversation-snapshot/state')
  assert.equal(result.status, 200)
  assert.ok(result.body.ledger !== null && typeof result.body.ledger === 'object')
  assert.equal(result.body.ledger.maxBytes, 32 * 1024 * 1024)
  assert.ok(Array.isArray(result.body.ledger.workspaces))
  assert.ok(Array.isArray(result.body.protectedRoots))
  assert.equal(result.body.settings.ledgerGraceSeconds, 120)
  assert.equal(result.body.settings.lineRollback, false)
  assert.equal(result.body.settings.oldSnapshotPolicy, 'restore-only')
  assert.equal(result.body.settings.restoreWarnFiles, 500)
})

test('restore preview reports an error for an unknown snapshot', async () => {
  const result = await request('POST', '/conversation-snapshot/restore/preview', {
    snapshotId: 'snap-does-not-exist',
  }, { 'x-dsh-conversation-snapshot': '1' })
  assert.equal(result.status, 400)
  assert.equal(result.body.ok, false)
  assert.ok(String(result.body.error).includes('快照不存在'))
})

test('ledger / rollback settings round-trip', async () => {
  const updated = await request('POST', '/conversation-snapshot/settings', {
    settings: {
      ledgerMaxBytes: 8 * 1024 * 1024,
      ledgerGraceSeconds: 0,
      lineRollback: true,
      oldSnapshotPolicy: 'legacy-delete',
      restoreWarnFiles: 20,
    },
  }, { 'x-dsh-conversation-snapshot': '1' })
  assert.equal(updated.status, 200)
  assert.equal(updated.body.settings.ledgerMaxBytes, 8 * 1024 * 1024)
  assert.equal(updated.body.settings.ledgerGraceSeconds, 0)
  assert.equal(updated.body.settings.lineRollback, true)
  assert.equal(updated.body.settings.oldSnapshotPolicy, 'legacy-delete')
  assert.equal(updated.body.settings.restoreWarnFiles, 20)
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

test('deleting a conversation cascades its subagent conversations into the trash', async () => {
  sessionListDelayMs = 120
  const operationId = 'smoke-delete-1'
  const pending = request('POST', '/conversation-snapshot/delete/execute', {
    sessionId: 'session-1',
    operationId,
    confirmed: true,
    files: [],
    attachments: true,
    schedules: true,
  }, { 'x-dsh-conversation-snapshot': '1' })
  const observed = []
  let lockError = ''
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const listed = await request('GET', `/conversation-snapshot/jobs?operationId=${operationId}`)
    assert.equal(listed.status, 200)
    assert.ok(listed.body.jobs.every(job => job.meta?.operationId === operationId))
    const operation = listed.body.jobs.find(job => job.kind === 'delete-operation')
    if (operation !== undefined) {
      observed.push(`${operation.status}:${operation.phase}:${operation.done}/${operation.total}`)
      if (operation.status === 'running' && lockError === '') {
        const rival = await request('POST', '/conversation-snapshot/delete/execute', {
          sessionId: 'session-1',
          operationId: 'smoke-delete-rival',
          confirmed: true,
          files: [],
          attachments: true,
          schedules: true,
        }, { 'x-dsh-conversation-snapshot': '1' })
        assert.equal(rival.status, 400)
        lockError = rival.body.error
      }
      if (operation.status === 'done') break
    }
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.ok(observed.some(entry => entry.startsWith('running:')), observed.join(', '))
  assert.ok(lockError.includes('有任务正在运行'), lockError)
  const deleted = await pending
  assert.equal(deleted.status, 200)
  assert.equal(deleted.body.ok, true)
  assert.equal(deleted.body.result.cascade.count, 1)
  assert.equal(deleted.body.result.cascade.children[0].id, 'session-subagent')
  assert.equal(deleted.body.result.counts.children, 1)

  const finishedJobs = await request('GET', `/conversation-snapshot/jobs?operationId=${operationId}`)
  const operation = finishedJobs.body.jobs.find(job => job.kind === 'delete-operation')
  assert.ok(operation !== undefined)
  assert.equal(operation.status, 'done')
  assert.equal(operation.phase, 'finish')
  assert.equal(operation.done, 1)
  assert.equal(operation.total, 1)
  assert.equal(operation.result.ok, true)
  assert.equal(operation.result.children, 1)
  assert.equal(operation.result.errors, 0)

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
