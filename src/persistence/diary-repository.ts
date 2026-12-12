import { cycleRecapKey, readCycleRecap } from '../domain/cycle-recap.ts'
import type { CycleRecap } from '../domain/cycle-recap.ts'
import type { DaySwap, ScheduleExpectation } from '../domain/day-swaps.ts'
import type { SupabaseClient } from '@supabase/supabase-js'
import { isMealEnergy } from '../domain/food-energy.ts'
import { dayFromSnapshot, emptyDiary, formatDecimal, mealLogKey, totalSets } from '../domain/diary.ts'
import type { DiaryData, SessionSnapshot, SnapshotExercise } from '../domain/diary.ts'
import { isExerciseId } from '../domain/exercises.ts'
import { isMuscleGroup } from '../domain/muscle-groups.ts'
import { isLocalDate } from '../domain/dates.ts'
import type { DayType, Meal, MealStatus, SetResult, WorkoutSession } from '../domain/types.ts'
import type { ExerciseChange } from '../domain/exercise-changes.ts'
import type { DiaryOp } from '../domain/diary.ts'
import { validBodyMeasurement, validBodyProfile } from '../domain/body-data.ts'
import { validDurationSeconds } from '../domain/session-timing.ts'
import type { TimingCorrection } from '../domain/session-timing.ts'

export type DiaryTable = 'body_profiles' | 'body_measurements' | 'workout_set_logs' | 'meal_logs' | 'diary_days' | 'workout_sessions' | 'workout_changes' | 'workout_day_swaps' | 'workout_cycle_recaps' | 'workout_cycle_interruptions'
export type RowKey = Record<string, string | number>
export type Row = Record<string, unknown>

/** Contratto minimo verso Supabase; sostituibile nei test. Nessun retry automatico. */
/** Righe cambiate dopo un istante, più gli ID delle sedute ancora attive (per riconoscere quelle annullate altrove). */
/** Numero di righe per tabella sul server: rivela le cancellazioni, che le righe cambiate non mostrano. */
export interface DiaryCounts { sessions: number; sets: number; meals: number; days: number }
interface BodyRows { profiles: unknown[]; measurements: unknown[] }
export interface DiaryChanges { sessions: unknown[]; sets: unknown[]; meals: unknown[]; days: unknown[]; bodyRows?: BodyRows; cycleRecaps?: DiaryData['cycleRecaps']; interruptedCycles?: string[]; swaps?: DaySwap[]; changes?: ExerciseChange[]; activeSessionIds: string[]; cursor: string | null; counts?: DiaryCounts }

/** Righe conosciute dalla copia confermata: una revisione per riga del server. */
export function countsOf(revisions: Record<string, number>): DiaryCounts {
  const counts: DiaryCounts = { sessions: 0, sets: 0, meals: 0, days: 0 }
  for (const key of Object.keys(revisions)) {
    if (key.startsWith('session:')) counts.sessions++
    else if (key.startsWith('set:')) counts.sets++
    else if (key.startsWith('meal:')) counts.meals++
    else if (key.startsWith('day:')) counts.days++
  }
  return counts
}

export interface DiaryTransport {
  finishCycle?(recap: CycleRecap, planRevision: number, revisions: Record<string, number>, signal: AbortSignal): Promise<Row>
  viewRecap?(key: string, signal: AbortSignal): Promise<Row | null>
  startFree?(args: { sessionId: string; date: string; timeZone: string; startedAt?: string }, signal: AbortSignal): Promise<Row>
  swap?(op: Extract<DiaryOp, { type: 'swap' | 'undo-swap' }>, signal: AbortSignal): Promise<DaySwap>
  editSession?(op: Extract<DiaryOp, { type: 'session-edit' }>, setRevisions: Record<string, number>, signal: AbortSignal): Promise<Row>
  change?(op: Extract<DiaryOp, { type: 'change' | 'undo-change' }>, signal: AbortSignal): Promise<ExerciseChange>
  /** Lettura completa; `cursor` è l'`updated_at` più recente letto (assente nei trasporti di prova). */
  loadAll(signal: AbortSignal): Promise<{ data: DiaryData; revisions: Record<string, number>; cursor?: string | null }>
  /** Lettura incrementale: righe con `updated_at` successivo a `since`. Facoltativa: senza, sempre lettura completa. */
  loadChanges?(since: string, signal: AbortSignal): Promise<DiaryChanges>
  start(args: { sessionId: string; versionId: string; dayId: string; date: string; timeZone: string; startedAt?: string; expectedSchedule?: ScheduleExpectation }, signal: AbortSignal): Promise<Row>
  insert(table: DiaryTable, values: Row, signal: AbortSignal): Promise<Row>
  update(table: DiaryTable, key: RowKey, values: Row, revision: number, signal: AbortSignal): Promise<Row | null>
  fetch(table: DiaryTable, key: RowKey, signal: AbortSignal): Promise<Row | null>
  discard(sessionId: string, signal: AbortSignal): Promise<boolean>
  /**
   * false se la sessione non ha il secondo fattore richiesto: la RLS restituisce zero righe e respinge le
   * scritture, quindi un rifiuto non è definitivo. Facoltativo per i trasporti di prova.
   */
  mfaSatisfied?(signal: AbortSignal): Promise<boolean>
}

