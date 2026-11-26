import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { build } from 'vite'
import { shiftDate } from '../src/domain/dates.ts'
import { proposedDose, replacementSnapshot } from '../src/domain/exercise-changes.ts'
import { mondayOf } from '../src/domain/progress.ts'
import { newPrescription, programPayload } from '../src/domain/programs.ts'
import { weekdayOfDate, weekdays } from '../src/domain/weekly.ts'
import { createDiaryTransport, sessionFromRow } from '../src/persistence/diary-repository.ts'
import { appCsp, ensureChrome, openTab, serveStatic } from './lib/import-browser-harness.mjs'
import { workoutChangesFixture } from './lib/workout-changes-local-fixture.mjs'

const { config, a, b, today, find, cleanup } = await workoutChangesFixture()
const monday = shiftDate(mondayOf(today), 7)
const forceEnd = shiftDate(monday, 13)
const runEnd = shiftDate(monday, 20)
const nextStart = shiftDate(runEnd, 1)
const result = async request => {
  const { data, error } = await request
  assert.ifError(error)
  return data
}
const rpc = (method, args) => result(a.client.rpc(method, args))

async function createProgram(title, label, start, weeks) {
  const prescription = { ...newPrescription(find('Chest press')), sets: '3', repsMin: '8', repsMax: '10' }
  const program = { planId: randomUUID(), id: randomUUID(), title, guidance: '', days: [
    { id: randomUUID(), label, title: `${title} · ${label}`, note: '', exercises: [prescription] },
  ] }
  await rpc('save_workout_draft', { ...programPayload(program), p_expected_revision: 0 })
  await rpc('publish_workout_version', { p_version_id: program.id, p_expected_revision: 1, p_expected_plan_revision: 1 })
  await result(a.client.from('workout_plans').update({ cycle_start: start, cycle_weeks: weeks, revision: 3 }).eq('id', program.planId))
  return program
}

