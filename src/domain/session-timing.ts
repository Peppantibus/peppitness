import { isTimedCardio } from './muscle-groups.ts'
import { completedCardioSeconds, STALE_SESSION_MS } from './workout.ts'
import type { WorkoutSession } from './types.ts'

export type CardioOverlap = 'included' | 'excluded'
export interface TimingCorrection {
  weightsSeconds: number | null
  cardioSeconds: number | null
  cardioOverlap: CardioOverlap | null
}

export type SessionDuration =
  | { seconds: number; source: 'observed' | 'corrected' }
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

/** Una chiusura tardiva conserva il tempo rilevato, ma richiede i minuti effettivi. */
export const canUseElapsed = (seconds: number | null | undefined): seconds is number =>
  seconds != null && seconds * 1000 < STALE_SESSION_MS

export function sessionTiming(session: WorkoutSession) {
  const observedCardioSeconds = completedCardioSeconds(session)
  const observedElapsedSeconds = session.elapsedSeconds ?? null
  const correction = session.timingCorrection
  // Le serie cardio completate appartengono alla seduta. I minuti aggiunti
  // soltanto come correzione non indicano da soli se il cardio era incluso.
  const defaultCardioOverlap = observedCardioSeconds === null ? null : 'included'
  const cardioOverlap = correction?.cardioOverlap ?? defaultCardioOverlap
  const cardio: SessionDuration = correction?.cardioSeconds != null ? { seconds: correction.cardioSeconds, source: 'corrected' }
    : observedCardioSeconds !== null ? { seconds: observedCardioSeconds, source: 'observed' } : unknown
  const hasWeights = session.day.exercises.some(exercise =>
    !isTimedCardio(exercise) && session.results[exercise.id]?.some(set => set.completed))
  let weights: SessionDuration = unknown
  if (correction?.weightsSeconds != null) {
    weights = { seconds: correction.weightsSeconds, source: 'corrected' }
  } else if (hasWeights && canUseElapsed(observedElapsedSeconds)) {
    if (cardioOverlap === 'included' && cardio.seconds !== null && cardio.seconds < observedElapsedSeconds) {
      const source = correction?.cardioOverlap === 'included' || cardio.source === 'corrected' ? 'corrected' : 'observed'
      weights = { seconds: observedElapsedSeconds - cardio.seconds, source }
    } else if (cardioOverlap === 'excluded') {
      weights = { seconds: observedElapsedSeconds, source: 'corrected' }
    } else if (cardio.seconds === null && cardioOverlap === null) {
      weights = { seconds: observedElapsedSeconds, source: 'observed' }
    }
  }
  return { observedElapsedSeconds, observedCardioSeconds, cardioOverlap, defaultCardioOverlap, weights, cardio }
}