export class DiaryFailure extends Error {
  /** conflict: revisione/unicità; rejected: dato respinto in modo definitivo; unavailable: rete o servizio. */
  readonly kind: 'conflict' | 'rejected' | 'unavailable' | 'session'
  constructor(kind: DiaryFailure['kind']) { super(kind); this.kind = kind }
}
export class ClosedWorkoutCycle extends DiaryFailure {
  constructor() { super('rejected') }
}

export async function workoutDiaryHash(revisions: Record<string, number>) {
  const keys = Object.keys(revisions).filter(key => key.startsWith('session:') || key.startsWith('set:')).sort()
  const text = keys.map(key => `${key}=${revisions[key]}`).join('\n')
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
}

const bad = (): never => { throw new DiaryFailure('unavailable') }
function record(value: unknown): Row { return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : bad() }
export function recapFromRow(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const row = value as Row
  const payload = readCycleRecap(row.payload)
  if (!payload || payload.key !== row.recap_key) return null
  const { schema, key, title, report } = payload
  return { schema, key, title, report, ...(row.viewed === false ? { unseen: true as const } : {}) }
}
function string(value: unknown): string { return typeof value === 'string' ? value : bad() }
function id(value: unknown): string { const key = string(value); return isExerciseId(key) ? key : bad() }
function revision(value: unknown): number { return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : bad() }
function date(value: unknown): string { const key = string(value); return isLocalDate(key) ? key : bad() }
function nullableNumber(value: unknown): number | null {
  if (value === null) return null
  const number = typeof value === 'string' ? Number(value) : value
  return typeof number === 'number' && Number.isFinite(number) && number >= 0 ? number : bad()
}

/** PostgREST può restituire un numero come stringa. Il campo vuoto resta distinto da zero. */
export function sameLoggedSet(row: Row, values: { load: number | null; amount: number | null; completed: boolean }) {
  return nullableNumber(row.load) === values.load && nullableNumber(row.amount) === values.amount && row.completed === values.completed
}
function timestamp(value: unknown): string { const key = string(value); return Number.isFinite(Date.parse(key)) ? key : bad() }
function durationSeconds(value: unknown) {
  const seconds = nullableNumber(value ?? null)
  return seconds === null || validDurationSeconds(seconds) ? seconds : bad()
}
export function timingCorrectionFromRow(row: Row): TimingCorrection | null {
  const cardioOverlap = row.cardio_overlap ?? null
  if (cardioOverlap !== null && cardioOverlap !== 'included' && cardioOverlap !== 'excluded') return bad()
  const weightsSeconds = durationSeconds(row.weights_seconds_override), cardioSeconds = durationSeconds(row.cardio_seconds_override)
  return cardioOverlap === null && weightsSeconds === null && cardioSeconds === null ? null : { weightsSeconds, cardioSeconds, cardioOverlap }
}

export function bodyProfileFromRow(value: unknown) {
  const row = record(value)
  const profile = { heightCm: nullableNumber(row.height_cm), birthDate: row.birth_date === null ? null : date(row.birth_date) }
  if (!validBodyProfile(profile)) return bad()
  return { profile, revision: revision(row.revision) }
}

export function bodyMeasurementFromRow(value: unknown) {
  const row = record(value)
  const measurement = { id: id(row.id), date: date(row.measured_on), recordedAt: timestamp(row.recorded_at),
    weightKg: nullableNumber(row.weight_kg) ?? bad(), bodyFatPercent: nullableNumber(row.body_fat_percent) }
  if (!validBodyMeasurement(measurement)) return bad()
  return { measurement, revision: revision(row.revision) }
}

function replaceBodyRows(data: DiaryData, revisions: Record<string, number>, rows: BodyRows) {
  for (const key of Object.keys(revisions)) if (key === 'body-profile' || key.startsWith('body-measurement:')) delete revisions[key]
  const body = rows.profiles.length ? bodyProfileFromRow(rows.profiles[0]) : null
  data.bodyProfile = body?.profile
  if (body) revisions['body-profile'] = body.revision
  data.bodyMeasurements = rows.measurements.map(row => {
    const body = bodyMeasurementFromRow(row)
    revisions[`body-measurement:${body.measurement.id}`] = body.revision
    return body.measurement
  })
}
const dayTypes = ['training', 'rest'], statuses = ['unrecorded', 'followed', 'modified', 'skipped']

