/**
 * 变更账本：记录「哪个对话改了哪个文件」。
 *
 * 设计要点：
 *  - 一个工作区一本账，落在 <DSH_HOME>/conversation-snapshot/changes/ 下，按天分片：
 *      changes/<workspaceKey>-<YYYY-MM-DD>.jsonl
 *    每行一条 JSON 记录 {t,p,s,o,h,z}：时间、相对路径、会话 id、操作、内容哈希、字节数。
 *  - 追加写；内存里只保留最后写者索引，不整份读入内容。
 *  - 容量按字节控制：超过 settings.ledgerMaxBytes 时先标记「已满」并写 plugin.log，
 *    再从旧到新裁剪到 80%，然后按保留后的记录重建内存索引。
 *  - 子智能体会话写入时沿 parentSession 向上解析到根主对话，账本只记根会话 id，
 *    因此跨同一棵对话树不会被误判成 shared。
 */
import { createReadStream } from 'node:fs'
import {
  appendFile, open, readFile, readdir, rm, stat,
} from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { LineLedger } from './lines.js'
import {
  ensureDir, errorMessage, IS_WINDOWS, normalizePath, workspaceKey, writeTextAtomic,
} from './util.js'
import { listWorkspaces } from './workspace.js'

/** changes/ 目录下每本账的分片名：<16 位 workspaceKey>-<YYYY-MM-DD>.jsonl */
export const SHARD_PATTERN = /^([0-9a-f]{16})-(\d{4}-\d{2}-\d{2})\.jsonl$/
const DEFAULT_LEDGER_BYTES = 32 * 1024 * 1024
const TRIM_RATIO = 0.8
const MAX_LOAD_SHARDS = 400
const MAX_SESSION_DEPTH = 32

