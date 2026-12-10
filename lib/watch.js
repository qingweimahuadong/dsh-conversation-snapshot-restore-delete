/**
 * 工作区监听与归属判定。
 *
 * 只在「已建过快照的工作区」上挂 fs.watch(root, { recursive: true })。
 * 变化 100ms 去抖后合并处理：stat 判断新建/修改/删除、算内容哈希、写变更账本，
 * 并顺带更新行级归属。
 *
 * 归属规则：
 *  - 当下 status === 'running' 的 agent 才算（ctx.get('agents').list()）；
 *  - 子智能体会话沿 parentSession 解析到根主对话；
 *  - 同一个工作区里多个根对话同时运行 → 一条变化记给每个根会话，账本自然标 shared；
 *  - 会话从 running 变 idle 后，在 settings.ledgerGraceSeconds 秒内仍算它的
 *    （「最近活跃会话 + 过期时间」表，每秒轮询一次状态切换）；
 *  - DSH 没运行期间的变化不记（这是设计）。
 */
import { watch } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { resolveRootSessionId } from './changes.js'
import { listSessions } from './sessions.js'
import { compileExcludes } from './walk.js'
import {
  dshHome, errorMessage, inside, isPluginPath, isProtectedPath, normalizePath, samePath, sha256,
  workspaceKey,
} from './util.js'

export const DEBOUNCE_MS = 100
export const POLL_MS = 1000
export const SESSION_REFRESH_MS = 15_000
/** 超过这个大小的文件不读内容算哈希（账本里 h 留空，只记字节数）。 */
export const HASH_LIMIT_BYTES = 2 * 1024 * 1024
const BIRTH_TOLERANCE_MS = 5000

/**
 * 「最近活跃会话 + 过期时间」表。
 *
 * update() 接收某工作区当前的 running 会话集合，把刚结束的会话记入宽限表；
 * ownersFor() 返回当下应记的会话：有 running 就只认 running；没有 running 时
 * 用还在宽限期内的会话。宽限期为 0 时等价于严格只认正在跑的。
 */
export class Attribution {
  constructor(options = {}) {
    this.graceSeconds = typeof options.graceSeconds === 'function'
      ? options.graceSeconds
      : () => (options.graceSeconds ?? 120)
    this.now = typeof options.now === 'function' ? options.now : Date.now
    /** @type {Map<string, Set<string>>} workspaceKey -> 上一轮 running */
    this.lastRunning = new Map()
    /** @type {Map<string, Map<string, number>>} workspaceKey -> sessionId -> 过期时刻 */
    this.grace = new Map()
  }

  update(workspaceKeyValue, runningIds) {
    const now = this.now()
    const current = new Set(Array.isArray(runningIds) ? runningIds.filter(Boolean) : [])
    const previous = this.lastRunning.get(workspaceKeyValue) ?? new Set()
    let table = this.grace.get(workspaceKeyValue)
    if (table === undefined) {
      table = new Map()
      this.grace.set(workspaceKeyValue, table)
    }
    const graceMs = Math.max(0, Number(this.graceSeconds()) || 0) * 1000
    for (const id of previous) {
      if (!current.has(id)) table.set(id, now + graceMs)
    }
    for (const id of current) table.delete(id)
    this.lastRunning.set(workspaceKeyValue, current)
  }

  ownersFor(workspaceKeyValue, now = this.now()) {
    const running = this.lastRunning.get(workspaceKeyValue)
    if (running !== undefined && running.size > 0) return [...running]
    const table = this.grace.get(workspaceKeyValue)
    if (table === undefined) return []
    const out = []
    for (const [id, expiresAt] of table) {
      if (expiresAt > now) out.push(id)
      else table.delete(id)
    }
    return out
  }

  /** 调试/测试快照。 */
  snapshot() {
    const grace = {}
    for (const [key, table] of this.grace) grace[key] = Object.fromEntries(table)
    return { lastRunning: Object.fromEntries([...this.lastRunning].map(([key, set]) => [key, [...set]])), grace }
  }
}

function relativeSlash(root, abs) {
  return relative(root, abs).split(sep).join('/')
}

/**
 * 工作区监听器。Runtime 在插件 apply 时创建并 start()，stop() 时关闭。
 */