function snapshotExercise(value: unknown): SnapshotExercise {
  const row = record(value)
  if (row.muscle_group !== undefined && row.muscle_group !== null && !isMuscleGroup(row.muscle_group)) bad()
  const result = {
    ...(row.session_added === true ? { session_added: true } : {}),
    ...(row.muscle_group === undefined ? {} : { muscle_group: row.muscle_group }),
    id: id(row.id), exercise_id: id(row.exercise_id), name: string(row.name), variant: string(row.variant), equipment: string(row.equipment),
    load_convention: string(row.load_convention), load_unit: string(row.load_unit), per_side: row.per_side, exercise_note: string(row.exercise_note ?? ''),
    mode: string(row.mode), sets: nullableNumber(row.sets), optional_sets: nullableNumber(row.optional_sets), reps_min: nullableNumber(row.reps_min),
    reps_max: nullableNumber(row.reps_max), duration_seconds: nullableNumber(row.duration_seconds), rest_seconds: nullableNumber(row.rest_seconds),
    rir: nullableNumber(row.rir), rpe: nullableNumber(row.rpe), note: string(row.note),
  }
  if (!['total', 'single-dumbbell', 'bodyweight'].includes(result.load_convention) || !['kg', 'lb'].includes(result.load_unit)
    || typeof result.per_side !== 'boolean' || !['reps', 'seconds'].includes(result.mode) || !result.sets || result.optional_sets === null || result.rest_seconds === null
    || (result.mode === 'reps' ? result.reps_min === null || result.reps_max === null : result.duration_seconds === null)) bad()
  return result as SnapshotExercise
}

export function sessionFromRow(value: unknown): { session: WorkoutSession; revision: number } {
  const row = record(value), snapshot = record(row.day_snapshot)
  if (!['active', 'completed'].includes(string(row.status))) bad()
  const parsed: SessionSnapshot = { label: string(snapshot.label), title: string(snapshot.title), note: string(snapshot.note), plan_title: string(snapshot.plan_title),
    version_number: nullableNumber(snapshot.version_number) ?? 0, exercises: Array.isArray(snapshot.exercises) ? snapshot.exercises.map(snapshotExercise) : bad() }
  if (row.session_kind !== undefined && !['program', 'free'].includes(string(row.session_kind))) bad()
  const free = row.session_kind === 'free'
  if (free && (row.plan_id !== null || row.version_id !== null || row.day_id !== null)) bad()
  const day = dayFromSnapshot(free ? id(row.id) : id(row.day_id), parsed)
  const results = Object.fromEntries(day.exercises.map(exercise => [exercise.id, Array.from({ length: totalSets(exercise) }, (): SetResult => ({ load: '', amount: '', completed: false }))]))
  const note = string(row.note ?? '')
  const machines = record(row.different_machines ?? {})
  const differentMachines = Object.fromEntries(day.exercises.filter(exercise => machines[exercise.id] === exercise.exerciseId)
    .map(exercise => [exercise.id, exercise.exerciseId]))
  const cycle = row.cycle_start && typeof row.cycle_weeks === 'number' ? { start: date(row.cycle_start), weeks: row.cycle_weeks } : undefined
  const elapsedSeconds = durationSeconds(row.elapsed_seconds), timingCorrection = timingCorrectionFromRow(row)
  const session: WorkoutSession = { id: id(row.id), ...(cycle ? { cycle } : {}), ...(row.cycle_recorded === true ? { cycleRecorded: true } : {}), ...(free ? { kind: 'free' as const } : { planId: id(row.plan_id) }), ...(row.version_id ? { versionId: id(row.version_id) } : {}), ...(row.time_zone ? { timeZone: string(row.time_zone) } : {}), date: date(row.diary_date), day, startedAt: timestamp(row.started_at), results,
    ...(row.timing_started_at == null ? {} : { timingStartedAt: timestamp(row.timing_started_at) }),
    ...(elapsedSeconds === null ? {} : { elapsedSeconds }), ...(timingCorrection ? { timingCorrection } : {}),
    ...(row.status === 'completed' ? { completedAt: timestamp(row.completed_at) } : {}), ...(note ? { note } : {}),
    ...(Object.keys(differentMachines).length ? { differentMachines } : {}), ...(row.is_trial === true ? { trial: true } : {}) }
  return { session, revision: revision(row.revision) }
}

export function swapFromRow(value: unknown): DaySwap {
  const row = record(value)
  if (typeof row.cancelled !== 'boolean') bad()
  return { id: id(row.id), planId: id(row.plan_id), versionId: id(row.version_id), sourceDate: date(row.source_date), targetDate: date(row.target_date),
    sourceDayId: row.source_day_id === null ? null : id(row.source_day_id), targetDayId: row.target_day_id === null ? null : id(row.target_day_id), timeZone: string(row.time_zone), cancelled: row.cancelled as boolean }
}

