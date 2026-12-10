/**
 * 行级归属与行级回滚（尽力而为）。
 *
 * 只处理 ≤ 2MB 的白名单文本文件；其它文件按整文件算（共享文件默认保留）。
 * 归属结果落在 changes/<workspaceKey>.lines.json：
 *   { v:1, workspacePath, updatedAt, files: { "<相对路径>": { segs:[{from,to,s}], h, z, at, unsupported? } } }
 * segs 为 1-based 行号区段，按内容区段记录，相邻同归属自动合并。
 *
 * 行级 diff 自己实现（LCS DP + 公共前后缀裁剪），不引第三方依赖；超过规模上限、
 * 编码不是 UTF-8、缓存里没有上一版内容、文件被别的工具重排过时一律降级为
 * 「整文件保留」，并把原因写进回滚报告。
 */
import { copyFile, readFile, rename, stat } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import {
  errorMessage, normalizePath, readJson, sha256, workspaceKey, writeTextAtomic,
} from './util.js'

/** 行级归属能处理的最大文件。 */
export const MAX_LINE_BYTES = 2 * 1024 * 1024
export const CACHE_MAX_FILES = 200
export const CACHE_MAX_BYTES = 64 * 1024 * 1024
export const SAVE_DEBOUNCE_MS = 2000
/** LCS DP 单元格上限：超过就降级，避免一次 diff 把内存撑爆。 */
const DIFF_CELL_LIMIT = 4_000_000

/** 能参与行级归属的扩展名白名单。 */
export const LINE_EXTENSIONS = new Set([
  'js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'py', 'json', 'md', 'markdown', 'yaml', 'yml',
  'css', 'scss', 'sass', 'less', 'html', 'htm', 'xml', 'svg', 'sh', 'bash', 'zsh',
  'ps1', 'psm1', 'psd1', 'txt', 'toml', 'ini', 'cfg', 'conf', 'properties', 'sql',
  'lua', 'rb', 'pl', 'r', 'go', 'rs', 'java', 'kt', 'kts', 'c', 'h', 'cc', 'cpp',
  'hpp', 'cs', 'swift', 'php', 'vue', 'svelte', 'dart', 'scala', 'groovy', 'gradle',
  'proto', 'gitignore', 'editorconfig', 'env', 'log', 'csv',
])

/**
 * 注释语法表。kind=line 用前缀整行注释；kind=block 用首尾包裹。
 * 没有注释语法的扩展名（json、txt 等）只备份、不切行。
 */
const COMMENT_STYLES = new Map()
for (const ext of [
  'js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'java', 'go', 'rs', 'c', 'h', 'cc', 'cpp',
  'hpp', 'cs', 'kt', 'kts', 'swift', 'php', 'dart', 'scala', 'groovy', 'gradle', 'proto',
]) COMMENT_STYLES.set(ext, { kind: 'line', prefix: '//' })
for (const ext of [
  'py', 'sh', 'bash', 'zsh', 'ps1', 'psm1', 'psd1', 'yaml', 'yml', 'toml', 'rb', 'pl',
  'r', 'gitignore', 'editorconfig', 'properties', 'conf', 'cfg', 'ini', 'env',
]) COMMENT_STYLES.set(ext, { kind: 'line', prefix: '#' })
for (const ext of ['sql', 'lua']) COMMENT_STYLES.set(ext, { kind: 'line', prefix: '--' })
for (const ext of ['html', 'htm', 'xml', 'svg', 'md', 'markdown', 'vue', 'svelte']) {
  COMMENT_STYLES.set(ext, { kind: 'block', open: '<!--', close: '-->' })
}
for (const ext of ['css', 'scss', 'sass', 'less']) {
  COMMENT_STYLES.set(ext, { kind: 'block', open: '/*', close: '*/' })
}

/** 返回某扩展名的注释语法；null 表示不支持切行。 */
export function commentStyle(rel) {
  const ext = extname(String(rel)).toLowerCase().replace(/^\./, '')
  if (ext === '') {
    // 无扩展名但像 dotfile：.gitignore 之类
    const name = basename(String(rel)).toLowerCase().replace(/^\./, '')
    return COMMENT_STYLES.get(name) ?? null
  }
  return COMMENT_STYLES.get(ext) ?? null
}

