import type { CycleRecap } from '../domain/cycle-recap.ts'
import { applyDaySwap, newDaySwap, swapAt, swapBlocked } from '../domain/day-swaps.ts'
import type { DaySwap, ScheduleExpectation } from '../domain/day-swaps.ts'
import type { ProgramCycle } from '../domain/programs.ts'
import { applyOp, emptyDiary, emptyResults, formatDecimal, mealLogKey, nextRestTimer, opKey, replay, setValues } from '../domain/diary.ts'
import type { DiaryData, DiaryOp } from '../domain/diary.ts'
import type { DayType, LocalDate, Meal, MealStatus, RestTimerState, SetResult, WorkoutDay, WorkoutSession } from '../domain/types.ts'
import { keyValueArchive } from './diary-archive.ts'
import type { ServerArchive, ServerCopy } from './diary-archive.ts'
import { bodyMeasurementFromRow, bodyProfileFromRow, ClosedWorkoutCycle, countsOf, DiaryFailure, dayFromRow, mealLogFromRow, mergeDiary, recapFromRow, sameLoggedSet, serverTime, sessionFromRow, setFromRow, timingCorrectionFromRow } from './diary-repository.ts'
import type { DiaryTransport, Row } from './diary-repository.ts'
import { applyExerciseChange, canUndoChange, changeAt, intact } from '../domain/exercise-changes.ts'
import type { ExerciseChange } from '../domain/exercise-changes.ts'
import { cycleInfo } from '../domain/progress.ts'
import { localDate } from '../domain/dates.ts'
import { differentMachine } from '../domain/workout.ts'
import { editSessionExercises } from '../domain/session-exercises.ts'
import type { SessionEdit, WorkoutContext } from '../domain/session-exercises.ts'
import { validBodyMeasurement, validBodyProfile } from '../domain/body-data.ts'
import type { BodyMeasurement, BodyProfile } from '../domain/body-data.ts'
import { measuredElapsedSeconds, sameTimingCorrection } from '../domain/session-timing.ts'
import type { TimingCorrection } from '../domain/session-timing.ts'

/**
 * Da risolvere con una scelta esplicita:
 * - conflict: valore diverso online; *Mantieni il mio* o *Usa quello online*.
 * - blocked: seduta non avviabile ora (un'altra è in corso online); le sue registrazioni
 *   restano sul dispositivo finché si sceglie *Riprova* o *Scarta dal dispositivo*.
 * - rejected: respinto in modo definitivo dal database; si può solo scartare.
 */
export interface DiaryConflict { id: string; op: DiaryOp; kind: 'conflict' | 'blocked' | 'rejected'; label: string; local: string; remote: string; sessionId?: string; closedCycle?: true }

export interface DiaryState {
  workoutContext?: Record<string, WorkoutContext>
  /** loading: nessun dato sul dispositivo; ready: vista disponibile (anche offline). */
  phase: 'loading' | 'ready' | 'error'
  view: DiaryData
  restTimer: RestTimerState | null
  pending: number
  conflicts: DiaryConflict[]
  sync: 'local' | 'synced' | 'pending' | 'sending' | 'waiting' | 'conflict'
  refreshedAt: string | null
  storage: boolean
  message: string
}

export type CycleFinishResult = 'saved' | 'pending' | 'changed' | 'unavailable'

export interface KeyValueStorage { get(key: string): string | null; set(key: string, value: string): void; remove(key: string): void }
export const memoryStorage = (): KeyValueStorage => { const map = new Map<string, string>(); return { get: key => map.get(key) ?? null, set: (key, value) => { map.set(key, value) }, remove: key => { map.delete(key) } } }
export const browserStorage: KeyValueStorage = {
  get: key => { try { return window.localStorage.getItem(key) } catch { return null } },
  set: (key, value) => { window.localStorage.setItem(key, value) },
  remove: key => { try { window.localStorage.removeItem(key) } catch { /* archivio non disponibile */ } },
}

/** Parte locale, piccola e sincrona (localStorage): ciò che esiste solo su questo dispositivo. */
interface LocalPart {
  workoutContext?: Record<string, WorkoutContext>
  version: 2; queue: DiaryOp[]; conflicts: DiaryConflict[]; restTimer: RestTimerState | null
  /** Operazioni già inviate almeno una volta: il server potrebbe averle applicate. */
  attempted: string[]
  /** Sedute le cui operazioni restano ferme sul dispositivo in attesa di una scelta. */
  blocked: string[]
  /** Cambia a ogni salvataggio della copia confermata: avvisa le altre schede di rileggerla. */
  serverStamp: string | null
}
type Persisted = Omit<LocalPart, 'version'> & Omit<ServerCopy, 'version'>
/** Formato precedente: tutto in un'unica chiave (convertito al primo avvio). */
interface LegacyV1 extends Omit<Persisted, 'serverStamp' | 'cursor' | 'fullAt'> { version: 1 }

/** Dopo una lettura completa le incrementali bastano per un giorno; poi si rilegge tutto (rete di sicurezza). */
export const FULL_REFRESH_MS = 24 * 60 * 60 * 1000
/** Le incrementali ripartono un po' prima del cursore: scritture lente o orologi non allineati non sfuggono. */
export const CURSOR_OVERLAP_MS = 5 * 60 * 1000

const describe = (op: DiaryOp, data: DiaryData): { label: string; value: string } => {
  const session = 'sessionId' in op ? data.sessions.find(item => item.id === op.sessionId) : op.type === 'start' ? op.session : undefined
  switch (op.type) {
    case 'body-profile': return { label: 'I miei dati', value: describeBodyProfile(op.profile) }
    case 'body-measurement': return { label: 'Misurazione', value: describeBodyMeasurement(op.measurement) }
    case 'timing': return { label: 'Durata della seduta', value: describeTiming(op.correction) }
    case 'archive-cycle': return { label: 'Riepilogo del programma', value: op.recap.title }
    case 'view-cycle': return { label: 'Riepilogo del programma', value: 'Visto' }
    case 'swap': case 'undo-swap': return { label: 'Spostamento allenamento', value: `${op.swap.sourceDate} / ${op.swap.targetDate}` }
    case 'session-edit': return { label: 'Esercizi della seduta', value: op.edit.action === 'add' ? `Aggiungi ${op.edit.exercise.name}` : op.edit.action === 'move' ? 'Sposta esercizio' : 'Rimuovi esercizio' }
    case 'change': return { label: op.change.partner ? 'Scambio esercizi' : 'Sostituzione esercizio', value: `${op.change.before.name} → ${op.change.after.name}` }
    case 'undo-change': return { label: 'Annullamento sostituzione', value: 'Ripristina gli esercizi originali' }
    case 'set': {
      const exercise = session?.day.exercises.find(item => item.id === op.prescriptionId)
      return { label: `${exercise?.name ?? 'Esercizio'} · serie ${op.index + 1}`, value: `${op.result.load || '—'} × ${op.result.amount || '—'}${op.result.completed ? ' · completata' : ''}` }
    }
    case 'start': {
      const sets = Object.values(op.session.results).flat()
      const done = data.sessions.find(item => item.id === op.session.id)
      const count = done ? Object.values(done.results).flat().filter(set => set.completed).length : sets.filter(set => set.completed).length
      return { label: `Seduta ${op.session.day.title} · ${op.session.date}`, value: `Avviata su questo dispositivo, ${count} serie completate` }
    }
    case 'complete': return { label: `Seduta ${session?.day.title ?? ''}`.trim(), value: 'Completata' }
    case 'discard': return { label: `Seduta ${session?.day.title ?? ''}`.trim(), value: 'Annullata' }
    case 'note': return { label: `Nota · seduta ${session?.day.title ?? ''}`.trim(), value: op.note || '(vuota)' }
    case 'different-machine': {
      const exercise = session?.day.exercises.find(item => item.id === op.prescriptionId)
      return { label: `${exercise?.name ?? 'Esercizio'} · macchinario diverso`, value: op.checked ? 'Sì' : 'No' }
    }
    case 'trial': return { label: 'Seduta di prova', value: op.checked ? 'Sì' : 'No' }
    case 'meal': return { label: `${op.meal.name} · ${op.date}`, value: `${op.status}${op.note ? ` · ${op.note}` : ''}` }
    case 'day': return { label: `Giornata ${op.date}`, value: op.dayType === 'rest' ? 'Riposo' : 'Palestra' }
  }
}
const describeBodyProfile = (profile: BodyProfile) =>
  [profile.heightCm === null ? '' : `${formatDecimal(profile.heightCm)} cm`, profile.birthDate].filter(Boolean).join(' · ') || 'Campi vuoti'