export function changeFromRow(value: unknown): ExerciseChange {
  const row = record(value), change = record(row.change_doc)
  const partner = change.partner === null ? null : record(change.partner)
  if (typeof change.cancelled !== 'boolean') bad()
  const result: ExerciseChange = {
    id: id(change.id), sessionId: id(change.sessionId), planId: id(change.planId), versionId: id(change.versionId), sourceDate: date(change.sourceDate),
    sourceDayId: id(change.sourceDayId), sourceId: id(change.sourceId), timeZone: string(change.timeZone), createdAt: timestamp(change.createdAt),
    before: snapshotExercise(change.before), after: snapshotExercise(change.after), cancelled: change.cancelled as boolean,
    partner: partner ? { date: date(partner.date), dayId: id(partner.dayId), prescriptionId: id(partner.prescriptionId), before: snapshotExercise(partner.before), after: snapshotExercise(partner.after) } : null,
  }
  if (result.id !== row.id || result.before.id !== result.sourceId || result.after.id !== result.sourceId
    || (result.partner && (result.partner.before.id !== result.partner.prescriptionId || result.partner.after.id !== result.partner.prescriptionId))) bad()
  return result
}

export function setFromRow(value: unknown) {
  const row = record(value)
  const index = row.set_index
  if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || typeof row.completed !== 'boolean') bad()
  return { sessionId: id(row.session_id), prescriptionId: id(row.prescription_id), index: index as number, revision: revision(row.revision),
    result: { load: formatDecimal(nullableNumber(row.load)), amount: formatDecimal(nullableNumber(row.amount)), completed: row.completed as boolean } satisfies SetResult }
}

export function mealLogFromRow(value: unknown) {
  const row = record(value), snapshot = record(row.meal_snapshot)
  if (!statuses.includes(string(row.status)) || !dayTypes.includes(string(row.day_type))) bad()
  const texts = (items: unknown) => Array.isArray(items) && items.every(item => typeof item === 'string') ? items : bad()
  const meal: Meal = { id: id(snapshot.id), name: string(snapshot.name), timeLabel: string(snapshot.timeLabel ?? ''), description: string(snapshot.description ?? ''),
    items: texts(snapshot.items ?? []), alternative: string(snapshot.alternative ?? ''), alternatives: texts(snapshot.alternatives ?? []), additions: texts(snapshot.additions ?? []), note: string(snapshot.note ?? '') }
  if (meal.id !== row.meal_id) bad()
  if (snapshot.energy !== undefined) {
    if (!isMealEnergy(snapshot.energy)) bad()
    meal.energy = snapshot.energy as NonNullable<Meal['energy']>
  }
  if (snapshot.energyOverrides !== undefined) {
    const overrides = snapshot.energyOverrides
    if (!Array.isArray(overrides) || overrides.length !== meal.items.length || overrides.some(v => v !== null && (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1000))) bad()
    meal.energyOverrides = overrides as (number | null)[]
  }
  return { date: date(row.diary_date), revision: revision(row.revision), planId: id(row.meal_plan_id),
    log: { date: date(row.diary_date), mealId: meal.id, status: row.status as MealStatus, note: string(row.note), dayType: row.day_type as DayType, snapshot: meal } }
}

export function dayFromRow(value: unknown) {
  const row = record(value)
  if (!dayTypes.includes(string(row.day_type))) bad()
  return { date: date(row.diary_date), dayType: row.day_type as DayType, revision: revision(row.revision) }
}

/** Millisecondi di un `updated_at` di Postgres (microsecondi troncati: alcuni motori JS non li accettano). */
export function serverTime(value: string): number { return Date.parse(value.replace(/(\.\d{3})\d+/, '$1')) }
/** `updated_at` più recente fra il cursore precedente e le righe lette. */
export function latestCursor(previous: string | null, rows: readonly unknown[]): string | null {
  let latest = previous, latestTime = previous ? serverTime(previous) : -Infinity
  for (const row of rows) {
    const value = (row as { updated_at?: unknown }).updated_at
    if (typeof value !== 'string') continue
    const time = serverTime(value)
    if (Number.isFinite(time) && time > latestTime) { latest = value; latestTime = time }
  }
  return latest
}

/**
 * Applica le righe cambiate alla copia confermata, senza perdere le serie già lette. Una seduta non
 * completata che non è più attiva sul server e non compare fra le modifiche è stata annullata altrove:
 * esce dalla copia con le sue serie (sul server le serie seguono la seduta). Le altre righe del diario
 * non si cancellano mai dal client.
 */
