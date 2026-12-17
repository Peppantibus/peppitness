import { runUuid } from '../domain/running-log.ts'
import type { RunLog, RunActual } from '../domain/running-log.ts'
import { validateSettings } from '../domain/settings.ts'
import type { KeyValueStorage } from './diary-store.ts'
import { validRunLogRow } from './running-log-repository.ts'
import type { RunLogRepository, RunLogRow, RunLogWrite } from './running-log-repository.ts'
import { RunningFailure } from './running-repository.ts'

interface CachedZone { zone: string; revision: number }
interface Archive { version: 1; rows: RunLogRow[]; queue: RunLogWrite[]; acknowledged: string[]; timeZone?: CachedZone }
interface Conflict { id: string; requestId: string; date: string; invalid: boolean }
export interface LoggedRun { log: RunLog; revision: number }
export interface RunLogState {
  entries: LoggedRun[]
  pending: number
  storage: boolean
  sync: 'synced' | 'pending' | 'sending' | 'waiting'
  conflict: Conflict | null
  resolving: boolean
  ready: boolean
  timeZone: string | null
}

const empty = (): Archive => ({ version: 1, rows: [], queue: [], acknowledged: [] })
function validArchive(value: unknown): value is Archive {
  if (!value || typeof value !== 'object') return false
  const { version, rows, queue, acknowledged, timeZone } = value as Archive
  return version === 1 && Array.isArray(rows) && rows.every(row => validRunLogRow(row))
    && Array.isArray(queue) && queue.every(write => validRunLogRow(write, 0) && runUuid(write.requestId))
    && Array.isArray(acknowledged) && acknowledged.every(runUuid)
    && (timeZone === undefined || Boolean(timeZone && Number.isInteger(timeZone.revision) && timeZone.revision >= 0
      && typeof timeZone.zone === 'string' && !validateSettings({ timeZone: timeZone.zone, displayName: '', workoutWeekdays: [] })))
}

export class RunLogStore {
  readonly storageKey: string
  private archive = empty()
  private state: RunLogState = { entries: [], pending: 0, storage: true, sync: 'synced', conflict: null, resolving: false, ready: false, timeZone: null }
  private listeners = new Set<() => void>()
  private conflicts = new Map<string, Conflict>()
  private stopped = true
  private controller: AbortController | null = null
  private timer: ReturnType<typeof setTimeout> | undefined
  private failures = 0
  private readonly repository: RunLogRepository | null
  private readonly storage: KeyValueStorage

  constructor(repository: RunLogRepository | null, storage: KeyValueStorage, owner: string) {
    this.repository = repository
    this.storage = storage
    this.storageKey = `peppitness:running-logs:v1:${owner}`
    this.mergeDevice()
    this.publish({ ready: this.state.ready || !repository })
  }

  subscribe = (callback: () => void) => { this.listeners.add(callback); return () => { this.listeners.delete(callback) } }
  getSnapshot = () => this.state
  get hasPending() { return this.archive.queue.length > 0 }

  private effectiveRows() {
    const rows = new Map(this.archive.rows.map(row => [row.id, row]))
    for (const write of this.archive.queue) rows.set(write.id, { ...write, revision: write.revision + 1 })
    return rows
  }

  private publish(patch: Partial<RunLogState> = {}) {
    const entries = [...this.effectiveRows().values()].flatMap(({ log, revision }) => log ? [{ log, revision }] : [])
      .sort((a, b) => b.log.date.localeCompare(a.log.date) || b.log.recordedAt.localeCompare(a.log.recordedAt) || b.log.id.localeCompare(a.log.id))
    for (const [id, conflict] of this.conflicts) {
      if (!this.archive.queue.some(write => write.requestId === conflict.requestId)) this.conflicts.delete(id)
    }
    this.state = { ...this.state, entries, pending: this.archive.queue.length, conflict: this.conflicts.values().next().value ?? null,
      timeZone: this.archive.timeZone?.zone ?? null, ...patch }
    this.listeners.forEach(callback => callback())
  }

  private mergeRows(rows: RunLogRow[]) {
    const merged = new Map(this.archive.rows.map(row => [row.id, row]))
    for (const row of rows) {
      if (row.revision > (merged.get(row.id)?.revision ?? 0)) merged.set(row.id, row)
    }
    this.archive.rows = [...merged.values()].sort((a, b) => a.id.localeCompare(b.id))
  }

  private acknowledge(ids: string[]) {
    const acknowledged = new Set([...this.archive.acknowledged, ...ids])
    this.archive.queue = this.archive.queue.filter(write => !acknowledged.has(write.requestId))
    this.archive.acknowledged = [...acknowledged].slice(-250)
  }

  private mergeDevice() {
    try {
      const raw = this.storage.get(this.storageKey)
      if (!raw) return
      const cache: unknown = JSON.parse(raw)
      if (!validArchive(cache)) throw new Error('Invalid running log cache')
      this.mergeRows(cache.rows)
      this.archive.queue = [...new Map([...cache.queue, ...this.archive.queue].map(write => [write.requestId, write])).values()]
      this.acknowledge(cache.acknowledged)
      if (cache.timeZone && cache.timeZone.revision >= (this.archive.timeZone?.revision ?? -1)) this.archive.timeZone = cache.timeZone
      this.state = { ...this.state, ready: true }
    } catch { this.state = { ...this.state, storage: false } }
  }

