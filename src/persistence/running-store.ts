import type { RunningProgram, RunningZones } from '../domain/running.ts'
import type { KeyValueStorage } from './diary-store.ts'
import { RunningFailure, validRunningRow } from './running-repository.ts'
import type { RunningDocument, RunningKind, RunningRepository, RunningRow, RunningWrite } from './running-repository.ts'

interface Archive { version: 1; known: boolean; rows: RunningRow[]; queue: RunningWrite[]; acknowledged: string[] }
export interface RunningState {
  known: boolean
  program: RunningProgram | null
  activationId: string | null
  zones: RunningZones | null
  revisions: Record<RunningKind, number>
  pending: number
  storage: boolean
  sync: 'synced' | 'pending' | 'sending' | 'waiting'
  conflict: RunningKind | null
  resolving: boolean
}

const empty = (): Archive => ({ version: 1, known: false, rows: [], queue: [], acknowledged: [] })
const uuid = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)
function validArchive(value: unknown): value is Archive {
  if (!value || typeof value !== 'object') return false
  const { version, known, rows, queue, acknowledged } = value as Archive
  return version === 1 && typeof known === 'boolean' && Array.isArray(rows) && rows.every(row => validRunningRow(row))
    && Array.isArray(queue) && queue.every(op => validRunningRow(op, 0) && uuid(op.id))
    && Array.isArray(acknowledged) && acknowledged.every(uuid)
}

export class RunningStore {
  readonly storageKey: string
  private archive = empty()
  private state: RunningState = {
    known: false, program: null, activationId: null, zones: null, revisions: { program: 0, zones: 0 },
    pending: 0, storage: true, sync: 'synced', conflict: null, resolving: false,
  }
  private listeners = new Set<() => void>()
  private conflicts = new Map<RunningKind, string>()
  private stopped = true
  private controller: AbortController | null = null
  private timer: ReturnType<typeof setTimeout> | undefined
  private failures = 0
  private readonly repository: RunningRepository | null
  private readonly storage: KeyValueStorage

  constructor(repository: RunningRepository | null, storage: KeyValueStorage, owner: string) {
    this.repository = repository
    this.storage = storage
    this.storageKey = `peppitness:running:v1:${owner}`
    this.mergeDevice()
    this.archive.known ||= !repository
    this.publish()
  }

  subscribe = (callback: () => void) => { this.listeners.add(callback); return () => { this.listeners.delete(callback) } }
  getSnapshot = () => this.state
  get hasPending() { return this.archive.queue.length > 0 }

  private publish(patch: Partial<RunningState> = {}) {
    const rows = [...this.archive.rows, ...this.archive.queue.map(op => ({ ...op, revision: op.revision + 1 }))].reverse()
    const program = rows.find(row => row.kind === 'program')
    const zones = rows.find(row => row.kind === 'zones')
    for (const [kind, id] of this.conflicts) {
      if (!this.archive.queue.some(op => op.id === id)) this.conflicts.delete(kind)
    }
    this.state = {
      ...this.state, known: this.archive.known, program: program?.document ?? null, activationId: program?.activationId ?? null, zones: zones?.document ?? null,
      revisions: { program: program?.revision ?? 0, zones: zones?.revision ?? 0 }, pending: this.archive.queue.length,
      conflict: this.conflicts.keys().next().value ?? null, ...patch,
    }
    this.listeners.forEach(callback => callback())
  }

  private mergeRows(rows: RunningRow[]) {
    for (const row of rows) {
      const existing = this.archive.rows.find(item => item.kind === row.kind)
      if (!existing || row.revision > existing.revision || row.revision === existing.revision && !existing.activationId && row.activationId) {
        this.archive.rows = [...this.archive.rows.filter(item => item.kind !== row.kind), row].sort((a, b) => a.kind.localeCompare(b.kind))
      }
    }
  }

  private acknowledge(ids: string[]) {
    this.archive.acknowledged = [...new Set([...this.archive.acknowledged, ...ids])].slice(-250)
    const acknowledged = new Set(this.archive.acknowledged)
    this.archive.queue = this.archive.queue.filter(op => !acknowledged.has(op.id))
  }

  private mergeDevice() {
    try {
      const raw = this.storage.get(this.storageKey)
      if (!raw) return
      const cached: unknown = JSON.parse(raw)
      if (!validArchive(cached)) throw new Error('Invalid cache')
      this.archive.known ||= cached.known
      this.mergeRows(cached.rows)
      this.archive.queue = [...new Map([...cached.queue, ...this.archive.queue].map(op => [
        op.id, op.kind === 'program' && !op.activationId ? { ...op, activationId: op.id } : op,
      ])).values()]
      this.acknowledge(cached.acknowledged)
    } catch { this.state = { ...this.state, storage: false } }
  }

  private persist() {
    try {
      const serialized = JSON.stringify(this.archive)
      if (this.storage.get(this.storageKey) !== serialized) this.storage.set(this.storageKey, serialized)
      this.state = { ...this.state, storage: true }
    } catch { this.state = { ...this.state, storage: false } }
  }

  save = (document: RunningDocument, expectedRevision: number) => {
    if (this.stopped || !validRunningRow({ ...document, revision: expectedRevision }, 0)) return false
    this.mergeDevice()
    this.publish()
    if (!this.state.known || this.conflicts.has(document.kind) || this.state.revisions[document.kind] !== expectedRevision) return false
    const id = crypto.randomUUID()
    this.archive.queue.push({ ...structuredClone(document), revision: expectedRevision, id, activationId: document.kind === 'program' ? id : undefined })
    this.persist()
    this.publish({ sync: 'pending' })
    this.schedule()
    return true
  }

  start = () => { this.stopped = false; this.schedule() }
  stop = () => { this.stopped = true; clearTimeout(this.timer); this.controller?.abort(); this.controller = null }
  reloadFromDevice = () => { this.mergeDevice(); this.publish(); this.schedule() }
  retry = () => { this.failures = 0; this.schedule() }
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
      this.archive.known = true
      this.persist()
      this.publish()
      let write = this.archive.queue.find(op => !this.conflicts.has(op.kind))
      while (write) {
        try {
          await this.repository?.save(write, signal)
          if (controller.signal.aborted) return
          const { id, ...row } = write
          this.mergeDevice()
          this.mergeRows([{ ...row, revision: row.revision + 1 }])
          this.acknowledge([id])
          this.persist()
          this.publish()
        } catch (error) {
          if (controller.signal.aborted) return
          if (!(error instanceof RunningFailure) || !['PT409', '22023', '23514'].includes(error.code)) throw error
          this.conflicts.set(write.kind, write.id)
        }
        write = this.archive.queue.find(op => !this.conflicts.has(op.kind))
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

  resolve = async (kind: RunningKind, keepLocal: boolean) => {
    if (!this.conflicts.has(kind) || this.stopped || this.state.resolving || !this.repository) return false
    const signal = AbortSignal.timeout(20000)
    this.publish({ resolving: true })
    try {
      const remote = await this.repository.load(signal)
      if (this.stopped) return false
      this.mergeDevice()
      this.mergeRows(remote)
      const discarded = this.archive.queue.filter(op => op.kind === kind)
      this.acknowledge(discarded.map(op => op.id))
      const latest = discarded.at(-1)
      if (keepLocal && latest) {
        this.archive.queue.push({ ...latest, id: crypto.randomUUID(), revision: this.archive.rows.find(row => row.kind === kind)?.revision ?? 0 })
      }
      this.conflicts.delete(kind)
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
    try { this.storage.remove(this.storageKey) } catch { /* No further writes after logout. */ }
    this.publish({ sync: 'synced' })
  }
}