function dayKey(date = Date.now()) {
  const value = new Date(date)
  const year = value.getFullYear()
  const month = String(value.getMonth() + 1).padStart(2, '0')
  const day = String(value.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function relKey(rel) {
  return String(rel).replace(/\\/g, '/').toLowerCase()
}

function normalizeRel(rel) {
  return String(rel).replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/{2,}/g, '/')
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 把一条落盘记录变成内存索引项；返回 null 表示坏记录。
 *
 * @param {unknown} raw
 * @returns {{t:number,p:string,s:string,o:string,h:string,z:number}|null}
 */
export function parseRecord(raw) {
  if (!isPlainObject(raw)) return null
  const p = typeof raw.p === 'string' ? normalizeRel(raw.p) : ''
  const s = typeof raw.s === 'string' ? raw.s : ''
  if (p === '' || s === '') return null
  const o = raw.o === 'c' || raw.o === 'm' || raw.o === 'd' ? raw.o : 'm'
  return {
    t: Number.isFinite(Number(raw.t)) ? Number(raw.t) : 0,
    p,
    s,
    o,
    h: typeof raw.h === 'string' ? raw.h : '',
    z: Number.isFinite(Number(raw.z)) ? Math.max(0, Number(raw.z)) : 0,
  }
}

/**
 * 子会话 → 根主对话：沿 parentSession 向上，遇到非 subagent 或断链即停，带防环。
 *
 * @param {Map<string, {origin?:string|null, parentSession?:string|null}>} byId
 * @param {string} sessionId
 * @returns {string} 根会话 id；找不到父会话时返回自身
 */
export function resolveRootSessionId(byId, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return ''
  let current = sessionId
  const seen = new Set([sessionId])
  for (let depth = 0; depth < MAX_SESSION_DEPTH; depth += 1) {
    const row = byId instanceof Map ? byId.get(current) : undefined
    if (row === undefined) break
    const parent = typeof row.parentSession === 'string' ? row.parentSession : ''
    if (row.origin !== 'subagent' || parent === '' || seen.has(parent)) break
    seen.add(parent)
    current = parent
  }
  return current
}

/** 内存索引里的一条路径归属。 */
class WorkspaceLedger {
  constructor(hub, workspacePath) {
    this.hub = hub
    this.store = hub.store
    this.workspacePath = normalizePath(workspacePath)
    this.key = workspaceKey(this.workspacePath)
    /** @type {Map<string, {p:string,s:string,t:number,o:string,h:string,z:number,shared:boolean}>} */
    this.index = new Map()
    /** @type {Map<string, Set<string>>} sessionId -> 相对路径 key */
    this.sessionPaths = new Map()
    /** @type {Map<string, Set<string>>} 相对路径 key -> 写过的 sessionId */
    this.pathSessions = new Map()
    /** @type {Map<string, number>} 分片文件名 -> 字节数 */
    this.sizes = new Map()
    this.totalBytes = 0
    this.loadedBytes = 0
    this.loaded = false
    this.trimmed = false
    this.trimmedAt = 0
    this.lastError = ''
    this.appendChain = Promise.resolve()
    this.loadPromise = null
  }

  maxBytes() {
    const value = Number(this.store?.settings?.ledgerMaxBytes)
    return Number.isFinite(value) && value > 0 ? value : DEFAULT_LEDGER_BYTES
  }

  shardName(date = Date.now()) {
    return `${this.key}-${dayKey(date)}.jsonl`
  }

  /** 载入账本；只读记录行、只建内存索引，可重复调用。 */
  async load() {
    if (this.loaded) return this
    if (this.loadPromise !== null) return this.loadPromise
    this.loadPromise = this.#loadNow().catch((error) => {
      this.lastError = errorMessage(error)
      this.loaded = true
      return this
    })
    return this.loadPromise
  }

  async #loadNow() {
    const directory = this.hub.root
    const entries = await readdir(directory).catch(() => [])
    const names = entries
      .filter(name => SHARD_PATTERN.test(name) && name.startsWith(`${this.key}-`))
      .sort()
    for (const name of names) {
      const info = await stat(join(directory, name)).catch(() => null)
      if (info !== null && info.isFile()) this.sizes.set(name, info.size)
      else this.sizes.delete(name)
    }
    const ordered = [...this.sizes.keys()]
    const max = this.maxBytes()
    const chosen = []
    let bytes = 0
    // 从最新分片往回挑，保证「加载量受上限约束」时留下的是最近的状态。
    for (let i = ordered.length - 1; i >= 0 && chosen.length < MAX_LOAD_SHARDS; i -= 1) {
      const name = ordered[i]
      const size = this.sizes.get(name) ?? 0
      if (chosen.length > 0 && bytes + size > max) break
      chosen.push(name)
      bytes += size
      if (bytes >= max) break
    }
    chosen.reverse()
    for (const name of chosen) {
      // 单个分片就可能超过上限：只读它的尾部，仍然不超过上限。
      if ((this.sizes.get(name) ?? 0) > max) await this.#readShardTail(name, max)
      else await this.#readShard(name)
    }
    this.loadedBytes = Math.min(bytes, Math.max(0, max))
    this.totalBytes = [...this.sizes.values()].reduce((sum, size) => sum + size, 0)
    // 裁剪提示要能跨重启保留：读 changes/<key>.trimmed.json 标记。
    const marker = await readFile(join(this.hub.root, `${this.key}.trimmed.json`), 'utf8').catch(() => null)
    if (marker !== null) {
      try {
        const parsed = JSON.parse(marker)
        this.trimmed = parsed?.trimmed === true
        this.trimmedAt = Number(parsed?.at) || 0
      } catch {
        /* 坏标记文件忽略 */
      }
    }
    this.loaded = true
    return this
  }

  async #readShard(name) {
    const file = join(this.hub.root, name)
    const input = createReadStream(file, { encoding: 'utf8' })
    const lines = createInterface({ input, crlfDelay: Infinity })
    try {
      for await (const line of lines) this.#applyLine(line)
    } catch (error) {
      this.lastError = errorMessage(error)
    } finally {
      lines.close()
      input.destroy()
    }
  }

  async #readShardTail(name, limit) {
    const file = join(this.hub.root, name)
    let handle = null
    try {
      handle = await open(file, 'r')
      const info = await handle.stat()
      const start = Math.max(0, info.size - limit)
      const length = info.size - start
      const buffer = Buffer.allocUnsafe(length)
      await handle.read(buffer, 0, length, start)
      let text = buffer.toString('utf8')
      if (start > 0) {
        const newline = text.indexOf('\n')
        if (newline < 0) return
        text = text.slice(newline + 1)
      }
      for (const line of text.split('\n')) this.#applyLine(line)
    } catch (error) {
      this.lastError = errorMessage(error)
    } finally {
      try { await handle?.close() } catch { /* already closed */ }
      this.loadedBytes += limit
    }
  }

  #applyLine(line) {
    const text = typeof line === 'string' ? line.trim() : ''
    if (text === '') return
    let raw
    try {
      raw = JSON.parse(text)
    } catch {
      return // 损坏行跳过
    }
    const record = parseRecord(raw)
    if (record === null) return
    this.applyRecord(record)
  }

  /** 把一条记录并入内存索引（同路径只留最后写者，不同会话写过则 shared）。 */
  applyRecord(record) {
    const key = relKey(record.p)
    const existing = this.index.get(key)
    if (existing === undefined) {
      this.index.set(key, {
        p: record.p,
        s: record.s,
        t: record.t,
        o: record.o,
        h: record.h,
        z: record.z,
        shared: false,
      })
    } else {
      if (existing.s !== record.s) existing.shared = true
      existing.p = record.p
      existing.s = record.s
      existing.t = record.t
      existing.o = record.o
      existing.h = record.h
      existing.z = record.z
    }
    this.#addSessionPath(record.s, key)
    let sessions = this.pathSessions.get(key)
    if (sessions === undefined) {
      sessions = new Set()
      this.pathSessions.set(key, sessions)
    }
    sessions.add(record.s)
  }

  #addSessionPath(sessionId, key) {
    let set = this.sessionPaths.get(sessionId)
    if (set === undefined) {
      set = new Set()
      this.sessionPaths.set(sessionId, set)
    }
    set.add(key)
  }

  /**
   * 追加记录：直接进当日分片文件；写完后按字节上限裁剪。
   *
   * @param {Array<{t:number,p:string,s:string,o:string,h?:string,z?:number}>} records
   */
  append(records) {
    const list = Array.isArray(records) ? records.filter(isPlainObject) : []
    if (list.length === 0) return Promise.resolve(0)
    const rows = list.map((record) => {
      const parsed = parseRecord(record)
      return parsed === null ? null : parsed
    }).filter(row => row !== null)
    if (rows.length === 0) return Promise.resolve(0)
    const text = `${rows.map(row => JSON.stringify({ t: row.t, p: row.p, s: row.s, o: row.o, h: row.h, z: row.z })).join('\n')}\n`
    this.appendChain = this.appendChain
      .then(() => this.#writeText(text, rows))
      .catch((error) => {
        this.lastError = errorMessage(error)
      })
    return this.appendChain
  }

  async #writeText(text, rows) {
    await ensureDir(this.hub.root)
    const name = this.shardName()
    await appendFile(join(this.hub.root, name), text, 'utf8')
    const bytes = Buffer.byteLength(text, 'utf8')
    this.sizes.set(name, (this.sizes.get(name) ?? 0) + bytes)
    this.totalBytes += bytes
    for (const row of rows) this.applyRecord(row)
    await this.trimIfNeeded()
  }

  /** 超过字节上限时：先写日志提示，再从旧到新裁剪到 80%。 */
  async trimIfNeeded() {
    const max = this.maxBytes()
    if (!(this.totalBytes > max)) return false
    const target = Math.max(1, Math.floor(max * TRIM_RATIO))
    const directory = this.hub.root
    const names = [...this.sizes.keys()].sort()
    while (this.totalBytes > target && names.length > 1) {
      const name = names.shift()
      try {
        await rm(join(directory, name), { force: true })
      } catch {
        /* 删除失败就保留，下一次再试 */
        continue
      }
      this.totalBytes -= this.sizes.get(name) ?? 0
      this.sizes.delete(name)
    }
    if (this.totalBytes > target && names.length === 1) {
      await this.#trimShardTail(names[0], target)
    }
    this.trimmed = true
    this.trimmedAt = Date.now()
    await this.hub.noteTrimmed(this)
    await this.rebuild()
    return true
  }

  async #trimShardTail(name, target) {
    const file = join(this.hub.root, name)
    let text = ''
    try {
      text = await readFile(file, 'utf8')
    } catch {
      return
    }
    const lines = text.split('\n').filter(line => line.trim() !== '')
    const kept = []
    let bytes = 0
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const size = Buffer.byteLength(lines[i], 'utf8') + 1
      if (bytes + size > target && kept.length > 0) break
      kept.push(lines[i])
      bytes += size
    }
    kept.reverse()
    const next = kept.length === 0 ? '' : `${kept.join('\n')}\n`
    await writeTextAtomic(file, next)
    this.sizes.set(name, Buffer.byteLength(next, 'utf8'))
    this.totalBytes = [...this.sizes.values()].reduce((sum, size) => sum + size, 0)
  }

  /** 按保留后的分片重建内存索引（裁剪后用，保证索引和落盘一致）。 */
  async rebuild() {
    this.index.clear()
    this.sessionPaths.clear()
    this.pathSessions.clear()
    this.loadedBytes = 0
    for (const name of [...this.sizes.keys()].sort()) await this.#readShard(name)
    return this
  }

  /** 某路径的归属；接受相对或绝对路径（绝对路径需在本工作区内）。 */
  info(relOrAbs) {
    const key = this.keyFor(relOrAbs)
    return key === null ? undefined : this.index.get(key)
  }

  keyFor(relOrAbs) {
    if (typeof relOrAbs !== 'string' || relOrAbs === '') return null
    const value = normalizeRel(relOrAbs)
    const root = normalizePath(this.workspacePath)
    const lowerRoot = IS_WINDOWS ? root.toLowerCase() : root
    const lowerValue = IS_WINDOWS ? normalizePath(value).toLowerCase() : normalizePath(value)
    if (lowerValue === lowerRoot) return ''
    if (lowerValue.startsWith(`${lowerRoot}\\`) || lowerValue.startsWith(`${lowerRoot}/`)) {
      return relKey(normalizePath(value).slice(root.length + 1))
    }
    return relKey(value)
  }

  /** 是否有记录属于这些会话（老快照判定用）。 */
  hasRecordsFor(sessionIds) {
    for (const id of sessionIds ?? []) {
      const set = this.sessionPaths.get(id)
      if (set !== undefined && set.size > 0) return true
    }
    return false
  }

  /**
   * 归属这些会话、且没有被别的会话写过（非 shared）的路径。
   *
   * @param {Iterable<string>} sessionIds
   * @returns {Array<{rel:string, info:object}>}
   */
  ownedPaths(sessionIds) {
    const ids = new Set(sessionIds ?? [])
    const out = []
    for (const [key, entry] of this.index) {
      if (!ids.has(entry.s)) continue
      if (entry.shared === true) continue
      out.push({ rel: entry.p, key, info: entry })
    }
    return out
  }

  /** 归属这些会话、但被多个会话写过的路径（共享文件）。 */
  sharedPaths(sessionIds) {
    const ids = new Set(sessionIds ?? [])
    const out = []
    for (const [key, entry] of this.index) {
      if (entry.shared !== true) continue
      const sessions = this.pathSessions.get(key)
      if (sessions === undefined) continue
      for (const id of ids) {
        if (sessions.has(id)) {
          out.push({ rel: entry.p, key, info: entry, sessions: [...sessions] })
          break
        }
      }
    }
    return out
  }

  /** 这些会话写过的全部路径（含之后被别的会话改写的），用于行级归属。 */
  touchedPaths(sessionIds) {
    const ids = new Set(sessionIds ?? [])
    const out = []
    for (const [id, set] of this.sessionPaths) {
      if (!ids.has(id)) continue
      for (const key of set) {
        const entry = this.index.get(key)
        if (entry !== undefined) out.push({ rel: entry.p, key, info: entry })
      }
    }
    return out
  }

  /** 某路径被哪些会话写过（shared 文件报告用）。 */
  sessionsFor(relOrAbs) {
    const key = this.keyFor(relOrAbs)
    if (key === null) return []
    return [...(this.pathSessions.get(key) ?? [])]
  }

  stats() {
    return {
      workspacePath: this.workspacePath,
      key: this.key,
      bytes: this.totalBytes,
      loadedBytes: this.loadedBytes,
      maxBytes: this.maxBytes(),
      paths: this.index.size,
      shards: this.sizes.size,
      trimmed: this.trimmed,
      trimmedAt: this.trimmedAt,
      lastError: this.lastError,
    }
  }

  async close() {
    try {
      await this.appendChain
    } catch {
      /* append errors are recorded per ledger */
    }
  }
}

