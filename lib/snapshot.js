/**
 * Snapshot capture and restore for DSH 0.4 workspace environments.
 *
 * Capture roots: the Session header cwd plus every usable directory of the
 * environment the Session follows (same filters as dsh-session-environment:
 * existing physical directories, no cwd descendants, outermost only), with the
 * plugin's own protected-path policy applied. The manifest records one entry
 * per root (`roots[]`) plus workspaceId/environmentId and a format version;
 * legacy single-`workspacePath` manifests remain readable and restorable.
 *
 * Restore (v1.3 semantics kept per root): deletion candidates come from the
 * change ledger, not from a time window. Candidates must match the recorded
 * content hash/size, resolve (realpath) inside their real root, and an
 * incomplete snapshot never deletes anything. Shared files and files credited
 * to another conversation are kept and reported; paths with no ledger record
 * are unowned and kept. Environment roots added after the snapshot are
 * "unbaselined": only files this conversation tree created there are moved to
 * trash, pre-existing modified files are kept.
 *
 * Old snapshots (records without `ledgerEra`) default to restore-only; the
 * v1.1.0 time-window deletion is reachable only with
 * `oldSnapshotPolicy: 'legacy-delete'` AND an explicit per-run
 * `legacyAck: true` (the UI checkbox). Nothing else turns it on.
 */
import { readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { resolveRootSessionId } from './changes.js'
import { CancelledError } from './jobs.js'
import { descendantsOf, listSessions, ownerMeta, ownershipFor, readTitle } from './sessions.js'
import { compileExcludes, walkTree } from './walk.js'
import {
  dshHome, ensureDir, errorMessage, inside, isAbsolutePath, isFilesystemRoot, isInsideOrSame,
  isPluginPath, isProtectedPath, lstatSafe, newId, normalizePath, pruneEmptyParents, realpathSafe, samePath, sha256,
} from './util.js'
import {
  rootsForEnvironment, runningSessionRoots, sessionRoots, waitForSessionWorkspace,
} from './workspace.js'

export const MANIFEST_FORMAT_VERSION = 2
/** Default bounded wait for the workspace attach that follows `session/created`. */
export const DEFAULT_WORKSPACE_WAIT_MS = 5000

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

function rootKey(path) {
  return normalizePath(path).toLowerCase()
}

/** Normalise one manifest root object into the canonical analysis shape. */
function normalizeManifestRoot(root, index) {
  const path = typeof root?.path === 'string' ? normalizePath(root.path) : ''
  if (path === '') return null
  return {
    path,
    role: typeof root.role === 'string' ? root.role : index === 0 ? 'cwd' : 'environment',
    files: root.files !== null && typeof root.files === 'object' && !Array.isArray(root.files) ? root.files : {},
    dirs: Array.isArray(root.dirs) ? root.dirs.filter(dir => typeof dir === 'string') : [],
    skipped: Array.isArray(root.skipped) ? root.skipped : [],
    skippedTotal: Number.isFinite(Number(root.skippedTotal)) ? Number(root.skippedTotal) : 0,
    coverage: typeof root.coverage === 'string' ? root.coverage : 'full',
    status: typeof root.status === 'string' ? root.status : 'ready',
    bytesRaw: Number(root.bytesRaw) || 0,
    bytesStored: Number(root.bytesStored) || 0,
  }
}

/**
 * Roots of a manifest, for both new (`roots[]`) and legacy
 * single-`workspacePath` manifests.
 */
export function manifestRoots(manifest) {
  if (manifest === null || manifest === undefined || typeof manifest !== 'object') return []
  if (Array.isArray(manifest.roots) && manifest.roots.length > 0) {
    return manifest.roots.map(normalizeManifestRoot).filter(row => row !== null)
  }
  if (typeof manifest.workspacePath === 'string' && manifest.workspacePath !== '') {
    return [normalizeManifestRoot({
      path: manifest.workspacePath,
      role: 'cwd',
      files: manifest.files,
      dirs: manifest.dirs,
      skipped: manifest.skipped,
      skippedTotal: manifest.skippedTotal,
      coverage: manifest.coverage,
      status: manifest.status,
      bytesRaw: manifest.bytesRaw,
      bytesStored: manifest.bytesStored,
    }, 0)]
  }
  return []
}

/** Short `{ path, role }` list for state/UI and snapshot records. */
export function manifestRootsSummary(manifest) {
  return manifestRoots(manifest).map(root => ({ path: root.path, role: root.role }))
}

function previousManifest(store, workspaceId, workspacePath, excludeSnapshotId) {
  const rows = store.snapshotsForWorkspace(workspaceId ?? workspacePath, workspacePath)
    .filter(item => item.id !== excludeSnapshotId && item.status !== 'failed')
    .sort((a, b) => b.createdAt - a.createdAt)
  return rows.length === 0 ? null : rows[0]
}

function previousFilesByRoot(manifest) {
  const map = new Map()
  for (const root of manifestRoots(manifest)) {
    for (const [rel, entry] of Object.entries(root.files)) {
      map.set(`${rootKey(root.path)}|${rel}`, entry)
    }
  }
  return map
}

/** 快照/回滚时统一跳过的路径：插件自身 + 受保护目录 + DSH 自己的 home。 */
function skippedByPolicy(abs) {
  return isPluginPath(abs) || isProtectedPath(abs) || isInsideOrSame(dshHome(), abs)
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
  if (Array.isArray(manifest.roots) && manifest.roots.length > 0) {
    for (const raw of manifest.roots) {
      const root = normalizeManifestRoot(raw, 0)
      if (root === null) continue
      if (root.status !== 'ready') return `root-${root.status}`
      if (root.coverage === 'partial') return 'coverage-partial'
      if (root.skippedTotal > 0) return 'skipped'
      if (root.skipped.some(row => INCOMPLETE_SKIP_REASONS.has(String(row?.reason ?? '')))) {
        if (root.coverage === undefined || root.coverage === 'full') return 'skipped'
      }
    }
  }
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
 * Take one snapshot for a session, across its cwd and followed environment
 * roots.
 *
 * @param {object} ctx host context
 * @param {object} store Store instance
 * @param {object} jobs Jobs instance
 * @param {object} session live Session (has .header)
 * @param {object} options { reason }
 */
export async function captureSnapshot(ctx, store, jobs, session, options = {}) {
  const sessionId = String(session?.header?.id ?? session?.id ?? '')
  if (sessionId === '') return null
  // `session/created` is announced before DSH's SessionController attaches the
  // workspace. Wait (bounded) for that membership before resolving environment
  // roots so the baseline snapshot gets the workspaceId/environmentId and every
  // additional directory; first user activity can end the wait early.
  const rootInfoOptions = {}
  if (options.waitForWorkspace === true) {
    const requestedWait = Number(options.waitForWorkspaceMs)
    const timeoutMs = Number.isFinite(requestedWait)
      ? Math.max(0, requestedWait)
      : DEFAULT_WORKSPACE_WAIT_MS
    const workspace = await waitForSessionWorkspace(ctx, sessionId, {
      timeoutMs,
      pollMs: options.waitForWorkspacePollMs,
      shouldStop: options.shouldStopWaiting,
    })
    if (workspace !== null) rootInfoOptions.workspace = workspace
  }
  const rootInfo = await sessionRoots(ctx, session, rootInfoOptions)
  const cwd = rootInfo.cwd
  if (cwd === '' || rootInfo.roots.length === 0) return null
  const home = normalizePath(dshHome())
  if (!isAbsolutePath(cwd) || isInsideOrSame(home, cwd) || isFilesystemRoot(cwd)) return null
  const cwdInfo = await lstatSafe(cwd)
  if (cwdInfo === null || !cwdInfo.isDirectory() || cwdInfo.isSymbolicLink()) return null

  const workspace = rootInfo.workspace
  const workspaceId = workspace?.id || null
  const workspaceTitle = workspace?.title || ''
  await store.migrateLegacyBuckets?.()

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

    // 2. Metadata walk of every root. A nested root (e.g. cwd inside an
    // environment root, or an environment root inside cwd) is handled by its
    // own root entry, so the outer walk skips that subtree.
    jobs.begin(job, 'walk')
    const rootTrees = []
    for (const spec of rootInfo.roots) {
      const nested = rootInfo.roots.filter(other => other.path !== spec.path && inside(spec.path, other.path))
      const skip = (abs) => {
        if (nested.some(other => isInsideOrSame(other.path, abs))) return true
        return skippedByPolicy(abs)
      }
      const tree = await walkTree(spec.path, {
        excludes: settings.excludes,
        includeAll: settings.includeAll,
        maxFileBytes: settings.maxFileBytes,
        job,
        skip,
      })
      rootTrees.push({ spec, tree })
    }
    const totalFiles = rootTrees.reduce((sum, row) => sum + row.tree.files.length, 0)
    job.total = totalFiles

    // 3. Content, reused from the previous manifest when unchanged.
    jobs.begin(job, 'content', totalFiles)
    const prevRow = previousManifest(store, workspaceId, cwd, null)
    const prevManifest = prevRow === null ? null : await store.readManifest(prevRow.id)
    const prevFiles = previousFilesByRoot(prevManifest)
    let bytesRaw = 0
    let bytesStored = 0
    let stoppedAt = -1
    let budgetExceeded = false
    const rootSummaries = []
    for (let rootIndex = 0; rootIndex < rootTrees.length; rootIndex += 1) {
      const { spec, tree } = rootTrees[rootIndex]
      const files = {}
      let rootRaw = 0
      let rootStored = 0
      const rootSkipped = [...tree.skipped]
      let rootBudgetStop = false
      for (const entry of tree.files) {
        job.step()
        if (settings.maxWorkspaceBytes > 0 && bytesRaw + entry.size > settings.maxWorkspaceBytes) {
          rootBudgetStop = true
          budgetExceeded = true
          stoppedAt = rootIndex
          warnings.push(`超过工作区上限 ${settings.maxWorkspaceBytes} 字节，快照不完整`)
          break
        }
        const previous = prevFiles.get(`${rootKey(spec.path)}|${entry.rel}`)
        let buffer = null
        if (
          previous !== undefined
          && previous.s === entry.size
          && previous.m === entry.mtimeMs
          && typeof previous.b === 'string'
          && (await store.hasBlob(previous.b))
        ) {
          files[entry.rel] = { s: entry.size, m: entry.mtimeMs, b: previous.b, bt: entry.btimeMs }
          bytesRaw += entry.size
          rootRaw += entry.size
          job.bump(job, 0, entry.rel)
          continue
        }
        try {
          buffer = await readFile(entry.abs)
        } catch (error) {
          warnings.push(`${entry.rel}: ${errorMessage(error)}`)
          rootSkipped.push({ rel: entry.rel, reason: 'read-failed' })
          continue
        }
        const hash = sha256(buffer)
        const stored = await store.putBlob(buffer)
        files[entry.rel] = { s: buffer.length, m: entry.mtimeMs, b: hash, bt: entry.btimeMs }
        bytesRaw += buffer.length
        rootRaw += buffer.length
        if (!stored.reused) {
          bytesStored += stored.storedBytes
          rootStored += stored.storedBytes
        }
        job.bump(job, buffer.length, entry.rel)
      }
      const dangerousSkipped = rootSkipped.filter(row => INCOMPLETE_SKIP_REASONS.has(row.reason)).length
      const partialRoot = rootBudgetStop
        || (stoppedAt >= 0 && rootIndex > stoppedAt)
        || dangerousSkipped > 0
      const skippedSample = rootSkipped.slice(0, MAX_SKIPPED_SAMPLE).map(row => ({
        rel: typeof row.rel === 'string' ? row.rel : '',
        reason: typeof row.reason === 'string' ? row.reason : '',
        ...(typeof row.size === 'number' ? { size: row.size } : {}),
      }))
      rootSummaries.push({
        path: normalizePath(spec.path),
        role: spec.role,
        files,
        dirs: tree.dirs,
        skipped: skippedSample,
        skippedTotal: dangerousSkipped,
        coverage: partialRoot ? 'partial' : 'full',
        status: partialRoot ? 'partial' : 'ready',
        bytesRaw: rootRaw,
        bytesStored: rootStored,
      })
    }
    if (budgetExceeded && stoppedAt >= 0 && stoppedAt < rootSummaries.length) {
      // The root where the budget stopped may still be marked ready when the
      // first oversized file came before any capture; force it partial.
      rootSummaries[stoppedAt].coverage = 'partial'
      rootSummaries[stoppedAt].status = 'partial'
      if (!rootSummaries[stoppedAt].skippedTotal) rootSummaries[stoppedAt].skippedTotal = 0
    }

    const partial = rootSummaries.some(root => root.coverage === 'partial' || root.status !== 'ready')
    if (partial && !warnings.some(line => line.includes('回滚将只恢复不删除'))) {
      const reasons = [...new Set(rootSummaries.flatMap(root => root.skipped.map(row => row.reason)))].filter(Boolean)
      warnings.push(`有文件未进入快照${reasons.length > 0 ? `（${reasons.join(', ')}）` : ''}，回滚将只恢复不删除`)
    }
    const skippedSample = rootSummaries.flatMap(root => root.skipped.map(row => ({ ...row, root: root.path }))).slice(0, MAX_SKIPPED_SAMPLE)
    const skippedTotal = rootSummaries.reduce((sum, root) => sum + (Number(root.skippedTotal) || 0), 0)
    const coverage = partial ? 'partial' : 'full'
    const status = partial ? 'partial' : 'ready'
    const totalFilesCaptured = rootSummaries.reduce((sum, root) => sum + Object.keys(root.files).length, 0)
    const manifest = {
      formatVersion: MANIFEST_FORMAT_VERSION,
      id,
      sessionId,
      workspaceId,
      environmentId: rootInfo.environmentId,
      workspacePath: normalizePath(cwd),
      headerCwd: rootInfo.headerCwd,
      createdAt: Date.now(),
      includeAll: settings.includeAll,
      excludes: [...settings.excludes],
      roots: rootSummaries,
      // 单根快照保留旧字段，多根快照以 roots[] 为准。
      ...(rootSummaries.length === 1 ? { files: rootSummaries[0].files, dirs: rootSummaries[0].dirs } : {}),
      skipped: skippedSample,
      skippedTotal,
      coverage,
      status,
      bytesRaw,
      bytesStored,
    }
    await store.writeManifest(id, manifest)

    jobs.begin(job, 'finish')
    const record = {
      id,
      sessionId,
      workspaceId,
      workspaceTitle,
      environmentId: rootInfo.environmentId,
      workspacePath: normalizePath(cwd),
      roots: rootSummaries.map(root => ({ path: root.path, role: root.role })),
      formatVersion: MANIFEST_FORMAT_VERSION,
      createdAt: Date.now(),
      status,
      files: totalFilesCaptured,
      bytesRaw,
      bytesStored,
      lastActivityAt: Date.now(),
      reason: options.reason ?? 'conversation-start',
      ledgerEra: true,
      coverage,
      warnings: warnings.slice(0, 20),
    }
    await store.addSnapshot(record)
    await pruneSnapshots(store)
    jobs.finish(job, { snapshotId: id, files: record.files, bytesRaw, bytesStored, status: record.status, roots: record.roots.length })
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

/** Keep the newest N snapshots (and days) per workspace bucket. */
export async function pruneSnapshots(store) {
  const settings = store.settings
  const cutoff = settings.keepDays > 0 ? Date.now() - settings.keepDays * 24 * 60 * 60 * 1000 : 0
  for (const [key, workspace] of Object.entries(store.index.workspaces)) {
    if (workspace === null || typeof workspace !== 'object') continue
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
    // Keep the bucket key referenced for debugging; empty buckets are harmless.
    void key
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
 * Running conversations whose writable roots overlap any target root.
 *
 * @param {string[]} targetRoots
 * @returns {Promise<Array<{id:string, rootId:string, roots:string[]}>>}
 */
async function findRunningSessions(ctx, targetRoots) {
  const targets = (Array.isArray(targetRoots) ? targetRoots : [targetRoots])
    .filter(path => typeof path === 'string' && path !== '')
    .map(path => normalizePath(path))
    .filter(path => path !== '')
  if (targets.length === 0) return []
  let running = []
  try {
    running = await runningSessionRoots(ctx)
  } catch {
    running = []
  }
  if (running.length === 0) return []
  const { rows } = await sessionTree(ctx, '')
  const byId = new Map(rows.map(row => [row.id, row]))
  const out = []
  for (const row of running) {
    const roots = [...new Set([...(row.roots ?? []), row.cwd].filter(Boolean).map(path => normalizePath(path)))]
    const overlaps = roots.some(root => targets.some(target =>
      samePath(root, target) || inside(target, root) || inside(root, target)))
    if (!overlaps) continue
    out.push({ id: row.id, rootId: resolveRootSessionId(byId, row.id), roots })
  }
  return out
}

/**
 * Current roots for a snapshot: manifest roots plus the environment's current
 * roots (so roots added after the snapshot become explicit unbaselined roots,
 * and roots removed from the environment remain captured roots).
 */
async function restoreRootSpecs(ctx, manifest) {
  const declared = manifestRoots(manifest)
  const specs = declared.map(root => ({ ...root, baseline: true, unbaselined: false }))
  if (typeof manifest.environmentId === 'string' && manifest.environmentId !== '') {
    const main = normalizePath(manifest.workspacePath ?? declared[0]?.path ?? '')
    try {
      const current = await rootsForEnvironment(ctx, manifest.environmentId, main)
      for (const root of current.roots) {
        if (specs.some(spec => samePath(spec.path, root.path))) continue
        specs.push({
          path: normalizePath(root.path),
          role: 'environment',
          files: {},
          dirs: [],
          skipped: [],
          skippedTotal: 0,
          coverage: 'full',
          status: 'ready',
          bytesRaw: 0,
          bytesStored: 0,
          baseline: false,
          unbaselined: true,
        })
      }
    } catch {
      /* unavailable registry: the manifest roots are still fully restorable */
    }
  }
  return specs
}

async function validateRootSpecs(specs) {
  const usable = []
  const unavailable = []
  for (const spec of specs) {
    let reason = ''
    let realRoot = ''
    const info = await lstatSafe(spec.path)
    if (info === null) reason = 'missing'
    else if (info.isSymbolicLink()) reason = 'symlink'
    else if (!info.isDirectory()) reason = 'not-directory'
    else {
      realRoot = (await realpathSafe(spec.path)) ?? ''
      if (realRoot === '') reason = 'missing'
      else if (!samePath(realRoot, spec.path)) reason = 'not-physical'
    }
    if (reason !== '') {
      unavailable.push({ path: spec.path, role: spec.role, baseline: spec.baseline === true, reason })
      continue
    }
    usable.push({ ...spec, realRoot })
  }
  return { usable, unavailable }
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
  const rootSpecs = await restoreRootSpecs(ctx, manifest)
  if (rootSpecs.length === 0) throw new Error('快照清单没有记录工作目录，无法还原')
  const { usable, unavailable } = await validateRootSpecs(rootSpecs)
  if (usable.length === 0) {
    if (rootSpecs.length === 1) {
      const spec = rootSpecs[0]
      const info = await lstatSafe(spec.path)
      if (info === null || (!info.isDirectory() && !info.isSymbolicLink())) throw new Error('工作目录不存在，无法还原')
      if (info.isSymbolicLink()) throw new Error('工作目录是符号链接/junction，为避免还原到工作区之外，已拒绝回滚')
      throw new Error('工作目录不是可还原的物理目录')
    }
    throw new Error('快照记录的工作目录都不存在或不可用，无法还原')
  }
  const cache = new Map()
  const treeIds = await sessionTree(ctx, record.sessionId)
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
  const excludes = compileExcludes(
    Array.isArray(manifest.excludes) ? manifest.excludes : settings.excludes,
    manifest.includeAll === true,
  )

  job?.begin?.('walk')
  let protectedCount = 0
  const writes = []
  const sharedKept = []
  const sharedFiles = []
  const lineFiles = []
  const unownedChanged = []
  const keptByOthers = []
  const deletedByOthers = []
  const unsafe = []
  const same = []
  const deletes = []
  const changedAfterLedger = []
  const unownedExtras = []
  const otherOwnedExtras = []
  const sharedExtras = []
  const unbaselinedKept = []
  let scannedFiles = 0

  for (const root of usable) {
    const realRoot = root.realRoot
    const nested = usable.filter(other => other !== root && inside(root.path, other.path))
    const isNested = (abs) => nested.some(other => isInsideOrSame(other.path, abs))
    job?.begin?.('walk')
    const tree = await walkTree(realRoot, {
      excludes: manifest.excludes ?? settings.excludes,
      includeAll: manifest.includeAll === true,
      maxFileBytes: settings.maxFileBytes,
      job,
      skip: (abs) => {
        if (isNested(abs)) return true
        if (skippedByPolicy(abs)) {
          protectedCount += 1
          return true
        }
        return false
      },
    })
    scannedFiles += tree.files.length
    const currentByRel = new Map(tree.files.map(entry => [entry.rel, entry]))
    const ledger = store.changes === undefined ? null : await store.changes.ledger(realRoot)
    const lineLedger = store.changes === undefined ? null : await store.changes.lineLedger(realRoot)

    job?.begin?.('plan', Object.keys(root.files).length)
    let index = 0
    for (const [rel, entry] of Object.entries(root.files)) {
      index += 1
      await yieldLoop(index)
      job?.step?.()
      job?.bump?.(0)
      const abs = join(realRoot, rel)
      if (isNested(abs) || skipByPolicyOnly(abs)) {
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
        unsafe.push({ root: root.path, rel, reason: safe.reason })
        continue
      }
      if (current === undefined) {
        // 缺失文件补回前先看账本：如果是别的会话删除的，不补回。
        const info = ledger?.info(rel)
        if (info !== undefined && info.o === 'd' && !treeIds.ids.has(info.s)) {
          deletedByOthers.push({ root: root.path, rel, sessionId: info.s, title: await titleOf(ctx, info.s, cache) })
          continue
        }
        writes.push({ root: root.path, realRoot, rel, abs, entry, reason: 'missing' })
        continue
      }
      if (oldSnapshot) {
        // 老快照：没有账本可依，只恢复（不删）。
        writes.push({ root: root.path, realRoot, rel, abs, entry, reason: 'changed' })
        continue
      }
      const info = ledger?.info(rel)
      if (info === undefined) {
        unownedChanged.push({ root: root.path, rel })
        continue
      }
      if (info.shared === true) {
        sharedKept.push({ root: root.path, realRoot, rel, abs, sessions: ledger.sessionsFor(rel) })
        continue
      }
      if (treeIds.ids.has(info.s)) {
        writes.push({ root: root.path, realRoot, rel, abs, entry, reason: 'changed' })
        continue
      }
      keptByOthers.push({
        root: root.path,
        rel,
        sessionId: info.s,
        title: await titleOf(ctx, info.s, cache),
      })
    }

    // ── 删除候选 ───────────────────────────────────────────────────────────
    const extras = tree.files.filter(entry => root.files[entry.rel] === undefined)
    if (legacyMode) {
      // v1.1.0 时间窗口径：快照之后出现在工作区里的文件全部算候选。
      for (const extra of extras) {
        index += 1
        await yieldLoop(index)
        job?.step?.()
        const abs = join(realRoot, extra.rel)
        if (isNested(abs) || skippedByPolicy(abs)) continue
        const safe = await resolveSafeTarget(realRoot, abs)
        if (!safe.ok) {
          unsafe.push({ root: root.path, rel: extra.rel, reason: safe.reason })
          continue
        }
        deletes.push({ root: root.path, realRoot, rel: extra.rel, abs, h: '', z: extra.size, size: extra.size, legacy: true })
      }
    } else if (!oldSnapshot && incomplete === '') {
      const candidates = ledger?.ownedPaths(treeIds.ids) ?? []
      index = 0
      for (const candidate of candidates) {
        index += 1
        await yieldLoop(index)
        job?.step?.()
        const rel = candidate.rel
        const owned = candidate.info
        if (root.files[rel] !== undefined) continue
        const abs = join(realRoot, rel)
        if (!realInside(realRoot, abs) || isNested(abs)) continue
        if (skippedByPolicy(abs)) {
          protectedCount += 1
          continue
        }
        if (excludes.test(rel, rel.split('/').pop() ?? rel)) continue
        const info = await lstatSafe(abs)
        if (info === null || info.isSymbolicLink() || !info.isFile()) continue
        if (root.unbaselined === true && owned.o !== 'c') {
          // 快照之后才加进来的环境目录没有基线：只清理由本对话新建的文件，
          // 预存在但被改过的老文件无法还原，保守保留。
          unbaselinedKept.push({ root: root.path, rel, reason: 'no-baseline' })
          continue
        }
        // 账本最后一次操作是「删除」：这个路径已不属于任何存活文件，不删。
        if (owned.o === 'd') continue
        const safe = await resolveSafeTarget(realRoot, abs)
        if (!safe.ok) {
          unsafe.push({ root: root.path, rel, reason: safe.reason })
          continue
        }
        const check = await verifyLedgerContent(abs, info.size, owned)
        if (!check.ok) {
          changedAfterLedger.push({ root: root.path, rel, reason: check.reason })
          continue
        }
        deletes.push({ root: root.path, realRoot, rel, abs, h: owned.h ?? '', z: owned.z ?? info.size, size: info.size, legacy: false })
      }
    }
    if (incomplete === '' || oldSnapshot) {
      // 工作区里存在、账本却没有记录的文件：保留并计数（报告用）。
      for (const extra of extras) {
        const abs = extra.abs
        if (isNested(abs) || skippedByPolicy(abs)) continue
        const info = ledger?.info(extra.rel)
        if (info === undefined) unownedExtras.push({ root: root.path, rel: extra.rel })
        else if (info.shared === true) sharedExtras.push({ root: root.path, rel: extra.rel })
        else if (info.o === 'd' && !treeIds.ids.has(info.s)) {
          otherOwnedExtras.push({
            root: root.path,
            rel: extra.rel,
            sessionId: info.s,
            title: await titleOf(ctx, info.s, cache),
            deleted: true,
          })
        } else if (!treeIds.ids.has(info.s)) {
          otherOwnedExtras.push({
            root: root.path,
            rel: extra.rel,
            sessionId: info.s,
            title: await titleOf(ctx, info.s, cache),
          })
        }
      }
    } else {
      for (const extra of extras) unownedExtras.push({ root: root.path, rel: extra.rel })
    }

    // ── 共享文件 & 行级预览 ─────────────────────────────────────────────────
    const addShared = async (rel, abs, sessions) => {
      const key = `${root.path.toLowerCase()}|${rel.toLowerCase()}`
      if (sharedFiles.some(row => row.key === key)) return
      const linePreview = lineLedger === null
        ? { ranges: [], supported: false, reason: 'no-line-data' }
        : lineLedger.preview(rel, treeIds.ids)
      const row = {
        key,
        root: root.path,
        realRoot,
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
    for (const row of sharedKept.filter(item => item.root === root.path)) {
      await addShared(row.rel, row.abs, row.sessions)
    }
    for (const row of sharedExtras.filter(item => item.root === root.path)) {
      await addShared(row.rel, join(realRoot, row.rel), ledger?.sessionsFor(row.rel) ?? [])
    }
  }

  const groups = groupDeletes(deletes)
  const keptOtherList = [...keptByOthers, ...otherOwnedExtras]
  const warnFiles = Number(settings.restoreWarnFiles) || 0
  const needsWarn = warnFiles > 0 && deletes.length > warnFiles
  const rootSummaries = rootSpecs.map(spec => {
    const state = usable.find(row => row.path === spec.path)
    const missing = unavailable.find(row => row.path === spec.path)
    return {
      path: spec.path,
      role: spec.role,
      baseline: spec.baseline === true,
      unbaselined: spec.unbaselined === true,
      available: state !== undefined,
      ...(missing === undefined ? {} : { reason: missing.reason }),
      files: Object.keys(spec.files).length,
    }
  })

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
    unbaselinedKept: unbaselinedKept.length,
    roots: rootSpecs.length,
    unavailableRoots: unavailable.length,
    unbaselinedRoots: rootSpecs.filter(spec => spec.unbaselined === true).length,
  }

  return {
    root: manifestRoots(manifest)[0]?.path ?? '',
    realRoot: usable[0]?.realRoot ?? '',
    roots: rootSummaries,
    unavailableRoots: unavailable,
    unbaselinedRoots: rootSpecs.filter(spec => spec.unbaselined === true).map(spec => spec.path),
    sessionId: record.sessionId,
    snapshotId: record.id,
    workspaceId: record.workspaceId ?? manifest.workspaceId ?? null,
    workspacePath: manifest.workspacePath ?? '',
    environmentId: manifest.environmentId ?? record.environmentId ?? null,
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
    scannedFiles,
    unbaselinedKept,
    groups,
    needsWarn,
    warnFiles,
    totals,
  }
}

function skipByPolicyOnly(abs) {
  return skippedByPolicy(abs)
}

function groupDeletes(rows) {
  const groups = new Map()
  for (const row of rows) {
    const normalized = String(row.rel).replace(/\\/g, '/')
    const slash = normalized.indexOf('/')
    const dir = slash < 0 ? '' : normalized.slice(0, slash)
    const key = `${row.root.toLowerCase()}|${dir}`
    let entry = groups.get(key)
    if (entry === undefined) {
      entry = { root: row.root, dir, files: [] }
      groups.set(key, entry)
    }
    if (entry.files.length < MAX_LISTED) entry.files.push(normalized)
  }
  return [...groups.values()]
    .sort((left, right) => {
      const a = `${left.root}|${left.dir}`
      const b = `${right.root}|${right.dir}`
      return a < b ? -1 : a > b ? 1 : 0
    })
    .slice(0, MAX_PREVIEW_GROUPS)
}

function planSample(list, mapper, limit = MAX_LISTED) {
  return (Array.isArray(list) ? list : []).slice(0, limit).map(mapper)
}

function rowRel(row, multiRoot) {
  if (row === null || typeof row !== 'object') return String(row)
  if (multiRoot && typeof row.root === 'string' && row.root !== '') return `${row.root} :: ${row.rel}`
  return String(row.rel ?? row)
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
  const plan = await analyseRestore(ctx, store, record, manifest, { ...options, preview: true })
  const multiRoot = plan.roots.length > 1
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
  // 同工作区/同可写目录是否还有别的对话在跑：有则执行端会拒绝，预览先提示。
  const running = await findRunningSessions(ctx, plan.roots.filter(row => row.available).map(row => row.path))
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
      workspaceId: record.workspaceId ?? manifest.workspaceId ?? null,
      workspaceTitle: record.workspaceTitle ?? '',
      environmentId: record.environmentId ?? manifest.environmentId ?? null,
      workspacePath: manifest.workspacePath ?? plan.root,
      roots: plan.roots,
      formatVersion: manifest.formatVersion ?? 1,
      createdAt: record.createdAt,
      status: record.status,
    },
    roots: plan.roots,
    unavailableRoots: plan.unavailableRoots,
    unbaselinedRoots: plan.unbaselinedRoots,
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
      unbaselinedKept: plan.totals.unbaselinedKept,
      roots: plan.totals.roots,
      unavailableRoots: plan.totals.unavailableRoots,
      unbaselinedRoots: plan.totals.unbaselinedRoots,
    },
    groups: plan.groups,
    deleteSample: planSample(plan.deletes, row => rowRel(row, multiRoot)),
    restoreSample: planSample(plan.writes, row => rowRel(row, multiRoot)),
    sharedSample: planSample(plan.sharedFiles, row => ({
      rel: rowRel(row, multiRoot),
      ranges: row.ranges,
      supported: row.supported,
      reason: row.reason,
    })),
    lineSample: planSample(plan.lineFiles, row => ({
      rel: rowRel(row, multiRoot),
      ranges: row.ranges,
      supported: row.supported,
      reason: row.reason,
    })),
    keptByOthers: planSample(plan.keptByOthers, row => ({
      rel: rowRel(row, multiRoot),
      sessionId: row.sessionId,
      title: row.title,
      deleted: row.deleted === true,
    })),
    deletedByOthers: planSample(plan.deletedByOthers, row => ({
      rel: rowRel(row, multiRoot),
      sessionId: row.sessionId,
      title: row.title,
    })),
    changedAfterLedger: planSample(plan.changedAfterLedger, row => ({ rel: rowRel(row, multiRoot), reason: row.reason })),
    unownedSample: planSample([...plan.unownedChanged, ...plan.unownedExtras], row => rowRel(row, multiRoot)),
    keptUnbaselined: planSample(plan.unbaselinedKept, row => ({ rel: rowRel(row, multiRoot), reason: row.reason })),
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
 * Restore a workspace to one snapshot (all recorded roots).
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
  const currentSpecs = await restoreRootSpecs(ctx, manifest)
  const running = await findRunningSessions(ctx, currentSpecs.map(spec => spec.path))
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
    incomplete: incompleteEarly,
    incompleteReason: snapshotIncomplete(record, manifest),
    roots: [],
    unavailableRoots: [],
    unbaselinedRoots: [],
    unbaselinedKept: [],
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
    report.roots = plan.roots
    report.unavailableRoots = plan.unavailableRoots
    report.unbaselinedRoots = plan.unbaselinedRoots
    report.oldSnapshot = plan.oldSnapshot
    report.policy = plan.policy
    report.legacy = plan.legacy
    report.protectedCount = plan.protectedCount
    report.incomplete = plan.incomplete !== ''
    report.incompleteReason = plan.incompleteReason
    report.shared = planSample(plan.sharedFiles, row => rowRootRel(row, plan.roots.length > 1))
    report.unowned = planSample([...plan.unownedChanged, ...plan.unownedExtras], row => rowRootRel(row, plan.roots.length > 1))
    report.keptByOthers = planSample(plan.keptByOthers, row => ({
      root: row.root,
      rel: row.rel,
      sessionId: row.sessionId,
      title: row.title,
      deleted: row.deleted === true,
    }))
    report.deletedByOthers = planSample(plan.deletedByOthers, row => ({
      root: row.root, rel: row.rel, sessionId: row.sessionId, title: row.title,
    }))
    report.changedAfterLedger = planSample(plan.changedAfterLedger, row => ({ root: row.root, rel: row.rel, reason: row.reason }))
    report.unsafe = planSample(plan.unsafe, row => ({ root: row.root, rel: row.rel, reason: row.reason }))
    report.lineFiles = planSample(plan.lineFiles, row => ({
      root: row.root,
      rel: row.rel,
      ranges: row.ranges,
      supported: row.supported,
      reason: row.reason,
    }))
    report.lines.files = planSample(plan.lineFiles, row => ({
      root: row.root,
      rel: row.rel,
      ranges: row.ranges,
      supported: row.supported,
      reason: row.reason,
    }))
    report.unbaselinedKept = planSample(plan.unbaselinedKept, row => ({ root: row.root, rel: row.rel, reason: row.reason }))
    if (plan.incomplete !== '') {
      report.warnings.push(`快照覆盖不完整（${plan.incompleteReason}）：本次只恢复，不删除任何文件`)
    }
    for (const missing of plan.unavailableRoots) {
      report.warnings.push(`快照记录的工作目录不可用（${missing.path}：${missing.reason}），已跳过这个目录`)
    }
    for (const added of plan.unbaselinedRoots) {
      report.warnings.push(`环境新增了目录（${added}）：它不在快照里，本次只清理由本对话新建的文件，不恢复这里的旧文件`)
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
    // Ensure directories recorded in the manifest, per root, inside realRoot.
    const declaredRoots = manifestRoots(manifest)
    for (const root of plan.roots) {
      if (!root.available) continue
      const realRoot = await realpathSafe(root.path)
      if (realRoot === null) continue
      const nested = plan.roots.filter(other => other.available && other.path !== root.path && inside(root.path, other.path))
      const spec = declaredRoots.find(item => samePath(item.path, root.path))
      const dirs = spec?.dirs ?? []
      for (const dir of dirs) {
        if (dir === '') continue
        const absDir = join(realRoot, dir)
        if (nested.some(other => isInsideOrSame(other.path, absDir))) continue
        if (skippedByPolicy(absDir)) continue
        try {
          await ensureDir(absDir)
        } catch {
          /* 具体文件写入时会给出更清楚的错误 */
        }
      }
    }
    let index = 0
    for (const write of plan.writes) {
      index += 1
      job.step()
      await yieldLoop(index)
      const abs = write.abs
      if (skippedByPolicy(abs)) continue
      try {
        const buffer = await store.readBlob(write.entry.b)
        await ensureDir(dirname(abs))
        const safeWrite = await resolveSafeTarget(write.realRoot, abs)
        if (!safeWrite.ok) {
          pushCapped(report.unsafe, { root: write.root, rel: write.rel, reason: safeWrite.reason })
          report.totals.unsafe += 1
          continue
        }
        const parentReal = await realpathSafe(dirname(abs))
        if (parentReal === null || !realInside(write.realRoot, parentReal)) {
          pushCapped(report.unsafe, { root: write.root, rel: write.rel, reason: 'parent-outside' })
          report.totals.unsafe += 1
          continue
        }
        const temp = `${abs}.dsh-restore-${Date.now()}.tmp`
        await writeFile(temp, buffer)
        await rename(temp, abs)
        touch(abs)
        pushCapped(report.restored, { root: write.root, rel: write.rel, reason: write.reason })
        report.totals.restored += 1
      } catch (error) {
        pushCapped(report.errors, { root: write.root, rel: write.rel, message: errorMessage(error) })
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
        if (!realInside(candidate.realRoot, candidate.abs)) continue
        const safeDel = await resolveSafeTarget(candidate.realRoot, candidate.abs)
        if (!safeDel.ok) {
          pushCapped(report.unsafe, { root: candidate.root, rel: candidate.rel, reason: safeDel.reason })
          report.totals.unsafe += 1
          continue
        }
        const check = await verifyLedgerContent(candidate.abs, info.size, candidate)
        if (!check.ok) {
          pushCapped(report.changedAfterLedger, { root: candidate.root, rel: candidate.rel, reason: check.reason })
          report.totals.changedAfterLedger += 1
          continue
        }
        // trashAdd 之前最后再验一次真实父路径（目录可能在分析后被换成 junction）。
        const parentReal = await realpathSafe(dirname(candidate.abs))
        if (parentReal === null || !realInside(candidate.realRoot, parentReal)) {
          pushCapped(report.unsafe, { root: candidate.root, rel: candidate.rel, reason: 'parent-outside' })
          report.totals.unsafe += 1
          continue
        }
        await store.trashAdd(candidate.abs, 'restore-created', {
          name: `restore-${candidate.rel}`,
          snapshotId,
          ...ownerMeta(ownerForTrash),
        })
        touch(candidate.abs)
        pushCapped(report.deleted, { root: candidate.root, rel: candidate.rel })
        report.totals.deleted += 1
        try {
          await pruneEmptyParents(candidate.realRoot, candidate.abs)
        } catch {
          /* 空目录清理是锦上添花 */
        }
      } catch (error) {
        pushCapped(report.errors, { root: candidate.root, rel: candidate.rel, message: errorMessage(error) })
        report.totals.errors += 1
      }
      job.bump(job, 0, candidate.rel)
    }

    // ── 行级回滚（共享文件，尽力而为）──────────────────────────────────────
    if (plan.lineRollbackEnabled && options.lineRollback !== false) {
      const files = plan.lineFiles
      jobs.begin(job, 'lines', files.length)
      index = 0
      for (const row of files) {
        index += 1
        job.step()
        await yieldLoop(index)
        try {
          const lineLedger = store.changes === undefined ? null : await store.changes.lineLedger(row.realRoot)
          if (lineLedger === null) continue
          const safeLine = await resolveSafeTarget(row.realRoot, row.abs)
          if (!safeLine.ok) {
            pushCapped(report.lines.failed, { root: row.root, rel: row.rel, reason: safeLine.reason })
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
              root: row.root,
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
              root: row.root,
              rel: row.rel,
              ranges: result.ranges,
              backupPath: result.backupPath ?? '',
              reason: result.reason ?? 'unsupported-format',
            })
            report.totals.linesBackupOnly += 1
            touch(row.abs)
          } else {
            pushCapped(report.lines.failed, { root: row.root, rel: row.rel, reason: result.reason ?? '' })
            report.totals.linesFailed += 1
          }
        } catch (error) {
          pushCapped(report.lines.failed, { root: row.root, rel: row.rel, reason: errorMessage(error) })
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
      if (skippedByPolicy(abs)) continue
      try {
        const buffer = await readFile(abs)
        if (sha256(buffer) !== write.entry.b) {
          pushCapped(report.mismatched, { root: write.root, rel: write.rel })
          report.totals.mismatched += 1
          report.verified = false
        }
      } catch {
        pushCapped(report.mismatched, { root: write.root, rel: write.rel })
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
    `rollback ${snapshotId}: roots=${report.roots.length} legacy=${report.legacy} incomplete=${report.incomplete} `
    + `restored=${report.totals.restored} deleted=${report.totals.deleted} shared=${report.totals.shared} `
    + `unowned=${report.totals.unowned} protected=${report.totals.protected} keptOther=${report.totals.keptOther} `
    + `changedAfter=${report.totals.changedAfterLedger} unsafe=${report.totals.unsafe} `
    + `linesCut=${report.totals.linesCut} linesBackupOnly=${report.totals.linesBackupOnly} `
    + `errors=${report.totals.errors}${report.cancelled ? ' cancelled' : ''}`,
  )
  return report
}

function rowRootRel(row, multiRoot) {
  if (row === null || typeof row !== 'object') return String(row)
  if (multiRoot && typeof row.root === 'string' && row.root !== '') return `${row.root} :: ${row.rel}`
  return String(row.rel ?? row)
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
    unbaselinedKept: 0,
    roots: 0,
    unavailableRoots: 0,
    unbaselinedRoots: 0,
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
    roots: report.roots,
    unavailableRoots: report.unavailableRoots,
    unbaselinedRoots: report.unbaselinedRoots,
    unbaselinedKept: report.unbaselinedKept.slice(0, MAX_REPORTED),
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

/**
 * Find the newest snapshot that is undoable for a workspace.
 *
 * Accepts either a workspace id (preferred) with an optional legacy path, or
 * a legacy path alone. Legacy path fallback for a workspace that has both a
 * workspace id and a path only reads a legacy bucket when no id bucket exists;
 * callers that need "unambiguous only" resolve that before calling.
 */
export function latestUndoableSnapshot(store, workspaceIdOrPath, legacyPath = '') {
  const rows = store.snapshotsForWorkspace(workspaceIdOrPath, legacyPath)
    .filter(item => item.undoneAt === undefined || item.undoneAt === null)
    .sort((a, b) => b.createdAt - a.createdAt)
  return rows.length === 0 ? null : rows[0]
}