export function isLineTrackable(rel) {
  const ext = extname(String(rel)).toLowerCase().replace(/^\./, '')
  if (ext === '') {
    const name = basename(String(rel)).toLowerCase().replace(/^\./, '')
    return LINE_EXTENSIONS.has(name)
  }
  return LINE_EXTENSIONS.has(ext)
}

/** 短会话 id（用于 .bak 名）：去掉 session- 前缀后取前 8 位。 */
export function shortSessionId(value) {
  const text = String(value ?? '').replace(/^session-/, '')
  const flat = text.replace(/[^0-9a-zA-Z_-]/g, '')
  return flat === '' ? 'unknown' : flat.slice(0, 8)
}

/**
 * 按行切分，忽略末尾换行产生的空元素。
 *
 * @param {string} text
 * @returns {string[]}
 */
export function splitLines(text) {
  if (typeof text !== 'string' || text === '') return []
  const lines = text.split(/\r\n|\r|\n/)
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

/** 严格 UTF-8 解码；失败返回 null（二进制或其它编码）。 */
export function decodeUtf8(buffer) {
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true })
    return decoder.decode(buffer)
  } catch {
    return null
  }
}

/**
 * 行级 LCS diff（自实现）。返回的 op 使用 0-based 行下标：
 *   { type: 'equal'|'insert'|'delete', ai, bi, count }
 * 计算量超限时返回 null，调用方降级。
 *
 * @param {string[]} a 旧行
 * @param {string[]} b 新行
 * @returns {Array<{type:string, ai:number, bi:number, count:number}>|null}
 */
export function diffLines(a, b) {
  const left = Array.isArray(a) ? a : []
  const right = Array.isArray(b) ? b : []
  let prefix = 0
  while (prefix < left.length && prefix < right.length && left[prefix] === right[prefix]) prefix += 1
  let suffix = 0
  while (
    suffix < left.length - prefix
    && suffix < right.length - prefix
    && left[left.length - 1 - suffix] === right[right.length - 1 - suffix]
  ) suffix += 1
  const middleLeft = left.slice(prefix, left.length - suffix)
  const middleRight = right.slice(prefix, right.length - suffix)
  const middle = lcsOps(middleLeft, middleRight)
  if (middle === null) return null
  const ops = []
  if (prefix > 0) ops.push({ type: 'equal', ai: 0, bi: 0, count: prefix })
  for (const op of middle) {
    ops.push({ type: op.type, ai: op.ai + prefix, bi: op.bi + prefix, count: op.count })
  }
  if (suffix > 0) {
    ops.push({
      type: 'equal',
      ai: left.length - suffix,
      bi: right.length - suffix,
      count: suffix,
    })
  }
  return ops
}

function lcsOps(a, b) {
  const n = a.length
  const m = b.length
  if (n === 0 && m === 0) return []
  if (n === 0) return [{ type: 'insert', ai: 0, bi: 0, count: m }]
  if (m === 0) return [{ type: 'delete', ai: 0, bi: 0, count: n }]
  if (n * m > DIFF_CELL_LIMIT) return null
  const width = m + 1
  const dp = new Uint32Array((n + 1) * width)
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i * width + j] = a[i] === b[j]
        ? dp[(i + 1) * width + (j + 1)] + 1
        : Math.max(dp[(i + 1) * width + j], dp[i * width + (j + 1)])
    }
  }
  const raw = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      pushOp(raw, 'equal', i, j, 1)
      i += 1
      j += 1
    } else if (dp[(i + 1) * width + j] >= dp[i * width + (j + 1)]) {
      pushOp(raw, 'delete', i, j, 1)
      i += 1
    } else {
      pushOp(raw, 'insert', i, j, 1)
      j += 1
    }
  }
  while (i < n) {
    pushOp(raw, 'delete', i, j, 1)
    i += 1
  }
  while (j < m) {
    pushOp(raw, 'insert', i, j, 1)
    j += 1
  }
  return raw
}