let chrome, tab, server
try {
  const force = await createProgram('Forza', 'Lun', shiftDate(monday, -14), 4)
  const run = await createProgram('Corsa', 'Mar', monday, 3)
  await createProgram('Ciclo successivo', 'Lun', nextStart, 2)
  const savedOnly = await createProgram('Solo salvato', 'Mar', monday, 3)
  await result(a.client.from('active_plans').update({ workout_plan_id: force.planId, revision: 2 }).eq('owner_id', a.owner))
  assert.equal((await b.client.rpc('set_workout_schedule', { p_plan_id: run.planId, p_enabled: true })).error?.code, '42501')
  assert.ok((await a.client.from('workout_plans').update({ schedule_enabled: true }).eq('id', run.planId)).error)

  const apiPort = new URL(config.apiUrl).port
  const localPort = { name: 'workout-schedule-local-port', transform(source, id) {
    if (!id.replaceAll('\\', '/').endsWith('/src/auth/config.ts') || apiPort === '54321') return
    const changed = source.replace(/parsed\.port\s*===\s*['"]54321['"]/, `parsed.port === '${apiPort}'`)
    assert.notEqual(changed, source)
    return changed
  } }
  const out = resolve('artifacts/workout-schedule/app')
  await build({ configFile: false, envFile: false, plugins: [localPort, react()], logLevel: 'warn',
    define: { 'import.meta.env.VITE_SUPABASE_URL': JSON.stringify(config.apiUrl), 'import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY': JSON.stringify(config.publishableKey) },
    build: { outDir: out, emptyOutDir: true, target: 'safari16' } })
  server = await serveStatic({ dist: out, csp: (await appCsp()).replace(/connect-src ([^;]+)/, `connect-src $1 ${config.apiUrl}`) })
  chrome = await ensureChrome(); tab = await openTab()
  await tab.viewport(390, 844, true)
  await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    localStorage.setItem('sb-127-auth-token', ${JSON.stringify(JSON.stringify(a.session))});
    const Clock = Date;
    window.Date = class extends Clock {
      constructor(...args) {
        super(...(args.length ? args : [Clock.parse((localStorage.getItem('test-workout-date') ?? ${JSON.stringify(today)}) + 'T12:00:00Z')]));
      }
    };
  ` })
  const hasProgram = name => `document.querySelector('.daily-program > p')?.textContent === ${JSON.stringify(name)}`
  const display = async (date, name) => {
    await tab.evaluate(`localStorage.setItem('test-workout-date', ${JSON.stringify(date)}); window.dispatchEvent(new Event('focus'))`)
    try {
      await tab.until(hasProgram(name), `Scheda del ${date} · ${name}`)
      assert.equal(await tab.evaluate('document.querySelectorAll(".daily-program").length'), 1)
    } catch (error) {
      console.error(JSON.stringify(await tab.evaluate(`({ date: new Date().toISOString(), programs: [...document.querySelectorAll('.daily-program, .workout-program-name, #workout-title')].map(el => el.outerHTML), view: document.querySelector('main')?.innerText, plans: Object.keys(localStorage).filter(key => key.startsWith('peppitness:plans:')).map(key => {
        const item = JSON.parse(localStorage[key]); return { preferred: item.workout?.plan.name, scheduled: item.plannedWorkouts?.map(workout => ({ plan: workout.plan.name, days: workout.document.days.map(day => day.label), cycle: workout.plan.cycle, enrolled: workout.plan.scheduleEnabled })) };
      }) })`), null, 2))
      throw error
    }
  }
  const noChange = () => tab.evaluate('!document.querySelector(".daily-program-change")')
  const scheduleFromList = async title => {
    const card = `[...document.querySelectorAll('.program-card')].find(row => row.querySelector('h2').textContent === ${JSON.stringify(title)})`
    await tab.until(`Boolean(${card}?.querySelector('.program-follow'))`)
    assert.match(await tab.evaluate(`${card}.querySelector('.program-follow').textContent`), /^Programma dal /)
    await tab.evaluate(`${card}.querySelector('.program-follow').click()`)
    await tab.until(`${card}?.textContent.includes('In programma')`)
  }
  await tab.navigate(`${server.origin}/#/scheda`, hasProgram('Forza'))
  assert.equal(await noChange(), true)
  await tab.evaluate('location.hash = "/scheda/programmi"')
  await scheduleFromList('Corsa')
  await scheduleFromList('Ciclo successivo')
  const scheduledPlan = await result(a.client.from('workout_plans').select('schedule_enabled,revision').eq('id', run.planId).single())
  assert.equal(scheduledPlan.schedule_enabled, true)
  assert.equal((await rpc('set_workout_schedule', { p_plan_id: run.planId, p_enabled: true })).revision, scheduledPlan.revision)
  assert.equal((await result(a.client.from('workout_plans').select('schedule_enabled').eq('id', savedOnly.planId).single())).schedule_enabled, null)
  await tab.evaluate(`[...document.querySelectorAll('.program-card')].find(card => card.querySelector('h2').textContent === 'Ciclo successivo').querySelector('.program-edit').click()`)
  await tab.until('Boolean(document.querySelector("#wizard-name"))')
  await tab.evaluate(`(() => {
    const name = document.querySelector('#wizard-name');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(name, 'Nuovo ciclo');
    name.dispatchEvent(new Event('input', { bubbles: true }));
  })()`)
  await tab.click('.wizard-next')
  await tab.until('Boolean(document.querySelector(".wz-week button:last-child"))')
  await tab.click('.wz-week button:last-child')
  await tab.until('Boolean(document.querySelector(".wizard-save"))')
  await tab.click('.wizard-save')
  await tab.until('Boolean(document.querySelector("a.wizard-next"))')
  assert.equal(await tab.evaluate(`[...Object.keys(localStorage)].filter(key => /^peppitness:plans:v1:[^:]+$/.test(key))
    .some(key => JSON.parse(localStorage[key]).plannedWorkouts?.some(item => item.plan.name === 'Nuovo ciclo'))`), true)
  await tab.evaluate('location.hash = "/scheda"')
  await display(shiftDate(monday, -1), 'Forza')
  assert.equal(await noChange(), true)
  console.log('PASS programmi futuri iscritti da Programmi senza cambiare la selezione attuale')

  await display(monday, 'Forza')
  assert.equal(await tab.evaluate('document.querySelector("#workout-title").textContent.includes("Forza · Lun")'), true)
  await display(shiftDate(monday, 1), 'Corsa')
  assert.equal(await tab.evaluate('document.querySelector("#workout-title").textContent.includes("Corsa · Mar")'), true)
  assert.equal(await tab.evaluate('document.querySelectorAll(".week-day-mark.is-planned").length'), 2)
  await tab.click('.daily-program-change')
  assert.deepEqual(await tab.evaluate('[...document.querySelectorAll(".daily-program-option strong")].map(label => label.textContent)'), ['Forza', 'Corsa'])
  await tab.click('.daily-program-option[aria-pressed="false"]')
  await tab.until(hasProgram('Forza'))
  await tab.send('Page.reload')
  await tab.until(hasProgram('Forza'))
  assert.equal((await result(a.client.from('active_plans').select('workout_plan_id').single())).workout_plan_id, force.planId)
  assert.deepEqual(await result(a.client.from('workout_cycle_interruptions').select('plan_id')), [])
  await display(shiftDate(monday, 8), 'Corsa')
  await tab.evaluate('location.hash = "/scheda/storico"')
  await tab.until('document.querySelectorAll(".workout-history-current").length === 2')
  console.log('PASS suggerimento settimanale, calendario unito, scelta al giorno e due cicli nello Storico attuale')

  await tab.evaluate('location.hash = "/scheda"')
  await display(forceEnd, 'Forza')
  assert.equal(await noChange(), false)
  await display(shiftDate(forceEnd, 1), 'Corsa')
  assert.equal(await noChange(), true)
  await display(runEnd, 'Corsa')
  await display(nextStart, 'Nuovo ciclo')
  assert.equal(await noChange(), true)
  assert.equal(await tab.evaluate('document.documentElement.scrollWidth <= innerWidth'), true)
  await tab.evaluate('location.hash = "/scheda/programmi"')
  await tab.until(`Boolean(document.querySelector('[href="#/scheda/fine-ciclo/${run.planId}"]'))`)
  await tab.click(`[href="#/scheda/fine-ciclo/${run.planId}"]`)
  await tab.until('document.querySelector(".cycle-end-program")?.textContent.includes("Corsa")')
  assert.deepEqual(tab.errors, [])
  console.log('PASS fine inclusa, passaggio senza sovrapposizione e fine ciclo precedente raggiungibile da Programmi')

  const other = await createProgram('Seduta contemporanea', weekdays[weekdayOfDate(today)].code, today, 2)
  const diary = createDiaryTransport(a.client, a.owner)
  const signal = () => AbortSignal.timeout(15_000)
  const session = sessionFromRow(await diary.start({ sessionId: randomUUID(), versionId: other.id, dayId: other.days[0].id, date: today, timeZone: 'Europe/Rome' }, signal())).session
  const source = session.day.exercises[0]
  const exercise = find('Spinta con manubri')
  const opId = randomUUID()
  const change = { id: opId, sessionId: session.id, planId: other.planId, versionId: other.id, sourceDate: today, sourceDayId: session.day.id, sourceId: source.id,
    before: source.snapshot, after: replacementSnapshot(source.snapshot, exercise, proposedDose(source.snapshot, exercise)), partner: null,
    timeZone: 'Europe/Rome', createdAt: new Date().toISOString(), cancelled: false }
  const operation = { type: 'change', opId, sessionId: session.id, change, exerciseRevision: exercise.revision }
  await assert.rejects(() => diary.change(operation, signal()))
  await rpc('set_workout_schedule', { p_plan_id: other.planId, p_enabled: true })
  await diary.change(operation, signal())
  const logged = (await diary.loadAll(signal())).data.sessions.find(item => item.id === session.id)
  assert.equal(logged?.day.exercises[0].exerciseId, exercise.id)
  assert.equal(logged?.planId, other.planId)
  await rpc('set_workout_schedule', { p_plan_id: other.planId, p_enabled: false })
  assert.equal((await result(a.client.from('workout_cycle_interruptions').select('plan_id').single())).plan_id, other.planId)
  console.log('PASS sostituzioni della seconda scheda e rimozione dalla pianificazione senza perdita della seduta')
} finally {
  await tab?.close(); await chrome?.stop(); await server?.stop(); await cleanup()
}
