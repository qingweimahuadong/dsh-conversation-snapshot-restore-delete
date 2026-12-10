/**
 * Snapshot capture and restore.
 *
 * Capture: metadata walk first, then content one file at a time; unchanged
 * files reuse the previous manifest's blob id. The record carries
 * `ledgerEra: true` (this version has a change ledger) and the manifest
 * carries a coverage marker plus the skipped paths, so a partial capture can
 * never be mistaken for a complete one.
 *
 * Restore (v1.3): deletion candidates come from the change ledger, not from a
 * time window. Candidates must still match the content hash/size the ledger
 * recorded, must resolve (realpath) inside the real workspace root, and a
 * snapshot with incomplete coverage never deletes anything. Shared files and
 * files credited to another conversation are kept and reported; files the
 * ledger has no record for are counted as unowned and kept.
 *
 * Old snapshots (records without `ledgerEra`) default to restore-only; the
 * v1.1.0 time-window deletion is reachable only with
 * `oldSnapshotPolicy: 'legacy-delete'` AND an explicit per-run
 * `legacyAck: true` (the UI checkbox). Nothing else turns it on.
 */
import { readFile, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { resolveRootSessionId } from './changes.js'
import { CancelledError } from './jobs.js'
import { descendantsOf, listSessions, ownerMeta, ownershipFor, readTitle } from './sessions.js'
import { compileExcludes, walkTree } from './walk.js'
import {
  dshHome, ensureDir, errorMessage, inside, isAbsolutePath, isPluginPath, isProtectedPath, lstatSafe,
  newId, normalizePath, pruneEmptyParents, realpathSafe, samePath, sha256,
} from './util.js'

const MAX_REPORTED = 400
/** 报表里最多列出的条目数；计数一律用独立的 total 计数器。 */
const MAX_LISTED = 400
const MAX_PREVIEW_GROUPS = 200
const MAX_SKIPPED_SAMPLE = 200
const YIELD_EVERY = 25
/** skipped 里这几种原因意味着「工作区里有文件没进 manifest」，属于覆盖不完整。 */
const INCOMPLETE_SKIP_REASONS = new Set(['too-large', 'too-many-entries', 'read-failed'])

/** 每 25 个元素让出一次事件循环。 */
async function yieldLoop(index) {
  if (index > 0 && index % YIELD_EVERY === 0) await new Promise(resolve => setImmediate(resolve))
}

function previousManifest(store, workspacePath, excludeSnapshotId) {
  const rows = store.snapshotsForWorkspace(workspacePath)
    .filter(item => item.id !== excludeSnapshotId && item.status !== 'failed')
    .sort((a, b) => b.createdAt - a.createdAt)
  for (const row of rows) {
    // The manifest is read lazily by the capture; this only picks the candidate.
    return row
  }
  return null
}

/** 快照/回滚时统一跳过的路径：插件自身 + 受保护目录。 */
function skippedByPolicy(abs) {
  return isPluginPath(abs) || isProtectedPath(abs)
}

/** 真实路径在真实根内（含根本身）。 */
function realInside(realRoot, realChild) {
  return samePath(realRoot, realChild) || inside(realRoot, realChild)
}

/**
 * 解析「要操作的路径」的真实位置：
 *  - 已存在 → realpath(自身)，必须是真实根内的真实文件；
 *  - 不存在 → realpath(父目录) + basename，父目录必须在真实根内。
 *
 * @returns {Promise<{ok:boolean, realPath:string, reason:string}>}
 */
async function resolveSafeTarget(realRoot, abs) {
  const selfReal = await realpathSafe(abs)
  if (selfReal !== null) {
    if (!realInside(realRoot, selfReal)) return { ok: false, realPath: '', reason: 'realpath-outside' }
    return { ok: true, realPath: selfReal, reason: '' }
  }
  const parentReal = await realpathSafe(dirname(abs))
  if (parentReal === null) return { ok: false, realPath: '', reason: 'parent-missing' }
  if (!realInside(realRoot, parentReal)) return { ok: false, realPath: '', reason: 'parent-outside' }
  return { ok: true, realPath: join(parentReal, abs.split(/[\\/]/).pop() ?? ''), reason: '' }
}

/**
 * 快照覆盖是否完整。不完整 = 工作区里可能有文件没进 manifest。
 *
 * @param {object} record snapshot row
 * @param {object} manifest
 * @returns {string} 空串 = 完整；否则返回原因
 */
export function snapshotIncomplete(record, manifest) {
  if (record !== null && record !== undefined && typeof record.status === 'string' && record.status !== 'ready') {
    return `record-${record.status}`
  }
  if (manifest === null || manifest === undefined) return ''
  if (typeof manifest.status === 'string' && manifest.status !== 'ready') return `manifest-${manifest.status}`
  if (manifest.coverage === 'partial') return 'coverage-partial'
  const skippedTotal = Number(manifest.skippedTotal)
  if (Number.isFinite(skippedTotal) && skippedTotal > 0) return 'skipped'
  if (Array.isArray(manifest.skipped) && manifest.skipped.length > 0) {
    if (manifest.coverage === undefined) {
      // 旧 manifest 没有覆盖标记：只有「文件可能没进清单」的原因才按不完整处理；
      // 符号链接/非普通文件本来就不会成为删除候选，不能因此永久禁用删除。
      if (manifest.skipped.some(row => INCOMPLETE_SKIP_REASONS.has(String(row?.reason ?? '')))) {
        return 'skipped-legacy'
      }
    }
  }
  return ''
}

/**
 * 用账本里的内容哈希/字节数校验当前文件：账本之后被改过就不删。
 *
 * @param {string} abs
 * @param {number} size 当前 stat 的字节数
 * @param {{h?:string,z?:number}} info 账本索引项
 * @returns {Promise<{ok:boolean, reason:string}>}
 */
async function verifyLedgerContent(abs, size, info) {
  const expectedSize = Number(info?.z)
  if (typeof info?.h === 'string' && info.h !== '') {
    let buffer
    try {
      buffer = await readFile(abs)
    } catch (error) {
      return { ok: false, reason: `read-failed: ${errorMessage(error)}` }
    }
    if (sha256(buffer) !== info.h) return { ok: false, reason: 'hash-mismatch' }
    return { ok: true, reason: '' }
  }
  // 大文件账本不存哈希：按字节数保守校验。
  if (Number.isFinite(expectedSize) && expectedSize >= 0 && size !== expectedSize) {
    return { ok: false, reason: 'size-mismatch' }
  }
  return { ok: true, reason: '' }
}

/**
 * Take one snapshot for a session.
 *
 * 记录里写 `ledgerEra: true`（本版本有变更账本），并保证 manifest 带覆盖标记：
 * 只要工作区里有文件因为「超过单文件上限 / 条目过多 / 读失败」没进 manifest，
 * 覆盖就是 partial，之后回滚一律只恢复不删除。
 *
 * @param {object} ctx host context
 * @param {object} store Store instance
 * @param {object} jobs Jobs instance
 * @param {object} session live Session (has .header)
 * @param {object} options { reason }
 */
export async function captureSnapshot(ctx, store, jobs, session, options = {}) {
  const cwd = session?.header?.cwd
  const sessionId = String(session?.header?.id ?? session?.id ?? '')
  if (typeof cwd !== 'string' || cwd === '' || sessionId === '') return null
  const home = normalizePath(dshHome())
  if (!isAbsolutePath(cwd) || normalizePath(cwd) === home || inside(home, cwd)) {
    return null
  }
  const info = await stat(cwd).catch(() => null)
  if (info === null || !info.isDirectory()) return null

  const settings = store.settings
  const job = jobs.create('snapshot', ['ledger', 'walk', 'content', 'finish'], { sessionId, cwd })
  const id = newId('snap')
  const warnings = []
  try {
    // 1. DSH ledger (small, captured before the conversation writes anything else).
    jobs.begin(job, 'ledger')
    const { captureLedger } = await import('./ledger.js')
    let ledger = null
    try {
      ledger = await captureLedger(ctx)
    } catch (error) {
      warnings.push(`ledger: ${errorMessage(error)}`)
    }
    if (ledger !== null) await store.writeLedger(id, ledger)

    // 2. Metadata walk.
    jobs.begin(job, 'walk')
    const tree = await walkTree(cwd, {
      excludes: settings.excludes,
      includeAll: settings.includeAll,
      maxFileBytes: settings.maxFileBytes,
      job,
      skip: skippedByPolicy,
    })
    job.total = tree.files.length

    // 3. Content, reused from the previous manifest when unchanged.
    jobs.begin(job, 'content', tree.files.length)
    const prevRow = previousManifest(store, cwd, null)
    const prevManifest = prevRow === null ? null : await store.readManifest(prevRow.id)
    const prevFiles = prevManifest?.files ?? {}
    const files = {}
    let bytesRaw = 0
    let bytesStored = 0
    let partial = false
    for (const entry of tree.files) {
      job.step()
      if (settings.maxWorkspaceBytes > 0 && bytesRaw > settings.maxWorkspaceBytes) {
        partial = true
        warnings.push(`超过工作区上限 ${settings.maxWorkspaceBytes} 字节，快照不完整`)
        break
      }
      const previous = prevFiles[entry.rel]
      if (
        previous !== undefined
        && previous.s === entry.size
        && previous.m === entry.mtimeMs
        && typeof previous.b === 'string'
        && (await store.hasBlob(previous.b))
      ) {
        files[entry.rel] = { s: entry.size, m: entry.mtimeMs, b: previous.b, bt: entry.btimeMs }
        bytesRaw += entry.size
        job.bump(job, 0, entry.rel)
        continue
      }
      let buffer
      try {
        buffer = await readFile(entry.abs)
      } catch (error) {
        warnings.push(`${entry.rel}: ${errorMessage(error)}`)
        tree.skipped.push({ rel: entry.rel, reason: 'read-failed' })
        continue
      }
      const hash = sha256(buffer)
      const stored = await store.putBlob(buffer)
      files[entry.rel] = { s: buffer.length, m: entry.mtimeMs, b: hash, bt: entry.btimeMs }
      bytesRaw += buffer.length
      if (!stored.reused) bytesStored += stored.storedBytes
      job.bump(job, buffer.length, entry.rel)
    }

    // 4. 覆盖标记：有文件没进 manifest 时，记录为不完整，回滚禁止删除。
    const incompleteCoverage = tree.skipped.some(row => INCOMPLETE_SKIP_REASONS.has(row.reason))
    if (incompleteCoverage && !partial) {
      partial = true
      warnings.push(`有文件未进入快照（${tree.skipped.map(row => row.reason).join(', ')}），回滚将只恢复不删除`)
    }
    const skippedSample = tree.skipped.slice(0, MAX_SKIPPED_SAMPLE).map(row => ({
      rel: typeof row.rel === 'string' ? row.rel : '',
      reason: typeof row.reason === 'string' ? row.reason : '',
      ...(typeof row.size === 'number' ? { size: row.size } : {}),
    }))
    // skippedTotal 只统计「有文件没进 manifest」的严重原因；符号链接等本来就
    // 不会成为删除候选，不能因此把整份快照标成不完整。
    const dangerousSkipped = tree.skipped.filter(row => INCOMPLETE_SKIP_REASONS.has(row.reason)).length
    const manifest = {
      id,
      sessionId,
      workspacePath: cwd,
      createdAt: Date.now(),
      includeAll: settings.includeAll,
      excludes: [...settings.excludes],
      files,
      dirs: tree.dirs,
      // 存量样本 + 严重跳过总量 + 覆盖结论（不要再用 slice(0,2000) 冒充清单完整）。
      skipped: skippedSample,
      skippedTotal: dangerousSkipped,
      coverage: partial ? 'partial' : 'full',
      status: partial ? 'partial' : 'ready',
      bytesRaw,
      bytesStored,
    }
    await store.writeManifest(id, manifest)

    jobs.begin(job, 'finish')
    const record = {
      id,
      sessionId,
      workspacePath: normalizePath(cwd),
      createdAt: Date.now(),
      status: manifest.status,
      files: Object.keys(files).length,
      bytesRaw,
      bytesStored,
      lastActivityAt: Date.now(),
      reason: options.reason ?? 'conversation-start',
      ledgerEra: true,
      coverage: manifest.coverage,
      warnings: warnings.slice(0, 20),
    }
    await store.addSnapshot(record)
    await pruneSnapshots(store)
    jobs.finish(job, { snapshotId: id, files: record.files, bytesRaw, bytesStored, status: record.status })
    return record
  } catch (error) {
    if (error instanceof CancelledError) {
      jobs.fail(job, new Error('cancelled'))
    } else {
      jobs.fail(job, error)
      await store.log(`snapshot failed for ${sessionId}: ${errorMessage(error)}`)
    }
    return null
  }
}

/** Keep the newest N snapshots (and days) per workspace. */
export async function pruneSnapshots(store) {
  const settings = store.settings
  const cutoff = settings.keepDays > 0 ? Date.now() - settings.keepDays * 24 * 60 * 60 * 1000 : 0
  for (const workspace of Object.values(store.index.workspaces)) {
    const rows = (workspace.snapshots ?? []).slice().sort((a, b) => b.createdAt - a.createdAt)
    const keep = []
    const drop = []
    rows.forEach((row, index) => {
      const tooOld = cutoff > 0 && row.createdAt < cutoff
      const tooMany = index >= settings.keepSnapshots
      if (tooOld || tooMany) drop.push(row)
      else keep.push(row)
    })
    workspace.snapshots = keep
    for (const row of drop) {
      await store.removeSnapshot(row.id)
    }
  }
}

async function titleOf(ctx, sessionId, cache) {
  if (typeof sessionId !== 'string' || sessionId === '') return ''
  if (cache.has(sessionId)) return cache.get(sessionId)
  let title = ''
  try {
    const value = await readTitle(ctx, sessionId)
    if (typeof value === 'string' && value !== sessionId) title = value
  } catch {
    title = ''
  }
  cache.set(sessionId, title)
  return title
}

/** 本对话 + 全部子/孙对话的 id 集合，以及当次读到的会话列表。 */
async function sessionTree(ctx, sessionId) {
  const ids = new Set([sessionId])
  let rows = []
  try {
    rows = await listSessions(ctx)
  } catch {
    rows = []
  }
  for (const row of descendantsOf(rows, sessionId)) ids.add(row.id)
  return { ids, rows }
}

/**
 * 同工作区里正在运行的会话（解析到根对话）。
 *
 * @returns {Promise<Array<{id:string, rootId:string}>>}
 */
async function findRunningSessions(ctx, root) {
  let agents = []
  try {
    agents = ctx?.get?.('agents')?.list?.() ?? []
  } catch {
    agents = []
  }
  if (!Array.isArray(agents) || agents.length === 0) return []
  const { rows } = await sessionTree(ctx, '')
  const byId = new Map(rows.map(row => [row.id, row]))
  const running = []
  for (const agent of agents) {
    try {
      if (agent?.status !== 'running') continue
      const header = agent?.session?.header
      if (header === null || header === undefined) continue
      const cwd = typeof header.cwd === 'string' ? header.cwd : ''
      if (cwd === '' || !samePath(cwd, root)) continue
      const id = String(header.id ?? agent.id ?? '')
      if (id === '') continue
      running.push({ id, rootId: resolveRootSessionId(byId, id) })
    } catch {
      /* 单个 agent 读不到不影响判定 */
    }
  }
  return running
}

/**
 * 回滚分析：算出「删哪些、恢复哪些、保留哪些」。
 *
 * @param {object} ctx
 * @param {object} store
 * @param {object} record snapshot row
 * @param {object} manifest
 * @param {object} options { job, legacyAck, preview }
 * @returns {Promise<object>} plan
 */
async function analyseRestore(ctx, store, record, manifest, options = {}) {
  const job = options.job ?? null
  const settings = store.settings
  const root = manifest.workspacePath
  const rootInfo = await lstatSafe(root)
  if (rootInfo === null || !rootInfo.isDirectory()) throw new Error('工作目录不存在，无法还原')
  if (rootInfo.isSymbolicLink()) throw new Error('工作目录是符号链接/junction，为避免还原到工作区之外，已拒绝回滚')
  const realRoot = (await realpathSafe(root)) ?? normalizePath(root)
  const cache = new Map()
  const treeIds = await sessionTree(ctx, record.sessionId)
  const ledger = store.changes === undefined ? null : await store.changes.ledger(root)
  const lineLedger = store.changes === undefined ? null : await store.changes.lineLedger(root)
  // 老快照只看记录上的时代标记：本版本拍的无写入快照也不是老快照。
  const oldSnapshot = record.ledgerEra !== true
  const incomplete = snapshotIncomplete(record, manifest)
  const policy = settings.oldSnapshotPolicy === 'legacy-delete' ? 'legacy-delete' : 'restore-only'
  // 覆盖不完整的快照一律只恢复，连旧版规则删除也不允许。
  const legacyEligible = oldSnapshot && policy === 'legacy-delete' && incomplete === ''
  const legacy = legacyEligible && options.legacyAck === true
  // 预览时把「如果勾选旧版删除会删什么」也算出来给用户看。
  const legacyPreview = legacyEligible && options.preview === true
  const legacyMode = legacy || legacyPreview
  const lineRollbackEnabled = settings.lineRollback === true && oldSnapshot !== true

  job?.begin?.('walk')
  let protectedCount = 0
  const tree = await walkTree(root, {
    excludes: manifest.excludes ?? settings.excludes,
    includeAll: manifest.includeAll === true,
    maxFileBytes: settings.maxFileBytes,
    job,
    skip: skippedByPolicy,
    onSkip: () => { protectedCount += 1 },
  })
  const currentByRel = new Map(tree.files.map(entry => [entry.rel, entry]))
  const excludes = compileExcludes(
    Array.isArray(manifest.excludes) ? manifest.excludes : settings.excludes,
    manifest.includeAll === true,
  )

  const writes = []
  const sharedKept = []
  const unownedChanged = []
  const keptByOthers = []
  const deletedByOthers = []
  const unsafe = []
  const same = []

  job?.begin?.('plan', Object.keys(manifest.files).length)
  let index = 0
  for (const [rel, entry] of Object.entries(manifest.files)) {
    index += 1
    await yieldLoop(index)
    job?.step?.()
    job?.bump?.(0)
    const abs = join(realRoot, rel)
    if (isPluginPath(abs) || isProtectedPath(abs)) {
      protectedCount += 1
      continue
    }
    const current = currentByRel.get(rel)
    let needsWrite = false
    if (current === undefined) {
      needsWrite = true
    } else if (current.size !== entry.s || current.mtimeMs !== entry.m) {
      let sameContent = false
      try {
        const buffer = await readFile(abs)
        sameContent = sha256(buffer) === entry.b
      } catch {
        sameContent = false
      }
      needsWrite = !sameContent
    }
    if (!needsWrite) {
      same.push(rel)
      continue
    }
    const safe = await resolveSafeTarget(realRoot, abs)
    if (!safe.ok) {
      unsafe.push({ rel, reason: safe.reason })
      continue
    }
    if (current === undefined) {
      // 缺失文件补回前先看账本：如果是别的会话删除的，不补回。
      const info = ledger?.info(rel)
      if (info !== undefined && info.o === 'd' && !treeIds.ids.has(info.s)) {
        deletedByOthers.push({ rel, sessionId: info.s, title: await titleOf(ctx, info.s, cache) })
        continue
      }
      writes.push({ rel, abs, entry, reason: 'missing' })
      continue
    }
    if (oldSnapshot) {
      // 老快照：没有账本可依，只恢复（不删）。
      writes.push({ rel, abs, entry, reason: 'changed' })
      continue
    }
    const info = ledger?.info(rel)
    if (info === undefined) {
      unownedChanged.push(rel)
      continue
    }
    if (info.shared === true) {
      sharedKept.push({ rel, abs, sessions: ledger.sessionsFor(rel) })
      continue
    }
    if (treeIds.ids.has(info.s)) {
      writes.push({ rel, abs, entry, reason: 'changed' })
      continue
    }
    keptByOthers.push({
      rel,
      sessionId: info.s,
      title: await titleOf(ctx, info.s, cache),
    })
  }

  // ── 删除候选 ─────────────────────────────────────────────────────────────
  const extras = tree.files.filter(entry => manifest.files[entry.rel] === undefined)
  const deletes = []
  const changedAfterLedger = []
  const unownedExtras = []
  const otherOwnedExtras = []
  const sharedExtras = []
  if (legacyMode) {
    // v1.1.0 时间窗口径：快照之后出现在工作区里的文件全部算候选。
    for (const extra of extras) {
      index += 1
      await yieldLoop(index)
      job?.step?.()
      const abs = join(realRoot, extra.rel)
      if (isPluginPath(abs) || isProtectedPath(abs)) continue
      const safe = await resolveSafeTarget(realRoot, abs)
      if (!safe.ok) {
        unsafe.push({ rel: extra.rel, reason: safe.reason })
        continue
      }
      deletes.push({ rel: extra.rel, abs, h: '', z: extra.size, size: extra.size, legacy: true })
    }
  } else if (!oldSnapshot && incomplete === '') {
    const candidates = ledger.ownedPaths(treeIds.ids)
    index = 0
    for (const candidate of candidates) {
      index += 1
      await yieldLoop(index)
      job?.step?.()
      const rel = candidate.rel
      const owned = candidate.info
      if (manifest.files[rel] !== undefined) continue
      // 账本最后一次操作是「删除」：这个路径已不属于任何存活文件，不删。
      if (owned.o === 'd') continue
      const abs = join(realRoot, rel)
      if (!realInside(realRoot, abs)) continue
      if (isPluginPath(abs) || isProtectedPath(abs)) {
        protectedCount += 1
        continue
      }
      if (excludes.test(rel, rel.split('/').pop() ?? rel)) continue
      const info = await lstatSafe(abs)
      if (info === null || info.isSymbolicLink() || !info.isFile()) continue
      const safe = await resolveSafeTarget(realRoot, abs)
      if (!safe.ok) {
        unsafe.push({ rel, reason: safe.reason })
        continue
      }
      const check = await verifyLedgerContent(abs, info.size, owned)
      if (!check.ok) {
        changedAfterLedger.push({ rel, reason: check.reason })
        continue
      }
      deletes.push({ rel, abs, h: owned.h ?? '', z: owned.z ?? info.size, size: info.size, legacy: false })
    }
  }
  if (incomplete === '' || oldSnapshot) {
    // 工作区里存在、账本却没有记录的文件：保留并计数（报告用）。
    for (const extra of extras) {
      if (isPluginPath(extra.abs) || isProtectedPath(extra.abs)) continue
      const info = ledger?.info(extra.rel)
      if (info === undefined) unownedExtras.push(extra.rel)
      else if (info.shared === true) sharedExtras.push({ rel: extra.rel })
      else if (info.o === 'd' && !treeIds.ids.has(info.s)) {
        otherOwnedExtras.push({
          rel: extra.rel,
          sessionId: info.s,
          title: await titleOf(ctx, info.s, cache),
          deleted: true,
        })
      } else if (!treeIds.ids.has(info.s)) {
        otherOwnedExtras.push({
          rel: extra.rel,
          sessionId: info.s,
          title: await titleOf(ctx, info.s, cache),
        })
      }
    }
  } else {
    for (const extra of extras) unownedExtras.push(extra.rel)
  }

  // ── 共享文件 & 行级预览 ─────────────────────────────────────────────────
  const seenShared = new Set()
  const sharedFiles = []
  const lineFiles = []
  const addShared = async (rel, abs, sessions) => {
    const key = rel.toLowerCase()
    if (seenShared.has(key)) return
    seenShared.add(key)
    const linePreview = lineLedger === null
      ? { ranges: [], supported: false, reason: 'no-line-data' }
      : lineLedger.preview(rel, treeIds.ids)
    const row = {
      rel,
      abs,
      sessions: Array.isArray(sessions) ? sessions : [],
      ranges: linePreview.ranges,
      supported: linePreview.supported,
      reason: linePreview.reason,
    }
    sharedFiles.push(row)
    if (lineRollbackEnabled && row.ranges.length > 0) lineFiles.push(row)
  }
  for (const row of sharedKept) await addShared(row.rel, row.abs, row.sessions)
  for (const row of sharedExtras) {
    await addShared(row.rel, join(realRoot, row.rel), ledger?.sessionsFor(row.rel) ?? [])
  }

  const groups = groupDeletes(deletes.map(row => row.rel))
  const keptOtherList = [...keptByOthers, ...otherOwnedExtras]
  const warnFiles = Number(settings.restoreWarnFiles) || 0
  const needsWarn = warnFiles > 0 && deletes.length > warnFiles

  // 计数一律用真实总量，样本列表只是展示用。
  const totals = {
    delete: deletes.length,
    restore: writes.length,
    shared: sharedFiles.length,
    unowned: unownedChanged.length + unownedExtras.length,
    protected: protectedCount,
    keptOther: keptOtherList.length,
    same: same.length,
    changedAfterLedger: changedAfterLedger.length,
    unsafe: unsafe.length,
    deletedByOthers: deletedByOthers.length,
    incomplete: incomplete === '' ? 0 : 1,
    lineFiles: lineFiles.length,
  }

  return {
    root,
    realRoot,
    sessionId: record.sessionId,
    snapshotId: record.id,
    treeIds: [...treeIds.ids],
    oldSnapshot,
    policy,
    legacyEligible,
    legacy,
    legacyPreview,
    incomplete,
    incompleteReason: incomplete,
    lineRollbackEnabled,
    writes,
    deletes,
    sharedFiles,
    lineFiles,
    unownedChanged,
    unownedExtras,
    keptByOthers: keptOtherList,
    deletedByOthers,
    changedAfterLedger,
    unsafe,
    same,
    protectedCount,
    groups,
    needsWarn,
    warnFiles,
    totals,
  }
}

function groupDeletes(rels) {
  const groups = new Map()
  for (const rel of rels) {
    const normalized = String(rel).replace(/\\/g, '/')
    const slash = normalized.indexOf('/')
    const dir = slash < 0 ? '' : normalized.slice(0, slash)
    let files = groups.get(dir)
    if (files === undefined) {
      files = []
      groups.set(dir, files)
    }
    if (files.length < MAX_LISTED) files.push(normalized)
  }
  return [...groups.entries()]
    .map(([dir, files]) => ({ dir, files }))
    .sort((left, right) => (left.dir < right.dir ? -1 : 1))
    .slice(0, MAX_PREVIEW_GROUPS)
}

function planSample(list, mapper, limit = MAX_LISTED) {
  return (Array.isArray(list) ? list : []).slice(0, limit).map(mapper)
}

/**
 * 回滚预览（只读，不移动任何文件）。客户端弹窗用它列「删 N / 恢复 M / …」。
 *
 * @param {object} ctx
 * @param {object} store
 * @param {string} snapshotId
 * @param {object} options { deleteSession, legacyAck }
 */
export async function previewRestore(ctx, store, snapshotId, options = {}) {
  const record = store.getSnapshot(snapshotId)
  if (record === null) throw new Error('快照不存在')
  const manifest = await store.readManifest(snapshotId)
  if (manifest === null) throw new Error('快照清单缺失')
  const root = manifest.workspacePath
  const rootInfo = await lstatSafe(root)
  if (rootInfo === null || !rootInfo.isDirectory()) throw new Error('工作目录不存在，无法还原')
  if (rootInfo.isSymbolicLink()) throw new Error('工作目录是符号链接/junction，为避免还原到工作区之外，已拒绝回滚')
  const plan = await analyseRestore(ctx, store, record, manifest, { ...options, preview: true })
  let title = ''
  try {
    const value = await readTitle(ctx, record.sessionId)
    if (typeof value === 'string' && value !== record.sessionId) title = value
  } catch {
    title = ''
  }
  let cascade = { count: 0, children: [] }
  const treeIds = await sessionTree(ctx, record.sessionId)
  if (options.deleteSession === true) {
    const children = descendantsOf(treeIds.rows, record.sessionId)
    const cache = new Map()
    cascade = {
      count: children.length,
      children: children.slice(0, 100).map(row => ({
        id: row.id,
        title: '',
        createdAt: row.createdAt,
        depth: row.depth,
      })),
    }
    for (const child of cascade.children) {
      child.title = await titleOf(ctx, child.id, cache)
    }
  }
  // 同工作区是否还有别的对话在跑：有则执行端会拒绝，预览先提示。
  const running = await findRunningSessions(ctx, root)
  const runningSelf = running.filter(row => treeIds.ids.has(row.rootId))
  const runningOthers = running.filter(row => !treeIds.ids.has(row.rootId))
  const otherCache = new Map()
  const busyOthers = []
  for (const row of runningOthers.slice(0, 10)) {
    busyOthers.push({ id: row.id, title: await titleOf(ctx, row.rootId, otherCache) })
  }
  return {
    ok: true,
    snapshot: {
      id: record.id,
      sessionId: record.sessionId,
      title,
      workspacePath: root,
      createdAt: record.createdAt,
      status: record.status,
    },
    oldSnapshot: plan.oldSnapshot,
    policy: plan.policy,
    legacy: plan.legacy,
    legacyEligible: plan.legacyEligible,
    legacyPreview: plan.legacyPreview,
    lineRollbackEnabled: plan.lineRollbackEnabled,
    incomplete: plan.incomplete !== '',
    incompleteReason: plan.incompleteReason,
    deleteSession: options.deleteSession === true,
    busy: {
      self: runningSelf.length > 0,
      others: busyOthers,
    },
    cascade,
    counts: {
      delete: plan.totals.delete,
      restore: plan.totals.restore,
      shared: plan.totals.shared,
      unowned: plan.totals.unowned,
      protected: plan.totals.protected,
      keptOther: plan.totals.keptOther,
      lineFiles: plan.totals.lineFiles,
      same: plan.totals.same,
      changedAfterLedger: plan.totals.changedAfterLedger,
      unsafe: plan.totals.unsafe,
      deletedByOthers: plan.totals.deletedByOthers,
    },
    groups: plan.groups,
    deleteSample: planSample(plan.deletes, row => row.rel),
    restoreSample: planSample(plan.writes, row => row.rel),
    sharedSample: planSample(plan.sharedFiles, row => ({
      rel: row.rel,
      ranges: row.ranges,
      supported: row.supported,
      reason: row.reason,
    })),
    lineSample: planSample(plan.lineFiles, row => ({
      rel: row.rel,
      ranges: row.ranges,
      supported: row.supported,
      reason: row.reason,
    })),
    keptByOthers: planSample(plan.keptByOthers, row => ({
      rel: row.rel,
      sessionId: row.sessionId,
      title: row.title,
      deleted: row.deleted === true,
    })),
    deletedByOthers: planSample(plan.deletedByOthers, row => ({
      rel: row.rel,
      sessionId: row.sessionId,
      title: row.title,
    })),
    changedAfterLedger: planSample(plan.changedAfterLedger, row => ({ rel: row.rel, reason: row.reason })),
    unownedSample: planSample([...plan.unownedChanged, ...plan.unownedExtras], row => String(row)),
    warnFiles: plan.warnFiles,
    needsWarn: plan.needsWarn,
    truncated: {
      deletes: plan.totals.delete > MAX_LISTED,
      restore: plan.totals.restore > MAX_LISTED,
      shared: plan.totals.shared > MAX_LISTED,
      keptOther: plan.totals.keptOther > MAX_LISTED,
    },
  }
}

/** 追加到有上限的列表，但计数走独立计数器。 */
function pushCapped(list, row) {
  if (list.length < MAX_LISTED) list.push(row)
}

/**
 * Restore a workspace to one snapshot.
 *
 * 顺序：
 *  1. 前置检查（工作目录真实路径、同工作区没有别的对话在跑）；
 *  2. 分析（账本归属 + 哈希校验 → 删除候选 / 恢复清单 / 保留清单）；
 *  3. 补回缺失、恢复本对话改过的文件；
 *  4. 把「本对话产生、快照里没有、且账本之后没被改过」的文件移入回收站；
 *  5. 行级回滚（设置开启、共享文件、本对话有行归属）；
 *  6. 校验恢复结果。
 *
 * 任务可被停止：每轮循环调用 job.step()，已处理的保持。
 *
 * @param {object} ctx host context
 * @param {object} store Store
 * @param {object} jobs Jobs
 * @param {string} snapshotId
 * @param {object} options { legacyAck, lineRollback, acknowledgeDelete, legacyDelete }
 */
export async function restoreSnapshot(ctx, store, jobs, snapshotId, options = {}) {
  const record = store.getSnapshot(snapshotId)
  if (record === null) throw new Error('快照不存在')
  const manifest = await store.readManifest(snapshotId)
  if (manifest === null) throw new Error('快照清单缺失')
  const root = manifest.workspacePath
  const rootInfo = await lstatSafe(root)
  if (rootInfo === null || !rootInfo.isDirectory()) throw new Error('工作目录不存在，无法还原')
  if (rootInfo.isSymbolicLink()) throw new Error('工作目录是符号链接/junction，为避免还原到工作区之外，已拒绝回滚')

  // 老快照的旧版删除必须由「设置策略 + 显式 legacyAck」共同授权；覆盖不完整时不允许。
  const oldSnapshot = record.ledgerEra !== true
  const policy = store.settings.oldSnapshotPolicy === 'legacy-delete' ? 'legacy-delete' : 'restore-only'
  const incompleteEarly = snapshotIncomplete(record, manifest) !== ''
  if (
    oldSnapshot
    && policy === 'legacy-delete'
    && !incompleteEarly
    && (options.legacyDelete === true || options.deleteCreated === true)
    && options.legacyAck !== true
  ) {
    const error = new Error('按旧版规则删除需要明确的二次确认（legacyAck）')
    error.code = 'legacy-ack-required'
    throw error
  }

  // 同工作区有别的对话在跑：拒绝，避免边写边删。
  const treeInfo = await sessionTree(ctx, record.sessionId)
  const running = await findRunningSessions(ctx, root)
  const selfRunning = running.filter(row => treeInfo.ids.has(row.rootId))
  if (selfRunning.length > 0) {
    const error = new Error('这个对话正在运行，请先停止后再回滚')
    error.code = 'session-running'
    throw error
  }
  const othersRunning = running.filter(row => !treeInfo.ids.has(row.rootId))
  if (othersRunning.length > 0) {
    const cache = new Map()
    const names = []
    for (const row of othersRunning.slice(0, 3)) {
      names.push((await titleOf(ctx, row.rootId, cache)) || String(row.rootId).slice(0, 8))
    }
    const error = new Error(`工作区里还有对话在运行（${names.join('、')}），请先等它结束再回滚`)
    error.code = 'workspace-busy'
    throw error
  }

  const job = jobs.create('restore', ['walk', 'plan', 'write', 'delete', 'lines', 'verify'], { snapshotId })
  const report = {
    restored: [],
    deleted: [],
    shared: [],
    unowned: [],
    keptByOthers: [],
    deletedByOthers: [],
    changedAfterLedger: [],
    unsafe: [],
    protectedCount: 0,
    lines: { files: [], cut: [], backupOnly: [], failed: [], reason: '' },
    mismatched: [],
    errors: [],
    warnings: [],
    verified: true,
    cancelled: false,
    oldSnapshot,
    policy,
    legacy: false,
    incomplete: snapshotIncomplete(record, manifest) !== '',
    incompleteReason: snapshotIncomplete(record, manifest),
    counts: {},
    totals: {},
  }
  const hub = store.changes
  const touched = new Set()
  hub?.pause?.(touched)
  const touch = (abs) => {
    if (typeof abs === 'string' && abs !== '') touched.add(normalizePath(abs).toLowerCase())
  }
  try {
    let plan
    try {
      plan = await analyseRestore(ctx, store, record, manifest, { ...options, job })
    } catch (error) {
      if (error instanceof CancelledError) {
        report.cancelled = true
        report.totals = zeroTotals()
        jobs.finish(job, buildJobResult(report))
        return report
      }
      throw error
    }
    const realRoot = plan.realRoot
    report.oldSnapshot = plan.oldSnapshot
    report.policy = plan.policy
    report.legacy = plan.legacy
    report.protectedCount = plan.protectedCount
    report.incomplete = plan.incomplete !== ''
    report.incompleteReason = plan.incompleteReason
    report.shared = planSample(plan.sharedFiles, row => row.rel)
    report.unowned = planSample([...plan.unownedChanged, ...plan.unownedExtras], row => String(row))
    report.keptByOthers = planSample(plan.keptByOthers, row => ({
      rel: row.rel,
      sessionId: row.sessionId,
      title: row.title,
      deleted: row.deleted === true,
    }))
    report.deletedByOthers = planSample(plan.deletedByOthers, row => ({ rel: row.rel, sessionId: row.sessionId, title: row.title }))
    report.changedAfterLedger = planSample(plan.changedAfterLedger, row => ({ rel: row.rel, reason: row.reason }))
    report.unsafe = planSample(plan.unsafe, row => ({ rel: row.rel, reason: row.reason }))
    report.lines.files = planSample(plan.lineFiles, row => ({
      rel: row.rel,
      ranges: row.ranges,
      supported: row.supported,
      reason: row.reason,
    }))
    if (plan.incomplete !== '') {
      report.warnings.push(`快照覆盖不完整（${plan.incompleteReason}）：本次只恢复，不删除任何文件`)
    }
    report.totals = {
      ...plan.totals,
      restored: 0,
      deleted: 0,
      linesCut: 0,
      linesBackupOnly: 0,
      linesFailed: 0,
      errors: 0,
      mismatched: 0,
    }
    job.total = plan.writes.length + plan.deletes.length
    const warnFiles = plan.warnFiles
    if (plan.needsWarn && options.acknowledgeDelete !== true) {
      const error = new Error(`这次会删除 ${plan.deletes.length} 个文件（超过提醒阈值 ${warnFiles}），需要再次确认`)
      error.code = 'needs-confirm'
      error.needsConfirm = true
      throw error
    }

    // ── 恢复 ───────────────────────────────────────────────────────────────
    jobs.begin(job, 'write', plan.writes.length)
    const dirs = Array.isArray(manifest.dirs) ? manifest.dirs : []
    for (const dir of dirs) {
      if (dir === '') continue
      try {
        await ensureDir(join(realRoot, dir))
      } catch {
        /* 具体文件写入时会给出更清楚的错误 */
      }
    }
    let index = 0
    for (const write of plan.writes) {
      index += 1
      job.step()
      await yieldLoop(index)
      const abs = write.abs
      if (isPluginPath(abs) || isProtectedPath(abs)) continue
      try {
        const buffer = await store.readBlob(write.entry.b)
        await ensureDir(dirname(abs))
        const safeWrite = await resolveSafeTarget(realRoot, abs)
        if (!safeWrite.ok) {
          pushCapped(report.unsafe, { rel: write.rel, reason: safeWrite.reason })
          report.totals.unsafe += 1
          continue
        }
        const parentReal = await realpathSafe(dirname(abs))
        if (parentReal === null || !realInside(realRoot, parentReal)) {
          pushCapped(report.unsafe, { rel: write.rel, reason: 'parent-outside' })
          report.totals.unsafe += 1
          continue
        }
        const temp = `${abs}.dsh-restore-${Date.now()}.tmp`
        await writeFile(temp, buffer)
        await rename(temp, abs)
        touch(abs)
        pushCapped(report.restored, { rel: write.rel, reason: write.reason })
        report.totals.restored += 1
      } catch (error) {
        pushCapped(report.errors, { rel: write.rel, message: errorMessage(error) })
        report.totals.errors += 1
      }
      job.bump(job, write.entry.s, write.rel)
    }

    // ── 删除（按账本归属，执行前再校验一次，缩小 TOCTOU）──────────────────
    const ownerForTrash = await resolveRestoreOwner(ctx, record, record.sessionId)
    jobs.begin(job, 'delete', plan.deletes.length)
    index = 0
    for (const candidate of plan.deletes) {
      index += 1
      job.step()
      await yieldLoop(index)
      try {
        const info = await lstatSafe(candidate.abs)
        if (info === null || info.isSymbolicLink() || !info.isFile()) continue
        if (!realInside(realRoot, candidate.abs)) continue
        const safeDel = await resolveSafeTarget(realRoot, candidate.abs)
        if (!safeDel.ok) {
          pushCapped(report.unsafe, { rel: candidate.rel, reason: safeDel.reason })
          report.totals.unsafe += 1
          continue
        }
        const check = await verifyLedgerContent(candidate.abs, info.size, candidate)
        if (!check.ok) {
          pushCapped(report.changedAfterLedger, { rel: candidate.rel, reason: check.reason })
          report.totals.changedAfterLedger += 1
          continue
        }
        // trashAdd 之前最后再验一次真实父路径（目录可能在分析后被换成 junction）。
        const parentReal = await realpathSafe(dirname(candidate.abs))
        if (parentReal === null || !realInside(realRoot, parentReal)) {
          pushCapped(report.unsafe, { rel: candidate.rel, reason: 'parent-outside' })
          report.totals.unsafe += 1
          continue
        }
        await store.trashAdd(candidate.abs, 'restore-created', {
          name: `restore-${candidate.rel}`,
          snapshotId,
          ...ownerMeta(ownerForTrash),
        })
        touch(candidate.abs)
        pushCapped(report.deleted, { rel: candidate.rel })
        report.totals.deleted += 1
        try {
          await pruneEmptyParents(realRoot, candidate.abs)
        } catch {
          /* 空目录清理是锦上添花 */
        }
      } catch (error) {
        pushCapped(report.errors, { rel: candidate.rel, message: errorMessage(error) })
        report.totals.errors += 1
      }
      job.bump(job, 0, candidate.rel)
    }

    // ── 行级回滚（共享文件，尽力而为）──────────────────────────────────────
    if (plan.lineRollbackEnabled && options.lineRollback !== false) {
      const lineLedger = store.changes === undefined ? null : await store.changes.lineLedger(root)
      const files = plan.lineFiles
      jobs.begin(job, 'lines', files.length)
      index = 0
      for (const row of files) {
        index += 1
        job.step()
        await yieldLoop(index)
        if (lineLedger === null) break
        try {
          const safeLine = await resolveSafeTarget(realRoot, row.abs)
          if (!safeLine.ok) {
            pushCapped(report.lines.failed, { rel: row.rel, reason: safeLine.reason })
            report.totals.linesFailed += 1
            continue
          }
          const result = await lineLedger.rollback({
            rel: row.rel,
            abs: row.abs,
            ownerIds: plan.treeIds,
            sessionId: record.sessionId,
          })
          if (result.ok && result.cut > 0) {
            pushCapped(report.lines.cut, {
              rel: row.rel,
              ranges: result.ranges,
              backupPath: result.backupPath ?? '',
              reason: result.reason ?? '',
            })
            report.totals.linesCut += 1
            touch(row.abs)
          } else if (result.ok) {
            // 只备份、没切行（json/txt 等无注释语法格式）。
            pushCapped(report.lines.backupOnly, {
              rel: row.rel,
              ranges: result.ranges,
              backupPath: result.backupPath ?? '',
              reason: result.reason ?? 'unsupported-format',
            })
            report.totals.linesBackupOnly += 1
            touch(row.abs)
          } else {
            pushCapped(report.lines.failed, { rel: row.rel, reason: result.reason ?? '' })
            report.totals.linesFailed += 1
          }
        } catch (error) {
          pushCapped(report.lines.failed, { rel: row.rel, reason: errorMessage(error) })
          report.totals.linesFailed += 1
        }
        job.bump(job, 0, row.rel)
      }
    }

    // ── 校验 ───────────────────────────────────────────────────────────────
    jobs.begin(job, 'verify', plan.writes.length)
    index = 0
    for (const write of plan.writes) {
      index += 1
      job.step()
      await yieldLoop(index)
      const abs = write.abs
      if (isPluginPath(abs) || isProtectedPath(abs)) continue
      try {
        const buffer = await readFile(abs)
        if (sha256(buffer) !== write.entry.b) {
          pushCapped(report.mismatched, { rel: write.rel })
          report.totals.mismatched += 1
          report.verified = false
        }
      } catch {
        pushCapped(report.mismatched, { rel: write.rel })
        report.totals.mismatched += 1
        report.verified = false
      }
    }

    await store.patchSnapshot(snapshotId, {
      restoredAt: Date.now(),
      verify: report.verified ? 'ok' : 'mismatch',
    })
    if (store.settings.autoDeleteSnapshotAfterRestore === true && report.cancelled !== true) {
      await store.removeSnapshot(snapshotId)
    }
  } catch (error) {
    if (error instanceof CancelledError) {
      report.cancelled = true
      jobs.finish(job, buildJobResult(report))
      return report
    }
    jobs.fail(job, error)
    throw error
  } finally {
    hub?.resume?.()
  }

  const result = buildJobResult(report)
  jobs.finish(job, result)
  await store.log(
    `rollback ${snapshotId}: legacy=${report.legacy} incomplete=${report.incomplete} `
    + `restored=${report.totals.restored} deleted=${report.totals.deleted} shared=${report.totals.shared} `
    + `unowned=${report.totals.unowned} protected=${report.totals.protected} keptOther=${report.totals.keptOther} `
    + `changedAfter=${report.totals.changedAfterLedger} unsafe=${report.totals.unsafe} `
    + `linesCut=${report.totals.linesCut} linesBackupOnly=${report.totals.linesBackupOnly} `
    + `errors=${report.totals.errors}${report.cancelled ? ' cancelled' : ''}`,
  )
  return report
}

function zeroTotals() {
  return {
    delete: 0,
    restore: 0,
    shared: 0,
    unowned: 0,
    protected: 0,
    keptOther: 0,
    same: 0,
    changedAfterLedger: 0,
    unsafe: 0,
    deletedByOthers: 0,
    incomplete: 0,
    lineFiles: 0,
    restored: 0,
    deleted: 0,
    linesCut: 0,
    linesBackupOnly: 0,
    linesFailed: 0,
    errors: 0,
    mismatched: 0,
  }
}

function buildJobResult(report) {
  report.counts = {
    ...zeroTotals(),
    ...report.totals,
    lines: report.totals.linesCut ?? 0,
    linesBackupOnly: report.totals.linesBackupOnly ?? 0,
    linesFailed: report.totals.linesFailed ?? 0,
    protected: report.totals.protected ?? report.protectedCount ?? 0,
  }
  return {
    restored: report.restored.slice(0, MAX_REPORTED),
    deleted: report.deleted.slice(0, MAX_REPORTED),
    shared: report.shared.slice(0, MAX_REPORTED),
    unowned: report.unowned.slice(0, MAX_REPORTED),
    keptByOthers: report.keptByOthers.slice(0, MAX_REPORTED),
    deletedByOthers: report.deletedByOthers.slice(0, MAX_REPORTED),
    changedAfterLedger: report.changedAfterLedger.slice(0, MAX_REPORTED),
    unsafe: report.unsafe.slice(0, MAX_REPORTED),
    lines: {
      files: report.lines.files.slice(0, MAX_REPORTED),
      cut: report.lines.cut.slice(0, MAX_REPORTED),
      backupOnly: report.lines.backupOnly.slice(0, MAX_REPORTED),
      failed: report.lines.failed.slice(0, MAX_REPORTED),
    },
    mismatched: report.mismatched.slice(0, MAX_REPORTED),
    errors: report.errors.slice(0, MAX_REPORTED),
    warnings: report.warnings,
    verified: report.verified,
    cancelled: report.cancelled === true,
    oldSnapshot: report.oldSnapshot,
    incomplete: report.incomplete === true,
    legacy: report.legacy,
    counts: report.counts,
  }
}

async function resolveRestoreOwner(ctx, record, sessionId) {
  const fallbackTitle = typeof record.title === 'string' ? record.title : ''
  try {
    return await ownershipFor(ctx, sessionId, { title: fallbackTitle })
  } catch {
    return { sessionId, title: fallbackTitle }
  }
}

/** Delete a snapshot record and its blobs (when no other manifest references them). */
export async function deleteSnapshot(store, snapshotId) {
  await store.removeSnapshot(snapshotId)
  return true
}

/** Find the snapshot whose session last touched a workspace. */
export function latestUndoableSnapshot(store, workspacePath) {
  const rows = store.snapshotsForWorkspace(workspacePath)
    .filter(item => item.undoneAt === undefined || item.undoneAt === null)
    .sort((a, b) => b.createdAt - a.createdAt)
  return rows.length === 0 ? null : rows[0]
}