/**
 * 所有工作区的账本集合；挂在 Store 上（store.changes）。
 *
 * 回滚期间调用 pause()，监听器会丢弃这期间的文件变化，避免把回滚自己的
 * 写/删重新记到被回滚的对话名下。
 */
export class ChangesHub {
  constructor(store) {
    this.store = store
    this.root = join(store.root, 'changes')
    /** @type {Map<string, WorkspaceLedger>} */
    this.ledgers = new Map()
    /** @type {Map<string, LineLedger>} */
    this.lineLedgers = new Map()
    this.opened = false
    this.pauseCount = 0
    this.pauseTouched = new Set()
    this.watcher = null
    this.trimNoticeAt = 0
    this.lastTrim = null
  }

  get paused() {
    return this.pauseCount > 0
  }

  /**
   * 暂停记账（回滚/删除期间）。
   *
   * 传入的 `touched` 集合会被累积：监听器在暂停期间缓冲所有事件，恢复时只丢弃
   * 这个集合里的路径（即本次回滚自己写入/删除/切行的文件），其它并发变化按
   * 「未知时间」补记，不会因为暂停而整段丢失。
   *
   * @param {Set<string>} [touched] 小写的绝对路径集合
   */
  pause(touched) {
    if (this.pauseCount === 0) {
      this.pauseTouched = new Set()
    }
    this.pauseCount += 1
    if (touched instanceof Set) {
      for (const value of touched) {
        if (typeof value === 'string' && value !== '') this.pauseTouched.add(value)
      }
    }
  }