  cacheTimeZone = (zone: string, revision: number) => {
    if (this.stopped || this.archive.timeZone?.revision === revision) return
    this.mergeDevice()
    if (revision < (this.archive.timeZone?.revision ?? -1)) return
    this.archive.timeZone = { zone, revision }
    this.persist()
    this.publish()
  }

  private persist() {
    try {
      const json = JSON.stringify(this.archive)
      if (this.storage.get(this.storageKey) !== json) this.storage.set(this.storageKey, json)
      this.state = { ...this.state, storage: true }
    } catch { this.state = { ...this.state, storage: false } }
  }

  create = (log: RunLog, today: string) => this.enqueue(log.id, log.date, today, () => log)
  update = (id: string, date: string, actual: RunActual, expected: number, today: string) =>
    this.enqueue(id, date, today, current => current && { ...current, actual }, expected)
  remove = (id: string, date: string, expected: number, today: string) =>
    this.enqueue(id, date, today, current => current ? null : undefined, expected)

  private enqueue(id: string, date: string, today: string, change: (log: RunLog | null) => RunLog | null | undefined, expected?: number) {
    if (this.stopped || date > today) return false
    this.mergeDevice()
    this.publish()
    const current = this.effectiveRows().get(id)
    if (this.conflicts.has(id) || current && current.date !== date
      || (expected === undefined ? Boolean(current?.log) : current?.revision !== expected)) return false
    const log = change(current?.log ?? null)
    const write = { id, date, log, revision: current?.revision ?? 0, requestId: crypto.randomUUID() }
    if (!validRunLogRow(write, 0)) return false
    this.archive.queue.push(structuredClone(write))
    this.persist()
    this.publish({ sync: 'pending', ready: true })
    this.schedule()
    return true
  }

  start = () => { this.stopped = false; this.schedule() }
  stop = () => { this.stopped = true; clearTimeout(this.timer); this.controller?.abort(); this.controller = null }
  retry = () => { this.failures = 0; this.schedule() }
  reloadFromDevice = () => { this.mergeDevice(); this.publish(); this.schedule() }

  private schedule(delay = 0) {
    if (this.stopped || this.controller) return
    clearTimeout(this.timer)
    this.timer = setTimeout(() => void this.synchronize(), delay)
  }

  synchronize = async () => {
    if (this.stopped || this.controller) return
    clearTimeout(this.timer)
    const controller = new AbortController()
    this.controller = controller
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20000)])
    this.mergeDevice()
    this.publish({ sync: this.hasPending ? 'sending' : this.state.sync })
    try {
      const remote = await this.repository?.load(signal)
      if (controller.signal.aborted) return
      this.mergeDevice()
      this.mergeRows(remote ?? [])
      this.persist()
      this.publish({ ready: true })
      let write = this.archive.queue.find(op => !this.conflicts.has(op.id))
      while (write) {
        const { id, date, log, requestId, revision } = write
        try {
          await this.repository?.save(write, signal)
          if (controller.signal.aborted) return
          this.mergeDevice()
          this.mergeRows([{ id, date, log, revision: revision + 1 }])
          this.acknowledge([requestId])
          this.persist()
        } catch (error) {
          if (controller.signal.aborted) return
          if (!(error instanceof RunningFailure) || !['PT409', '22023', '23514'].includes(error.code)) throw error
          this.conflicts.set(id, { id, date, requestId, invalid: error.code !== 'PT409' })
        }
        this.publish()
        write = this.archive.queue.find(op => !this.conflicts.has(op.id))
      }
      this.failures = 0
      this.publish({ sync: 'synced' })
    } catch {
      if (!controller.signal.aborted) this.publish({ sync: 'waiting' })
    } finally {
      if (this.controller === controller) {
        this.controller = null
        if (this.state.sync === 'waiting') this.schedule(Math.min(30000, 1500 * 2 ** Math.min(this.failures++, 5)))
      }
    }
  }

  resolve = async (conflict: Conflict, keepLocal: boolean) => {
    if (this.conflicts.get(conflict.id)?.requestId !== conflict.requestId || this.stopped || this.state.resolving || !this.repository) return false
    this.publish({ resolving: true })
    try {
      const remote = await this.repository.load(AbortSignal.timeout(20000))
      if (this.stopped) return false
      this.mergeDevice()
      this.mergeRows(remote)
      const writes = this.archive.queue.filter(write => write.id === conflict.id)
      const latest = writes.at(-1)
      const current = this.archive.rows.find(row => row.id === conflict.id)
      this.acknowledge(writes.map(write => write.requestId))
      if (keepLocal && latest && (latest.log || current?.log)) {
        const log = latest.log && current?.log ? { ...current.log, actual: latest.log.actual } : latest.log
        this.archive.queue.push({ ...latest, log, requestId: crypto.randomUUID(), revision: current?.revision ?? 0 })
      }
      this.conflicts.delete(conflict.id)
      this.persist()
      this.publish({ sync: this.hasPending ? 'pending' : 'synced' })
      this.schedule()
      return true
    } catch { return false }
    finally { this.publish({ resolving: false }) }
  }

  clearDevice = () => {
    this.stop()
    this.archive = empty()
    this.conflicts.clear()
    try { this.storage.remove(this.storageKey) } catch { /* No writes after logout. */ }
    this.publish({ sync: 'synced', ready: false })
  }
}
