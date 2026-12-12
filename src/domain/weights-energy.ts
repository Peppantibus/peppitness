import { bodyAtDate } from './body-data.ts'
import { setValues, type DiaryData } from './diary.ts'
import { exerciseMuscleGroup } from './muscle-groups.ts'
import { sessionTiming } from './session-timing.ts'
import type { WorkoutSession } from './types.ts'

// Compendium adulti 2024, 02054. Media convenzionale per l'intero blocco con
// recuperi ordinari. Il diario non misura il tempo sotto tensione delle serie.
const grossMet = 3.5

export type BodyDiary = Pick<DiaryData, 'bodyProfile' | 'bodyMeasurements'>

type WeightsEnergy =
  | { method: 'met'; activeKcal: number; grossMet: number; weightKg: number; seconds: number }
  | { method: 'cardio-only'; activeKcal: 0 }
  | { method: null; activeKcal: null; reason: string }

const unavailable = (reason: string): WeightsEnergy => ({ method: null, activeKcal: null, reason })

export function weightsEnergy(session: WorkoutSession, view: BodyDiary): WeightsEnergy {
  if (!session.completedAt) return unavailable('La seduta è ancora aperta.')

  const lifts = new Set<string>()
  let hasTypicalReps = false
  let hasCardio = false
  let untimedCardio = false
  for (const exercise of session.day.exercises) {
    const cardio = exerciseMuscleGroup(exercise) === 'Cardio'
    for (const result of session.results[exercise.id] ?? []) {
      if (!result.completed) continue
      const values = setValues(result, exercise.mode)
      if (values?.amount == null) return unavailable('Una serie completata ha un risultato illeggibile.')
      if (values.amount === 0) continue
      if (cardio) {
        hasCardio = true
        if (exercise.mode !== 'seconds') untimedCardio = true
      } else {
        lifts.add(exercise.exerciseId)
        if (exercise.mode === 'reps' && exercise.comparison?.loadConvention !== 'bodyweight'
          && values.amount >= 8 && values.amount <= 15) hasTypicalReps = true
      }
    }
  }
  if (!lifts.size) return hasCardio ? { method: 'cardio-only', activeKcal: 0 }
    : unavailable('Manca una serie completata con ripetizioni o secondi registrati.')
  const { weights } = sessionTiming(session)
  if (untimedCardio || weights.seconds === null) return unavailable('Manca una durata attendibile del solo blocco pesi.')
  if (lifts.size < 2 || !hasTypicalReps) return unavailable('Le serie registrate non identificano un blocco con più esercizi e serie di pesi da 8–15 ripetizioni.')

  const { measurement, ageYears } = bodyAtDate(view.bodyProfile, view.bodyMeasurements ?? [], session.date)
  if (!measurement || !Number.isFinite(measurement.weightKg) || measurement.weightKg <= 0)
    return unavailable('Manca una pesata registrata entro il giorno della seduta.')
  if (ageYears !== null && (ageYears < 19 || ageYears > 59))
    return unavailable('Il riferimento MET scelto copre le età da 19 a 59 anni.')

  const activeKcal = (grossMet - 1) * 3.5 * measurement.weightKg / 200 * (weights.seconds / 60)
  return { method: 'met', activeKcal, grossMet, weightKg: measurement.weightKg, seconds: weights.seconds }
}
