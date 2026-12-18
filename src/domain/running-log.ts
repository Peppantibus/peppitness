import { isLocalDate } from './dates.ts'
import { validRunningWorkout, validRunningZones } from './running.ts'
import type { RunningWorkout, RunningZones } from './running.ts'

export const runSurfaces = {
  road: 'Strada', treadmill: 'Tapis roulant', track: 'Pista', trail: 'Sentiero', other: 'Altro',
} as const
export type RunSurface = keyof typeof runSurfaces

export interface RunActual {
  distanceKm: number
  totalSeconds: number
  runSeconds?: number
  walkSeconds?: number
  longestSeconds?: number
  averageBpm?: number
  maxBpm?: number
  exertion?: number
  surface?: RunSurface
  notes?: string
}

export interface RunPrescription {
  activationId: string
  programTitle: string
  workout: RunningWorkout
}

export interface RunLog {
  id: string
  date: string
  recordedAt: string
  plan: RunPrescription | null
  zones: RunningZones | null
  actual: RunActual
}

export const runUuid = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)
export const plannedRunId = (activationId: string, date: string) => `planned:${activationId}:${date}`
export const freeRunId = () => `free:${crypto.randomUUID()}`
export const validRunDate = (date: string) => date >= '2000-01-01' && date <= '2100-12-31' && isLocalDate(date)

export function validRunId(id: string, date: string) {
  const [kind, uuid, suffix] = id.split(':')
  return runUuid(uuid) && (kind === 'planned' ? id === plannedRunId(uuid, date) && suffix === date : kind === 'free' && id === `free:${uuid}`)
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const integer = (value: unknown, min: number, max: number) =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
const maxSeconds = 2147483647
const validDistance = (km: unknown): km is number => typeof km === 'number' && Number.isFinite(km) && km > 0
const validNotes = (notes: unknown) => typeof notes === 'string' && Array.from(notes).length <= 2000 && !/\u0000|[\uD800-\uDFFF]/u.test(notes)

export const runDurations = [
  { field: 'runSeconds', label: 'Tempo di corsa' },
  { field: 'walkSeconds', label: 'Tempo di cammino' },
  { field: 'longestSeconds', label: 'Tratto continuo più lungo' },
] as const
export type RunDurationField = 'totalSeconds' | (typeof runDurations)[number]['field']
export const runNumbers = [
  { field: 'averageBpm', label: 'FC media (BPM)', max: 300 },
  { field: 'maxBpm', label: 'FC massima (BPM)', max: 300 },
  { field: 'exertion', label: 'Fatica percepita (1–10)', max: 10 },
] as const
type RunErrors = Partial<Record<keyof RunActual, string>>

function actualErrors(actual: Partial<RunActual>): RunErrors {
  const errors: RunErrors = {}
  const { distanceKm, totalSeconds, runSeconds, walkSeconds, longestSeconds, averageBpm, maxBpm } = actual
  const totalValid = totalSeconds !== undefined && integer(totalSeconds, 1, maxSeconds)
  if (!validDistance(distanceKm) || totalValid && !Number.isSafeInteger(Math.round(totalSeconds / distanceKm))) {
    errors.distanceKm = 'Inserisci una distanza positiva in km.'
  }
  if (!totalValid) errors.totalSeconds = 'Inserisci una durata positiva.'
  for (const { field } of runDurations) {
    const value = actual[field]
    if (value === undefined) continue
    if (!integer(value, 0, maxSeconds)) errors[field] = 'Inserisci una durata valida.'
    else if (totalValid && value > totalSeconds) errors[field] = 'Il tempo supera la durata totale.'
  }
  if (totalValid && runSeconds !== undefined && walkSeconds !== undefined && !errors.runSeconds && !errors.walkSeconds
    && runSeconds + walkSeconds > totalSeconds) errors.walkSeconds = 'Corsa e cammino insieme superano la durata totale.'
  if (longestSeconds !== undefined && runSeconds !== undefined && !errors.longestSeconds && !errors.runSeconds
    && longestSeconds > runSeconds) errors.longestSeconds = 'Il tratto supera il tempo di corsa.'
  for (const { field, max } of runNumbers) {
    if (actual[field] !== undefined && !integer(actual[field], 1, max)) errors[field] = `Usa un numero intero da 1 a ${max}.`
  }
  if (maxBpm !== undefined && averageBpm !== undefined && !errors.maxBpm && !errors.averageBpm && maxBpm < averageBpm) {
    errors.maxBpm = 'La FC massima deve essere almeno pari alla FC media.'
  }
  if (actual.surface !== undefined && (typeof actual.surface !== 'string' || !Object.hasOwn(runSurfaces, actual.surface))) errors.surface = 'Scegli una superficie dall’elenco.'
  if (actual.notes !== undefined && !validNotes(actual.notes)) errors.notes = 'Usa al massimo 2000 caratteri di testo.'
  return errors
}

export function validRunActual(value: unknown): value is RunActual {
  const fields = ['distanceKm', 'totalSeconds', ...runDurations.map(({ field }) => field), ...runNumbers.map(({ field }) => field), 'surface', 'notes']
  return isRecord(value) && Object.keys(value).every(key => fields.includes(key))
    && Object.keys(actualErrors(value)).length === 0
}

export function validRunLog(value: unknown): value is RunLog {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.date !== 'string'
    || !validRunDate(value.date) || !validRunId(value.id, value.date) || !validRunActual(value.actual)
    || (value.zones !== null && !validRunningZones(value.zones))
    || typeof value.recordedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value.recordedAt)
    || !Number.isFinite(Date.parse(value.recordedAt))) return false
  if (value.plan === null) return value.id.startsWith('free:')
  const { id, date, plan } = value
  return isRecord(plan) && runUuid(plan.activationId) && id === plannedRunId(plan.activationId, date)
    && typeof plan.programTitle === 'string' && Boolean(plan.programTitle.trim())
    && Array.from(plan.programTitle).length <= 120 && validNotes(plan.programTitle)
    && validRunningWorkout(plan.workout) && plan.workout.date === date
}

