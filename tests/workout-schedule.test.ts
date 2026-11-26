import assert from 'node:assert/strict'
import test from 'node:test'
import { cycleRecapKey } from '../src/domain/cycle-recap.ts'
import type { ProgramCycle, SavedProgram } from '../src/domain/programs.ts'
import { workoutSchedule } from '../src/domain/workout-schedule.ts'

function program(id: string, cycle: ProgramCycle | null, labels: string[], scheduleEnabled?: boolean): SavedProgram {
  const versionId = `${id}-version`
  return {
    plan: { id, name: id, cycle, activeVersionId: versionId, archivedAt: null, revision: 1, scheduleEnabled },
    version: { id: versionId, planId: id, number: 1, revision: 1, status: 'published', title: id, guidance: '' },
    document: { planId: id, id: versionId, title: id, guidance: '', days: labels.map(label => ({ id: `${id}-${label}`, title: `${id} ${label}`, label, note: '', exercises: [] })) },
  }
}

const forza = program('Forza', { start: '2026-11-15', weeks: 4 }, ['Lun'])
const corsa = program('Corsa', { start: '2026-12-01', weeks: 4 }, ['Mar'], true)
const next = program('Successivo', { start: '2026-12-13', weeks: 2 }, ['Mer'], true)
const none = new Set<string>()

test('cicli in successione, giorno di fine incluso e passaggio dalla data di inizio', () => {
  const last = workoutSchedule(forza, [next], '2026-12-12', '2026-12-12', null, none)
  assert.equal(last.workout, forza)
  assert.deepEqual(last.options, [])
  const handover = workoutSchedule(forza, [next], '2026-12-13', '2026-12-13', null, none)
  assert.equal(handover.workout, next)
  assert.deepEqual(handover.options, [])
  const sameDate = program('Stesso giorno', { start: '2026-12-12', weeks: 2 }, ['Sab'], true)
  assert.equal(workoutSchedule(forza, [sameDate], '2026-12-12', '2026-12-12', null, none).options.length, 2)
  assert.deepEqual(workoutSchedule(forza, [sameDate], '2026-12-13', '2026-12-13', null, none).options, [])
})

test('durante la sovrapposizione suggerisce la seduta settimanale e applica la scelta solo oggi', () => {
  const monday = workoutSchedule(forza, [corsa], '2026-12-07', '2026-12-07', null, none)
  assert.equal(monday.workout, forza)
  const tuesday = workoutSchedule(forza, [corsa], '2026-12-08', '2026-12-08', null, none)
  assert.equal(tuesday.workout, corsa)
  assert.deepEqual(tuesday.options.map(option => option.workout.plan.id), ['Forza', 'Corsa'])
  const choice = { date: '2026-12-08', planId: 'Forza' }
  assert.equal(workoutSchedule(forza, [corsa], '2026-12-08', '2026-12-08', choice, none).workout, forza)
  assert.equal(workoutSchedule(forza, [corsa], '2026-12-15', '2026-12-15', choice, none).workout, corsa)
  assert.deepEqual(workoutSchedule(forza, [corsa], '2026-12-08', '2026-12-09', choice, none).options, [])
})

test('bozze, schede solo salvate, cicli conclusi e programmi rimossi non contano per lo scambio', () => {
  const saved = program('Solo salvato', corsa.plan.cycle!, ['Mar'])
  const unscheduled = program('Rimosso', corsa.plan.cycle!, ['Mar'], false)
  const draft = program('Bozza', corsa.plan.cycle!, ['Mar'], true)
  draft.plan.activeVersionId = null
  const result = workoutSchedule(unscheduled, [corsa, saved, draft], '2026-12-08', '2026-12-08', null, none)
  assert.equal(result.workout, corsa)
  assert.deepEqual(result.options, [])
  const closed = new Set([cycleRecapKey(corsa.plan.id, corsa.plan.cycle!)])
  assert.equal(workoutSchedule(forza, [corsa], '2026-12-08', '2026-12-08', null, closed).workout, forza)
  const legacy = program('Scheda precedente', null, ['A'])
  assert.equal(workoutSchedule(legacy, [corsa], '2026-11-20', '2026-11-20', null, none).workout, legacy)
})