export function mergeDiary(base: DiaryData, baseRevisions: Record<string, number>, changes: DiaryChanges) {
  const revisions = { ...baseRevisions }
  const sessions = new Map(base.sessions.map(session => [session.id, session]))
  const changed = new Set<string>()
  for (const raw of changes.sessions) {
    const { session, revision } = sessionFromRow(raw)
    const existing = sessions.get(session.id)
    sessions.set(session.id, existing ? { ...session, results: Object.fromEntries(session.day.exercises.map(exercise => [exercise.id,
      session.results[exercise.id]!.map((empty, index) => existing.results[exercise.id]?.[index] ?? empty)])) } : session)
    revisions[`session:${session.id}`] = revision
    changed.add(session.id)
  }
  const active = new Set(changes.activeSessionIds)
  for (const [id, session] of sessions) {
    if (session.completedAt || active.has(id) || changed.has(id)) continue
    sessions.delete(id)
    delete revisions[`session:${id}`]
    for (const key of Object.keys(revisions)) if (key.startsWith(`set:${id}:`)) delete revisions[key]
  }
  for (const raw of changes.sets) {
    const set = setFromRow(raw), session = sessions.get(set.sessionId)
    const results = session?.results[set.prescriptionId]
    // Serie di una seduta non ancora letta: chi chiama ripiega su una lettura completa.
    if (!session || !results || set.index >= results.length) return bad()
    sessions.set(session.id, { ...session, results: { ...session.results, [set.prescriptionId]: results.map((value, index) => index === set.index ? set.result : value) } })
    revisions[`set:${set.sessionId}:${set.prescriptionId}:${set.index}`] = set.revision
  }
  const data: DiaryData = { ...base, sessions: [...sessions.values()], mealLogs: { ...base.mealLogs }, dayTypes: { ...base.dayTypes }, swaps: changes.swaps ?? base.swaps ?? [], changes: changes.changes ?? base.changes ?? [] }
  if (changes.bodyRows) replaceBodyRows(data, revisions, changes.bodyRows)
  if (changes.interruptedCycles || base.interruptedCycles) data.interruptedCycles = changes.interruptedCycles ?? base.interruptedCycles
  if (changes.cycleRecaps || base.cycleRecaps) data.cycleRecaps = changes.cycleRecaps ?? base.cycleRecaps
  for (const raw of changes.meals) { const meal = mealLogFromRow(raw); data.mealLogs[mealLogKey(meal.date, meal.log.mealId)] = meal.log; revisions[`meal:${meal.date}:${meal.log.mealId}`] = meal.revision }
  for (const raw of changes.days) { const day = dayFromRow(raw); data.dayTypes[day.date] = day.dayType; revisions[`day:${day.date}`] = day.revision }
  data.sessions.sort((a, b) => a.date.localeCompare(b.date) || a.startedAt.localeCompare(b.startedAt))
  return { data, revisions }
}

/** Ricostruisce la vista confermata dal server e le revisioni lette per ogni riga. */
export function buildDiary(sessions: unknown[], sets: unknown[], meals: unknown[], days: unknown[]) {
  const data = emptyDiary(), revisions: Record<string, number> = {}
  const sessionsById = new Map<string, WorkoutSession>()
  for (const raw of sessions) {
    const { session, revision } = sessionFromRow(raw)
    sessionsById.set(session.id, session)
    data.sessions.push(session)
    revisions[`session:${session.id}`] = revision
  }
  for (const raw of sets) {
    const set = setFromRow(raw), session = sessionsById.get(set.sessionId)
    const results = session?.results[set.prescriptionId]
    if (!results || set.index >= results.length) bad()
    results![set.index] = set.result
    revisions[`set:${set.sessionId}:${set.prescriptionId}:${set.index}`] = set.revision
  }
  for (const raw of meals) { const meal = mealLogFromRow(raw); data.mealLogs[mealLogKey(meal.date, meal.log.mealId)] = meal.log; revisions[`meal:${meal.date}:${meal.log.mealId}`] = meal.revision }
  for (const raw of days) { const day = dayFromRow(raw); data.dayTypes[day.date] = day.dayType; revisions[`day:${day.date}`] = day.revision }
  data.sessions.sort((a, b) => a.date.localeCompare(b.date) || a.startedAt.localeCompare(b.startedAt))
  return { data, revisions }
}

const columns: Record<DiaryTable, string> = {
  body_profiles: 'owner_id,height_cm,birth_date,revision',
  body_measurements: 'owner_id,id,measured_on,recorded_at,weight_kg,body_fat_percent,revision',
  workout_cycle_recaps: 'owner_id,recap_key,payload,viewed',
  workout_cycle_interruptions: 'owner_id,plan_id,cycle_start,cycle_weeks',
  workout_day_swaps: 'id,owner_id,plan_id,version_id,source_date,target_date,source_day_id,target_day_id,time_zone,cancelled,updated_at',
  workout_changes: 'id,owner_id,change_doc,updated_at',
  workout_sessions: 'id,owner_id,session_kind,plan_id,version_id,day_id,diary_date,time_zone,cycle_recorded,cycle_start,cycle_weeks,day_snapshot,status,started_at,completed_at,note,different_machines,is_trial,timing_started_at,elapsed_seconds,weights_seconds_override,cardio_seconds_override,cardio_overlap,revision,updated_at',
  workout_set_logs: 'id,owner_id,session_id,prescription_id,exercise_id,change_id,set_index,load,amount,completed,revision,updated_at',
  meal_logs: 'id,owner_id,diary_date,meal_id,meal_plan_id,status,note,day_type,meal_snapshot,revision,updated_at',
  diary_days: 'owner_id,diary_date,day_type,revision,updated_at',
}