export function parseRunClock(input: string): number {
  if (/^\d+$/.test(input)) return Number(input) * 60
  if (!/^\d+(?::[0-5]\d){1,2}$/.test(input)) return NaN
  return input.split(':').reduce((seconds, part) => seconds * 60 + Number(part), 0)
}

export function parseRunActual(input: (field: keyof RunActual) => string, readDuration: (field: RunDurationField) => number | undefined = field => {
  const value = input(field).trim()
  return value ? parseRunClock(value) : undefined
}) {
  const distance = input('distanceKm').trim().replace(',', '.')
  const actual: RunActual = {
    distanceKm: /^(?:\d+(?:\.\d+)?|\.\d+)$/.test(distance) ? Number(distance) : NaN,
    totalSeconds: readDuration('totalSeconds') ?? NaN,
  }
  for (const { field } of runDurations) {
    const seconds = readDuration(field)
    if (seconds !== undefined) actual[field] = seconds
  }
  for (const { field } of runNumbers) {
    const value = input(field).trim()
    if (value) actual[field] = /^\d+$/.test(value) ? Number(value) : NaN
  }
  const surface = input('surface')
  const notes = input('notes')
  if (surface) actual.surface = surface as RunSurface
  if (notes.trim()) actual.notes = notes
  return { actual, errors: actualErrors(actual) }
}

export function runMetrics(actual: RunActual) {
  return {
    paceSeconds: Math.round(actual.totalSeconds / actual.distanceKm),
    runPercent: actual.runSeconds === undefined ? undefined : actual.runSeconds * 100 / actual.totalSeconds,
  }
}

export function formatRunClock(seconds: number) {
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor(seconds / 60) % 60
  const remainder = String(seconds % 60).padStart(2, '0')
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${remainder}` : `${minutes}:${remainder}`
}
