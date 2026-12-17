import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { parseRunningProgram, runningTiming, validRunningProgram, validRunningZones } from '../src/domain/running.ts'
import { memoryStorage } from '../src/persistence/diary-store.ts'
import { RunningFailure } from '../src/persistence/running-repository.ts'
import type { RunningRepository, RunningRow } from '../src/persistence/running-repository.ts'
import { RunningStore } from '../src/persistence/running-store.ts'

const example = readFileSync(new URL('../examples/running-program.json', import.meta.url), 'utf8')
const program = () => parseRunningProgram(example)
const zones = { 1: { minBpm: 90, maxBpm: 109 }, 2: { minBpm: 110, maxBpm: 129 }, 3: { minBpm: 130, maxBpm: 149 }, 4: { minBpm: 150, maxBpm: 169 }, 5: { minBpm: 170, maxBpm: 190 } }

test('ripetute: 6 minuti di corsa, cinque recuperi e 29 minuti totali', () => {
  assert.deepEqual(runningTiming(program().workouts[0]!), {
    runSeconds: 360, recoveries: 5, recoverySeconds: 600, totalSeconds: 1740,
  })
})

test('corsa continua: una durata centrale e zero recuperi', () => {
  assert.deepEqual(runningTiming(program().workouts[1]!), {
    runSeconds: 1200, recoveries: 0, recoverySeconds: 0, totalSeconds: 1800,
  })
})

test('importazione: date locali valide e uniche, durate intere e struttura coerente', () => {
  const [first, second] = program().workouts
  assert.throws(() => parseRunningProgram('{'), /JSON valido/)
  assert.throws(() => parseRunningProgram(JSON.stringify({ ...program(), workouts: [second, second] })), /più volte/)
  assert.deepEqual(parseRunningProgram(JSON.stringify({ ...program(), workouts: [second, first] })).workouts, [first, second])
  for (const patch of [{ date: '2027-02-29' }, { warmupSeconds: 0.1 }, { cooldownSeconds: -1 }, { zone: 0 }, { estimatedKm: null }, { notes: '\u0000' }]) {
    assert.equal(validRunningProgram({ ...program(), workouts: [{ ...first, ...patch }] }), false)
  }
  assert.equal(validRunningProgram({ ...program(), workouts: [{ ...second, effort: { ...second!.effort, recoverySeconds: 10 } }] }), false)
  assert.equal(validRunningZones(zones), true)
  assert.equal(validRunningZones({ ...zones, 2: { minBpm: 109, maxBpm: 130 } }), false)
  assert.equal(validRunningZones({ ...zones, 5: null }), false)
})

test('cache offline per account, ricarica e conflitto programma senza bloccare le zone', async () => {
  const storage = memoryStorage()
  const rows = new Map<string, RunningRow>()
  let online = true
  const repository: RunningRepository = {
    async load() {
      if (!online) throw new Error('offline')
      return [...rows.values()]
    },
    async save({ id: _id, ...write }) {
      if (write.revision !== (rows.get(write.kind)?.revision ?? 0)) throw new RunningFailure('PT409')
      rows.set(write.kind, { ...write, revision: write.revision + 1 })
    },
  }
  const first = new RunningStore(repository, storage, 'first')
  const second = new RunningStore(repository, storage, 'second')
  let reloaded: RunningStore | undefined
  try {
    first.start()
    await first.synchronize()
    online = false
    assert.ok(first.save({ kind: 'program', document: program() }, 0))
    assert.ok(first.save({ kind: 'zones', document: zones }, 0))
    first.stop()
    const restored = new RunningStore(repository, storage, 'first')
    reloaded = restored
    assert.equal(restored.getSnapshot().pending, 2)
    assert.equal(second.getSnapshot().program, null)
    rows.set('program', { kind: 'program', document: { ...program(), title: 'Programma remoto' }, revision: 1 })
    online = true
    restored.start()
    await restored.synchronize()
    assert.equal(restored.getSnapshot().conflict, 'program')
    assert.equal(restored.getSnapshot().pending, 1)
    assert.deepEqual(rows.get('zones')?.document, zones)
    assert.equal(restored.getSnapshot().program?.title, program().title)
    assert.ok(await restored.resolve('program', true))
    await restored.synchronize()
    assert.equal(restored.getSnapshot().pending, 0)
    assert.equal(rows.get('program')?.revision, 2)
    assert.deepEqual(rows.get('program')?.document, program())
    restored.clearDevice()
    assert.equal(storage.get(restored.storageKey), null)
  } finally { first.stop(); second.stop(); reloaded?.stop() }
})
