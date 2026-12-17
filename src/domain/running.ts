import { isLocalDate } from './dates.ts'
import type { LocalDate } from './types.ts'

export const heartRateZones = [1, 2, 3, 4, 5] as const
export type HeartRateZone = typeof heartRateZones[number]
export interface HeartRateRange { minBpm: number; maxBpm: number }
export type RunningZones = Record<HeartRateZone, HeartRateRange>

export interface RunningWorkout {
  date: LocalDate
  title: string
  type: string
  week: number
  zone: HeartRateZone
  warmupSeconds: number
  cooldownSeconds: number
  effort: { kind: 'continuous'; runSeconds: number }
    | { kind: 'intervals'; repetitions: number; runSeconds: number; recoverySeconds: number }
  estimatedKm?: number
  targetKm?: number
  notes: string
}

export interface RunningProgram { version: 1; title: string; workouts: RunningWorkout[] }
export const runningImportMaxBytes = 512 * 1024

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

const onlyKeys = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).every(key => keys.includes(key))
const integer = (value: unknown, min: number, max: number) => typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
const text = (value: unknown, max: number, allowEmpty = false) => typeof value === 'string' && Array.from(value).length <= max
  && !/\u0000|[\uD800-\uDFFF]/u.test(value) && (allowEmpty || /\S/u.test(value))
const distance = (value: unknown) => value === undefined || typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 1000

function workoutError(value: unknown): string | null {
  if (!isRecord(value) || !onlyKeys(value, ['date', 'title', 'type', 'week', 'zone', 'warmupSeconds', 'cooldownSeconds', 'effort', 'estimatedKm', 'targetKm', 'notes'])) return 'campi della seduta non riconosciuti.'
  if (typeof value.date !== 'string' || value.date < '2000-01-01' || value.date > '2100-12-31' || !isLocalDate(value.date)) return 'data non valida. Usa AAAA-MM-GG tra il 2000 e il 2100.'
  if (!text(value.title, 120) || !text(value.type, 60)) return 'inserisci un titolo (max 120 caratteri) e un tipo di corsa (max 60).'
  if (!integer(value.week, 1, 520) || !integer(value.zone, 1, 5)) return 'la settimana deve essere tra 1 e 520 e la zona tra 1 e 5.'
  if (!integer(value.warmupSeconds, 0, 86400) || !integer(value.cooldownSeconds, 0, 86400)) return 'riscaldamento e defaticamento richiedono secondi interi tra 0 e 86400.'
  if (!distance(value.estimatedKm) || !distance(value.targetKm)) return 'le distanze facoltative devono essere maggiori di 0 e al massimo 1000 km.'
  if (!text(value.notes, 2000, true)) return 'notes deve contenere al massimo 2000 caratteri. Usa una stringa vuota se non hai indicazioni.'
  const effort = value.effort
  if (!isRecord(effort) || !integer(effort.runSeconds, 1, 86400)) return 'indica la durata della corsa in secondi interi tra 1 e 86400.'
  if (effort.kind === 'continuous' && onlyKeys(effort, ['kind', 'runSeconds'])) return null
  if (effort.kind === 'intervals' && onlyKeys(effort, ['kind', 'repetitions', 'runSeconds', 'recoverySeconds'])
    && integer(effort.repetitions, 1, 100) && integer(effort.recoverySeconds, 0, 86400)) return null
  return 'usa effort.kind continuous con la sola durata, oppure intervals con 1–100 ripetizioni e il recupero in secondi.'
}

export function validRunningWorkout(value: unknown): value is RunningWorkout {
  return workoutError(value) === null
}

function programError(value: unknown): string | null {
  if (!isRecord(value) || !onlyKeys(value, ['version', 'title', 'workouts']) || value.version !== 1) return 'Usa il formato del programma corsa, versione 1.'
  if (!text(value.title, 120)) return 'Inserisci un titolo per il programma (max 120 caratteri).'
  if (!Array.isArray(value.workouts) || !value.workouts.length || value.workouts.length > 1000) return 'Il programma deve contenere da 1 a 1000 sedute.'
  const dates = new Set<string>()
  const workouts: unknown[] = value.workouts
  for (const [index, workout] of workouts.entries()) {
    const error = workoutError(workout)
    if (error) return `Seduta ${index + 1} · ${error}`
    const { date } = workout as RunningWorkout
    if (dates.has(date)) return `La data ${date} compare più volte. Inserisci una sola corsa per data.`
    dates.add(date)
  }
  return null
}

export function validRunningProgram(value: unknown): value is RunningProgram {
  return programError(value) === null
}

export function parseRunningProgram(input: string): RunningProgram {
  if (new TextEncoder().encode(input).length > runningImportMaxBytes) throw new Error('Il file JSON può pesare al massimo 512 KB.')
  let value: unknown
  try { value = JSON.parse(input) } catch { throw new Error('Il file non contiene un JSON valido.') }
  if (!validRunningProgram(value)) throw new Error(programError(value) ?? 'Programma di corsa non valido.')
  value.workouts.sort((first, second) => first.date.localeCompare(second.date))
  return value
}

export function validRunningZones(value: unknown): value is RunningZones {
  if (!isRecord(value) || Object.keys(value).length !== heartRateZones.length) return false
  let lastMax = 0
  for (const zone of heartRateZones) {
    const range = value[zone]
    if (!isRecord(range) || !onlyKeys(range, ['minBpm', 'maxBpm']) || !integer(range.minBpm, 1, 300) || !integer(range.maxBpm, 1, 300)) return false
    const { minBpm, maxBpm } = range as unknown as HeartRateRange
    if (minBpm <= lastMax || maxBpm < minBpm) return false
    lastMax = maxBpm
  }
  return true
}

export function runningTiming({ warmupSeconds, effort, cooldownSeconds }: RunningWorkout) {
  const repetitions = effort.kind === 'intervals' ? effort.repetitions : 1
  const recoveries = repetitions - 1
  const runSeconds = repetitions * effort.runSeconds
  const recoverySeconds = effort.kind === 'intervals' ? recoveries * effort.recoverySeconds : 0
  return { runSeconds, recoveries, recoverySeconds, totalSeconds: warmupSeconds + runSeconds + recoverySeconds + cooldownSeconds }
}