const describeBodyMeasurement = (measurement: BodyMeasurement) =>
  `${measurement.date} · ${formatDecimal(measurement.weightKg)} kg${measurement.bodyFatPercent === null ? '' : ` · ${formatDecimal(measurement.bodyFatPercent)}%`}`
const describeTiming = (correction: TimingCorrection | null) => [
  correction?.weightsSeconds == null ? '' : `Pesi ${correction.weightsSeconds} s`,
  correction?.cardioSeconds == null ? '' : `Cardio ${correction.cardioSeconds} s`,
  correction?.cardioOverlap ? (correction.cardioOverlap === 'included' ? 'Cardio incluso' : 'Cardio a parte') : '',
].filter(Boolean).join(' · ') || 'Nessuna correzione'
const sessionOf = (op: DiaryOp) => op.type === 'start' ? op.session.id : 'sessionId' in op ? op.sessionId : null

/**
 * Diario per account: la vista locale è la vista confermata dal server con in cima le
 * operazioni in coda. Tutto è conservato sul dispositivo prima dell'invio; le operazioni
 * partono in ordine con la sessione dell'account, revisione attesa e verifica dopo
 * risposte perse. Un conflitto non viene mai risolto in base al solo orario.
 * Più schede dello stesso account condividono l'archivio: ogni scrittura unisce le
 * operazioni salvate dalle altre invece di sovrascriverle.
 */
export class DiaryStore {
  private transport: DiaryTransport | null
  private storage: KeyValueStorage
  private archive: ServerArchive
  readonly storageKey: string
  private legacyKey: string
  private data: Persisted
  /** Copia confermata letta dall'archivio (asincrono): prima nessun invio né lettura dal server. */
  private hydrated = false
  private hydration: Promise<void>
  private serverDirty = false
  private saving: Promise<boolean> | null = null
  private state: DiaryState
  private listeners = new Set<() => void>()
  private flushing: AbortController | null = null
  private inFlight: string | null = null
  private loading: AbortController | null = null
  private finishingCycle: AbortController | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private stopped = false
  /** Archivio scartato con l'uscita: nessuna risposta tardiva può riscriverlo. */
  private cleared = false
  private waiting = false
  private acked = 0
  /** Operazioni e conflitti chiusi da questa scheda: non vanno reintrodotti dall'archivio. */
  private removed = new Set<string>()

  /**
   * `archive`: dove sta la copia confermata (IndexedDB nel browser). Senza, la stessa memoria chiave/valore
   * della coda in una chiave separata: comodo nei test e senza Supabase.
   */
  constructor(transport: DiaryTransport | null, storage: KeyValueStorage, owner: string, archive?: ServerArchive) {
    this.transport = transport; this.storage = transport ? storage : memoryStorage()
    this.archive = transport && archive ? archive : keyValueArchive(this.storage, owner)
    this.storageKey = `peppitness:diary:v2:${owner}`; this.legacyKey = `peppitness:diary:v1:${owner}`
    const legacy = this.readLegacy()
    this.data = { ...this.empty(), ...(legacy ?? {}), ...(this.readLocal() ?? {}) }
    if (legacy) {
      // Conversione dal formato v1: la coda passa subito nella nuova chiave; la vecchia si toglie
      // solo quando anche la copia confermata è al sicuro nell'archivio.
      this.persistLocal()
    }
    this.state = { phase: transport ? 'loading' : 'ready', view: emptyDiary(), restTimer: this.data.restTimer, pending: 0, conflicts: [], sync: 'local', refreshedAt: null, storage: true, message: '' }
    this.state = { ...this.state, ...this.derived() }
    this.hydration = this.hydrate(legacy)
  }

  archiveCycle = (recap: CycleRecap) => {
    if (this.cleared || this.view.cycleRecaps?.[recap.key]) return
    this.enqueue({ type: 'archive-cycle', opId: crypto.randomUUID(), recap })
  }

