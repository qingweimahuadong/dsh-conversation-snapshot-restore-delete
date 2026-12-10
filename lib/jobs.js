/**
 * In-memory job registry: one entry per long operation, polled by the client.
 *
 * A job is a plain record mutated synchronously by the running operation; the
 * HTTP layer returns a detached copy, so the UI never sees a half-updated
 * object. Cancellation is cooperative: loops call `job.step()` which throws
 * once `cancel()` was requested.
 */
import { newId, nowIso } from './util.js'

export class CancelledError extends Error {
  constructor() {
    super('cancelled')
    this.code = 'cancelled'
  }
}

const MAX_FINISHED = 30

export class Jobs {
  constructor(logger) {
    this.logger = logger
    this.records = new Map()
    this.keep = MAX_FINISHED
  }

  create(kind, phases, meta = {}) {
    const job = {
      id: newId('job'),
      kind,
      phases: Array.isArray(phases) && phases.length > 0 ? phases : ['run'],
      phaseIndex: 0,
      phase: '',
      status: 'running',
      done: 0,
      total: 0,
      bytes: 0,
      current: '',
      startedAt: nowIso(),
      finishedAt: null,
      result: null,
      errors: [],
      cancelRequested: false,
      meta,
    }
    job.phase = job.phases[0]
    // Attach the cooperative cancellation check so loops can simply call
    // `job.step()` without carrying the registry around.
    Object.defineProperty(job, 'step', {
      value: () => this.step(job),
      enumerable: false,
      configurable: true,
    })
    Object.defineProperty(job, 'bump', {
      value: (bytes = 0, current = '') => this.bump(job, bytes, current),
      enumerable: false,
      configurable: true,
    })
    this.records.set(job.id, job)
    this.prune()
    return job
  }

  prune() {
    const finished = [...this.records.values()]
      .filter(item => item.status !== 'running')
      .sort((a, b) => (a.finishedAt ?? '') < (b.finishedAt ?? '') ? -1 : 1)
    while (finished.length > this.keep) {
      const oldest = finished.shift()
      this.records.delete(oldest.id)
    }
  }

  begin(job, phase, total = 0) {
    job.phase = String(phase)
    const index = job.phases.indexOf(job.phase)
    job.phaseIndex = index < 0 ? job.phaseIndex : index
    job.done = 0
    job.total = Math.max(0, Number(total) || 0)
    job.bytes = 0
    job.current = ''
    job.step()
  }

  step(job) {
    if (job.cancelRequested === true) throw new CancelledError()
  }

  progress(job, patch) {
    if (patch === null || typeof patch !== 'object') return
    if (typeof patch.done === 'number') job.done = patch.done
    if (typeof patch.total === 'number') job.total = patch.total
    if (typeof patch.bytes === 'number') job.bytes = patch.bytes
    if (typeof patch.current === 'string') job.current = patch.current
    if (typeof patch.phase === 'string') this.begin(job, patch.phase, patch.total ?? job.total)
  }

  bump(job, bytes = 0, current = '') {
    job.done += 1
    if (bytes > 0) job.bytes += bytes
    if (current !== '') job.current = current
  }

  finish(job, result) {
    job.status = 'done'
    job.result = result ?? null
    job.finishedAt = nowIso()
    job.current = ''
    return job
  }

  fail(job, error) {
    if (job.status !== 'running') return job
    job.status = 'failed'
    job.errors.push({ message: error?.message ?? String(error), at: nowIso() })
    job.finishedAt = nowIso()
    return job
  }

  cancel(id) {
    const job = this.records.get(id)
    if (job === undefined) return false
    if (job.status !== 'running') return false
    job.cancelRequested = true
    return true
  }

  get(id) {
    const job = this.records.get(id)
    return job === undefined ? null : this.snapshot(job)
  }

  list() {
    return [...this.records.values()]
      .sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1))
      .map(job => this.snapshot(job))
  }

  runningCount() {
    return [...this.records.values()].filter(job => job.status === 'running').length
  }

  snapshot(job) {
    return {
      id: job.id,
      kind: job.kind,
      status: job.status,
      phase: job.phase,
      phaseIndex: job.phaseIndex,
      phaseCount: job.phases.length,
      done: job.done,
      total: job.total,
      bytes: job.bytes,
      current: job.current,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      cancelRequested: job.cancelRequested === true,
      result: job.result,
      errors: job.errors.slice(-20),
      meta: job.meta,
    }
  }
}