function pushOp(list, type, ai, bi, count) {
  const last = list[list.length - 1]
  if (last !== undefined && last.type === type && last.ai + (type === 'insert' ? 0 : last.count) === ai
    && last.bi + (type === 'delete' ? 0 : last.count) === bi) {
    last.count += count
    return
  }
  list.push({ type, ai, bi, count })
}

/** 把相邻同归属的区段合并，返回标准 segs。 */
export function mergeSegs(segs) {
  const out = []
  for (const seg of segs) {
    if (seg === null || seg === undefined) continue
    const from = Math.max(1, Math.floor(Number(seg.from) || 0))
    const to = Math.max(from, Math.floor(Number(seg.to) || 0))
    const s = String(seg.s ?? '')
    if (s === '') continue
    const last = out[out.length - 1]
    if (last !== undefined && last.to + 1 === from && last.s === s) last.to = to
    else out.push({ from, to, s })
  }
  return out
}

/**
 * 依据 diff 把旧 segs 映射到新内容：equal 段平移、insert 段记给当前会话、delete 段丢弃。
 *
 * @param {Array<{from:number,to:number,s:string}>} oldSegs
 * @param {Array<{type:string, ai:number, bi:number, count:number}>} ops
 * @param {string} ownerId 当前写入会话（根会话 id）
 * @returns {Array<{from:number,to:number,s:string}>}
 */
export function remapSegs(oldSegs, ops, ownerId) {
  const segs = Array.isArray(oldSegs) ? oldSegs : []
  const out = []
  let segIndex = 0
  const push = (from, to, s) => {
    if (to < from) return
    const last = out[out.length - 1]
    if (last !== undefined && last.to + 1 === from && last.s === s) last.to = to
    else out.push({ from, to, s })
  }
  for (const op of ops) {
    if (op.type === 'equal') {
      let oldLine = op.ai + 1
      let newLine = op.bi + 1
      for (let k = 0; k < op.count; k += 1) {
        while (segIndex < segs.length && segs[segIndex].to < oldLine) segIndex += 1
        const seg = segIndex < segs.length ? segs[segIndex] : undefined
        if (seg !== undefined && seg.from <= oldLine) push(newLine, newLine, seg.s)
        oldLine += 1
        newLine += 1
      }
    } else if (op.type === 'insert') {
      if (op.count > 0 && ownerId !== '') push(op.bi + 1, op.bi + op.count, ownerId)
    }
  }
  return mergeSegs(out)
}

/** 取出属于指定会话的行号区段（合并相邻）。 */
export function ownedRanges(segs, ownerIds) {
  const ids = new Set(ownerIds ?? [])
  const ranges = []
  for (const seg of Array.isArray(segs) ? segs : []) {
    if (!ids.has(seg.s)) continue
    const last = ranges[ranges.length - 1]
    if (last !== undefined && last.to + 1 === seg.from) last.to = seg.to
    else ranges.push({ from: seg.from, to: seg.to })
  }
  return ranges
}

/** 供报告/预览用的行号文案：12 或 12-17。 */
export function formatRanges(ranges) {
  return (Array.isArray(ranges) ? ranges : [])
    .map(range => (range.from === range.to ? String(range.from) : `${range.from}-${range.to}`))
    .join('、')
}

function commentLine(style, text) {
  if (style.kind === 'block') return `${style.open} ${text} ${style.close}`
  return `${style.prefix} ${text}`
}

/** 按 200 文件 / 64MB 上限的简单 LRU，缓存上一版文件内容。 */
class ContentCache {
  constructor(maxFiles = CACHE_MAX_FILES, maxBytes = CACHE_MAX_BYTES) {
    this.maxFiles = maxFiles
    this.maxBytes = maxBytes
    this.map = new Map()
    this.bytes = 0
  }

  get(key) {
    const item = this.map.get(key)
    if (item === undefined) return undefined
    this.map.delete(key)
    this.map.set(key, item)
    return item
  }

  set(key, item) {
    const previous = this.map.get(key)
    if (previous !== undefined) {
      this.bytes -= previous.bytes
      this.map.delete(key)
    }
    this.map.set(key, item)
    this.bytes += item.bytes
    this.#evict()
  }

