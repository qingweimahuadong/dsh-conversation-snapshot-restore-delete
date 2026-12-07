/**
 * Offline restore runner.
 *
 * Started by restore-helper.ps1 with ELECTRON_RUN_AS_NODE=1 after DSH has been
 * stopped. Applies one backup manifest: writes every recorded file back from
 * the blob store, then removes files that appeared after the backup inside the
 * recorded sources. Writes a result document for the next DSH start to read.
 */
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, normalize } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { walkTree } from './lib/walk.js'

const planPath = process.argv[2]
const plan = JSON.parse(await readFile(planPath, 'utf8'))
const progressPath = typeof plan.progressPath === 'string' ? plan.progressPath : ''
const entryTotal = (plan.entries ?? []).length
let lastReported = 0

async function reportProgress(done, current) {
  if (progressPath === '') return
  try {
    await writeFile(progressPath, JSON.stringify({
      phase: 'restoring',
      done,
      total: entryTotal,
      current: String(current ?? '').slice(0, 300),
      updatedAt: Date.now(),
    }), 'utf8')
  } catch {
    /* progress is best effort */
  }
}

await reportProgress(0, '')

const result = {
  backupId: plan.backupId,
  startedAt: new Date().toISOString(),
  restored: 0,
  removed: 0,
  errors: [],
  finishedAt: null,
}

function normalized(value) {
  return normalize(String(value)).toLowerCase()
}

const ourData = normalized(plan.skip?.ourData ?? '')
const dshHome = normalized(plan.skip?.dshHome ?? '')
const pluginRoot = normalized(plan.skip?.pluginRoot ?? '').replace(/[\\/]+$/, '')
const selfMarker = '\\node_modules\\dsh-conversation-snapshot-restore-delete'
const skipShard = (abs) => {
  const value = normalized(abs)
  if (pluginRoot !== '' && (value === pluginRoot || value.startsWith(pluginRoot + '\\'))) return true
  if (value.includes(selfMarker)) return true
  if (ourData !== '' && (value === ourData || value.startsWith(ourData + '\\'))) return true
  if (dshHome !== '' && value === dshHome + '\\.credentials.yaml') return true
  if (dshHome !== '' && (value === dshHome + '\\dsh-runtimes' || value.startsWith(dshHome + '\\dsh-runtimes\\'))) return true
  if (dshHome !== '' && value.startsWith(dshHome + '\\dsh-market\\catalog-served')) return true
  return false
}

const manifestPaths = new Set((plan.entries ?? []).map(entry => normalized(entry.path)))

for (const entry of plan.entries ?? []) {
  if (skipShard(entry.path)) continue
  try {
    const compressed = await readFile(join(plan.blobRoot, entry.blob.slice(0, 2), `${entry.blob}.gz`))
    const buffer = gunzipSync(compressed)
    await mkdir(dirname(entry.path), { recursive: true })
    const temp = `${entry.path}.dsh-restore-${process.pid}.tmp`
    await writeFile(temp, buffer)
    await rename(temp, entry.path)
    result.restored += 1
    if (result.restored - lastReported >= 25) {
      lastReported = result.restored
      await reportProgress(result.restored, entry.path)
    }
  } catch (error) {
    result.errors.push({ path: entry.path, message: String(error?.message ?? error) })
  }
}
await reportProgress(entryTotal, '')

for (const source of plan.sources ?? []) {
  try {
    const tree = await walkTree(source.path, {
      excludes: source.excludes ?? [],
      includeAll: source.includeAll !== false,
      maxFileBytes: 0,
      skip: skipShard,
      maxEntries: 500000,
    })
    for (const file of tree.files) {
      if (manifestPaths.has(normalized(file.abs))) continue
      try {
        await rm(file.abs, { force: true })
        result.removed += 1
      } catch (error) {
        result.errors.push({ path: file.abs, message: String(error?.message ?? error) })
      }
    }
  } catch (error) {
    result.errors.push({ path: source.path, message: String(error?.message ?? error) })
  }
}

result.finishedAt = new Date().toISOString()
await writeFile(plan.resultPath ?? join(dirname(planPath), 'restore-result.json'), JSON.stringify(result, null, 2), 'utf8')
process.exit(0)
