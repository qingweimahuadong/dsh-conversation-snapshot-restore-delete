/**
 * Optional AI assistance, strictly metadata-only.
 *
 * Two entry points:
 *  - suggestSelections: rank the deletion candidates by path/size/time/tool;
 *  - repairItem: pick one safe recovery action for one failed item.
 *
 * Neither sends message text, file contents or tool arguments. The model only
 * sees relative paths, sizes, timestamps and error codes, returns JSON, and the
 * plugin executes the action itself under the same path guards. No session is
 * created and nothing is written by the model call.
 */
import { chmod, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { dshHome, errorMessage, readJson, writeJsonAtomic } from './util.js'

const MAX_CANDIDATES = 150
const MAX_REPAIR_ROUNDS = 5

function llmOf(ctx) {
  try {
    return ctx.get('llm')
  } catch {
    return undefined
  }
}

function routesOf(llm) {
  try {
    const list = typeof llm?.listProviders === 'function' ? llm.listProviders() : []
    const rows = Array.isArray(list) ? list : []
    const out = []
    for (const row of rows) {
      if (typeof row === 'string') {
        out.push({ provider: row, model: null })
        continue
      }
      const provider = row?.provider ?? row?.name ?? row?.id ?? row?.route ?? null
      if (typeof provider !== 'string' || provider === '') continue
      const models = Array.isArray(row?.models) ? row.models : Array.isArray(row?.modelIds) ? row.modelIds : []
      out.push({ provider, model: models.length > 0 ? String(models[0]) : null })
    }
    return out
  } catch {
    return []
  }
}

function chooseRoute(llm, settings) {
  if (typeof settings?.aiProvider === 'string' && settings.aiProvider !== '') {
    return { provider: settings.aiProvider, model: settings.aiModel || null }
  }
  const routes = routesOf(llm)
  return routes.length === 0 ? null : routes[0]
}

async function callText(ctx, settings, system, user, maxTokens = 600) {
  const llm = llmOf(ctx)
  if (llm === undefined || typeof llm.stream !== 'function') return null
  const route = chooseRoute(llm, settings)
  if (route === null || route.model === null) return null
  let text = ''
  try {
    const stream = llm.stream({
      provider: route.provider,
      model: route.model,
      maxTokens,
      messages: [
        { role: 'system', content: [{ type: 'text', text: system }] },
        { role: 'user', content: [{ type: 'text', text: user }] },
      ],
    })
    for await (const chunk of stream) {
      const type = chunk?.type ?? chunk?.kind
      if (type === 'text-delta') {
        const delta = chunk.text ?? chunk.delta ?? chunk.value
        if (typeof delta === 'string') text += delta
      } else if (type === 'finish') {
        const failure = chunk.finish?.failure ?? chunk.failure ?? null
        if (chunk.finish?.kind === 'error' || failure !== null) return null
      }
      if (text.length > 20000) break
    }
  } catch {
    return null
  }
  return text.trim() === '' ? null : text
}

function firstJson(text) {
  if (typeof text !== 'string') return null
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    return JSON.parse(text.slice(start, end + 1))
  } catch {
    return null
  }
}

/** Ask the model which ambiguous candidates belong to the conversation. */
export async function suggestSelections(ctx, settings, plan) {
  const candidates = [
    ...(plan?.files?.created ?? []).map(row => ({ rel: row.rel, size: row.size, born: row.btime, tool: row.tool, kind: 'created' })),
    ...(plan?.files?.scanned ?? []).map(row => ({ rel: row.rel, size: row.size, born: row.btime, tool: null, kind: 'scanned' })),
    ...(plan?.files?.delivered ?? []).map(row => ({ rel: row.rel, size: row.size, born: row.btime, tool: 'present', kind: 'delivered' })),
  ].slice(0, MAX_CANDIDATES)
  if (candidates.length === 0) return null
  const system = 'You classify files for a local cleanup tool. Answer with JSON only: {"select": ["relative/path", ...], "reason": "short"}. Never include anything except the JSON object.'
  const user = JSON.stringify({
    conversation: {
      createdAt: plan.session.createdAt,
      cwd: plan.session.cwd,
      shellCalls: plan.session.shellCalls ?? null,
    },
    candidates,
    rule: 'Select files that most likely were produced by this conversation and are safe to remove. Keep source code, configs, documents and anything that looks user-authored.',
  })
  const text = await callText(ctx, settings, system, user, 900)
  const parsed = firstJson(text)
  if (parsed === null || !Array.isArray(parsed.select)) return null
  const allowed = new Set(candidates.map(row => row.rel))
  return {
    select: parsed.select.filter(rel => typeof rel === 'string' && allowed.has(rel)).slice(0, MAX_CANDIDATES),
    reason: typeof parsed.reason === 'string' ? parsed.reason.slice(0, 300) : '',
  }
}