export class WorkspaceWatchers {
  constructor({ ctx, store }) {
    this.ctx = ctx
    this.store = store
    /** @type {Map<string, {root:string, watcher:object, paused:boolean}>} */
    this.watchers = new Map()
    /** @type {Map<string, Map<string, string>>} workspaceKey -> absLower -> abs */
    this.pending = new Map()
    /** @type {Map<string, Map<string, string>>} 暂停期间缓冲、恢复后补记的路径 */
    this.pausedBuffer = new Map()
    /** @type {Map<string, object>} workspaceKey -> debounce timer */
    this.timers = new Map()
    this.attribution = new Attribution({
      graceSeconds: () => (this.store?.settings?.ledgerGraceSeconds ?? 120),
    })
    this.pollTimer = null
    this.closed = false
    this.startedAt = Date.now()
    this.warned = new Set()
    this.sessionCache = { at: 0, byId: new Map() }
    this.processing = new Set()
    this.excludeCache = { key: '', matcher: null }
    this.persistenceBusy = false
  }

  service(name) {
    try {
      return this.ctx?.get?.(name)
    } catch {
      return undefined
    }
  }

  async start() {
    if (this.closed) return
    this.store?.changes?.attachWatcher?.(this)
    await this.ensureFromStore()
    this.pollTimer = setInterval(() => { void this.poll() }, POLL_MS)
    this.pollTimer.unref?.()
    await this.poll()
  }

  /** 对 store 里所有已建过快照的工作区挂监听。 */
  async ensureFromStore() {
    const workspaces = Object.values(this.store?.index?.workspaces ?? {})
    for (const workspace of workspaces) {
      if (typeof workspace?.path !== 'string' || workspace.path === '') continue
      if (!Array.isArray(workspace.snapshots) || workspace.snapshots.length === 0) continue
      await this.ensureWorkspace(workspace.path)
    }
  }

  /**
   * 对某个工作区挂监听；重复调用是无害的。
   * 关闭/异常时优雅降级：只记一次警告，不影响插件其它功能。
   */
  async ensureWorkspace(workspacePath) {
    if (this.closed) return false
    if (this.store?.settings?.enabled !== true) return false
    const root = normalizePath(workspacePath)
    if (root === '' || this.store?.settings?.enabled !== true) return false
    if (samePath(root, dshHome()) || inside(dshHome(), root)) return false
    const key = workspaceKey(root)
    if (this.watchers.has(key)) return true
    try {
      const watcher = watch(root, { recursive: true }, (event, filename) => {
        this.onEvent(root, key, filename)
      })
      watcher.on('error', (error) => { this.onWatchError(key, error) })
      watcher.on('close', () => { this.watchers.delete(key) })
      this.watchers.set(key, { root, watcher, paused: false })
      // 账本按需加载，避免第一次事件时再读盘。
      void this.store?.changes?.ledger(root).catch(() => {})
      void this.store?.changes?.lineLedger(root).catch(() => {})
      return true
    } catch (error) {
      this.warnOnce(`watch-${key}`, `watch unavailable for ${root}: ${errorMessage(error)}`)
      return false
    }
  }

  warnOnce(key, message) {
    if (this.warned.has(key)) return
    this.warned.add(key)
    void this.store?.log?.(`watcher: ${message}`)
  }

  onWatchError(key, error) {
    this.warnOnce(`error-${key}`, `watch error: ${errorMessage(error)}；已降级为不监听`)
    const entry = this.watchers.get(key)
    if (entry === undefined) return
    try { entry.watcher.close() } catch { /* already closed */ }
    this.watchers.delete(key)
  }

  /** 收到一个文件系统事件：过滤 → 排队 → 100ms 去抖。 */
  onEvent(root, key, filename) {
    if (this.closed) return
    if (this.store?.settings?.enabled !== true) return
    if (typeof filename !== 'string' || filename === '') return
    let abs
    try {
      abs = normalizePath(join(root, filename))
    } catch {
      return
    }
    let rel
    try {
      rel = relativeSlash(root, abs)
    } catch {
      return
    }
    if (rel === '' || rel.startsWith('..') || rel.includes(':') === true) return
    if (this.ignored(rel, abs)) return
    if (this.store?.changes?.paused === true) {
      // 回滚/删除期间先缓冲；恢复后只丢弃回滚自己碰过的路径，其它补记。
      let buffer = this.pausedBuffer.get(key)
      if (buffer === undefined) {
        buffer = new Map()
        this.pausedBuffer.set(key, buffer)
      }
      buffer.set(abs.toLowerCase(), abs)
      return
    }
    let queue = this.pending.get(key)
    if (queue === undefined) {
      queue = new Map()
      this.pending.set(key, queue)
    }
    queue.set(abs.toLowerCase(), abs)
    if (this.timers.has(key)) return
    const timer = setTimeout(() => {
      this.timers.delete(key)
      void this.flush(root, key)
    }, DEBOUNCE_MS)
    timer.unref?.()
    this.timers.set(key, timer)
  }

