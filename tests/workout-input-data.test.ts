import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bodyAtDate } from '../src/domain/body-data.ts'
import type { BodyMeasurement } from '../src/domain/body-data.ts'
import { applyOp, emptyDiary, setValues } from '../src/domain/diary.ts'
import { measuredElapsedSeconds, sessionTiming } from '../src/domain/session-timing.ts'
import type { ExercisePrescription, WorkoutSession } from '../src/domain/types.ts'

const scale: BodyMeasurement = {
  id: 'scale', date: '2026-01-05', recordedAt: '2026-01-05T08:00:00Z', weightKg: 80.5, bodyFatPercent: null,
}

test('profilo vuoto e seduta precedente alla prima misurazione', () => {
  assert.deepEqual(bodyAtDate(undefined, [], '2025-12-28'), { heightCm: null, ageYears: null, measurement: null })
  const profile = { birthDate: '1990-01-08', heightCm: 176.5 }
  assert.deepEqual(bodyAtDate(profile, [scale], '2025-12-28'), { heightCm: 176.5, ageYears: 35, measurement: null })
  assert.equal(bodyAtDate(profile, [scale], '2026-01-07').ageYears, 35)
  assert.equal(bodyAtDate(profile, [scale], '2026-01-08').ageYears, 36)
  assert.equal(bodyAtDate(profile, [], '1989-12-01').ageYears, null)
})

test('peso solo e correzione della stessa misurazione senza riuso della massa grassa di un altro giorno', () => {
  const earlier = { ...scale, id: 'earlier', date: '2026-01-01', bodyFatPercent: 19.5 }
  let data = applyOp({ ...emptyDiary(), bodyMeasurements: [earlier] }, { type: 'body-measurement', opId: 'added', measurement: scale })
  assert.deepEqual(bodyAtDate(null, data.bodyMeasurements!, '2026-01-08').measurement, scale)
  const corrected = { ...scale, date: '2026-01-06', weightKg: 81 }
  data = applyOp(data, { type: 'body-measurement', opId: 'corrected', measurement: corrected })
  assert.equal(data.bodyMeasurements!.length, 2)
  assert.deepEqual(bodyAtDate(null, data.bodyMeasurements!, '2026-01-05').measurement, earlier)
  assert.deepEqual(bodyAtDate(null, data.bodyMeasurements!, '2026-01-06').measurement, corrected)
})

const strength: ExercisePrescription = {
  id: 'press', exerciseId: 'press', name: 'Spinta con manubri', area: '', sets: 2, target: '8', note: '', restSeconds: 90, mode: 'reps',
  loadUnit: 'kg', comparison: { variant: '', equipment: '', loadConvention: 'single-dumbbell', perSide: true },
}
const cardio: ExercisePrescription = {
  ...strength, id: 'treadmill', exerciseId: 'treadmill', name: 'Tapis roulant', muscleGroup: 'Cardio', mode: 'seconds', sets: 1, restSeconds: 0,
}
const session: WorkoutSession = {
  id: 'session', date: '2026-01-08', startedAt: '2026-01-08T10:00:00Z', completedAt: '2026-01-08T11:06:00Z',
  day: { id: 'day', title: 'Seduta', label: 'A', subtitle: '', exercises: [strength, cardio] },
  results: { press: [{ load: '20,5', amount: '8', completed: true }, { load: '20,5', amount: '', completed: false }],
    treadmill: [{ load: '', amount: '960', completed: true }] },
}

test('66 minuti rilevati e 16 di cardio registrato nella seduta danno 50 minuti di pesi automaticamente', () => {
  const hybrid = { ...session, elapsedSeconds: 3960 }
  assert.deepEqual(sessionTiming(hybrid), {
    observedElapsedSeconds: 3960, observedCardioSeconds: 960, cardioOverlap: 'included', defaultCardioOverlap: 'included',
    weights: { seconds: 3000, source: 'observed' }, cardio: { seconds: 960, source: 'observed' },
  })
  const corrected = { ...hybrid, timingCorrection: { weightsSeconds: null, cardioSeconds: null, cardioOverlap: 'included' as const } }
  assert.deepEqual(sessionTiming(corrected).weights, { seconds: 3000, source: 'corrected' })
  const correctedCardio = { ...hybrid, timingCorrection: { weightsSeconds: null, cardioSeconds: 1200, cardioOverlap: null } }
  assert.deepEqual(sessionTiming(correctedCardio).weights, { seconds: 2760, source: 'corrected' })
})