const ACTIONS = new Set([
  'retry', 'clearReadOnly', 'renameAside', 'moveToTrash', 'forceDelete', 'deferToRestart', 'skip',
])

async function executeAction(ctx, store, item, action) {
  const path = typeof item?.path === 'string' ? item.path : ''
  if (!ACTIONS.has(action)) return { ok: false, message: 'unsupported action' }
  if (action === 'skip') return { ok: true, message: 'skipped' }
  if (action === 'retry' || action === 'moveToTrash') {
    if (path === '') return { ok: false, message: 'missing path' }
    try {
      await store.trashAdd(path, 'repair', { name: `repair-${path.split(/[\\/]/).pop()}` })
      return { ok: true, message: 'moved to trash' }
    } catch (error) {
      return { ok: false, message: errorMessage(error) }
    }
  }
  if (action === 'clearReadOnly') {
    try {
      await chmod(path, 0o666)
      return { ok: true, message: 'cleared read-only' }
    } catch (error) {
      return { ok: false, message: errorMessage(error) }
    }
  }
  if (action === 'renameAside') {
    try {
      const target = `${path}.dsh-repair-${Date.now()}`
      await rename(path, target)
      await store.trashAdd(target, 'repair', { name: `repair-${path.split(/[\\/]/).pop()}` })
      return { ok: true, message: 'renamed then moved to trash' }
    } catch (error) {
      return { ok: false, message: errorMessage(error) }
    }
  }
  if (action === 'forceDelete') {
    try {
      await rm(path, { recursive: true, force: true })
      return { ok: true, message: 'deleted' }
    } catch (error) {
      return { ok: false, message: errorMessage(error) }
    }
  }
  if (action === 'deferToRestart') {
    const file = join(dshHome(), 'conversation-snapshot', 'pending-cleanup.json')
    const current = await readJson(file, [])
    const list = Array.isArray(current) ? current : []
    list.push({ path, kind: item?.kind ?? 'file', at: Date.now() })
    await writeJsonAtomic(file, list.slice(-200))
    return { ok: true, message: 'deferred to next start' }
  }
  return { ok: false, message: 'unsupported action' }
}

/** Ask the model for one safe action, execute it, repeat up to five rounds. */
export async function repairItem(ctx, store, jobs, item) {
  const history = []
  let current = { ok: false, message: item?.message ?? 'failed' }
  for (let round = 0; round < MAX_REPAIR_ROUNDS; round += 1) {
    const system = 'You repair one failed local file operation for a cleanup tool. Answer with JSON only: {"action":"retry|clearReadOnly|renameAside|moveToTrash|forceDelete|deferToRestart|skip","reason":"short"}. Choose skip when unsure.'
    const user = JSON.stringify({
      item: {
        kind: item?.kind ?? 'file',
        path: item?.path ?? '',
        errorCode: item?.code ?? null,
        message: current.message,
      },
      previous: history,
    })
    const text = await callText(ctx, store.settings, system, user, 300)
    const parsed = firstJson(text)
    if (parsed === null || typeof parsed.action !== 'string') {
      return { ok: false, stopped: 'model-unavailable', history }
    }
    const result = await executeAction(ctx, store, item, parsed.action)
    history.push({ action: parsed.action, ok: result.ok, message: result.message })
    current = result
    if (result.ok) return { ok: true, action: parsed.action, history }
  }
  return { ok: false, stopped: 'rounds', history }
}

export { MAX_REPAIR_ROUNDS }
