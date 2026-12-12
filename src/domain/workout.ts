import { parseNonNegativeNumber, validateSet } from './validation.ts'
import { isTimedCardio } from './muscle-groups.ts'
import type { WorkoutSession, ExercisePrescription, RestTimerState, SetResult } from './types.ts'

export interface PreviousExercise {
  session: WorkoutSession
  exercise: ExercisePrescription
  results: SetResult[]
}

export function comparable(a: ExercisePrescription, b: ExercisePrescription): boolean {
  if (!a.comparison || !b.comparison) return false
  return a.exerciseId === b.exerciseId && a.mode === b.mode
    && (a.loadUnit ?? 'kg') === (b.loadUnit ?? 'kg')
    && a.comparison.variant === b.comparison.variant
    && a.comparison.equipment === b.comparison.equipment
    && a.comparison.loadConvention === b.comparison.loadConvention
    && a.comparison.perSide === b.comparison.perSide
}

export const differentMachine = (session: Pick<WorkoutSession, 'differentMachines'>, exercise: ExercisePrescription) =>
  session.differentMachines?.[exercise.id] === exercise.exerciseId

export const comparisonAllowed = (session: Pick<WorkoutSession, 'differentMachines' | 'trial'>, exercise: ExercisePrescription) =>
  !session.trial && !differentMachine(session, exercise)

export function findPreviousExercise(
  sessions: WorkoutSession[], exercise: ExercisePrescription,
  before: Pick<WorkoutSession, 'id' | 'date' | 'startedAt' | 'differentMachines' | 'trial'>,
): PreviousExercise | undefined {
  if (!comparisonAllowed(before, exercise)) return
  const candidates = sessions.filter(session => session.id !== before.id && session.completedAt
    && (session.date < before.date || (session.date === before.date && session.startedAt < before.startedAt)))
    .sort((a, b) => b.date.localeCompare(a.date) || b.startedAt.localeCompare(a.startedAt))
  for (const session of candidates) {
    const match = session.day.exercises.find(item => comparisonAllowed(session, item) && comparable(exercise, item)
      && session.results[item.id]?.some(set => set.completed))
    if (match) return { session, exercise: match, results: session.results[match.id]! }
  }
}

const minuteNumber = new Intl.NumberFormat('it-IT', { useGrouping: false, maximumFractionDigits: 6 })
type AmountExercise = Pick<ExercisePrescription, 'name' | 'mode' | 'muscleGroup' | 'comparison'>

/** Il cardio si legge in minuti; risultati, confronti e persistenza restano in secondi. */
export function displaySetAmount(value: string, exercise: AmountExercise): string {
  if (!isTimedCardio(exercise)) return value
  try {
    const seconds = parseNonNegativeNumber(value)
    return seconds === null ? '' : minuteNumber.format(seconds / 60)
  } catch { return value }
}

/** Un input incompleto non deve far registrare come secondi un valore scritto in minuti. */
export function storedSetAmount(value: string, exercise: AmountExercise): string {
  if (!isTimedCardio(exercise)) return value
  try {
    const minutes = parseNonNegativeNumber(value)
    return minutes === null ? '' : String(Number((minutes * 60).toFixed(6)))
  } catch { return '' }
}

export function formatResult(result: SetResult | undefined, context: ExercisePrescription['mode'] | ExercisePrescription, unit: 'kg' | 'lb' = 'kg'): string {
  if (!result?.completed) return '—'
  const exercise = typeof context === 'string' ? null : context
  const mode = typeof context === 'string' ? context : context.mode
  const minutes = exercise && isTimedCardio(exercise)
  const amount = `${exercise ? displaySetAmount(result.amount, exercise) : result.amount}${minutes ? ' min' : mode === 'seconds' ? ' s' : ' rip.'}`
  // Esercizi a tempo: solo il tempo, anche se uno storico vecchio avesse un carico.
  return result.load.trim() === '' || mode === 'seconds' ? amount : `${result.load} ${exercise?.loadUnit ?? unit} × ${amount}`
}

/** Riprende i campi vuoti dalle serie eseguite, senza sovrascrivere valori o confermare serie. */
export function reusePreviousResults(current: SetResult[], previous: SetResult[]): SetResult[] {
  return current.map((set, index) => {
    const old = previous[index]
    if (set.completed || !old?.completed) return set
    const load = set.load === '' ? old.load : set.load
    const amount = set.amount === '' ? old.amount : set.amount
    return load !== set.load || amount !== set.amount ? { ...set, load, amount } : set
  })
}

/**
 * Spuntata una serie, la successiva dello stesso tipo (obbligatoria o facoltativa) ancora senza carico
 * riceve lo stesso carico. Mai ripetizioni né spunta: le facoltative non si attivano da sole.
 */
export function carryLoadForward(results: SetResult[], index: number, requiredSets: number): { index: number; result: SetResult } | null {
  const done = results[index], next = results[index + 1]
  if (!done?.completed || done.load.trim() === '' || !next || next.completed || next.load !== '') return null
  if ((index < requiredSets) !== (index + 1 < requiredSets)) return null
  return { index: index + 1, result: { ...next, load: done.load } }
}

/** Le modifiche di una spunta: la serie fatta e, se serve, il carico riportato alla successiva. */
export function completeSetChanges(results: SetResult[], index: number, requiredSets: number): { index: number; result: SetResult }[] {
  const set = results[index]
  if (!set) return []
  const done = { ...set, completed: true }
  const carried = carryLoadForward(results.map((item, i) => i === index ? done : item), index, requiredSets)
  return carried ? [{ index, result: done }, carried] : [{ index, result: done }]
}