  /** 忽略：快照 excludes、受保护目录、插件自身、DSH_HOME 内部。 */
  ignored(rel, abs) {
    if (isPluginPath(abs)) return true
    if (isProtectedPath(abs)) return true
    const home = normalizePath(dshHome())
    if (samePath(home, abs) || inside(home, abs)) return true
    const settings = this.store?.settings ?? {}
    const signature = JSON.stringify([settings.excludes ?? [], settings.includeAll === true])
    if (this.excludeCache.key !== signature) {
      this.excludeCache = {
        key: signature,
        matcher: compileExcludes(settings.excludes ?? [], settings.includeAll === true),
      }
    }
    // 逐段匹配：node_modules/dep.js 这种被排除目录下的文件也要忽略。
    const segments = rel.split('/')
    for (let index = 0; index < segments.length; index += 1) {
      const prefix = segments.slice(0, index + 1).join('/')
      if (this.excludeCache.matcher.test(prefix, segments[index])) return true
    }
    return false
  }

  /** 刷新去抖后的批处理。 */
  async flush(root, key) {
    if (this.closed) return
    const queue = this.pending.get(key)
    this.pending.delete(key)
    if (queue === undefined || queue.size === 0) return
    if (this.processing.has(key)) {
      // 上一次批处理还在跑：并回队列，稍后再来。
      const existing = this.pending.get(key)
      for (const [absLower, abs] of queue) {
        if (existing === undefined) this.pending.set(key, new Map([[absLower, abs]]))
        else existing.set(absLower, abs)
      }
      if (!this.timers.has(key)) {
        const timer = setTimeout(() => {
          this.timers.delete(key)
          void this.flush(root, key)
        }, DEBOUNCE_MS)
        timer.unref?.()
        this.timers.set(key, timer)
      }
      return
    }
    this.processing.add(key)
    try {
      await this.record(root, key, [...queue.values()])
    } catch (error) {
      this.warnOnce(`record-${key}`, `record failed: ${errorMessage(error)}`)
    } finally {
      this.processing.delete(key)
    }
  }

  async record(root, key, absPaths, options = {}) {
    if ((this.closed && options.force !== true) || this.store?.changes?.paused === true) return
    if (this.store?.settings?.enabled !== true) return
    const running = this.collectRunning()
    this.attribution.update(key, running.get(key) ?? [])
    const owners = await this.resolveOwners(this.attribution.ownersFor(key))
    if (owners.length === 0) return
    const ledger = await this.store.changes.ledger(root)
    const lineLedger = await this.store.changes.lineLedger(root)
    if (ledger === null) return
    const records = []
    const now = Date.now()
    let processed = 0
    for (const abs of absPaths) {
      processed += 1
      if (processed % 25 === 0) await new Promise(resolve => setImmediate(resolve))
      const rel = relativeSlash(root, abs)
      if (rel === '' || rel.startsWith('..')) continue
      if (this.ignored(rel, abs)) continue
      const info = await stat(abs).catch(() => null)
      if (info === null) {
        for (const owner of owners) {
          records.push({ t: now, p: rel, s: owner, o: 'd', h: '', z: 0 })
        }
        void lineLedger?.forget?.(rel)
        continue
      }
      if (!info.isFile()) continue
      const op = this.operationFor(ledger, rel, info)
      let hash = ''
      if (info.size <= HASH_LIMIT_BYTES) {
        try {
          hash = sha256(await readFile(abs))
        } catch {
          hash = ''
        }
      }
      for (const owner of owners) {
        records.push({ t: now, p: rel, s: owner, o: op, h: hash, z: info.size })
      }
      if (lineLedger !== null) {
        try {
          await lineLedger.note({ rel, abs, op, owners, size: info.size })
        } catch (error) {
          this.warnOnce(`lines-${key}`, `line note failed: ${errorMessage(error)}`)
        }
      }
    }
    if (records.length > 0) await ledger.append(records)
  }

  /** 新建 or 修改：账本里没记过且出生时间在监听开始之后 → 新建。 */
  operationFor(ledger, rel, info) {
    const entry = ledger?.info?.(rel)
    if (entry !== undefined) return 'm'
    const birth = Number(info?.birthtimeMs) || 0
    return birth > this.startedAt - BIRTH_TOLERANCE_MS ? 'c' : 'm'
  }

  /** 子会话 → 根主对话；去重（主对话和它的子代理同时 running 时只算一个）。 */
  async resolveOwners(sessionIds) {
    await this.ensureSessions()
    const roots = []
    const seen = new Set()
    for (const id of Array.isArray(sessionIds) ? sessionIds : []) {
      if (typeof id !== 'string' || id === '' || seen.has(id)) continue
      seen.add(id)
      const root = this.rootOf(id)
      if (typeof root !== 'string' || root === '' || roots.includes(root)) continue
      roots.push(root)
    }
    return roots
  }