  resume() {
    if (this.pauseCount === 0) return
    this.pauseCount -= 1
    if (this.pauseCount > 0) return
    const touched = this.pauseTouched
    this.pauseTouched = new Set()
    try {
      this.watcher?.flushPaused?.(touched)
    } catch {
      /* 补记失败不影响回滚结果 */
    }
  }

  attachWatcher(watcher) {
    this.watcher = watcher ?? null
  }

  detachWatcher(watcher) {
    if (this.watcher === watcher) this.watcher = null
  }

  async open() {
    await ensureDir(this.root)
    this.opened = true
    // DSH 0.4: a workspace owns no `.path`; preload every environment root of
    // every registered workspace (deduped by physical path), plus roots that
    // old snapshot buckets and records still name. This keeps ledgers warm for
    // sessions whose cwd is not the workspace main directory.
    const roots = new Set()
    try {
      for (const workspace of await listWorkspaces(this.store.ctx)) {
        for (const root of workspace.roots) roots.add(root)
      }
    } catch {
      /* registry not ready: legacy index buckets still seed the preload */
    }
    for (const workspace of Object.values(this.store.index.workspaces ?? {})) {
      if (workspace === null || typeof workspace !== 'object') continue
      if (typeof workspace.path === 'string' && workspace.path !== '') roots.add(workspace.path)
      if (typeof workspace.workspacePath === 'string' && workspace.workspacePath !== '') roots.add(workspace.workspacePath)
      for (const root of Array.isArray(workspace.roots) ? workspace.roots : []) {
        const path = typeof root === 'string' ? root : root?.path
        if (typeof path === 'string' && path !== '') roots.add(path)
      }
      for (const snapshot of Array.isArray(workspace.snapshots) ? workspace.snapshots : []) {
        if (typeof snapshot?.workspacePath === 'string' && snapshot.workspacePath !== '') roots.add(snapshot.workspacePath)
        for (const root of Array.isArray(snapshot?.roots) ? snapshot.roots : []) {
          const path = typeof root === 'string' ? root : root?.path
          if (typeof path === 'string' && path !== '') roots.add(path)
        }
      }
    }
    for (const root of roots) {
      if (typeof root !== 'string' || root === '') continue
      try {
        await this.ledger(root)
        await this.lineLedger(root)
      } catch {
        /* 单本账坏了不影响插件其它功能 */
      }
    }
  }

