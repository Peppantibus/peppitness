import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { formatRunClock, freeRunId, parseRunActual, plannedRunId, runMetrics, validRunLog } from '../src/domain/running-log.ts'
import type { RunActual, RunLog } from '../src/domain/running-log.ts'
import { parseRunningProgram } from '../src/domain/running.ts'
import { memoryStorage } from '../src/persistence/diary-store.ts'
import { RunningFailure } from '../src/persistence/running-repository.ts'
import { RunLogStore } from '../src/persistence/running-log-store.ts'
import type { RunLogRepository, RunLogRow } from '../src/persistence/running-log-repository.ts'

const example = parseRunningProgram(readFileSync(new URL('../examples/running-program.json', import.meta.url), 'utf8'))
const workout = example.workouts[0]!
const today = workout.date
const runInput = (values: Partial<Record<keyof RunActual, string>>) => parseRunActual(field => values[field] ?? '')
const mandatory = { distanceKm: '3,24', totalSeconds: '31:27' }
const actual = { distanceKm: 3.24, totalSeconds: 1887 }
const log = (activationId = crypto.randomUUID()): RunLog => ({
  id: plannedRunId(activationId, workout.date), date: workout.date, recordedAt: new Date().toISOString(),
  plan: { activationId, programTitle: example.title, workout }, zones: null, actual,
})

test('ritrascrizione Garmin: accetta dieci secondi residui e calcola il passo e la quota corso', () => {
  const parsed = runInput({ ...mandatory, runSeconds: '12:40', walkSeconds: '18:37', averageBpm: '150', maxBpm: '182' })
  assert.deepEqual(parsed.errors, {})
  assert.deepEqual(parsed.actual, { ...actual, runSeconds: 760, walkSeconds: 1117, averageBpm: 150, maxBpm: 182 })
  const metrics = runMetrics(parsed.actual)
  assert.equal(formatRunClock(metrics.paceSeconds), '9:42')
  assert.equal(new Intl.NumberFormat('it-IT', { maximumFractionDigits: 1 }).format(metrics.runPercent!), '40,3')
})

test('dati minimi, secondi e zero esplicito senza dedurre i valori assenti', () => {
  const minimal = runInput({ distanceKm: '3.24', totalSeconds: '1:01:07' })
  assert.deepEqual(minimal, { actual: { distanceKm: 3.24, totalSeconds: 3667 }, errors: {} })
  assert.equal(runMetrics(minimal.actual).runPercent, undefined)
  assert.equal(runInput({ ...mandatory, runSeconds: '00:00' }).actual.runSeconds, 0)
  assert.equal(runMetrics({ ...actual, runSeconds: 0 }).runPercent, 0)
  assert.equal(validRunLog(log()), true)
  assert.equal(validRunLog({ ...log(), actual: { ...actual, runSeconds: null } }), false)
  assert.equal(validRunLog({ ...log(), id: freeRunId() }), false)
})

test('validazione dei campi, frequenze ordinate e limiti dei tempi', () => {
  for (const [field, values] of [
    ['distanceKm', { distanceKm: '0' }], ['totalSeconds', { totalSeconds: '1:60' }],
    ['runSeconds', { runSeconds: '32:00' }], ['walkSeconds', { runSeconds: '12:40', walkSeconds: '19:37' }],
    ['longestSeconds', { runSeconds: '0', longestSeconds: '0:01' }], ['longestSeconds', { longestSeconds: '40' }],
    ['maxBpm', { averageBpm: '182', maxBpm: '150' }], ['exertion', { exertion: '11' }],
  ] as const) {
    assert.ok(runInput({ ...mandatory, ...values }).errors[field])
  }
})

test('creazione, modifica e cancellazione offline, isolamento e nuova attivazione nella stessa data', async () => {
  const storage = memoryStorage()
  const remote = new Map<string, RunLogRow>()
  let online = false
  const repository: RunLogRepository = {
    async load() { if (!online) throw new Error('offline'); return [...remote.values()] },
    async save({ id, date, revision, log }) {
      if (revision !== (remote.get(id)?.revision ?? 0)) throw new RunningFailure('PT409')
      remote.set(id, { id, date, revision: revision + 1, log })
    },
  }
  const stores: RunLogStore[] = []
  function open(owner = 'one') {
    const store = new RunLogStore(repository, storage, owner)
    store.start()
    stores.push(store)
    return store
  }
  const first = log()
  const second = log()
  try {
    let device = open()
    device.cacheTimeZone('America/Los_Angeles', 1)
    assert.ok(device.create(first, today))
    assert.equal(device.create({ ...first }, today), false)
    assert.equal(device.create(second, '2026-01-01'), false)
    device.stop()
    device = open()
    assert.equal(device.getSnapshot().timeZone, 'America/Los_Angeles')
    assert.equal(device.getSnapshot().entries[0]?.log.id, first.id)
    assert.equal(open('two').getSnapshot().entries.length, 0)
    assert.ok(device.create(second, today))
    assert.ok(device.update(first.id, first.date, { ...actual, notes: 'Correzione' }, 1, today))
    device.stop()
    device = open()
    assert.equal(device.getSnapshot().entries.find(entry => entry.log.id === first.id)?.log.actual.notes, 'Correzione')
    assert.ok(device.remove(first.id, first.date, 2, today))
    device.stop()
    device = open()
    assert.deepEqual(device.getSnapshot().entries.map(entry => entry.log.id), [second.id])
    online = true
    await device.synchronize()
    assert.equal(device.getSnapshot().pending, 0)
    assert.equal(remote.get(first.id)?.log, null)
    assert.deepEqual(remote.get(second.id)?.log, second)
    assert.ok(device.create(first, today))
    await device.synchronize()
    assert.equal(remote.get(first.id)?.revision, 4)
    device.clearDevice()
    assert.equal(storage.get(device.storageKey), null)
  } finally { stores.forEach(store => store.stop()) }
})

test('conflitto per seduta, scelta locale conserva la prescrizione già salvata online', async () => {
  const base = log()
  const remote = { ...base, recordedAt: '2027-01-12T12:00:00.000Z' }
  let saved: RunLogRow = { id: base.id, date: base.date, log: remote, revision: 1 }
  const store = new RunLogStore({
    async load() { return [saved] },
    async save(write) {
      if (write.revision !== saved.revision) throw new RunningFailure('PT409')
      saved = { ...write, revision: write.revision + 1 }
    },
  }, memoryStorage(), 'owner')
  store.start()
  try {
    assert.ok(store.create({ ...base, actual: { ...actual, notes: 'Valori locali' } }, today))
    await store.synchronize()
    const conflict = store.getSnapshot().conflict
    assert.ok(conflict)
    assert.equal(store.getSnapshot().entries[0]?.log.actual.notes, 'Valori locali')
    assert.ok(await store.resolve(conflict, true))
    await store.synchronize()
    assert.equal(saved.log?.recordedAt, remote.recordedAt)
    assert.equal(saved.log?.actual.notes, 'Valori locali')
    assert.equal(store.getSnapshot().conflict, null)
  } finally { store.stop() }
})