test('pesi chiusi dopo 50 minuti, tapis di 16 minuti a parte', () => {
  const weightsOnly = { ...session, elapsedSeconds: 3000, results: { press: session.results.press! } }
  assert.deepEqual(sessionTiming(weightsOnly).weights, { seconds: 3000, source: 'observed' })
  assert.deepEqual(sessionTiming(weightsOnly).cardio, { seconds: null, source: 'unknown' })
  const weightsThenCardio = { ...session, elapsedSeconds: 3000, timingCorrection: { weightsSeconds: null, cardioSeconds: null, cardioOverlap: 'excluded' as const } }
  assert.equal(sessionTiming(weightsThenCardio).weights.seconds, 3000)
  assert.equal(sessionTiming(weightsThenCardio).cardio.seconds, 960)
  const manual = { ...weightsOnly, timingCorrection: { weightsSeconds: null, cardioSeconds: 960, cardioOverlap: 'excluded' as const } }
  assert.deepEqual(sessionTiming(manual).cardio, { seconds: 960, source: 'corrected' })
  assert.equal(sessionTiming(manual).weights.seconds, 3000)
})

test('cardio previsto, solo aggiunto in correzione o più lungo della seduta mantiene distinte le durate', () => {
  const skipped = { ...session, elapsedSeconds: 3000, results: { ...session.results, treadmill: [{ load: '', amount: '960', completed: false }] } }
  assert.equal(sessionTiming(skipped).defaultCardioOverlap, null)
  assert.deepEqual(sessionTiming(skipped).weights, { seconds: 3000, source: 'observed' })
  const manual = { ...skipped, timingCorrection: { weightsSeconds: null, cardioSeconds: 960, cardioOverlap: null } }
  assert.equal(sessionTiming(manual).cardioOverlap, null)
  assert.deepEqual(sessionTiming(manual).weights, { seconds: null, source: 'unknown' })
  const inconsistent = { ...session, elapsedSeconds: 900 }
  assert.deepEqual(sessionTiming(inconsistent).weights, { seconds: null, source: 'unknown' })
  assert.deepEqual(sessionTiming(inconsistent).cardio, { seconds: 960, source: 'observed' })
})

test('storico senza metadati e chiusura dimenticata: durata effettiva sconosciuta fino alla correzione', () => {
  const legacy = { ...session, results: { press: session.results.press! } }
  assert.equal(sessionTiming(legacy).observedElapsedSeconds, null)
  assert.deepEqual(sessionTiming(legacy).weights, { seconds: null, source: 'unknown' })
  assert.deepEqual(sessionTiming(legacy).cardio, { seconds: null, source: 'unknown' })
  const stale = { ...session, elapsedSeconds: 18000 }
  assert.equal(sessionTiming(stale).observedElapsedSeconds, 18000)
  assert.equal(sessionTiming(stale).weights.seconds, null)
  const data = applyOp({ ...emptyDiary(), sessions: [stale] }, { type: 'timing', opId: 'duration', sessionId: stale.id,
    correction: { weightsSeconds: 3000, cardioSeconds: null, cardioOverlap: null } })
  assert.deepEqual(sessionTiming(data.sessions[0]!).weights, { seconds: 3000, source: 'corrected' })
  assert.equal(sessionTiming(data.sessions[0]!).observedElapsedSeconds, 18000)
})

test('l’osservazione usa il tap di avvio e quello di chiusura anche se l’invio è tardivo', () => {
  const started = { ...session, timingStartedAt: '2026-01-08T10:00:00Z', startedAt: '2026-01-08T10:42:00Z' }
  assert.equal(measuredElapsedSeconds(started, Date.parse('2026-01-08T10:50:00Z')), 3000)
  assert.equal(measuredElapsedSeconds(session, Date.parse(session.completedAt!)), null)
  assert.equal(measuredElapsedSeconds(started, Date.parse('2026-01-08T09:00:00Z')), null)
})

test('risultati normali conservano serie saltata, corpo libero e carico mancante', () => {
  const [recorded, skipped] = session.results.press!
  const bodyweight = { ...strength, comparison: { ...strength.comparison!, loadConvention: 'bodyweight' as const } }
  const noLoad = { load: '', amount: '8', completed: true }
  assert.deepEqual(setValues(recorded!, strength.mode), { load: 20.5, amount: 8, completed: true })
  assert.equal(setValues(skipped!, strength.mode)?.completed, false)
  assert.equal(setValues(noLoad, bodyweight.mode)?.load, null)
  assert.equal(bodyweight.comparison.loadConvention, 'bodyweight')
  assert.equal(setValues(noLoad, strength.mode)?.load, null)
  assert.equal(strength.comparison!.loadConvention, 'single-dumbbell')
  assert.equal(setValues({ ...noLoad, load: '0' }, strength.mode)?.load, 0)
})
