import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { build } from 'vite'
import { cycleRecapKey } from '../src/domain/cycle-recap.ts'
import { localDate, shiftDate } from '../src/domain/dates.ts'
import { proposedDose, replacementSnapshot } from '../src/domain/exercise-changes.ts'
import { mondayOf } from '../src/domain/progress.ts'
import { workoutDaysFromProgram } from '../src/domain/diary.ts'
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

async function createProgram(title, label, start, weeks, exercise = 'Chest press', future) {
  const day = (code, name) => ({
    id: randomUUID(), label: code, title: `${title} · ${code}`, note: '',
    exercises: [{ ...newPrescription(find(name)), sets: '3', repsMin: '8', repsMax: '10' }],
  })
  const program = { planId: randomUUID(), id: randomUUID(), title, guidance: '', days: [
    day(label, exercise), ...(future ? [day(future.label, future.exercise)] : []),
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
  await tab.send('Emulation.setTimezoneOverride', { timezoneId: 'America/Los_Angeles' })
  await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    localStorage.setItem('sb-127-auth-token', ${JSON.stringify(JSON.stringify(a.session))});
    const Clock = Date;
    window.Date = class extends Clock {
      constructor(...args) {
        super(...(args.length ? args : [localStorage.getItem('test-workout-instant') || (localStorage.getItem('test-workout-date') ?? ${JSON.stringify(today)}) + 'T12:00:00Z']));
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
  const liveInstant = new Date()
  const liveZone = 'Pacific/Pago_Pago'
  const liveDate = localDate(liveInstant, liveZone)
  const liveLabel = weekdays[weekdayOfDate(liveDate)].code
  const tomorrowLabel = weekdays[weekdayOfDate(shiftDate(liveDate, 1))].code
  const liveStart = shiftDate(liveDate, -6)
  const strength = await createProgram('Forza attiva', liveLabel, liveStart, 1, 'Chest press',
    liveLabel === 'Dom' ? undefined : { label: tomorrowLabel, exercise: 'Lat machine' })
  const running = await createProgram('Corsa attiva', liveLabel, liveStart, 1, 'Lat machine simile',
    liveLabel === 'Dom' ? undefined : { label: tomorrowLabel, exercise: 'Spinta con manubri' })
  await result(a.client.from('user_settings').insert({ time_zone: liveZone }))
  for (const plan of [strength, running]) await rpc('set_workout_schedule', { p_plan_id: plan.planId, p_enabled: true })
  const originalSelection = await result(a.client.from('active_plans').select('revision').single())
  await result(a.client.from('active_plans').update({ workout_plan_id: strength.planId, revision: originalSelection.revision + 1 }).eq('owner_id', a.owner))
  await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('test-workout-instant', ${JSON.stringify(liveInstant.toISOString())})` }).then(async bootstrap => {
    await tab.navigate(`${server.origin}/#/scheda`, hasProgram('Forza attiva'))
    await tab.send('Page.removeScriptToEvaluateOnNewDocument', bootstrap)
  })
  const synced = () => tab.until(`JSON.parse(localStorage.getItem(${JSON.stringify(`peppitness:diary:v2:${a.owner}`)}) || '{}').queue?.length === 0`, 'coda di seduta svuotata')
  const heading = name => `document.querySelector('.set-panel h2')?.textContent === ${JSON.stringify(name)}`
  const clickText = async (selector, label) => {
    const target = `[...document.querySelectorAll(${JSON.stringify(selector)})].find(item => item.textContent.trim() === ${JSON.stringify(label)})`
    await tab.until(`Boolean(${target})`, label)
    await tab.evaluate(`${target}.click()`)
  }
  const input = (selector, value) => tab.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
  })()`)
  const selectProgram = async name => {
    await tab.click('.daily-program-change')
    await clickText('.daily-program-option strong', name)
    await tab.until(hasProgram(name))
  }
  await tab.until('Boolean(document.querySelector(".workout-start:not(:disabled)"))')
  await tab.click('.workout-start')
  await tab.until('document.querySelector(".set-panel h2")?.textContent === "Chest press"')
  await tab.evaluate('location.hash = "/scheda"')
  await tab.until(hasProgram('Forza attiva'))
  await tab.click('.daily-program-change')
  await tab.click('.daily-program-option[aria-pressed="false"]')
  await tab.until(hasProgram('Corsa attiva'))
  await tab.click('.resume-banner')
  await tab.until('document.querySelector(".set-panel h2")?.textContent === "Chest press"')
  await tab.click('.exercise-menu-trigger')
  const replacement = '.set-panel .replacement-actions button'
  assert.equal(await tab.evaluate(`Boolean(document.querySelector('${replacement}:not(:disabled)')?.getClientRects().length)`), true,
    `${liveLabel} · riprendi Forza dal banner di Corsa: Sostituisci deve essere disponibile`)
  console.log(`PASS ${liveLabel} · ripresa di Forza da Corsa con Sostituisci disponibile`)

  await synced()
  const active = await result(a.client.from('workout_sessions').select('id,plan_id,version_id,day_id,diary_date').eq('status', 'active').single())
  assert.deepEqual([active.plan_id, active.version_id, active.day_id, active.diary_date], [strength.planId, strength.id, strength.days[0].id, liveDate])
  if (liveLabel !== 'Dom') {
    const [sourceDay, partnerDay] = workoutDaysFromProgram(strength)
    const source = sourceDay.exercises[0].snapshot, partner = partnerDay.exercises[0].snapshot
    const requestId = randomUUID()
    const outside = await a.client.rpc('apply_workout_change', { p_request_id: requestId, p_exercise_revision: find('Lat machine').revision, p_change: {
      id: requestId, sessionId: active.id, planId: strength.planId, versionId: strength.id, sourceDate: liveDate,
      sourceDayId: sourceDay.id, sourceId: source.id, timeZone: liveZone, createdAt: liveInstant.toISOString(), before: source,
      after: { ...partner, id: source.id }, cancelled: false, partner: { date: shiftDate(liveDate, 1), dayId: partnerDay.id,
        prescriptionId: partner.id, before: partner, after: { ...source, id: partner.id } },
    } })
    assert.equal(outside.error?.message, 'Invalid future occurrence')
  }
  await tab.click(replacement)
  await tab.until('Boolean(document.querySelector("dialog .wz-search input"))')
  await tab.click('dialog .wz-search input')
  await tab.send('Input.insertText', { text: 'Lat machine' })
  await clickText('dialog .wz-results button strong', 'Lat machine')
  await tab.until('Boolean(document.querySelector(".replacement-proposal"))')
  assert.equal(await tab.evaluate('document.querySelectorAll(".replacement-swap").length'), 0, 'nessuna proposta oltre la fine del ciclo di Forza')
  await clickText('.replacement-proposal .button', 'Sostituisci')
  await tab.until(heading('Lat machine'))
  const loadField = '.set-panel input[aria-label*="carico"]'
  const repsField = '.set-panel input[aria-label*="ripetizioni"]'
  const logSet = async (index, load, reps) => {
    const fields = selector => `[...document.querySelectorAll(${JSON.stringify(selector)})][${index}]`
    for (const [selector, value] of [[loadField, load], [repsField, reps]]) {
      await tab.evaluate(`${fields(selector)}.setAttribute('data-schedule-input', 'true')`)
      await input('[data-schedule-input]', value)
      await tab.evaluate('document.querySelector("[data-schedule-input]").removeAttribute("data-schedule-input")')
    }
    await tab.evaluate(`[...document.querySelectorAll('.set-panel button[aria-pressed]')].filter(el => el.classList.contains('set-check'))[${index}]?.click()`)
  }
  const finish = async () => {
    await tab.click('.session-finish')
    await tab.until('Boolean(document.querySelector(".session-finish-confirm"))')
    await tab.click('.session-finish-confirm')
    await synced()
    await clickText('dialog button', 'Fatto')
  }
  await logSet(0, '23', '7')
  await synced()
  await tab.send('Page.reload')
  await tab.until(`${heading('Lat machine')} && document.querySelector(${JSON.stringify(loadField)})?.value === '23' && document.querySelector(${JSON.stringify(repsField)})?.value === '7'`)
  await finish()
  await tab.evaluate('location.hash = "/scheda"')
  await tab.until(hasProgram('Corsa attiva'))
  await tab.click('.workout-start')
  await tab.until(heading('Lat machine simile'))
  await logSet(0, '11', '9')
  await logSet(1, '13', '5')
  await finish()
  const sessions = await result(a.client.from('workout_sessions').select('id,plan_id,version_id,day_id,status,cycle_start,cycle_weeks'))
  assert.equal(sessions.length, 2)
  const runSession = sessions.find(item => item.plan_id === running.planId)
  assert.deepEqual([runSession.version_id, runSession.day_id], [running.id, running.days[0].id])
  assert.ok(sessions.every(item => item.status === 'completed' && item.cycle_start === liveStart && item.cycle_weeks === 1))
  assert.ok(sessions.some(item => item.id === active.id))
  const allSets = await result(a.client.from('workout_set_logs').select('session_id,load,amount,completed,exercise_id').order('set_index'))
  // La UI propone il carico della serie precedente anche sulle righe ancora vuote.
  assert.ok(allSets.filter(row => !row.completed).every(row => row.amount === null))
  const sets = allSets.filter(row => row.completed)
  assert.equal(sets.length, 3)
  assert.deepEqual(sets.filter(row => row.session_id === active.id).map(row => [row.load, row.amount, row.completed, row.exercise_id]), [[23, 7, true, find('Lat machine').id]])
  assert.deepEqual(sets.filter(row => row.session_id === runSession.id).map(row => [row.load, row.amount, row.completed, row.exercise_id]),
    [[11, 9, true, find('Lat machine simile').id], [13, 5, true, find('Lat machine simile').id]])
  const [changeRow, ...duplicateChanges] = await result(a.client.from('workout_changes').select('change_doc'))
  assert.equal(duplicateChanges.length, 0)
  assert.deepEqual([changeRow.change_doc.sessionId, changeRow.change_doc.planId, changeRow.change_doc.versionId, changeRow.change_doc.partner],
    [active.id, strength.planId, strength.id, null])
  console.log('PASS reload e DB: Forza 23 kg × 7, Corsa 11 kg × 9 e 13 kg × 5; una sostituzione e tre serie')
  for (const [program, count] of [[running, '2'], [strength, '1']]) {
    await tab.evaluate('location.hash = "/scheda"')
    await tab.until(hasProgram(running.title))
    if (program === strength) await selectProgram(program.title)
    await tab.evaluate('location.hash = "/scheda/progressi"')
    await tab.until(`JSON.stringify([...document.querySelectorAll('.progress-tile strong')].slice(0,2).map(el => el.textContent)) === ${JSON.stringify(JSON.stringify(['1', count]))}`)
  }
  await tab.evaluate('location.hash = "/scheda/storico"')
  await tab.until('document.querySelectorAll(".workout-history-current").length === 2')
  for (const [id, name] of [[active.id, strength.title], [runSession.id, running.title]]) {
    await tab.until(`document.querySelector('a[href*="${id}"]')?.closest('section[aria-label]')?.getAttribute('aria-label') === ${JSON.stringify(name)}`)
  }
  await result(a.client.from('user_settings').update({ time_zone: 'Pacific/Kiritimati', revision: 2 }).eq('owner_id', a.owner))
  const transport = createDiaryTransport(a.client, a.owner)
  for (const [program, count] of [[strength, 1], [running, 2]]) {
    const key = cycleRecapKey(program.planId, { start: liveStart, weeks: 1 })
    await tab.evaluate(`localStorage.setItem('test-workout-instant', ${JSON.stringify(shiftDate(liveDate, 1) + 'T12:00:00Z')}); location.hash = '/scheda/fine-ciclo/${program.planId}'`)
    await tab.send('Page.reload')
    await tab.until('Boolean(document.querySelector(".cycle-finish-program:not(:disabled)"))')
    await tab.click('.cycle-finish-program')
    await tab.until(`Boolean(document.querySelector('.cycle-end-actions a[href*="archivio"]'))`)
    await tab.click('.cycle-end-actions a[href*="archivio"]')
    await tab.until('Boolean(document.querySelector(".cycle-deck"))')
    await tab.until(`[...document.querySelectorAll('.cycle-deck dt')].some(item => item.textContent === 'Serie completate' && item.nextElementSibling.textContent === '${count}')`)
    const recap = (await transport.loadAll(AbortSignal.timeout(15_000))).data.cycleRecaps[key]
    assert.deepEqual([recap.title, recap.report.sessions, recap.report.sets], [program.title, 1, count])
  }
  console.log('PASS Storico separato, Progressi 1/1 e 1/2, Wrapped salvati con gli stessi totali')

  // Il resto dello scenario usa la selezione originaria e date future.
  await result(a.client.from('user_settings').update({ time_zone: 'Europe/Rome', revision: 3 }).eq('owner_id', a.owner))
  await result(a.client.from('active_plans').update({ workout_plan_id: force.planId, revision: originalSelection.revision + 2 }).eq('owner_id', a.owner))
  await tab.evaluate(`localStorage.removeItem('test-workout-instant'); localStorage.removeItem(${JSON.stringify(`peppitness:plans:v1:${a.owner}:giorno`)}); location.hash = "/scheda"`)
  await tab.send('Page.reload')
  await tab.until(hasProgram('Forza'))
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
  const thursday = shiftDate(monday, 3)
  await display(thursday, 'Forza')
  await tab.until('Boolean(document.querySelector("#rest-day-title"))')
  await selectProgram('Corsa')
  const offset = new Intl.DateTimeFormat('en', { timeZone: 'Europe/Rome', timeZoneName: 'longOffset' })
    .formatToParts(new Date(thursday + 'T12:00:00Z')).find(part => part.type === 'timeZoneName').value.slice(3)
  const midnight = shiftDate(thursday, 1) + 'T00:00:00' + offset
  const beforeMidnight = thursday + 'T23:59:59' + offset
  await tab.evaluate(`localStorage.setItem('test-workout-instant', ${JSON.stringify(beforeMidnight)}); window.dispatchEvent(new Event('focus'))`)
  await tab.send('Page.reload')
  await tab.until(hasProgram('Corsa'))
  const foreground = await openTab()
  try {
    await foreground.send('Page.bringToFront')
    await tab.until('document.hidden')
    await tab.evaluate(`localStorage.setItem('test-workout-instant', ${JSON.stringify(midnight)})`)
    await tab.send('Page.bringToFront')
    await tab.until(hasProgram('Forza'), 'scadenza della scelta al ritorno in primo piano')
  } finally { await foreground.close() }
  await tab.evaluate(`localStorage.setItem('test-workout-instant', ${JSON.stringify(beforeMidnight)}); window.dispatchEvent(new Event('focus'))`)
  await tab.until(hasProgram('Corsa'))
  await tab.evaluate(`localStorage.setItem('test-workout-instant', ${JSON.stringify(midnight)})`)
  await tab.until(hasProgram('Forza'), 'scadenza del programma manuale dal timer, senza focus', 750)
  console.log('PASS scadenza della scelta a mezzanotte Europe/Rome con app aperta e timer reale, senza focus')
  await tab.evaluate('localStorage.removeItem("test-workout-instant")')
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

  // Il caso richiesto sul confine 12/13 dicembre, con variazione a scheda aperta.
  const decemberYear = Number(today.slice(0, 4)) + Number(today.slice(5) >= '12-12')
  const dec12 = `${decemberYear}-12-12`, dec13 = shiftDate(dec12, 1)
  const dayLabel = value => weekdays[weekdayOfDate(value)].code
  const december = await createProgram('Forza dicembre', dayLabel(dec12), shiftDate(dec12, -27), 4)
  const successor = await createProgram('Ciclo dicembre', dayLabel(dec13), dec13, 2, 'Spinta con manubri',
    { label: dayLabel(dec12), exercise: 'Lat machine' })
  await rpc('set_workout_schedule', { p_plan_id: december.planId, p_enabled: true })
  await rpc('set_workout_schedule', { p_plan_id: successor.planId, p_enabled: true })
  for (const plan of [force, run]) {
    const selection = await result(a.client.from('active_plans').select('revision').single())
    if (plan === force) await result(a.client.from('active_plans').update({ workout_plan_id: december.planId, revision: selection.revision + 1 }).eq('owner_id', a.owner))
    await rpc('set_workout_schedule', { p_plan_id: plan.planId, p_enabled: false })
  }
  const futurePlan = await result(a.client.from('workout_plans').select('id').eq('name', 'Nuovo ciclo').single())
  await rpc('set_workout_schedule', { p_plan_id: futurePlan.id, p_enabled: false })
  await tab.evaluate(`localStorage.setItem('test-workout-date', ${JSON.stringify(dec12)}); location.hash = '/scheda'`)
  await tab.send('Page.reload')
  await tab.until(hasProgram(december.title))
  assert.equal(await noChange(), true)
  await display(dec13, successor.title)
  assert.equal(await noChange(), true)
  await display(dec12, december.title)
  await tab.evaluate('location.hash = "/scheda/programmi"')
  const successorCard = `[...document.querySelectorAll('.program-card')].find(card => card.querySelector('h2').textContent === ${JSON.stringify(successor.title)})`
  await tab.until(`Boolean(${successorCard}?.querySelector('.program-edit'))`)
  await tab.evaluate(`${successorCard}.querySelector('.program-edit').click()`)
  await tab.until('Boolean(document.querySelector(".wz-date input"))')
  await input('.wz-date input', dec12)
  await tab.click('.wizard-next')
  await tab.until('Boolean(document.querySelector(".wz-week button:last-child"))')
  await tab.click('.wz-week button:last-child')
  await tab.until('Boolean(document.querySelector(".wizard-save"))')
  await tab.click('.wizard-save')
  await tab.until('Boolean(document.querySelector("a.wizard-next"))')
  await tab.click('a.wizard-next')
  await display(dec12, december.title)
  assert.equal(await noChange(), false)
  await selectProgram(successor.title)
  await tab.until(`document.querySelector('#workout-title')?.textContent.includes(${JSON.stringify(successor.title + ' · ' + dayLabel(dec12))})`)
  await tab.evaluate('location.hash = "/scheda/programmi"')
  await tab.until(`Boolean(${successorCard}?.querySelector('.program-options'))`)
  await tab.evaluate(`${successorCard}.querySelector('.program-options').click()`)
  await clickText('dialog button strong', 'Rimuovi dalla pianificazione')
  await tab.until(`${successorCard}?.querySelector('.program-follow')?.textContent === 'Segui'`)
  assert.equal((await result(a.client.from('workout_plans').select('schedule_enabled').eq('id', successor.planId).single())).schedule_enabled, false)
  await tab.evaluate('location.hash = "/scheda"')
  await display(dec12, december.title)
  assert.equal(await noChange(), true)
  assert.equal((await result(a.client.from('workout_sessions').select('id').eq('status', 'completed'))).length, 2)
  console.log('PASS 12/13 dicembre: passaggio consecutivo, sovrapposizione di un giorno dopo modifica, rimozione e storico preservato')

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
  assert.equal((await result(a.client.from('workout_cycle_interruptions').select('plan_id').eq('plan_id', other.planId).single())).plan_id, other.planId)
  await tab.evaluate(`localStorage.setItem('test-workout-date', ${JSON.stringify(today)}); location.hash = "/scheda"`)
  await tab.send('Page.reload')
  const resume = '.resume-banner, .rest-active-resume, .plan-empty a[href="#/scheda/seduta"]'
  await tab.until(`Boolean(document.querySelector(${JSON.stringify(resume)}))`)
  await tab.click(resume)
  await tab.until(heading('Spinta con manubri'))
  assert.equal((await diary.loadAll(signal())).data.sessions.filter(item => item.completedAt).length, 2)
  console.log('PASS sostituzioni della seconda scheda e rimozione dalla pianificazione senza perdita della seduta')
} finally {
  await tab?.close(); await chrome?.stop(); await server?.stop(); await cleanup()
}