  /** 同步取行归属账本对象（不触发磁盘加载）。 */
  lineLedgerSync(workspacePath) {
    const path = normalizePath(workspacePath)
    if (path === '') return null
    const key = workspaceKey(path)
    let ledger = this.lineLedgers.get(key)
    if (ledger === undefined) {
      ledger = new LineLedger(this, path)
      this.lineLedgers.set(key, ledger)
    }
    return ledger
  }

  /** 取（必要时创建并加载）行归属账本。 */
  async lineLedger(workspacePath) {
    const ledger = this.lineLedgerSync(workspacePath)
    if (ledger === null) return null
    await ledger.load()
    return ledger
  }

  /** 取（必要时创建）一本账；默认确保已加载。 */
  async ledger(workspacePath, options = {}) {
    const ledger = this.ledgerSync(workspacePath)
    if (ledger === null) return null
    if (options.load !== false) await ledger.load()
    return ledger
  }

  /** 同步取账本对象，不触发磁盘加载。 */
  ledgerSync(workspacePath) {
    const path = normalizePath(workspacePath)
    if (path === '') return null
    const key = workspaceKey(path)
    let ledger = this.ledgers.get(key)
    if (ledger === undefined) {
      ledger = new WorkspaceLedger(this, path)
      this.ledgers.set(key, ledger)
    }
    return ledger
  }