  finishCycle = async (key: string, planRevision: number, build: (sessions: WorkoutSession[]) => CycleRecap): Promise<CycleFinishResult> => {
    if (this.stopped || this.cleared || this.finishingCycle) return 'unavailable'
    const transport = this.transport
    if (!transport) { this.archiveCycle(build(this.view.sessions)); return 'saved' }
    if (!transport.finishCycle) return 'unavailable'
    const controller = new AbortController(); this.finishingCycle = controller
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(25_000)])
    const pendingWorkout = () => {
      this.merge(this.readLocal())
      return this.data.queue.some(op => {
        const id = sessionOf(op)
        return id !== null && !this.data.blocked.includes(id)
      })
    }
    try {
      await this.hydration
      if (pendingWorkout()) await this.flush()
      for (let attempt = 0; attempt < 2; attempt++) {
        signal.throwIfAborted()
        try {
          const full = await transport.loadAll(signal)
          const existing = full.data.cycleRecaps?.[key]
          if (!existing && pendingWorkout()) return 'pending'
          const recap = existing ?? recapFromRow(await transport.finishCycle(build(full.data.sessions), planRevision, full.revisions, signal))
          signal.throwIfAborted()
          if (!recap || recap.key !== key) return 'unavailable'
          this.data.server = { ...this.data.server, cycleRecaps: { ...this.data.server.cycleRecaps, [key]: recap } }
          this.acked++
          this.serverDirty = true
          this.emit()
          void this.refresh()
          return 'saved'
        } catch (error) {
          if (signal.aborted) return 'unavailable'
          if (attempt === 0 && error instanceof DiaryFailure && (error.kind === 'conflict' || error.kind === 'unavailable')) continue
          if (error instanceof DiaryFailure && (error.kind === 'conflict' || error.kind === 'rejected')) {
            void this.refresh()
            return 'changed'
          }
          return 'unavailable'
        }
      }
      return 'unavailable'
    } finally { if (this.finishingCycle === controller) this.finishingCycle = null }
  }

  markCycleViewed = (recapKey: string) => {
    if (this.cleared || !this.view.cycleRecaps?.[recapKey]?.unseen) return
    this.enqueue({ type: 'view-cycle', opId: crypto.randomUUID(), recapKey })
  }

  private empty(): Persisted {
    return { server: emptyDiary(), revisions: {}, refreshedAt: null, cursor: null, fullAt: null, queue: [], conflicts: [], restTimer: null, attempted: [], blocked: [], serverStamp: null }
  }
  private readLocal(): Omit<LocalPart, 'version'> | null {
    try {
      const raw = this.storage.get(this.storageKey)
      const parsed = raw ? JSON.parse(raw) as LocalPart : null
      if (parsed?.version !== 2 || !Array.isArray(parsed.queue)) return null
      const { version: _version, ...local } = { ...this.localPart(), ...parsed }
      return local
    } catch { return null }
  }
  private readLegacy(): Omit<Persisted, 'serverStamp'> | null {
    try {
      const raw = this.storage.get(this.legacyKey)
      const parsed = raw ? JSON.parse(raw) as LegacyV1 : null
      if (parsed?.version !== 1 || !Array.isArray(parsed.queue) || !parsed.server) return null
      const { version: _version, ...rest } = parsed
      return { ...this.empty(), ...rest, cursor: null, fullAt: null }
    } catch { return null }
  }
  private localPart(): LocalPart {
    const { queue, conflicts, restTimer, attempted, blocked, serverStamp, workoutContext } = this.data ?? this.empty()
    return { version: 2, queue, conflicts, restTimer, attempted, blocked, serverStamp, workoutContext }
  }
  private serverCopy(): ServerCopy {
    const { server, revisions, refreshedAt, cursor, fullAt } = this.data
    return { version: 2, server, revisions, refreshedAt, cursor, fullAt }
  }
  /** Copia confermata dall'archivio; resta quella più recente fra archivio e copia v1 in conversione. */
  private async hydrate(legacy: Omit<Persisted, 'serverStamp'> | null) {
    let copy = await this.archive.load().catch((): ServerCopy | null => null)
    if (this.cleared) return
    if (legacy && (!copy || (legacy.refreshedAt ?? '') > (copy.refreshedAt ?? ''))) copy = { version: 2, server: legacy.server, revisions: legacy.revisions, refreshedAt: legacy.refreshedAt, cursor: null, fullAt: null }
    if (copy && (copy.refreshedAt ?? '') >= (this.data.refreshedAt ?? '')) this.adopt(copy)
    this.hydrated = true
    if (legacy) { this.serverDirty = true; void this.saveServer().then(saved => { if (saved) this.storage.remove(this.legacyKey) }) }
    this.emit(this.data.refreshedAt ? { phase: 'ready' } : {})
  }
  private adopt(copy: ServerCopy) {
    // Le revisioni lette altrove possono essere più recenti per alcune righe: si tiene la maggiore.
    const revisions = { ...copy.revisions }
    for (const [key, revision] of Object.entries(this.data.revisions)) if (revision > (revisions[key] ?? 0)) revisions[key] = revision
    Object.assign(this.data, { server: copy.server, revisions, refreshedAt: copy.refreshedAt, cursor: copy.cursor, fullAt: copy.fullAt })
  }
  /** Unisce ciò che un'altra scheda ha salvato e che questa non ha chiuso. */
  private merge(stored: Omit<LocalPart, 'version'> | null) {
    if (!stored) return
    const own = new Set(this.data.queue.map(op => op.opId))
    for (const op of stored.queue) if (!own.has(op.opId) && !this.removed.has(op.opId)) this.data.queue.push(op)
    const conflicts = new Set(this.data.conflicts.map(item => item.id))
    for (const item of stored.conflicts) if (!conflicts.has(item.id) && !this.removed.has(item.id)) this.data.conflicts.push(item)
    const live = new Set(this.data.queue.map(op => op.opId))
    this.data.attempted = [...new Set([...this.data.attempted, ...stored.attempted])].filter(id => live.has(id))
    const sessions = new Set(this.data.queue.map(sessionOf))
    const added = stored.blocked.filter(id => !this.data.blocked.includes(id) && !this.removed.has(`blocked:${id}`))
    this.data.blocked = [...this.data.blocked, ...added].filter(id => sessions.has(id))
  }
  /** Solo la parte locale: pochi KB anche dopo anni di storia, quindi ogni tasto resta veloce. */
  private persistLocal() {
    try { this.merge(this.readLocal()); this.storage.set(this.storageKey, JSON.stringify(this.localPart())); return true } catch { return false }
  }
  /**
   * Salvataggi della copia confermata in sequenza, sempre con l'ultima versione. Se l'archivio
   * non scrive, la copia vecchia viene tolta: meglio rileggere dal server che mostrare dati superati.
   */
  private saveServer(): Promise<boolean> {
    // Il ciclo in corso salva anche le modifiche arrivate nel frattempo.
    if (this.saving) return this.saving
    const run = async () => {
      let saved = true
      while (this.serverDirty && !this.cleared) {
        this.serverDirty = false
        try {
          await this.archive.save(this.serverCopy())
          if (this.cleared) break
          this.data.serverStamp = crypto.randomUUID()
          this.persistLocal()
        } catch {
          saved = false
          await this.archive.remove().catch(() => undefined)
        }
      }
      return saved
    }
    const saving: Promise<boolean> = run().finally(() => { if (this.saving === saving) this.saving = null })
    this.saving = saving
    return saving
  }
  private derived(): Partial<DiaryState> {
    const pending = this.data.queue.length
    const lateSessions = new Set(this.data.conflicts.filter(item => item.closedCycle).map(item => item.sessionId))
    const diary = this.view
    const view = lateSessions.size ? { ...diary, sessions: diary.sessions.map(session => lateSessions.has(session.id) ? { ...session, cycle: undefined, cycleRecorded: true } : session) } : diary
    return {
      view, restTimer: this.data.restTimer, pending, conflicts: this.data.conflicts, refreshedAt: this.data.refreshedAt, workoutContext: this.data.workoutContext,
      sync: !this.transport ? 'local' : this.data.conflicts.length ? 'conflict' : this.inFlight ? 'sending' : pending ? (this.waiting ? 'waiting' : 'pending') : 'synced',
    }
  }
  private emit(value: Partial<DiaryState> = {}) {
    if (this.cleared) return
    const stored = this.persistLocal()
    if (this.serverDirty && this.hydrated) void this.saveServer()
    this.state = { ...this.state, ...this.derived(), ...value, storage: stored }
    this.listeners.forEach(listener => listener())
  }
  private drop(predicate: (op: DiaryOp) => boolean) {
    this.data.queue = this.data.queue.filter(op => {
      if (!predicate(op)) return true
      this.removed.add(op.opId); return false
    })
  }
  getSnapshot = () => this.state
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  get hasPending() { return this.data.queue.length > 0 || this.data.conflicts.length > 0 }
  /** Solo senza Supabase: dati in memoria che il reload cancella. */
  get hasVolatileData() { return !this.transport && (this.data.queue.length > 0) }
  /** Riattiva invii e letture (StrictMode e rimontaggi usano la stessa istanza). */
  start = () => { this.stopped = false }
  stop = () => {
    this.stopped = true
    this.flushing?.abort(); this.flushing = null; this.inFlight = null
    this.loading?.abort(); this.loading = null
    this.finishingCycle?.abort(); this.finishingCycle = null
    if (this.timer) clearTimeout(this.timer)
  }

  /** Un'altra scheda ha aggiornato l'archivio: si adotta la sua copia confermata e si uniscono le code. */
  reloadFromDevice = () => {
    const stored = this.readLocal()
    if (!stored) return
    if (stored.serverStamp && stored.serverStamp !== this.data.serverStamp) {
      this.data.serverStamp = stored.serverStamp
      void this.archive.load().then(copy => {
        if (!copy || this.cleared || (copy.refreshedAt ?? '') < (this.data.refreshedAt ?? '')) return
        this.adopt(copy); this.emit()
      }, () => undefined)
    }
    // Le operazioni assenti nell'archivio sono state chiuse dall'altra scheda (l'archivio
    // contiene sempre l'unione delle code): tranne quella in invio qui, non si reinviano.
    if (this.state.storage) {
      const kept = new Set(stored.queue.map(op => op.opId))
      this.data.queue = this.data.queue.filter(op => kept.has(op.opId) || op.opId === this.inFlight)
      const conflicts = new Set(stored.conflicts.map(item => item.id))
      this.data.conflicts = this.data.conflicts.filter(item => conflicts.has(item.id))
    }
    this.data.restTimer = stored.restTimer
    this.emit()
    this.schedule(0)
  }

  // ------------------------------------------------------------------ letture
  refresh = async (): Promise<void> => {
    if (!this.transport || this.stopped) return
    await this.hydration
    if (this.loading || this.stopped || this.cleared) return
    const controller = new AbortController(); this.loading = controller
    const acked = this.acked
    if (!this.data.refreshedAt) this.emit({ phase: 'loading', message: '' })
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)])
      const next = await this.read(signal)
      if (this.loading !== controller || controller.signal.aborted) return
      this.loading = null
      // Un invio confermato durante la lettura potrebbe mancare dalla copia letta: si rilegge.
      if (acked !== this.acked) { void this.refresh(); return }
      Object.assign(this.data, next, { refreshedAt: new Date().toISOString() })
      this.serverDirty = true
      this.emit({ phase: 'ready', message: '' })
      this.schedule(0)
    } catch {
      if (this.loading !== controller || controller.signal.aborted) return
      this.emit(this.data.refreshedAt ? { phase: 'ready', message: 'Non riesco ad aggiornare il diario online. Stai vedendo i dati salvati sul dispositivo.' }
        : { phase: 'error', message: 'Non riesco a caricare il diario. Controlla la connessione e riprova.' })
    } finally { if (this.loading === controller) this.loading = null }
  }

  /**
   * Lettura incrementale (righe cambiate dopo il cursore) quando c'è una lettura completa recente;
   * altrimenti, se le modifiche non si applicano alla copia o se il numero di righe non coincide con
   * quello del server (cancellazioni), lettura completa.
   */
  private async read(signal: AbortSignal): Promise<Pick<Persisted, 'server' | 'revisions' | 'cursor' | 'fullAt'>> {
    const transport = this.transport!
    const { cursor, fullAt } = this.data
    const recent = fullAt !== null && Date.now() - Date.parse(fullAt) < FULL_REFRESH_MS
    if (transport.loadChanges && cursor && recent && this.data.refreshedAt) {
      const since = new Date(serverTime(cursor) - CURSOR_OVERLAP_MS).toISOString()
      const changes = await transport.loadChanges(since, signal)
      try {
        const merged = mergeDiary(this.data.server, this.data.revisions, changes)
        // Righe diverse dal server dopo l'unione: qualcosa è stato cancellato (o letto a metà) → lettura completa.
        const local = countsOf(merged.revisions), remote = changes.counts
        if (remote && (local.sessions !== remote.sessions || local.sets !== remote.sets || local.meals !== remote.meals || local.days !== remote.days)) throw new DiaryFailure('unavailable')
        return { server: merged.data, revisions: merged.revisions, cursor: changes.cursor && serverTime(changes.cursor) > serverTime(cursor) ? changes.cursor : cursor, fullAt }
      } catch { /* copia non allineata: si ricostruisce da capo */ }
    }
    const full = await transport.loadAll(signal)
    return { server: full.data, revisions: full.revisions, cursor: full.cursor ?? null, fullAt: new Date().toISOString() }
  }

  // ------------------------------------------------------------------ scritture locali
  private enqueue(op: DiaryOp) {
    const key = opKey(op)
    const replaceable = op.type === 'set' || op.type === 'meal' || op.type === 'day' || op.type === 'note'
      || op.type === 'body-profile' || op.type === 'timing'
    // Si uniscono solo operazioni mai inviate: una già tentata potrebbe essere stata
    // applicata dal server con risposta persa e deve essere verificata così com'è.
    // Stesso tipo: la nota condivide la chiave della seduta con avvio e completamento.
    const index = replaceable ? this.data.queue.findIndex(item => opKey(item) === key && item.type === op.type && item.opId !== this.inFlight && !this.data.attempted.includes(item.opId)) : -1
    if (index >= 0 && this.data.queue.slice(index + 1).every(item => opKey(item) !== key && item.type !== 'change' && item.type !== 'undo-change' && item.type !== 'session-edit')) {
      const previous = this.data.queue[index]!
      this.removed.add(previous.opId)
      this.data.queue[index] = op.type === 'meal' && previous.type === 'meal' ? { ...op, meal: previous.meal, dayType: previous.dayType } : op
    } else this.data.queue.push(op)
    this.emit({ message: '' })
    this.schedule(600)
  }
  private get view() { return replay(this.data.server, this.data.queue) }

  swapDays = (args: { planId: string; versionId: string; days: WorkoutDay[]; sourceDate: string; targetDate: string; timeZone: string; cycle?: ProgramCycle | null }): DaySwap => {
    this.merge(this.readLocal())
    const swap = newDaySwap(args, this.view)
    this.enqueue({ type: 'swap', opId: swap.id, swap })
    return swap
  }
  undoSwap = (id: string): boolean => {
    this.merge(this.readLocal())
    const swap = this.view.swaps?.find(item => item.id === id && !item.cancelled)
    if (!swap || swapBlocked(swap, this.view, undefined, id)) return false
    this.enqueue({ type: 'undo-swap', opId: crypto.randomUUID(), swap })
    return true
  }
  startFreeSession = (date: LocalDate, timeZone: string) => {
    this.merge(this.readLocal())
    if (this.view.sessions.some(session => !session.completedAt)) return null
    const id = crypto.randomUUID()
    const startedAt = new Date().toISOString()
    const session: WorkoutSession = { id, kind: 'free', date, timeZone, day: { id, label: 'Libero', title: 'Allenamento libero', subtitle: '', exercises: [] }, startedAt, timingStartedAt: startedAt, results: {} }
    this.enqueue({ type: 'start', opId: crypto.randomUUID(), session, planId: null, versionId: null, timeZone })
    return id
  }
  startSession = (args: { date: LocalDate; day: WorkoutDay; planId: string; versionId: string; timeZone: string; expectedSchedule?: ScheduleExpectation; cycle?: ProgramCycle | null }) => {
    this.merge(this.readLocal())
    if (this.data.conflicts.some(item => item.op.type === 'swap' || item.op.type === 'undo-swap')) return null
    const expected = args.expectedSchedule
    if (expected && (expected.swapId !== (swapAt(this.view.swaps ?? [], args.versionId, args.date)?.id ?? null) || !expected.manualChoice && expected.dayId !== args.day.id)) {
      this.emit({ message: 'Il calendario è cambiato. Rileggi la Scheda prima di iniziare.' }); return null
    }
    if (this.view.sessions.some(session => !session.completedAt)) return null
    const cycle = args.cycle && cycleInfo(args.cycle, args.date).status === 'active' ? { ...args.cycle } : undefined
    const startedAt = new Date().toISOString()
    const session: WorkoutSession = { id: crypto.randomUUID(), planId: args.planId, cycleRecorded: true, ...(cycle ? { cycle } : {}), versionId: args.versionId, timeZone: args.timeZone, date: args.date, day: structuredClone(args.day), startedAt, timingStartedAt: startedAt, results: emptyResults(args.day) }
    this.enqueue({ type: 'start', opId: crypto.randomUUID(), session, planId: args.planId, versionId: args.versionId, timeZone: args.timeZone, expectedSchedule: args.expectedSchedule })
    return session.id
  }
  updateSet = (sessionId: string, prescriptionId: string, index: number, result: SetResult) => {
    const session = this.view.sessions.find(item => item.id === sessionId)
    if (!session || !session.results[prescriptionId]?.[index]) return
    if (!session.completedAt) {
      const exercise = session.day.exercises.find(item => item.id === prescriptionId)!
      const results = session.results[prescriptionId]
      const complete = results.map((set, i) => i === index ? result : set).filter(set => set.completed).length >= exercise.sets
      const justCompleted = complete && results.filter(set => set.completed).length < exercise.sets
      const context = this.data.workoutContext?.[sessionId] ?? {}
      this.data.workoutContext = { ...this.data.workoutContext, [sessionId]: { ...context,
        ...(result.completed || result.load !== '' || result.amount !== '' ? { workingId: prescriptionId } : {}),
        ...(justCompleted ? { lastCompletedId: prescriptionId } : {}) } }
    }
    this.data.restTimer = session.completedAt ? this.data.restTimer : nextRestTimer(this.data.restTimer, session, prescriptionId, index, result)
    const change = session.versionId ? changeAt(this.view.changes ?? [], session.versionId, session.date, session.day.id, prescriptionId) : undefined
    this.enqueue({ type: 'set', opId: crypto.randomUUID(), sessionId, prescriptionId, index, result: { ...result }, exerciseId: session.day.exercises.find(item => item.id === prescriptionId)?.exerciseId, changeId: change?.id ?? null })
  }
  changeExercise = (change: ExerciseChange, exerciseRevision: number): boolean => {
    this.merge(this.readLocal())
    const view = this.view, session = view.sessions.find(item => item.id === change.sessionId)
    const changes = view.changes ?? []
    if (!session || session.completedAt || session.day.exercises.find(item => item.id === change.sourceId)?.snapshot?.session_added || !session.versionId || session.date !== localDate(new Date(), session.timeZone)
      || session.versionId !== change.versionId || !intact(session, change.sourceId)
      || session.day.exercises.find(item => item.id === change.sourceId)?.exerciseId === change.after.exercise_id
      || changeAt(changes, change.versionId, change.sourceDate, change.sourceDayId, change.sourceId)
      || (change.partner && (changeAt(changes, change.versionId, change.partner.date, change.partner.dayId, change.partner.prescriptionId)
        || view.sessions.some(other => (other.versionId === change.versionId || !other.versionId && other.planId === change.planId) && other.date === change.partner!.date && other.day.id === change.partner!.dayId && (other.completedAt || !intact(other, change.partner!.prescriptionId)))))) return false
    this.enqueue({ type: 'change', opId: change.id, sessionId: session.id, change: structuredClone(change), exerciseRevision })
    return true
  }
  undoChange = (changeId: string): boolean => {
    this.merge(this.readLocal())
    const view = this.view, change = view.changes?.find(item => item.id === changeId)
    if (!change || !canUndoChange(change, view.sessions)) return false
    this.enqueue({ type: 'undo-change', opId: crypto.randomUUID(), sessionId: change.sessionId, changeId })
    return true
  }
  editSession = (sessionId: string, edit: SessionEdit): boolean => {
    this.merge(this.readLocal())
    const session = this.view.sessions.find(item => item.id === sessionId)
    if (!session || editSessionExercises(session, edit) === session) return false
    if (edit.action === 'remove') {
      this.drop(op => op.type === 'set' && op.sessionId === sessionId && op.prescriptionId === edit.id && op.opId !== this.inFlight && !this.data.attempted.includes(op.opId) && !this.setValuesFor(op))
      if (this.data.restTimer?.sessionId === sessionId && this.data.restTimer.exerciseId === edit.id) this.data.restTimer = null
    }
    this.enqueue({ type: 'session-edit', opId: crypto.randomUUID(), sessionId, edit: structuredClone(edit), expectedOrder: session.day.exercises.map(item => item.id) })
    return true
  }
  /** Valori incompleti (es. "12,") non inviabili: si torna a quelli confermati. */
  discardIncomplete = (sessionId: string) => {
    const before = this.data.queue.length
    this.drop(op => op.type === 'set' && op.sessionId === sessionId && op.opId !== this.inFlight && !this.setValuesFor(op))
    if (this.data.queue.length !== before) this.emit()
  }
  completeSession = (sessionId: string) => {
    const session = this.view.sessions.find(item => item.id === sessionId)
    if (!session || session.completedAt) return
    if (session.kind === 'free' && !session.day.exercises.length) { this.emit({ message: 'Aggiungi un esercizio prima di terminare, oppure elimina la seduta vuota.' }); return }
    this.data.restTimer = null
    this.drop(op => op.type === 'set' && op.sessionId === sessionId && op.opId !== this.inFlight && !this.setValuesFor(op))
    const end = new Date()
    const elapsedSeconds = measuredElapsedSeconds(session, end.getTime())
    this.enqueue({ type: 'complete', opId: crypto.randomUUID(), sessionId, at: end.toISOString(), elapsedSeconds: elapsedSeconds ?? undefined })
  }
  saveBodyProfile = (profile: BodyProfile) => {
    if (!validBodyProfile(profile)) return
    this.enqueue({ type: 'body-profile', opId: crypto.randomUUID(), profile })
  }
  saveBodyMeasurement = (values: Omit<BodyMeasurement, 'id' | 'recordedAt'>, id?: string) => {
    this.merge(this.readLocal())
    const existing = id ? this.view.bodyMeasurements?.find(item => item.id === id) : undefined
    if (id && !existing) return false
    const measurement = { ...values, id: existing?.id ?? crypto.randomUUID(), recordedAt: existing?.recordedAt ?? new Date().toISOString() }
    if (!validBodyMeasurement(measurement)) return false
    this.enqueue({ type: 'body-measurement', opId: crypto.randomUUID(), measurement })
    return true
  }
  setTimingCorrection = (sessionId: string, correction: TimingCorrection | null) => {
    const session = this.view.sessions.find(item => item.id === sessionId)
    if (!session?.completedAt || sameTimingCorrection(session.timingCorrection, correction)) return
    this.enqueue({ type: 'timing', opId: crypto.randomUUID(), sessionId, correction })
  }
  discardSession = (sessionId: string) => {
    const session = this.view.sessions.find(item => item.id === sessionId)
    if (!session || session.completedAt) return
    if (this.data.restTimer?.sessionId === sessionId) this.data.restTimer = null
    const blocked = this.data.conflicts.find(item => item.sessionId === sessionId && this.data.blocked.includes(sessionId))
    // Avvio respinto dal server: la seduta esiste solo qui e si annulla sul dispositivo.
    if (blocked) { this.useOnline(blocked.id); return }
    const start = this.data.queue.find(op => op.type === 'start' && op.session.id === sessionId)
    if (start && this.inFlight !== start.opId && !this.data.attempted.includes(start.opId)) {
      // Mai inviata al server: basta rimuovere le operazioni locali della seduta.
      this.drop(op => sessionOf(op) === sessionId)
      this.unblock(sessionId)
      this.emit({ message: 'Allenamento annullato.' })
    } else this.enqueue({ type: 'discard', opId: crypto.randomUUID(), sessionId })
  }
  /** `dayType`: tipo effettivo mostrato all'utente (annotato o dedotto dalla scheda). */
  recordMeal = (date: LocalDate, planId: string, meal: Meal, status: MealStatus, note: string, dayType?: DayType) => {
    const existing = this.view.mealLogs[mealLogKey(date, meal.id)]
    this.enqueue({ type: 'meal', opId: crypto.randomUUID(), date, planId, meal: existing?.snapshot ?? structuredClone(meal), status, note, dayType: existing?.dayType ?? this.view.dayTypes[date] ?? dayType ?? 'training' })
  }
  setDayType = (date: LocalDate, dayType: DayType) => {
    if (this.view.dayTypes[date] !== dayType) this.enqueue({ type: 'day', opId: crypto.randomUUID(), date, dayType })
  }
  setRestTimer = (timer: RestTimerState | null) => { this.data.restTimer = timer; this.emit() }
  /** Nota sull'intera seduta, in corso o già nello storico. */
  setSessionNote = (sessionId: string, note: string) => {
    const session = this.view.sessions.find(item => item.id === sessionId)
    if (!session || (session.note ?? '') === note) return
    this.enqueue({ type: 'note', opId: crypto.randomUUID(), sessionId, note })
  }

  setDifferentMachine = (sessionId: string, prescriptionId: string, checked: boolean) => {
    const session = this.view.sessions.find(item => item.id === sessionId)
    const exercise = session?.day.exercises.find(item => item.id === prescriptionId)
    if (!session || !exercise || differentMachine(session, exercise) === checked) return
    this.enqueue({ type: 'different-machine', opId: crypto.randomUUID(), sessionId, prescriptionId, exerciseId: exercise.exerciseId, checked })
  }

  setTrial = (sessionId: string, checked: boolean) => {
    const session = this.view.sessions.find(item => item.id === sessionId)
    if (!session || Boolean(session.trial) === checked) return
    this.enqueue({ type: 'trial', opId: crypto.randomUUID(), sessionId, checked })
  }

  // ------------------------------------------------------------------ conflitti
  private closeConflict(conflict: DiaryConflict) {
    this.data.conflicts = this.data.conflicts.filter(item => item.id !== conflict.id)
    this.removed.add(conflict.id)
  }
  private unblock(sessionId: string) {
    this.data.blocked = this.data.blocked.filter(id => id !== sessionId)
    this.removed.add(`blocked:${sessionId}`)
  }
  keepMine = (conflictId: string) => {
    const conflict = this.data.conflicts.find(item => item.id === conflictId)
    if (!conflict || conflict.kind === 'rejected') return
    this.closeConflict(conflict)
    // blocked: nuovo tentativo dell'avvio con le registrazioni rimaste sul dispositivo.
    if (conflict.kind === 'blocked') { if (conflict.sessionId) this.unblock(conflict.sessionId) }
    // conflict: la revisione online è già stata letta e diventa la revisione attesa.
    else this.data.queue.push({ ...conflict.op, opId: crypto.randomUUID() })
    this.emit({ message: '' }); this.schedule(0)
  }
  useOnline = (conflictId: string) => {
    const conflict = this.data.conflicts.find(item => item.id === conflictId)
    if (!conflict) return
    this.closeConflict(conflict)
    if (conflict.op.type === 'swap' || conflict.op.type === 'undo-swap') {
      // Un rifiuto ferma anche gli avvii dipendenti, senza eliminare le registrazioni locali.
      const swap = conflict.op.swap
      const dependent = this.data.queue.filter((op): op is Extract<DiaryOp, { type: 'start' }> => op.type === 'start' && op.versionId === swap.versionId && [swap.sourceDate, swap.targetDate].includes(op.session.date))
      this.drop(op => op.opId === conflict.op.opId || (op.type === 'swap' || op.type === 'undo-swap') && op.swap.id === swap.id)
      for (const op of dependent) this.reject(op, 'rejected', 'Lo spostamento è stato respinto. Scarta questo avvio e rileggi il calendario prima di iniziare.')
      void this.refresh()
    }
    if (conflict.sessionId && this.data.blocked.includes(conflict.sessionId)) {
      // Scarto esplicito della seduta non avviabile e di tutte le sue registrazioni.
      const sessionId = conflict.sessionId
      this.drop(op => sessionOf(op) === sessionId)
      this.unblock(sessionId)
      if (this.data.restTimer?.sessionId === sessionId) this.data.restTimer = null
    }
    this.emit({ message: '' }); this.schedule(0)
  }

  // ------------------------------------------------------------------ invio
  /**
   * Riprova su richiesta dell'utente: interrompe un invio o una lettura rimasti appesi
   * (rete tornata a metà) e riparte subito. L'operazione interrotta resta in coda ed è
   * verificata al nuovo invio, quindi non viene né persa né duplicata.
   */
  retryNow = () => {
    if (!this.transport || this.stopped) return
    this.flushing?.abort(); this.flushing = null; this.inFlight = null
    this.loading?.abort(); this.loading = null
    this.waiting = false
    this.schedule(0)
    void this.refresh()
  }
  schedule = (delay: number) => {
    if (!this.transport || this.stopped) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => { this.timer = null; void this.flush() }, delay)
  }
  flush = async () => {
    if (!this.transport || this.flushing || this.stopped) return
    // Senza la copia confermata le revisioni attese non sono note: si invia dopo averla letta.
    if (!this.hydrated) await this.hydration
    if (this.flushing || this.stopped || this.cleared) return
    const controller = new AbortController(); this.flushing = controller
    const active = () => this.flushing === controller && !controller.signal.aborted
    try {
      while (active()) {
        const op = this.data.queue.find(item => !this.data.blocked.includes(sessionOf(item) ?? '') && (item.type !== 'set' || this.setValuesFor(item)))
        if (!op) break
        if ((op.type === 'swap' || op.type === 'undo-swap') && this.data.conflicts.some(item => item.op.opId === op.opId)) break
        this.inFlight = op.opId
        if (!this.data.attempted.includes(op.opId)) this.data.attempted.push(op.opId)
        this.emit()
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)])
        try {
          await this.send(op, signal)
          this.drop(item => item.opId === op.opId)
          this.data.attempted = this.data.attempted.filter(id => id !== op.opId)
          this.acked++
          this.waiting = false
        } catch (error) {
          if (!active()) return
          let kind = error instanceof DiaryFailure ? error.kind : 'unavailable'
          // Con il secondo fattore mancante la RLS respinge tutto: non è un rifiuto del dato, si attende la verifica.
          // I conflitti restano tali: la revisione online è già stata letta e non va sovrascritta in silenzio.
          if (kind === 'rejected' && !await this.mfaSatisfied(signal)) kind = 'session'
          if (!active()) return
          if (kind === 'unavailable' || kind === 'session') {
            // L'operazione resta in coda sul dispositivo; nuovo tentativo più tardi.
            this.inFlight = null; this.waiting = true
            this.emit(); this.schedule(30_000)
            return
          }
          const closedCycle = error instanceof ClosedWorkoutCycle
          const remote = closedCycle ? 'Il ciclo è già concluso. La seduta e le serie restano su questo dispositivo.' : error instanceof RemoteValue ? error.remote : ''
          this.reject(op, kind === 'rejected' ? 'rejected' : 'conflict', remote, closedCycle)
        } finally { if (this.flushing === controller) this.inFlight = null }
        // Invio confermato o valore online adottato: la copia confermata va salvata.
        this.serverDirty = true
        this.emit()
      }
    } finally { if (this.flushing === controller) { this.flushing = null; this.inFlight = null; this.emit() } }
  }

  /** Nel dubbio (rete) non soddisfatto: meglio un nuovo tentativo che un rifiuto definitivo. */
  private async mfaSatisfied(signal: AbortSignal) {
    if (!this.transport?.mfaSatisfied) return true
    try { return await this.transport.mfaSatisfied(signal) } catch { return false }
  }

  private setValuesFor(op: Extract<DiaryOp, { type: 'set' }>) {
    // La rimozione successiva non deve rendere invisibili le serie ancora da inviare prima di essa.
    const index = this.data.queue.findIndex(item => item.opId === op.opId)
    const session = replay(this.data.server, index < 0 ? this.data.queue : this.data.queue.slice(0, index + 1)).sessions.find(item => item.id === op.sessionId)
    const exercise = session?.day.exercises.find(item => item.id === op.prescriptionId)
    return exercise ? setValues(op.result, exercise.mode) : null
  }

  private reject(op: DiaryOp, kind: 'conflict' | 'rejected', remote: string, closedCycle = false) {
    const described = describe(op, replay(this.data.server, this.data.queue))
    this.data.attempted = this.data.attempted.filter(id => id !== op.opId)
    if (op.type === 'swap' || op.type === 'undo-swap') {
      this.data.conflicts.push({ id: crypto.randomUUID(), op, kind: 'rejected', label: described.label, local: described.value, remote: 'Spostamento respinto: il calendario o le registrazioni sono cambiati online. Gli avvii dipendenti restano sul dispositivo. Usa quello online e rileggi il calendario.' })
      return
    }
    if (op.type === 'start' || op.type === 'change' || op.type === 'undo-change' || op.type === 'session-edit') {
      // La seduta e le sue serie restano sul dispositivo, ferme, finché l'utente sceglie:
      // nessuna registrazione viene eliminata senza uno scarto esplicito.
      const sessionId = op.type === 'start' ? op.session.id : op.sessionId
      this.removed.delete(`blocked:${sessionId}`)
      if (!this.data.blocked.includes(sessionId)) this.data.blocked.push(sessionId)
      this.data.conflicts.push({ id: crypto.randomUUID(), op, kind: kind === 'conflict' ? 'blocked' : 'rejected', sessionId, label: described.label, local: described.value,
        ...(closedCycle ? { closedCycle: true as const } : {}),
        remote: remote || (op.type === 'start' ? 'Il server ha respinto l’avvio di questa seduta.' : 'La modifica non è più applicabile online. Le registrazioni restano su questo dispositivo; risolvi il conflitto prima di inviarle.') })
      return
    }
    this.drop(item => item.opId === op.opId)
    if (op.type === 'discard' && kind === 'rejected') {
      // Seduta già completata online: le correzioni successive restano valide, solo l'annullamento cade.
      this.data.conflicts.push({ id: crypto.randomUUID(), op, kind: 'rejected', label: described.label, local: described.value, remote })
      return
    }
    this.data.conflicts.push({ id: crypto.randomUUID(), op, kind, label: described.label, local: described.value,
      remote: remote || (kind === 'rejected' ? 'Il server ha respinto questa registrazione.' : 'Valore diverso online.') })
  }

  private async send(op: DiaryOp, signal: AbortSignal) {
    const transport = this.transport!
    const key = opKey(op)
    const known = this.data.revisions[key]
    switch (op.type) {
      case 'body-profile': {
        const values = { height_cm: op.profile.heightCm, birth_date: op.profile.birthDate }
        const row = await this.write('body_profiles', {}, values, null, known, signal,
          remote => {
            const { profile } = bodyProfileFromRow(remote)
            return profile.heightCm === op.profile.heightCm && profile.birthDate === op.profile.birthDate
          }, remote => describeBodyProfile(bodyProfileFromRow(remote).profile))
        this.adoptRemote('body_profiles', row)
        return
      }
      case 'body-measurement': {
        const { id, date, weightKg, bodyFatPercent, recordedAt } = op.measurement
        const values = { measured_on: date, weight_kg: weightKg, body_fat_percent: bodyFatPercent }
        const row = await this.write('body_measurements', { id }, values, { recorded_at: recordedAt }, known, signal,
          remote => {
            const { measurement } = bodyMeasurementFromRow(remote)
            return measurement.date === date && measurement.weightKg === weightKg && measurement.bodyFatPercent === bodyFatPercent
          }, remote => describeBodyMeasurement(bodyMeasurementFromRow(remote).measurement))
        this.adoptRemote('body_measurements', row)
        return
      }
      case 'archive-cycle': {
        let row: Row | null
        if (transport.finishCycle) {
          // Operazione in coda da un bundle precedente: verifica un eventuale
          // commit, altrimenti il Wrapped va ricalcolato dalla Scheda.
          row = await transport.fetch('workout_cycle_recaps', { recap_key: op.recap.key }, signal)
          if (!row) throw new RemoteValue('rejected', 'Riapri la Scheda e termina il ciclo per ricalcolare il Wrapped.')
        } else {
          try {
            const { schema, key, title, report, unseen } = op.recap
            row = await transport.insert('workout_cycle_recaps', { recap_key: key, payload: { schema, key, title, report }, viewed: !unseen }, signal)
          } catch (error) {
            if (!(error instanceof DiaryFailure) || error.kind !== 'conflict') throw error
            row = await transport.fetch('workout_cycle_recaps', { recap_key: op.recap.key }, signal)
          }
        }
        const recap = recapFromRow(row)
        if (!recap || recap.key !== op.recap.key) throw new DiaryFailure('unavailable')
        this.data.server = applyOp(this.data.server, { ...op, recap })
        return
      }
      case 'view-cycle': {
        if (!transport.viewRecap) throw new DiaryFailure('unavailable')
        const recap = recapFromRow(await transport.viewRecap(op.recapKey, signal))
        if (!recap || recap.key !== op.recapKey || recap.unseen) throw new DiaryFailure('unavailable')
        this.data.server = { ...this.data.server, cycleRecaps: { ...this.data.server.cycleRecaps, [recap.key]: recap } }
        return
      }
      case 'swap': case 'undo-swap': {
        if (!transport.swap) throw new DiaryFailure('unavailable')
        this.data.server = applyDaySwap(this.data.server, await transport.swap(op, signal))
        return
      }
      case 'session-edit': {
        if (!transport.editSession) throw new DiaryFailure('unavailable')
        const prefix = op.edit.action === 'remove' ? `set:${op.sessionId}:${op.edit.id}:` : ''
        const setRevisions = Object.fromEntries(Object.entries(this.data.revisions).filter(([key]) => prefix && key.startsWith(prefix)).map(([key, value]) => [key.slice(prefix.length), value]))
        const row = await transport.editSession(op, setRevisions, signal)
        const parsed = sessionFromRow(row)
        const existing = this.data.server.sessions.find(item => item.id === op.sessionId)
        const results = Object.fromEntries(parsed.session.day.exercises.map(item => [item.id, existing?.results[item.id] ?? parsed.session.results[item.id]!]))
        this.data.server.sessions = this.data.server.sessions.map(item => item.id === op.sessionId ? { ...parsed.session, results } : item)
        this.data.revisions[`session:${op.sessionId}`] = parsed.revision
        if (prefix) for (const key of Object.keys(this.data.revisions)) if (key.startsWith(prefix)) delete this.data.revisions[key]
        return
      }
      case 'change': case 'undo-change': {
        if (!transport.change) throw new DiaryFailure('unavailable')
        const change = await transport.change(op, signal)
        const row = await transport.fetch('workout_sessions', { id: op.sessionId }, signal)
        if (!row) throw new DiaryFailure('unavailable')
        const parsed = sessionFromRow(row)
        this.data.server = applyExerciseChange(this.data.server, change)
        const existing = this.data.server.sessions.find(item => item.id === parsed.session.id)
        this.data.server.sessions = this.data.server.sessions.map(item => item.id === parsed.session.id ? { ...parsed.session, results: existing?.results ?? parsed.session.results } : item)
        this.data.revisions[`session:${op.sessionId}`] = parsed.revision
        for (const key of Object.keys(this.data.revisions)) if (key.startsWith(`set:${op.sessionId}:${change.sourceId}:`)) delete this.data.revisions[key]
        return
      }
      case 'start': {
        let row: Row
        try {
          if (op.session.kind === 'free') {
            if (!transport.startFree) throw new DiaryFailure('unavailable')
            row = await transport.startFree({ sessionId: op.session.id, date: op.session.date, timeZone: op.timeZone, startedAt: op.session.timingStartedAt }, signal)
          } else {
            if (!op.versionId) throw new DiaryFailure('rejected')
            row = await transport.start({ sessionId: op.session.id, versionId: op.versionId, dayId: op.session.day.id, date: op.session.date, timeZone: op.timeZone, startedAt: op.session.timingStartedAt, expectedSchedule: op.expectedSchedule }, signal)
          }
        }
        catch (error) {
          if (error instanceof DiaryFailure && error.kind === 'conflict') throw new RemoteValue('conflict', op.session.kind === 'free' ? 'L’avvio libero è in conflitto con lo stato online. Le registrazioni restano sul dispositivo: risolvi il conflitto prima di riprovare.' : 'Il calendario è cambiato oppure un’altra seduta è già in corso online. Rileggi la Scheda e risolvi il conflitto prima di riprovare. Le serie di questa seduta restano sul dispositivo.')
          throw error
        }
        const { session, revision } = sessionFromRow(row)
        this.data.revisions[key] = revision
        this.data.server = applyOp(this.data.server, { ...op, session: { ...session, results: op.session.results } })
        return
      }
      case 'discard': {
        const removed = await transport.discard(op.sessionId, signal)
        const remote = removed ? null : await transport.fetch('workout_sessions', { id: op.sessionId }, signal)
        if (remote && remote.status === 'completed') throw new RemoteValue('rejected', 'La seduta risulta già completata online.')
        // Senza secondo fattore la RLS nasconde la seduta: nulla è stato eliminato, si riprova dopo la verifica.
        if (!removed && !remote && !await this.mfaSatisfied(signal)) throw new DiaryFailure('session')
        this.data.server = { ...this.data.server, sessions: this.data.server.sessions.filter(item => item.id !== op.sessionId) }
        delete this.data.revisions[key]
        return
      }
      case 'complete': {
        if (this.data.server.sessions.some(session => session.id === op.sessionId && session.completedAt)) return
        const remote = await this.write('workout_sessions', { id: op.sessionId }, { status: 'completed', ...(op.elapsedSeconds === undefined ? {} : { elapsed_seconds: op.elapsedSeconds }) }, null, known, signal,
          row => row.status === 'completed', row => row.status === 'completed' ? 'Completata' : 'In corso')
        this.adoptRemote('workout_sessions', remote)
        return
      }
      case 'timing': {
        if (known === undefined) throw new DiaryFailure('unavailable')
        const values = { weights_seconds_override: op.correction?.weightsSeconds ?? null,
          cardio_seconds_override: op.correction?.cardioSeconds ?? null, cardio_overlap: op.correction?.cardioOverlap ?? null }
        const remote = await this.write('workout_sessions', { id: op.sessionId }, values, null, known, signal,
          row => sameTimingCorrection(timingCorrectionFromRow(row), op.correction), row => describeTiming(timingCorrectionFromRow(row)))
        this.adoptRemote('workout_sessions', remote)
        return
      }
      case 'note': {
        // Seduta mai letta né avviata da qui: nessuna revisione attesa, si riprova dopo la prossima lettura.
        if (known === undefined) throw new DiaryFailure('unavailable')
        const remote = await this.write('workout_sessions', { id: op.sessionId }, { note: op.note }, null, known, signal,
          row => row.note === op.note, row => typeof row.note === 'string' && row.note ? row.note : '(vuota)')
        this.adoptRemote('workout_sessions', remote)
        return
      }
      case 'different-machine': case 'trial': {
        if (known === undefined) throw new DiaryFailure('unavailable')
        const confirmed = this.data.server.sessions.find(item => item.id === op.sessionId)
        if (!confirmed) throw new DiaryFailure('unavailable')
        const assertExercise = (session: WorkoutSession) => {
          if (op.type === 'different-machine' && !session.day.exercises.some(item => item.id === op.prescriptionId && item.exerciseId === op.exerciseId))
            throw new RemoteValue('rejected', 'L’esercizio è cambiato o è stato rimosso.')
        }
        const checked = (session: WorkoutSession) => {
          assertExercise(session)
          return op.type === 'trial' ? Boolean(session.trial) : session.differentMachines?.[op.prescriptionId] === op.exerciseId
        }
        assertExercise(confirmed)
        const updated = applyOp({ ...emptyDiary(), sessions: [confirmed] }, op).sessions[0]!
        const values = op.type === 'trial' ? { is_trial: op.checked } : { different_machines: updated.differentMachines }
        const remote = await this.write('workout_sessions', { id: op.sessionId }, values, null, known, signal,
          row => checked(sessionFromRow(row).session) === op.checked, row => checked(sessionFromRow(row).session) ? 'Sì' : 'No')
        this.adoptRemote('workout_sessions', remote)
        return
      }
      case 'set': {
        const values = this.setValuesFor(op)!
        const remote = await this.write('workout_set_logs', { session_id: op.sessionId, prescription_id: op.prescriptionId, set_index: op.index }, { ...values, ...(op.exerciseId ? { exercise_id: op.exerciseId, change_id: op.changeId ?? null } : {}) }, null, known, signal,
          row => (!op.exerciseId || row.exercise_id === op.exerciseId && (row.change_id ?? null) === (op.changeId ?? null)) && sameLoggedSet(row, values),
          row => { const set = setFromRow(row).result; return `${set.load || '—'} × ${set.amount || '—'}${set.completed ? ' · completata' : ''}` })
        this.data.revisions[key] = Number(remote.revision)
        this.data.server = applyOp(this.data.server, op)
        return
      }
      case 'meal': {
        const values = { status: op.status, note: op.note }
        const remote = await this.write('meal_logs', { diary_date: op.date, meal_id: op.meal.id }, values,
          { meal_plan_id: op.planId, day_type: op.dayType, meal_snapshot: op.meal }, known, signal,
          row => row.status === op.status && row.note === op.note, row => `${typeof row.status === 'string' ? row.status : ''}${typeof row.note === 'string' && row.note ? ` · ${row.note}` : ''}`)
        this.data.revisions[key] = Number(remote.revision)
        const parsed = mealLogFromRow(remote)
        this.data.server = { ...this.data.server, mealLogs: { ...this.data.server.mealLogs, [mealLogKey(op.date, op.meal.id)]: parsed.log } }
        return
      }
      case 'day': {
        const remote = await this.write('diary_days', { diary_date: op.date }, { day_type: op.dayType }, null, known, signal,
          row => row.day_type === op.dayType, row => row.day_type === 'rest' ? 'Riposo' : 'Palestra')
        this.data.revisions[key] = Number(remote.revision)
        this.data.server = applyOp(this.data.server, op)
        return
      }
    }
  }

  /**
   * Insert se la riga non è mai stata letta, altrimenti update con revisione letta + 1.
   * Conflitto o risposta persa: rilettura; se i valori coincidono l'operazione è confermata,
   * altrimenti la vista confermata assume il valore online e il conflitto va risolto.
   */
  private async write(table: 'body_profiles' | 'body_measurements' | 'workout_sessions' | 'workout_set_logs' | 'meal_logs' | 'diary_days', key: Record<string, string | number>, values: Row, insertOnly: Row | null,
    known: number | undefined, signal: AbortSignal, same: (row: Row) => boolean, show: (row: Row) => string): Promise<Row> {
    const transport = this.transport!
    try {
      const row = known === undefined ? await transport.insert(table, { ...key, ...values, ...insertOnly }, signal) : await transport.update(table, key, values, known + 1, signal)
      if (row) return row
    } catch (error) {
      if (!(error instanceof DiaryFailure) || error.kind !== 'conflict') throw error
    }
    const remote = await transport.fetch(table, key, signal)
    if (remote && same(remote)) return remote
    if (!remote) throw new RemoteValue(known === undefined ? 'conflict' : 'rejected', 'Non più presente online.')
    this.adoptRemote(table, remote)
    throw new RemoteValue('conflict', show(remote))
  }

  private adoptRemote(table: string, row: Row) {
    try {
      if (table === 'body_profiles') {
        const { profile, revision } = bodyProfileFromRow(row)
        this.data.revisions['body-profile'] = revision
        this.data.server = applyOp(this.data.server, { type: 'body-profile', opId: '', profile })
      } else if (table === 'body_measurements') {
        const { measurement, revision } = bodyMeasurementFromRow(row)
        this.data.revisions[`body-measurement:${measurement.id}`] = revision
        this.data.server = applyOp(this.data.server, { type: 'body-measurement', opId: '', measurement })
      } else if (table === 'workout_set_logs') {
        const set = setFromRow(row)
        this.data.revisions[`set:${set.sessionId}:${set.prescriptionId}:${set.index}`] = set.revision
        this.data.server = applyOp(this.data.server, { type: 'set', opId: '', sessionId: set.sessionId, prescriptionId: set.prescriptionId, index: set.index, result: set.result })
      } else if (table === 'meal_logs') {
        const meal = mealLogFromRow(row)
        this.data.revisions[`meal:${meal.date}:${meal.log.mealId}`] = meal.revision
        this.data.server = { ...this.data.server, mealLogs: { ...this.data.server.mealLogs, [mealLogKey(meal.date, meal.log.mealId)]: meal.log } }
      } else if (table === 'diary_days') {
        const day = dayFromRow(row)
        this.data.revisions[`day:${day.date}`] = day.revision
        this.data.server = applyOp(this.data.server, { type: 'day', opId: '', date: day.date, dayType: day.dayType })
      } else if (table === 'workout_sessions') {
        const { session, revision } = sessionFromRow(row)
        this.data.revisions[`session:${session.id}`] = revision
        if (session.completedAt) this.data.server = applyOp(this.data.server, { type: 'complete', opId: '', sessionId: session.id, at: session.completedAt })
        this.data.server = { ...this.data.server, sessions: this.data.server.sessions.map(existing => {
          if (existing.id !== session.id) return existing
          const results = Object.fromEntries(session.day.exercises.map(exercise => [exercise.id,
            existing.day.exercises.some(item => item.id === exercise.id && item.exerciseId === exercise.exerciseId)
              ? session.results[exercise.id]!.map((empty, index) => existing.results[exercise.id]?.[index] ?? empty)
              : session.results[exercise.id]!]))
          return { ...session, note: session.note ?? '', results }
        }) }
      }
    } catch { /* riga non interpretabile: resta il conflitto, la prossima lettura completa riallinea */ }
  }

  /** Logout esplicito con scarto: rimuove archivio e coda di questo account dal dispositivo. */
  clearDevice = () => {
    this.cleared = true; this.stop()
    this.storage.remove(this.storageKey); this.storage.remove(this.legacyKey)
    // Dopo un eventuale salvataggio in corso: la rimozione arriva sempre per ultima.
    void (this.saving ?? Promise.resolve()).then(() => this.archive.remove()).catch(() => undefined)
  }
}

class RemoteValue extends DiaryFailure {
  readonly remote: string
  constructor(kind: 'conflict' | 'rejected', remote: string) { super(kind); this.remote = remote }
}
