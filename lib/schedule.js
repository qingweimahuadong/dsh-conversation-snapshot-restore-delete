/**
 * DSH 0.4 Schedule host compatibility helpers.
 *
 * `schedule.list()` returns `{ items, shown, total, limit, offset }` and its
 * optional `active` filter excludes every active task when it is `false`.
 * The plugin therefore lists pages without that filter and reads all shapes
 * (array, `{items}`, legacy `{tasks}`), then matches DSH 0.4's target shapes.
 */

function scheduleOf(ctx) {
  try {
    return ctx?.get?.('schedule')
  } catch {
    return undefined
  }
}

/** Tasks from one list response, accepting every shape the service has used. */
export function scheduleTasksFromResult(result) {
  if (Array.isArray(result)) return result
  if (Array.isArray(result?.items)) return result.items
  if (Array.isArray(result?.tasks)) return result.tasks
  return []
}

/**
 * Read every task, active and inactive. DSH 0.4 defaults to 100 rows and caps a
 * page at 500, so pages are followed until `total` (or a short page) is reached.
 */
export async function listScheduleTasks(ctx) {
  const schedule = scheduleOf(ctx)
  if (schedule === undefined || typeof schedule.list !== 'function') return []
  const tasks = new Map()
  let offset = 0
  for (let page = 0; page < 100; page += 1) {
    const result = await schedule.list({ limit: 500, offset })
    const rows = scheduleTasksFromResult(result)
    let added = 0
    for (const task of rows) {
      const id = typeof task?.id === 'string' ? task.id : ''
      if (id === '' || tasks.has(id)) continue
      tasks.set(id, task)
      added += 1
    }
    if (Array.isArray(result) || added === 0) break
    const shown = Number(result?.shown ?? rows.length)
    const limit = Number(result?.limit) || 500
    const total = Number(result?.total)
    if (!(shown > 0)) break
    if (Number.isFinite(total)) {
      offset += shown
      if (offset >= total) break
    } else {
      if (shown < limit) break
      offset += shown
    }
    if (offset > 10000) break
  }
  return [...tasks.values()]
}

/**
 * Sessions a task delivers to. `session` and the reserved Session of an
 * undelivered `new_once` target both carry `target.sessionId`; legacy stored
 * bindings use the other names below.
 */
export function scheduleTargetSessionIds(task) {
  const ids = new Set()
  const add = (value) => {
    if (typeof value === 'string' && value !== '') ids.add(value)
  }
  add(task?.target?.sessionId)
  add(task?.target?.session?.id)
  add(task?.targetSessionId)
  add(task?.sessionId)
  return [...ids]
}

/** Workspace ids a `new` / `new_once` task creates Sessions in. */
export function scheduleTargetWorkspaceIds(task) {
  const ids = new Set()
  const add = (value) => {
    if (typeof value === 'string' && value !== '') ids.add(value)
  }
  add(task?.target?.create?.workspaceId)
  add(task?.target?.workspaceId)
  add(task?.target?.destination?.workspaceId)
  add(task?.create?.workspaceId)
  add(task?.workspaceId)
  add(task?.destination?.workspaceId)
  return [...ids]
}

export function scheduleTargetsSession(task, sessionIds) {
  const targets = new Set(sessionIds instanceof Set ? sessionIds : Array.from(sessionIds ?? []))
  return scheduleTargetSessionIds(task).some(id => targets.has(id))
}

export function scheduleTargetsWorkspace(task, workspaceId) {
  return typeof workspaceId === 'string' && workspaceId !== ''
    && scheduleTargetWorkspaceIds(task).includes(workspaceId)
}

/** The task's destination kind, for the captured ledger/UI metadata. */
export function scheduleTargetKind(task) {
  return task?.target?.kind ?? task?.targetKind ?? null
}