  async noteTrimmed(ledger) {
    this.trimNoticeAt = Date.now()
    this.lastTrim = {
      at: this.trimNoticeAt,
      workspacePath: ledger.workspacePath,
      bytes: ledger.totalBytes,
      maxBytes: ledger.maxBytes(),
    }
    try {
      await writeTextAtomic(
        join(this.root, `${ledger.key}.trimmed.json`),
        JSON.stringify({ trimmed: true, at: this.trimNoticeAt, bytes: ledger.totalBytes, maxBytes: ledger.maxBytes() }),
      )
    } catch {
      /* 标记失败不影响裁剪 */
    }
    try {
      await this.store.log(
        `ledger full: ${ledger.workspacePath} bytes=${ledger.totalBytes} max=${ledger.maxBytes()} trimmed-to=${Math.floor(ledger.maxBytes() * TRIM_RATIO)}`,
      )
    } catch {
      /* 日志失败不影响裁剪 */
    }
  }

  /** 设置页信息：当前容量、已用、是否裁剪过、受保护目录条数由调用方补充。 */  stats() {
    const workspaces = []
    let used = 0
    let trimmed = false
    let trimmedAt = 0
    let max = 0
    for (const ledger of this.ledgers.values()) {
      const row = ledger.stats()
      workspaces.push(row)
      used += row.bytes
      if (row.trimmed) trimmed = true
      if (row.trimmedAt > trimmedAt) trimmedAt = row.trimmedAt
      if (row.maxBytes > max) max = row.maxBytes
    }
    return {
      maxBytes: max || Number(this.store?.settings?.ledgerMaxBytes) || DEFAULT_LEDGER_BYTES,
      usedBytes: used,
      trimmed,
      trimmedAt,
      trimNoticeAt: this.trimNoticeAt,
      workspaces: workspaces.sort((a, b) => b.bytes - a.bytes).slice(0, 20),
    }
  }

  async close() {
    for (const ledger of this.ledgers.values()) await ledger.close()
    for (const ledger of this.lineLedgers.values()) await ledger.close()
  }
}

export { DEFAULT_LEDGER_BYTES, dayKey, normalizeRel, relKey }