  delete(key) {
    const previous = this.map.get(key)
    if (previous === undefined) return
    this.bytes -= previous.bytes
    this.map.delete(key)
  }

  #evict() {
    while (this.map.size > this.maxFiles || (this.bytes > this.maxBytes && this.map.size > 1)) {
      const key = this.map.keys().next().value
      if (key === undefined) break
      this.delete(key)
    }
  }

  clear() {
    this.map.clear()
    this.bytes = 0
  }
}

function relKey(value) {
  return String(value).replace(/\\/g, '/').toLowerCase()
}

function cacheItem(text) {
  return {
    text,
    bytes: Buffer.byteLength(text, 'utf8'),
    at: Date.now(),
  }
}

/**
 * 一个工作区的行归属账本。由 ChangesHub 持有（store.changes.lineLedger()）。
 */
export class LineLedger {
  constructor(hub, workspacePath) {
    this.hub = hub
    this.store = hub.store
    this.workspacePath = normalizePath(workspacePath)
    this.key = workspaceKey(this.workspacePath)
    /** @type {Record<string, object>} 相对路径 key -> {segs,h,z,at,unsupported?} */
    this.files = {}
    this.cache = new ContentCache()
    this.loaded = false
    this.loadPromise = null
    this.dirty = false
    this.saveTimer = null
    this.lastError = ''
  }

  filePath() {
    return join(this.hub.root, `${this.key}.lines.json`)
  }

  async load() {
    if (this.loaded) return this
    if (this.loadPromise !== null) return this.loadPromise
    this.loadPromise = (async () => {
      const raw = await readJson(this.filePath(), null)
      if (raw !== null && typeof raw === 'object' && raw.files !== null && typeof raw.files === 'object') {
        const files = {}
        for (const [key, record] of Object.entries(raw.files)) {
          if (record === null || typeof record !== 'object') continue
          files[relKey(key)] = {
            segs: mergeSegs(Array.isArray(record.segs) ? record.segs : []),
            h: typeof record.h === 'string' ? record.h : '',
            z: Number.isFinite(Number(record.z)) ? Number(record.z) : 0,
            at: Number.isFinite(Number(record.at)) ? Number(record.at) : 0,
            ...(typeof record.unsupported === 'string' ? { unsupported: record.unsupported } : {}),
            ...(typeof record.reset === 'string' ? { reset: record.reset } : {}),
          }
        }
        this.files = files
      }
      this.loaded = true
      return this
    })().catch((error) => {
      this.lastError = errorMessage(error)
      this.loaded = true
      return this
    })
    return this.loadPromise
  }