  rootOf(sessionId) {
    return resolveRootSessionId(this.sessionCache.byId, sessionId)
  }

  /** 合并 live agent 与会话持久化列表，缓存 15 秒。 */
  async ensureSessions(force = false) {
    const now = Date.now()
    if (!force && this.sessionCache.at > 0 && now - this.sessionCache.at < SESSION_REFRESH_MS) return
    this.sessionCache.at = now
    const byId = new Map(this.sessionCache.byId)
    for (const agent of this.listAgents()) {
      try {
        const header = agent?.session?.header
        if (header === null || header === undefined || typeof header.id !== 'string') continue
        byId.set(header.id, {
          origin: header.origin ?? null,
          parentSession: header.parentSession ?? null,
          cwd: header.cwd ?? null,
        })
      } catch {
        /* 单个 agent 读不到不影响 */
      }
    }
    this.sessionCache.byId = byId
    await this.refreshFromPersistence(force)
  }

  async refreshFromPersistence(force = false) {
    const now = Date.now()
    if (!force && now - (this.persistenceAt ?? 0) < SESSION_REFRESH_MS) return
    if (this.persistenceBusy === true) return
    this.persistenceBusy = true
    this.persistenceAt = now
    try {
      const rows = await listSessions(this.ctx).catch(() => [])
      for (const row of rows) {
        if (typeof row?.id !== 'string') continue
        this.sessionCache.byId.set(row.id, {
          origin: row.origin ?? null,
          parentSession: row.parentSession ?? null,
          cwd: row.cwd ?? null,
        })
      }
    } finally {
      this.persistenceBusy = false
    }
  }

  listAgents() {
    const agents = this.service('agents')
    if (agents === undefined) return []
    try {
      return typeof agents.list === 'function' ? (agents.list() ?? []) : []
    } catch {
      return []
    }
  }

  /**
   * 每个工作区当下 running 的会话集合。
   *
   * @returns {Map<string, string[]>} workspaceKey -> session ids
   */
  collectRunning() {
    const result = new Map()
    const list = this.listAgents()
    for (const [key, entry] of this.watchers) {
      const ids = []
      result.set(key, ids)
      for (const agent of list) {
        try {
          if (agent?.status !== 'running') continue
          const header = agent?.session?.header
          const cwd = typeof header?.cwd === 'string' ? header.cwd : ''
          if (cwd === '' || !samePath(cwd, entry.root)) continue
          const id = String(header.id ?? agent.id ?? '')
          if (id !== '') ids.push(id)
        } catch {
          /* 单个 agent 坏了不影响归属 */
        }
      }
    }
    return result
  }

  /**
   * 暂停结束：补记账本暂停期间缓冲、且不是本次回滚自己产生的变化。
   *
   * @param {Set<string>} touched 本次回滚自己写入/删除/切行的绝对路径（小写）
   */
  async flushPaused(touched) {
    const entries = [...this.pausedBuffer]
    this.pausedBuffer.clear()
    if (this.closed || entries.length === 0) return
    const touchedSet = touched instanceof Set ? touched : new Set()
    for (const [key, buffer] of entries) {
      const entry = this.watchers.get(key)
      if (entry === undefined) continue
      const paths = []
      for (const [lower, abs] of buffer) {
        if (touchedSet.has(lower)) continue
        paths.push(abs)
      }
      if (paths.length === 0) continue
      try {
        await this.record(entry.root, key, paths)
      } catch (error) {
        this.warnOnce(`paused-${key}`, `paused record failed: ${errorMessage(error)}`)
      }
    }
  }

  async poll() {
    if (this.closed) return
    const running = this.collectRunning()
    for (const [key, ids] of running) this.attribution.update(key, ids)
  }

  async stop() {
    if (this.closed) return
    this.closed = true
    this.store?.changes?.detachWatcher?.(this)
    this.pausedBuffer.clear()
    if (this.pollTimer !== null) clearInterval(this.pollTimer)
    this.pollTimer = null
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    const roots = new Map([...this.watchers].map(([key, entry]) => [key, entry.root]))
    for (const [key, entry] of this.watchers) {
      try { entry.watcher.close() } catch { /* already closed */ }
      this.watchers.delete(key)
    }
    // 尽量把还没落盘的批处理写掉。
    for (const [key, queue] of this.pending) {
      const root = roots.get(key)
      if (queue.size === 0 || typeof root !== 'string') continue
      try {
        await this.record(root, key, [...queue.values()], { force: true })
      } catch {
        /* best effort */
      }
    }
    this.pending.clear()
  }
}
