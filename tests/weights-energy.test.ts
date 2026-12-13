import assert from 'node:assert/strict'
import test from 'node:test'
import { weightsEnergy } from '../src/domain/weights-energy.ts'
import type { BodyMeasurement } from '../src/domain/body-data.ts'
import type { ExercisePrescription, WorkoutSession } from '../src/domain/types.ts'

const press: ExercisePrescription = {
  id: 'prescription-1', exerciseId: 'press', name: 'Pressa', area: '', sets: 1, target: '10', note: '',
  restSeconds: 90, mode: 'reps', loadUnit: 'kg', comparison: { variant: '', equipment: '', loadConvention: 'total', perSide: false },
}
const plank: ExercisePrescription = {
  ...press, id: 'prescription-2', exerciseId: 'plank', name: 'Plank', mode: 'seconds',
  comparison: { variant: '', equipment: '', loadConvention: 'bodyweight', perSide: false },
}
const treadmill: ExercisePrescription = { ...plank, id: 'prescription-3', exerciseId: 'treadmill', name: 'Tapis roulant' }
const set = (load: string, amount: string, completed = true) => ({ load, amount, completed })
const session: WorkoutSession = {
  id: 'session', date: '2026-01-08', startedAt: '2026-01-08T10:00:00Z', completedAt: '2026-01-08T10:50:00Z',
  elapsedSeconds: 3000, day: { id: 'day', title: 'Full body', label: 'A', subtitle: '', exercises: [press, plank] },
  results: { [press.id]: [set('80', '10')], [plank.id]: [set('', '30')] },
}
const scale: BodyMeasurement = {
  id: 'scale', date: session.date, recordedAt: '2026-01-08T08:00:00Z', weightKg: 80, bodyFatPercent: null,
}
const weighed = { bodyMeasurements: [scale] }
const expected = { method: 'met', activeKcal: 175, grossMet: 3.5, weightKg: 80, seconds: 3000 }
const hybrid = {
  ...session, elapsedSeconds: 3960, completedAt: '2026-01-08T11:06:00Z',
  day: { ...session.day, exercises: [...session.day.exercises, treadmill] },
  results: { ...session.results, [treadmill.id]: [set('', '960')] },
}

test('80 kg per 50 min: 245 kcal lorde meno 70 a riposo = 175 attive', () => {
  assert.deepEqual(weightsEnergy(session, weighed), expected)
  assert.deepEqual(weightsEnergy(hybrid, weighed), expected)
  const partialMinute = weightsEnergy({ ...session, elapsedSeconds: 3015 }, weighed)
  assert.equal(partialMinute.activeKcal, 175.875)
})

test('solo cardio ha zero kcal di pesi anche senza pesata; un diario vuoto o aperto resta senza stima', () => {
  assert.deepEqual(weightsEnergy({ ...hybrid, results: { [treadmill.id]: [set('', '960')] } }, {}), { method: 'cardio-only', activeKcal: 0 })
  for (const results of [{}, { [press.id]: [set('10', '8', false)], [press.exerciseId]: [set('50', '10')] }]) {
    const energy = weightsEnergy({ ...session, results }, weighed)
    assert.ok(energy.method === null && energy.reason.includes('serie completata'))
    assert.equal(energy.activeKcal, null)
  }
  const open = weightsEnergy({ ...hybrid, completedAt: undefined }, weighed)
  assert.ok(open.method === null && open.reason.includes('aperta'))
})

test('tempo sconosciuto nello storico, chiusura dimenticata o cardio non separabile', () => {
  for (const elapsedSeconds of [5 * 3600, 960, 800]) {
    const energy = weightsEnergy({ ...hybrid, elapsedSeconds }, weighed)
    assert.ok(energy.method === null && energy.reason.includes('durata'))
  }
  const legacy = { ...hybrid, day: { ...hybrid.day, exercises: [press, plank, { ...treadmill, mode: 'reps' as const }] } }
  assert.equal(weightsEnergy(legacy, weighed).activeKcal, null)
})

test('storico con orari compatibili e pesata datata recupera la stima anche col tapis', () => {
  const legacy = { ...hybrid, elapsedSeconds: undefined }
  assert.deepEqual(weightsEnergy(legacy, weighed), expected)
  const noWeight = weightsEnergy(legacy, {})
  assert.ok(noWeight.method === null && noWeight.missingWeight && noWeight.reason.includes('pesata'))
  const invalid = { ...legacy, completedAt: '2026-01-08T10:16:10Z' }
  assert.ok(weightsEnergy(invalid, weighed).activeKcal === null, 'L’intervallo al netto del tapis è più corto del plank registrato')
  const noInputs = weightsEnergy(invalid, {})
  assert.ok(noInputs.method === null && noInputs.missingWeight && noInputs.reason.includes('durata'))
})

test('solo peso, profilo completo, prima pesata futura e correzione della pesata storica', () => {
  const profile = { heightCm: 178, birthDate: '1990-06-01' }
  const future = { ...scale, id: 'later', date: '2026-01-09', weightKg: 100 }
  for (const view of [{}, { bodyProfile: profile }, { bodyMeasurements: [future] }]) {
    const energy = weightsEnergy(session, view)
    assert.ok(energy.method === null && energy.reason.includes('pesata'))
  }
  const full = { bodyProfile: profile, bodyMeasurements: [future, { ...scale, weightKg: 78, bodyFatPercent: 20 }] }
  const bench = { ...press, id: 'prescription-4', exerciseId: 'bench', name: 'Panca con manubri',
    comparison: { ...press.comparison!, loadConvention: 'single-dumbbell' as const } }
  const fullBody = { ...session, day: { ...session.day, exercises: [press, bench, plank] },
    results: { ...session.results, [bench.id]: [set('18', '12')] } }
  assert.equal(weightsEnergy(fullBody, full).activeKcal, 170.625)
  assert.deepEqual(weightsEnergy(session, { ...full, bodyMeasurements: [{ ...scale, bodyFatPercent: 20 }] }), expected)
  const older = weightsEnergy(session, { ...weighed, bodyProfile: { ...profile, birthDate: '1966-01-08' } })
  assert.ok(older.method === null && older.reason.includes('età'))
})

test('il MET copre anche plank e manubri: unità, peso del singolo attrezzo e lato non moltiplicano le kcal', () => {
  for (const [loadUnit, load] of [['kg', '4,5359237'], ['lb', '10'], ['kg', '0'], ['kg', '']] as const) {
    for (const loadConvention of ['total', 'single-dumbbell'] as const) {
      for (const perSide of [true, false]) {
        const exercise = { ...press, loadUnit, comparison: { ...press.comparison!, loadConvention, perSide } }
        const mixed = { ...session, day: { ...session.day, exercises: [exercise, plank] },
          results: { ...session.results, [press.id]: [set(load, '10'), set('999', '', false)] } }
        assert.deepEqual(weightsEnergy(mixed, weighed), expected)
      }
    }
  }
})

test('il riferimento richiede più esercizi svolti e ripetizioni compatibili: i secondi e le serie saltate non bastano', () => {
  for (const results of [
    { ...session.results, [plank.id]: [set('', '30', false)] },
    { ...session.results, [press.id]: [set('90', '2')], [plank.id]: [set('', '10')] },
  ]) {
    const energy = weightsEnergy({ ...session, results }, weighed)
    assert.ok(energy.method === null && energy.reason.includes('8–15'))
  }
})