  /** 收到一次文件变化：维护旧内容缓存、做行级 diff、更新归属。 */
  async note({ rel, abs, op, owners, size }) {
    const key = relKey(rel)
    const at = Date.now()
    const id = String(rel).replace(/\\/g, '/')
    const ownerList = Array.isArray(owners) ? owners.filter(owner => typeof owner === 'string' && owner !== '') : []
    if (!isLineTrackable(id)) {
      this.files[key] = { segs: [], h: '', z: Number(size) || 0, at, unsupported: 'ext' }
      this.cache.delete(key)
      this.markDirty()
      return
    }
    if (Number(size) > MAX_LINE_BYTES) {
      this.files[key] = { segs: [], h: '', z: Number(size) || 0, at, unsupported: 'too-large' }
      this.cache.delete(key)
      this.markDirty()
      return
    }
    if (op === 'd') {
      this.forget(id)
      return
    }
    let buffer
    try {
      buffer = await readFile(abs)
    } catch (error) {
      this.lastError = errorMessage(error)
      return
    }
    if (buffer.length > MAX_LINE_BYTES) {
      this.files[key] = { segs: [], h: '', z: buffer.length, at, unsupported: 'too-large' }
      this.cache.delete(key)
      this.markDirty()
      return
    }
    const text = decodeUtf8(buffer)
    if (text === null) {
      this.files[key] = { segs: [], h: '', z: buffer.length, at, unsupported: 'encoding' }
      this.cache.delete(key)
      this.markDirty()
      return
    }
    const hash = sha256(buffer)
    const lines = splitLines(text)
    if (ownerList.length > 1) {
      // 多个对话同时运行，无法判断这一行是谁写的 → 整文件按共享处理。
      this.files[key] = { segs: [], h: hash, z: buffer.length, at, unsupported: 'multi-owner' }
      this.cache.set(key, cacheItem(text))
      this.markDirty()
      return
    }
    const owner = ownerList.length === 1 ? ownerList[0] : ''
    if (owner === '') {
      this.files[key] = { segs: [], h: hash, z: buffer.length, at, unsupported: 'no-owner' }
      this.cache.set(key, cacheItem(text))
      this.markDirty()
      return
    }
    const record = this.files[key]
    if (op === 'c') {
      this.files[key] = {
        segs: lines.length === 0 ? [] : [{ from: 1, to: lines.length, s: owner }],
        h: hash,
        z: buffer.length,
        at,
      }
      this.cache.set(key, cacheItem(text))
      this.markDirty()
      return
    }
    if (record === undefined) {
      // 之前没记过这个文件（插件启动前就存在），无法判断哪些行是对话新增的。
      this.files[key] = { segs: [], h: hash, z: buffer.length, at, unsupported: 'unknown-history' }
      this.cache.set(key, cacheItem(text))
      this.markDirty()
      return
    }
    const cached = this.cache.get(key)
    if (cached === undefined) {
      // 没有上一版内容（例如 DSH 关闭期间文件已被改过）：无法判断新增行，
      // 降级为整文件保留，后续变化会从这次的新内容重新开始记。
      this.files[key] = { segs: [], h: hash, z: buffer.length, at, unsupported: 'reload' }
      this.cache.set(key, cacheItem(text))
      this.markDirty()
      return
    }
    if (record.h !== '' && record.h === hash && cached.text === text) {
      this.cache.set(key, cacheItem(text))
      return
    }
    const ops = diffLines(splitLines(cached.text), lines)
    if (ops === null) {
      this.files[key] = { segs: [], h: hash, z: buffer.length, at, unsupported: 'diff-too-large' }
      this.cache.set(key, cacheItem(text))
      this.markDirty()
      return
    }
    this.files[key] = {
      segs: remapSegs(record.segs, ops, owner),
      h: hash,
      z: buffer.length,
      at,
    }
    this.cache.set(key, cacheItem(text))
    this.markDirty()
  }

  forget(rel) {
    const key = relKey(rel)
    if (this.files[key] === undefined) return false
    delete this.files[key]
    this.cache.delete(key)
    this.markDirty()
    return true
  }

  /** 某个文件属于这些会话的行号区段。 */
  rangesFor(rel, ownerIds) {
    const record = this.files[relKey(rel)]
    if (record === undefined) return []
    return ownedRanges(record.segs, ownerIds)
  }

  recordFor(rel) {
    return this.files[relKey(rel)] ?? null
  }

  /** 行级回滚预览：区段 + 是否可切 + 降级原因。 */
  preview(rel, ownerIds) {
    const record = this.files[relKey(rel)]
    if (record === undefined) return { ranges: [], supported: false, reason: 'no-line-data' }
    const ranges = ownedRanges(record.segs, ownerIds)
    if (ranges.length === 0) {
      return { ranges: [], supported: false, reason: record.unsupported ?? 'no-ownership' }
    }
    if (record.unsupported !== undefined) {
      return { ranges, supported: false, reason: record.unsupported }
    }
    const style = commentStyle(rel)
    if (style === null) return { ranges, supported: false, reason: 'unsupported-format' }
    return { ranges, supported: true, reason: '' }
  }