/**
 * Serie «appena fatta» di un esercizio: l'ultima con qualche valore scritto, se non è spuntata e la spunta
 * manuale la accetterebbe. Serve a segnarla passando all'esercizio successivo.
 */
export function pendingFilledSet(results: SetResult[], mode: ExercisePrescription['mode']): number | undefined {
  let last = -1
  results.forEach((set, index) => { if (set.load.trim() !== '' || set.amount.trim() !== '') last = index })
  const set = results[last]
  return set && !set.completed && validateSet(set.load, set.amount, mode) === null ? last : undefined
}

/** Serie previste e serie previste completate (le facoltative non contano). */
export function sessionProgress(session: WorkoutSession): { required: number; completedRequired: number } {
  const required = session.day.exercises.reduce((sum, exercise) => sum + exercise.sets, 0)
  const completedRequired = session.day.exercises.reduce((sum, exercise) => sum + Math.min(exercise.sets, (session.results[exercise.id] ?? []).filter(set => set.completed).length), 0)
  return { required, completedRequired }
}

/** Serie compilate ma senza spunta: solo quelle che la spunta manuale accetterebbe (mai valori vuoti). */
export function filledUnchecked(session: WorkoutSession): { exerciseId: string; index: number; result: SetResult; required: boolean }[] {
  return session.day.exercises.flatMap(exercise => (session.results[exercise.id] ?? []).flatMap((result, index) =>
    !result.completed && validateSet(result.load, result.amount, exercise.mode) === null ? [{ exerciseId: exercise.id, index, result, required: index < exercise.sets }] : []))
}

/** Oltre questo tempo dall'inizio una seduta ancora aperta è probabilmente dimenticata. */
export const STALE_SESSION_MS = 4 * 60 * 60 * 1000
export function isStaleSession(session: WorkoutSession, now = Date.now()): boolean {
  const started = Date.parse(session.timingStartedAt ?? session.startedAt)
  return !session.completedAt && Number.isFinite(started) && now - started >= STALE_SESSION_MS
}

/** Ordine locale della seduta: ignora ID rimossi/duplicati e conserva anche gli esercizi appena aggiunti. */
export function sessionOrder(exercises: ExercisePrescription[], ids: readonly string[]): ExercisePrescription[] {
  const byId = new Map(exercises.map(exercise => [exercise.id, exercise]))
  const ordered = [...new Set(ids)].flatMap(id => byId.has(id) ? [byId.get(id)!] : [])
  exercises.forEach((exercise, index) => {
    if (ordered.some(item => item.id === exercise.id)) return
    const before = exercises[index - 1]
    const position = before ? ordered.findIndex(item => item.id === before.id) + 1 : 0
    ordered.splice(position, 0, exercise)
  })
  return ordered
}

/** Il prossimo ancora da fare segue l'ordine mostrato, tornando all'inizio se necessario. */
export function nextExercise(session: WorkoutSession, ids: readonly string[], fromId: string): string | undefined {
  const order = sessionOrder(session.day.exercises, ids)
  const pending = (exercise: ExercisePrescription) => exercise.id !== fromId && (session.results[exercise.id] ?? []).filter(set => set.completed).length < exercise.sets
  const position = order.findIndex(exercise => exercise.id === fromId)
  return order.find((exercise, index) => index > position && pending(exercise))?.id ?? order.find(pending)?.id
}

export function remainingRest(timer: RestTimerState, now = Date.now()): number {
  return timer.pausedSeconds ?? Math.max(0, Math.ceil((timer.deadline - now) / 1000))
}

/**
 * +15 s o −15 s sul recupero, anche in pausa. Mai sotto zero: a 0 il recupero risulta terminato.
 * Allungando cresce anche la durata, così la barra resta proporzionata.
 */
export function adjustRest(timer: RestTimerState, deltaSeconds: number, now = Date.now()): RestTimerState {
  const paused = timer.pausedSeconds !== null
  return {
    ...timer,
    durationSeconds: timer.durationSeconds + Math.max(0, deltaSeconds),
    deadline: paused ? timer.deadline + deltaSeconds * 1000 : Math.max(now, timer.deadline + deltaSeconds * 1000),
    pausedSeconds: paused ? Math.max(0, remainingRest(timer, now) + deltaSeconds) : null,
  }
}

export function formatRest(seconds: number): string {
  return `${Math.floor(seconds / 60).toString().padStart(2, '0')}:${(seconds % 60).toString().padStart(2, '0')}`
}

/** Secondi registrati nelle serie cardio completate. Assenza di risultati distinta da zero. */
export function completedCardioSeconds(session: WorkoutSession): number | null {
  let seconds: number | null = null
  for (const exercise of session.day.exercises.filter(isTimedCardio)) {
    for (const set of session.results[exercise.id] ?? []) {
      if (!set.completed) continue
      try {
        const amount = parseNonNegativeNumber(set.amount)
        if (amount !== null) seconds = (seconds ?? 0) + amount
      } catch { /* input non numerico */ }
    }
  }
  return seconds
}

export function completedCardioMinutes(session: WorkoutSession): number {
  return (completedCardioSeconds(session) ?? 0) / 60
}
