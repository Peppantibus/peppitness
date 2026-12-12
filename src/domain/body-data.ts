import { isLocalDate } from './dates.ts'
import type { LocalDate } from './types.ts'

export interface BodyProfile {
  heightCm: number | null
  birthDate: LocalDate | null
}

export interface BodyMeasurement {
  id: string
  date: LocalDate
  recordedAt: string
  weightKg: number
  bodyFatPercent: number | null
}

export const isBodyDate = (value: string) => value >= '0001-01-01' && isLocalDate(value)

export function validBodyProfile({ heightCm, birthDate }: BodyProfile) {
  return (heightCm === null || (heightCm > 0 && heightCm <= 300))
    && (birthDate === null || isBodyDate(birthDate))
}

export function validBodyMeasurement({ date, weightKg, bodyFatPercent }: BodyMeasurement) {
  return isBodyDate(date) && weightKg > 0 && weightKg <= 1000
    && (bodyFatPercent === null || (bodyFatPercent >= 0 && bodyFatPercent <= 100))
}

export function newestMeasurementFirst(a: BodyMeasurement, b: BodyMeasurement) {
  return b.date.localeCompare(a.date) || Date.parse(b.recordedAt) - Date.parse(a.recordedAt) || b.id.localeCompare(a.id)
}

/** Un'unica misurazione datata, anche se una precedente aveva la massa grassa. */
export function bodyAtDate(profile: BodyProfile | null | undefined, measurements: BodyMeasurement[], date: LocalDate) {
  const birth = profile?.birthDate
  const ageYears = birth && birth <= date
    ? Number(date.slice(0, 4)) - Number(birth.slice(0, 4)) - Number(date.slice(5) < birth.slice(5))
    : null
  const measurement = measurements.reduce<BodyMeasurement | null>((latest, item) =>
    item.date <= date && (!latest || newestMeasurementFirst(item, latest) < 0) ? item : latest, null)
  return { heightCm: profile?.heightCm ?? null, ageYears, measurement }
}