  async #backup(abs, sessionId) {
    const short = shortSessionId(sessionId)
    let candidate = `${abs}.rollback-${short}.bak`
    for (let index = 2; index < 100; index += 1) {
      if (await readInfoSafe(candidate) === null) break
      candidate = `${abs}.rollback-${short}-${index}.bak`
    }
    await copyFile(abs, candidate)
    return candidate
  }

  /**
   * 执行行级回滚：先备份成 .bak，再删掉本对话写入的行，并在切口插入一行标记注释。
   * 不支持的格式/无法安全判断时只备份、不切行，返回原因。
   */
  async rollback({ rel, abs, ownerIds, sessionId }) {
    const key = relKey(rel)
    const record = this.files[key]
    if (record === undefined) return { ok: false, reason: 'no-line-data', ranges: [] }
    const ranges = ownedRanges(record.segs, ownerIds)
    if (ranges.length === 0) {
      return { ok: false, reason: record.unsupported ?? 'no-ownership', ranges: [] }
    }
    if (record.unsupported !== undefined) {
      return { ok: false, reason: record.unsupported, ranges }
    }
    const info = await readInfoSafe(abs)
    if (info === null || !info.isFile()) return { ok: false, reason: 'missing', ranges }
    if (info.size > MAX_LINE_BYTES) return { ok: false, reason: 'too-large', ranges }
    let buffer
    try {
      buffer = await readFile(abs)
    } catch (error) {
      return { ok: false, reason: errorMessage(error), ranges }
    }
    const hash = sha256(buffer)
    if (record.h !== '' && hash !== record.h) {
      // 账本之后文件又被改过（例如格式化工具重排）→ 不敢切。
      return { ok: false, reason: 'changed-since-ledger', ranges }
    }
    const text = decodeUtf8(buffer)
    if (text === null) return { ok: false, reason: 'encoding', ranges }
    const style = commentStyle(rel)
    let backupPath = ''
    try {
      backupPath = await this.#backup(abs, sessionId)
    } catch (error) {
      return { ok: false, reason: `backup-failed: ${errorMessage(error)}`, ranges }
    }
    if (style === null) {
      return {
        ok: true, cut: 0, ranges, backupPath, reason: 'unsupported-format',
      }
    }
    const newline = text.includes('\r\n') ? '\r\n' : '\n'
    const trailing = /\r?\n$/.test(text)
    const lines = splitLines(text)
    const short = shortSessionId(sessionId)
    const backupName = basename(backupPath)
    const sorted = ranges.slice().sort((left, right) => right.from - left.from)
    for (const range of sorted) {
      if (range.from < 1 || range.from > lines.length) continue
      const rangeText = range.from === range.to ? `${range.from}` : `${range.from}-${range.to}`
      const marker = commentLine(style, `删除于回滚（对话 ${short}，原第 ${rangeText} 行，备份 ${backupName}）`)
      lines.splice(range.from - 1, Math.max(0, range.to - range.from + 1), marker)
    }
    let next = lines.join(newline)
    if (trailing) next += newline
    const temp = `${abs}.lines-${Date.now()}.tmp`
    try {
      await writeTextAtomic(temp, next)
      await rename(temp, abs)
    } catch (error) {
      return { ok: false, reason: `write-failed: ${errorMessage(error)}`, ranges, backupPath }
    }
    const nextBuffer = Buffer.from(next, 'utf8')
    this.files[key] = {
      segs: [],
      h: sha256(nextBuffer),
      z: nextBuffer.length,
      at: Date.now(),
      reset: 'rollback',
    }
    this.cache.delete(key)
    this.markDirty()
    return {
      ok: true, cut: ranges.length, ranges, backupPath, reason: '',
    }
  }

  markDirty() {
    this.dirty = true
    if (this.saveTimer !== null) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      void this.flush()
    }, SAVE_DEBOUNCE_MS)
    this.saveTimer.unref?.()
  }

  async flush() {
    if (!this.dirty) return
    this.dirty = false
    const payload = {
      v: 1,
      workspacePath: this.workspacePath,
      updatedAt: Date.now(),
      files: this.files,
    }
    try {
      await writeTextAtomic(this.filePath(), JSON.stringify(payload))
    } catch (error) {
      this.lastError = errorMessage(error)
      this.dirty = true
    }
  }

  async close() {
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer)
      this.saveTimer = null
    }
    await this.flush()
  }

  stats() {
    return {
      workspacePath: this.workspacePath,
      key: this.key,
      files: Object.keys(this.files).length,
      cachedFiles: this.cache.map.size,
      cachedBytes: this.cache.bytes,
      dirty: this.dirty,
      lastError: this.lastError,
    }
  }
}

async function readInfoSafe(value) {
  try {
    return await stat(value)
  } catch {
    return null
  }
}
