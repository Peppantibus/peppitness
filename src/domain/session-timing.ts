import { isTimedCardio } from './muscle-groups.ts'
import { completedCardioSeconds, STALE_SESSION_MS } from './workout.ts'
import type { WorkoutSession } from './types.ts'

export type CardioOverlap = 'included' | 'excluded'
/** Vecchio formato: decodifica l'archivio e le operazioni già in coda. */
export interface TimingCorrection {
  weightsSeconds: number | null
  cardioSeconds: number | null
  cardioOverlap: CardioOverlap | null
}

export type SessionDuration =
  | { seconds: number; source: 'observed' }
  | { seconds: null; source: 'unknown' }

const unknown: SessionDuration = { seconds: null, source: 'unknown' }

export const validDurationSeconds = (value: number) => Number.isInteger(value) && value >= 0 && value <= 2_147_483_647
export function sameTimingCorrection(a?: TimingCorrection | null, b?: TimingCorrection | null) {
  return (a?.weightsSeconds ?? null) === (b?.weightsSeconds ?? null)
    && (a?.cardioSeconds ?? null) === (b?.cardioSeconds ?? null)
    && (a?.cardioOverlap ?? null) === (b?.cardioOverlap ?? null)
}

export function measuredElapsedSeconds(session: WorkoutSession, end: number) {
  const start = Date.parse(session.timingStartedAt ?? '')
  const seconds = Math.round((end - start) / 1000)
  return end >= start && validDurationSeconds(seconds) ? seconds : null
}

/** L'intervallo di una seduta rimasta aperta a lungo è solo tempo trascorso. */
const canUseElapsed = (seconds: number | null): seconds is number =>
  seconds != null && seconds * 1000 < STALE_SESSION_MS

export function sessionTiming(session: WorkoutSession) {
  const observedCardioSeconds = completedCardioSeconds(session)
  const observedElapsedSeconds = session.elapsedSeconds ?? null
  const cardio: SessionDuration = observedCardioSeconds === null ? unknown : { seconds: observedCardioSeconds, source: 'observed' }
  const hasWeights = session.day.exercises.some(exercise =>
    !isTimedCardio(exercise) && session.results[exercise.id]?.some(set => set.completed))
  const cardioCoversElapsed = hasWeights && observedElapsedSeconds !== null && observedCardioSeconds !== null
    && observedCardioSeconds >= observedElapsedSeconds
  const weights: SessionDuration = hasWeights && canUseElapsed(observedElapsedSeconds) && !cardioCoversElapsed
    ? { seconds: observedElapsedSeconds - (observedCardioSeconds ?? 0), source: 'observed' } : unknown
  const cardioOverlap = observedCardioSeconds === null ? null : 'included'
  return { observedElapsedSeconds, observedCardioSeconds, cardioOverlap, weights, cardio, cardioCoversElapsed }
}