export function createDiaryTransport(client: SupabaseClient, owner: string): DiaryTransport {
  async function token(signal: AbortSignal) {
    const { data, error } = await client.auth.getSession()
    signal.throwIfAborted()
    // Token catturato per operazione: un cambio account non invia dati A con la sessione B.
    if (error || data.session?.user.id !== owner) throw new DiaryFailure('session')
    return data.session.access_token
  }
  function failure(error: { code?: string; message?: string }) {
    const code = error.code ?? ''
    // Secondo fattore mancante (RPC definer): l'operazione resta in coda fino alla verifica.
    if (code === '42501' && error.message === 'MFA required') return new DiaryFailure('session')
    if (code === '22023' && error.message === 'Workout cycle already closed') return new ClosedWorkoutCycle()
    return new DiaryFailure(['PT409', '23505'].includes(code) ? 'conflict'
      : ['23514', '22023', '22P02', '23503', '42501', '55000', '22003'].includes(code) ? 'rejected' : 'unavailable')
  }
  /** aal2 nel token: soddisfatto senza chiedere al server; altrimenti decide il database. */
  async function mfaSatisfied(signal: AbortSignal) {
    const auth = await token(signal)
    try { if ((JSON.parse(atob(auth.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/'))) as { aal?: unknown }).aal === 'aal2') return true } catch { /* token non leggibile: chiede al server */ }
    const { data, error } = await client.rpc('is_mfa_satisfied').setHeader('Authorization', `Bearer ${auth}`).setHeader('X-Peppitness-Diary', 'free-v1').abortSignal(signal).retry(false)
    signal.throwIfAborted()
    if (error || typeof data !== 'boolean') throw new DiaryFailure('unavailable')
    return data
  }
  function owned(value: unknown): Row { const row = record(value); if (row.owner_id !== owner) bad(); return row }
  async function pages(table: DiaryTable, order: string, signal: AbortSignal, since?: string) {
    const auth = await token(signal), rows: Row[] = []
    for (let offset = 0; ; offset += 500) {
      const query = client.from(table).select(columns[table]).eq('owner_id', owner)
      for (const column of order.split(',')) query.order(column)
      const { data, error } = await (since ? query.gt('updated_at', since) : query).range(offset, offset + 499)
        .setHeader('Authorization', `Bearer ${auth}`).setHeader('X-Peppitness-Diary', 'free-v1').abortSignal(signal).retry(false)
      signal.throwIfAborted()
      if (error) throw failure(error)
      if (!Array.isArray(data)) bad()
      rows.push(...(data as unknown[]).map(owned))
      if ((data as unknown[]).length < 500) return rows
    }
  }
  const loadCycleRecaps = async (signal: AbortSignal) =>
    Object.fromEntries((await pages('workout_cycle_recaps', 'recap_key', signal)).map(recapFromRow).flatMap(recap => recap ? [[recap.key, recap]] : []))
  const loadInterruptedCycles = async (signal: AbortSignal) =>
    (await pages('workout_cycle_interruptions', 'plan_id,cycle_start,cycle_weeks', signal))
      .map(row => cycleRecapKey(id(row.plan_id), { start: date(row.cycle_start), weeks: Number(row.cycle_weeks) }))
  const loadBodyRows = async (signal: AbortSignal): Promise<BodyRows> => {
    const [profiles, measurements] = await Promise.all([
      pages('body_profiles', 'owner_id', signal), pages('body_measurements', 'id', signal),
    ])
    return { profiles, measurements }
  }

  return {
    async finishCycle({ schema, key, title, report }, planRevision, revisions, signal) {
      const auth = await token(signal)
      const hash = await workoutDiaryHash(revisions)
      const { data, error } = await client.rpc('finish_workout_cycle', {
        p_recap_key: key, p_payload: { schema, key, title, report }, p_plan_revision: planRevision, p_diary_hash: hash,
      }).setHeader('Authorization', `Bearer ${auth}`).abortSignal(signal).retry(false)
      signal.throwIfAborted()
      if (error) throw failure(error)
      return owned(data)
    },
    async viewRecap(key, signal) {
      const auth = await token(signal)
      const { data, error } = await client.from('workout_cycle_recaps').update({ viewed: true }).eq('owner_id', owner).eq('recap_key', key).select(columns.workout_cycle_recaps)
        .setHeader('Authorization', `Bearer ${auth}`).abortSignal(signal).retry(false).maybeSingle()
      if (error) throw failure(error)
      return data === null ? null : owned(data)
    },
    async startFree(args, signal) {
      const auth = await token(signal)
      const { data, error } = await client.rpc(args.startedAt ? 'start_timed_workout_session' : 'start_free_workout_session', {
        p_session_id: args.sessionId, p_diary_date: args.date, p_time_zone: args.timeZone, ...(args.startedAt ? { p_started_at: args.startedAt } : {}),
      })
        .setHeader('Authorization', `Bearer ${auth}`).setHeader('X-Peppitness-Diary', 'free-v1').abortSignal(signal).retry(false)
      signal.throwIfAborted()
      if (error) throw failure(error)
      const row = owned(data)
      if (row.id !== args.sessionId || row.session_kind !== 'free') bad()
      return row
    },
    async swap(op, signal) {
      const auth = await token(signal)
      const { data, error } = op.type === 'swap'
        ? await client.rpc('apply_workout_day_swap', { p_request_id: op.opId, p_swap: op.swap }).setHeader('Authorization', `Bearer ${auth}`).setHeader('X-Peppitness-Diary', 'free-v1').abortSignal(signal).retry(false)
        : await client.rpc('undo_workout_day_swap', { p_request_id: op.opId, p_swap_id: op.swap.id }).setHeader('Authorization', `Bearer ${auth}`).setHeader('X-Peppitness-Diary', 'free-v1').abortSignal(signal).retry(false)
      signal.throwIfAborted()
      if (error) throw failure(error)
      return swapFromRow(owned(data))
    },
    async editSession(op, setRevisions, signal) {
      const auth = await token(signal)
      const { data, error } = await client.rpc('edit_workout_session_exercises', {
        p_request_id: op.opId, p_session_id: op.sessionId, p_edit: op.edit, p_expected_order: op.expectedOrder, p_set_revisions: setRevisions,
      }).setHeader('Authorization', `Bearer ${auth}`).setHeader('X-Peppitness-Diary', 'free-v1').abortSignal(signal).retry(false)
      signal.throwIfAborted()
      if (error) throw failure(error)
      return owned(data)
    },
    async change(op, signal) {
      const auth = await token(signal)
      const { data, error } = op.type === 'change'
        ? await client.rpc('apply_workout_change', { p_request_id: op.opId, p_change: op.change, p_exercise_revision: op.exerciseRevision }).setHeader('Authorization', `Bearer ${auth}`).setHeader('X-Peppitness-Diary', 'free-v1').abortSignal(signal).retry(false)
        : await client.rpc('undo_workout_change', { p_request_id: op.opId, p_change_id: op.changeId }).setHeader('Authorization', `Bearer ${auth}`).setHeader('X-Peppitness-Diary', 'free-v1').abortSignal(signal).retry(false)
      if (error) throw failure(error)
      return changeFromRow(owned(data))
    },
    mfaSatisfied,
    async loadAll(signal) {
      // Con aal1 dove serve aal2 la RLS restituirebbe un diario vuoto: non deve sostituire quello confermato.
      if (!await mfaSatisfied(signal)) throw new DiaryFailure('session')
      // Ordine per chiave stabile; le serie seguono le sedute già lette nella stessa sequenza.
      const sessions = await pages('workout_sessions', 'id', signal)
      const sets = await pages('workout_set_logs', 'id', signal)
      const meals = await pages('meal_logs', 'id', signal)
      const days = await pages('diary_days', 'diary_date', signal)
      const changes = (await pages('workout_changes', 'id', signal)).map(changeFromRow)
      // Una seduta creata fra le due letture può avere serie non ancora abbinate: si rilegge.
      const known = new Set(sessions.map(row => row.id))
      if (sets.some(row => !known.has(row.session_id))) throw new DiaryFailure('unavailable')
      const full = buildDiary(sessions, sets, meals, days)
      full.data.swaps = (await pages('workout_day_swaps', 'id', signal)).map(swapFromRow)
      full.data.changes = changes
      full.data.cycleRecaps = await loadCycleRecaps(signal)
      full.data.interruptedCycles = await loadInterruptedCycles(signal)
      replaceBodyRows(full.data, full.revisions, await loadBodyRows(signal))
      return { ...full, cursor: latestCursor(null, [...sessions, ...sets, ...meals, ...days]) }
    },
    async loadChanges(since, signal) {
      if (!await mfaSatisfied(signal)) throw new DiaryFailure('session')
      // Prima le sedute attive, poi le modifiche: una seduta completata o annullata nel frattempo
      // compare fra le modifiche oppure resta attiva fino alla lettura successiva, mai persa.
      const auth = await token(signal)
      const { data, error } = await client.from('workout_sessions').select('id').eq('owner_id', owner).eq('status', 'active')
        .setHeader('Authorization', `Bearer ${auth}`).setHeader('X-Peppitness-Diary', 'free-v1').abortSignal(signal).retry(false)
      signal.throwIfAborted()
      if (error) throw failure(error)
      if (!Array.isArray(data)) bad()
      const activeSessionIds = (data as unknown[]).map(row => id(record(row).id))
      const sessions = await pages('workout_sessions', 'id', signal, since)
      const sets = await pages('workout_set_logs', 'id', signal, since)
      const meals = await pages('meal_logs', 'id', signal, since)
      const days = await pages('diary_days', 'diary_date', signal, since)
      // Lettura completa delle variazioni (tombstone inclusi): rileva anche cancellazioni/cascade.
      const changes = (await pages('workout_changes', 'id', signal)).map(changeFromRow)
      // Conteggi dopo le modifiche: una riga cancellata (anche dall'amministratore) li rende diversi dalla copia.
      const count = async (table: DiaryTable) => {
        const { count: rows, error: countError } = await client.from(table).select('owner_id', { count: 'exact', head: true }).eq('owner_id', owner)
          .setHeader('Authorization', `Bearer ${auth}`).setHeader('X-Peppitness-Diary', 'free-v1').abortSignal(signal).retry(false)
        signal.throwIfAborted()
        if (countError) throw failure(countError)
        return typeof rows === 'number' ? rows : bad()
      }
      const [sessionCount, setCount, mealCount, dayCount] = await Promise.all([
        count('workout_sessions'), count('workout_set_logs'), count('meal_logs'), count('diary_days'),
      ])
      const counts = { sessions: sessionCount, sets: setCount, meals: mealCount, days: dayCount }
      return { sessions, sets, meals, days, changes, bodyRows: await loadBodyRows(signal), cycleRecaps: await loadCycleRecaps(signal), interruptedCycles: await loadInterruptedCycles(signal), swaps: (await pages('workout_day_swaps', 'id', signal)).map(swapFromRow), activeSessionIds, cursor: latestCursor(null, [...sessions, ...sets, ...meals, ...days]), counts }
    },
    async start(args, signal) {
      const auth = await token(signal)
      const { data, error } = await client.rpc(args.startedAt ? 'start_timed_workout_session' : 'start_workout_session', {
        p_session_id: args.sessionId, p_version_id: args.versionId, p_day_id: args.dayId, p_diary_date: args.date, p_time_zone: args.timeZone,
        ...(args.expectedSchedule ? { p_expected_day_id: args.expectedSchedule.dayId, p_expected_swap_id: args.expectedSchedule.swapId, p_manual_choice: args.expectedSchedule.manualChoice ?? false } : {}),
        ...(args.startedAt ? { p_started_at: args.startedAt, p_check_schedule: Boolean(args.expectedSchedule) } : {}),
      })
        .setHeader('Authorization', `Bearer ${auth}`).setHeader('X-Peppitness-Diary', 'free-v1').abortSignal(signal).retry(false)
      if (error) throw failure(error)
      const row = owned(Array.isArray(data) && data.length === 1 ? data[0] : data)
      if (row.id !== args.sessionId) bad()
      return row
    },
    async insert(table, values, signal) {
      const auth = await token(signal)
      const { data, error } = await client.from(table).insert(values).select(columns[table]).setHeader('Authorization', `Bearer ${auth}`).setHeader('X-Peppitness-Diary', 'free-v1').abortSignal(signal).retry(false).single()
      if (error) throw failure(error)
      return owned(data)
    },
    async update(table, key, values, next, signal) {
      const auth = await token(signal)
      const { data, error } = await client.from(table).update({ ...values, revision: next }).eq('owner_id', owner).match(key).select(columns[table])
        .setHeader('Authorization', `Bearer ${auth}`).setHeader('X-Peppitness-Diary', 'free-v1').abortSignal(signal).retry(false).maybeSingle()
      if (error) throw failure(error)
      return data === null ? null : owned(data)
    },
    async fetch(table, key, signal) {
      const auth = await token(signal)
      const { data, error } = await client.from(table).select(columns[table]).eq('owner_id', owner).match(key).setHeader('Authorization', `Bearer ${auth}`).setHeader('X-Peppitness-Diary', 'free-v1').abortSignal(signal).retry(false).maybeSingle()
      if (error) throw failure(error)
      return data === null ? null : owned(data)
    },
    async discard(sessionId, signal) {
      const auth = await token(signal)
      const { data, error } = await client.from('workout_sessions').delete().eq('owner_id', owner).eq('id', sessionId).eq('status', 'active').select('id')
        .setHeader('Authorization', `Bearer ${auth}`).setHeader('X-Peppitness-Diary', 'free-v1').abortSignal(signal).retry(false)
      if (error) throw failure(error)
      return Array.isArray(data) && data.length === 1
    },
  }
}
