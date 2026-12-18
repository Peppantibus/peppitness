import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { build } from 'vite'
import react from '@vitejs/plugin-react'
import { localDate, shiftDate } from '../src/domain/dates.ts'
import { plannedRunId } from '../src/domain/running-log.ts'
import { parseRunningProgram } from '../src/domain/running.ts'
import { appCsp, ensureChrome, openTab, pause, serveStatic } from './lib/import-browser-harness.mjs'
import { workoutChangesFixture } from './lib/workout-changes-local-fixture.mjs'
import { totp } from './lib/totp.mjs'

const directory = resolve('artifacts/running-log')
const fixture = await workoutChangesFixture()
const { config, a, b } = fixture
let chrome, server, tab
const pass = label => console.log(`PASS ${label}`)
const zones = Object.fromEntries([1, 2, 3, 4, 5].map(zone => [zone, { minBpm: 70 + zone * 20, maxBpm: 89 + zone * 20 }]))
const saveProgram = (client, document, revision, request = randomUUID()) => client.rpc('save_running_document', {
  p_kind: 'program', p_document: document, p_expected_revision: revision, p_request_id: request,
})
const saveZones = (client, document, revision) => client.rpc('save_running_document', {
  p_kind: 'zones', p_document: document, p_expected_revision: revision, p_request_id: randomUUID(),
})
const saveLog = (client, id, date, payload, revision, request = randomUUID()) => client.rpc('save_running_log', {
  p_id: id, p_date: date, p_payload: payload, p_expected_revision: revision, p_request_id: request,
})
const readLogs = client => client.from('running_logs').select('id,date,revision,payload').order('id').throwOnError()
const timeZone = 'America/Los_Angeles'
const today = localDate(new Date(), timeZone)
const monday = shiftDate(fixture.monday, -7)
const future = shiftDate(today, 1)

try {
  await mkdir(directory, { recursive: true })
  await a.client.from('user_settings').insert({ time_zone: timeZone }).throwOnError()
  const program = parseRunningProgram(await readFile('examples/running-program.json', 'utf8'))
  program.workouts[0].date = monday
  program.workouts[1].date = future
  const activation = randomUUID()
  assert.equal((await saveProgram(a.client, program, 0, activation).throwOnError()).data, 1)
  await saveZones(a.client, zones, 0).throwOnError()
  const plannedId = plannedRunId(activation, monday)

  const ownDocs = await a.client.rpc('load_running_documents').throwOnError()
  assert.equal(ownDocs.data.find(row => row.kind === 'program').activation_id, activation)
  assert.deepEqual((await b.client.rpc('load_running_documents').throwOnError()).data, [])
  const free = `free:${randomUUID()}`
  const minimal = { recordedAt: new Date().toISOString(), actual: { distanceKm: 3.24, totalSeconds: 1887 }, plan: null, zones: null }
  assert.equal((await saveLog(a.client, free, future, minimal, 0)).error?.code, '22023')
  assert.equal((await saveLog(b.client, free, monday, { ...minimal, actual: { ...minimal.actual, runSeconds: 1800, walkSeconds: 100 } }, 0)).error?.code, '22023')
  const concurrentId = plannedRunId(randomUUID(), monday)
  const concurrentPayload = { ...minimal, plan: { activationId: concurrentId.split(':')[1], programTitle: program.title, workout: program.workouts[0] } }
  const requests = [randomUUID(), randomUUID()]
  const replaced = { ...concurrentPayload, actual: { ...minimal.actual, distanceKm: 5 } }
  const results = await Promise.all(requests.map(request => saveLog(b.client, concurrentId, monday, concurrentPayload, 0, request)))
  assert.deepEqual(results.map(result => result.error?.code ?? 'ok').sort(), ['PT409', 'ok'])
  const winner = requests[results.findIndex(result => result.data === 1)]
  assert.equal((await saveLog(b.client, concurrentId, monday, replaced, 1).throwOnError()).data, 2)
  assert.equal((await saveLog(b.client, concurrentId, monday, concurrentPayload, 0, winner).throwOnError()).data, 1)
  const changedPlan = { ...replaced, plan: { ...replaced.plan, programTitle: 'Cambio da respingere' } }
  assert.equal((await saveLog(b.client, concurrentId, monday, changedPlan, 2)).error?.code, '22023')
  assert.deepEqual((await readLogs(a.client)).data, [])
  const direct = await a.client.from('running_logs').insert({ id: free, date: monday, owner_id: a.owner, payload: minimal, revision: 1 })
  assert.equal(direct.error?.code, '42501')
  const factor = await b.client.auth.mfa.enroll({ factorType: 'totp', friendlyName: 'Fixture storico corsa' })
  assert.ifError(factor.error)
  const verified = await b.client.auth.mfa.challengeAndVerify({ factorId: factor.data.id, code: totp(factor.data.totp.secret) })
  assert.ifError(verified.error)
  const aal1 = `Bearer ${b.session.access_token}`
  assert.equal((await readLogs(b.client)).data.length, 1)
  assert.deepEqual((await b.client.from('running_logs').select('id').setHeader('Authorization', aal1).throwOnError()).data, [])
  assert.equal((await saveLog(b.client, free, monday, minimal, 0).setHeader('Authorization', aal1)).error?.code, '42501')
  pass('API locale: data futura, tempi parziali, concorrenza, retry, prescrizione immutabile, MFA e isolamento degli account')

  await build({
    configFile: false, plugins: [react()], logLevel: 'silent',
    define: {
      'import.meta.env.VITE_SUPABASE_URL': JSON.stringify(config.apiUrl),
      'import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY': JSON.stringify(config.publishableKey),
    },
    build: { outDir: resolve(directory, 'dist'), emptyOutDir: true, target: 'safari16' },
  })
  server = await serveStatic({ dist: resolve(directory, 'dist'), csp: (await appCsp()).replace("connect-src 'self'", `connect-src 'self' ${config.apiUrl}`) })
  chrome = await ensureChrome()
  tab = await openTab()
  await tab.send('Page.bringToFront')
  const authKey = 'sb-' + new URL(config.apiUrl).hostname.split('.')[0] + '-auth-token'
  await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    localStorage.setItem(${JSON.stringify(authKey)},${JSON.stringify(JSON.stringify(a.session))});
    localStorage.setItem('peppitness:returning-device', '1');
  ` })
  let offline = false
  const fetchCommands = []
  tab.fetchHandlers.push(params => {
    if (!params.request.url.startsWith(config.apiUrl + '/')) return false
    const { requestId } = params
    fetchCommands.push(tab.send(offline ? 'Fetch.failRequest' : 'Fetch.continueRequest', offline ? { requestId, errorReason: 'InternetDisconnected' } : { requestId }).catch(error => error))
    return true
  })
  await tab.send('Fetch.enable', { patterns: [{ urlPattern: config.apiUrl + '/*' }] })
  const key = JSON.stringify(`peppitness:running-logs:v1:${a.owner}`)
  const queue = count => tab.until(`JSON.parse(localStorage.getItem(${key}))?.queue.length === ${count}`)
  const route = path => tab.evaluate(`location.hash = ${JSON.stringify(path)}`)
  const fill = (selector, value) => tab.evaluate(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input',{bubbles:true}));
    input.dispatchEvent(new Event('change',{bubbles:true}));
  })()`)
  const setDate = async date => {
    await tab.until('!!document.querySelector(".date-panel input")')
    await fill('.date-panel input', date)
  }
  const goOnline = async () => { offline = false; await tab.evaluate('dispatchEvent(new Event("online"))'); await queue(0) }
  const setFields = async values => {
    for (const [name, value] of Object.entries(values)) await fill(`.run-log-form [name="${name}"]`, value)
  }
  const primary = '.run-log-form button[type=submit]'
  const openForm = async () => { await tab.click('.running-card-actions button'); await tab.until('!!document.querySelector(".run-log-dialog")'); await pause(250) }
  const openManager = async () => {
    await tab.click('.section-menu-button')
    await pause(250)
    await tab.click('.section-menu button[aria-haspopup="dialog"]')
    await tab.until('!!document.querySelector("dialog[open] .running-manager")')
    await pause(250)
  }
  await tab.viewport(390, 844, true)
  await tab.navigate(server.origin + '/#/scheda', '!!document.querySelector(".date-panel input")')
  await tab.until(`JSON.parse(localStorage.getItem(${key}))?.timeZone?.zone === "${timeZone}"`)
  assert.equal(await tab.evaluate('document.querySelector(".date-panel input").value'), today)
  await setDate(monday)
  await tab.until('!!document.querySelector(".running-card-actions button") && !!document.querySelector(".workout-summary")')
  await openForm()
  assert.equal(await tab.evaluate('document.querySelector(".run-log-plan").textContent.includes("29 min") && [...document.querySelectorAll(".run-log-form input")].every(input => input.value === "")'), true)
  await tab.click(primary)
  await tab.until('document.activeElement.name === "distanceKm" && !!document.querySelector(".run-log-form [role=alert]")')
  await setFields({ distanceKm: '3,24', 'totalSeconds-min': '31', 'totalSeconds-sec': '60' })
  await tab.click(primary)
  await tab.until('document.activeElement.name === "totalSeconds-sec" && document.activeElement.inputMode === "numeric"')
  assert.match(await tab.evaluate('document.querySelector(".run-log-duration [role=alert]")?.textContent'), /0 a 59/)
  await tab.click('.run-log-optional > summary')
  await setFields({ 'totalSeconds-sec': '27', 'runSeconds-min': '12', 'runSeconds-sec': '40', 'walkSeconds-min': '18', 'walkSeconds-sec': '37', averageBpm: '150', maxBpm: '182' })
  offline = true
  await tab.evaluate('const form = document.querySelector(".run-log-form"); form.requestSubmit(); form.requestSubmit()')
  await queue(1)
  await tab.until('!!document.querySelector(".running-card .running-completed")')
  const card = await tab.evaluate('document.querySelector(".running-card").textContent')
  for (const text of ['29 min', '31:27', '9:42/km', '40,3%']) assert.ok(card.includes(text), text)
  assert.match(await tab.evaluate('document.querySelector(".week-day.selected").getAttribute("aria-label")'), /seduta prevista, corsa prevista, corsa svolta/)
  await tab.send('Page.reload')
  await setDate(monday)
  await tab.until('!!document.querySelector(".running-card .running-completed")')
  await queue(1)
  await goOnline()
  const initial = (await readLogs(a.client)).data
  assert.equal(initial.length, 1)
  assert.equal(initial[0].id, plannedId)
  assert.deepEqual(initial[0].payload.actual, { distanceKm: 3.24, totalSeconds: 1887, runSeconds: 760, walkSeconds: 1117, averageBpm: 150, maxBpm: 182 })
  assert.deepEqual(initial[0].payload.zones, zones)
  assert.deepEqual((await a.client.from('workout_sessions').select('id').throwOnError()).data, [])
  pass('Scheda: campi vuoti, errori con focus, 29 min previsti e 31:27 svolti, 9:42/km, 40,3%, doppio invio e creazione offline')

  await route('/scheda/storico/corsa')
  await tab.until('!!document.querySelector(".run-log-list button")')
  assert.match(await tab.evaluate('document.querySelector(".run-log-list button").textContent'), /3,24 km · 31:27 · 9:42\/km/)
  await tab.click('.run-log-list button')
  await pause(250)
  await tab.click('.run-log-dialog .program-actions button:first-child')
  assert.deepEqual(await tab.evaluate('[...document.querySelectorAll(".run-log-duration input")].map(input => input.value)'), ['31', '27', '12', '40', '18', '37', '', ''])
  await setFields({ notes: 'Nota aggiunta offline', exertion: '6' })
  offline = true
  await tab.click(primary)
  await queue(1)
  await tab.send('Page.reload')
  await tab.until('!!document.querySelector(".run-log-list button")')
  await tab.click('.run-log-list button')
  await tab.until('document.querySelector(".run-log-dialog")?.textContent.includes("Nota aggiunta offline")')
  await goOnline()
  assert.deepEqual((await readLogs(a.client)).data[0].payload.actual, { ...initial[0].payload.actual, notes: 'Nota aggiunta offline', exertion: 6 })
  await tab.key('Escape', 'Escape', 27)
  await tab.until('document.activeElement.matches(".run-log-list button")')
  pass('Storico: modifica offline, ricarica, sincronizzazione e mantenimento dei dati precedenti')

  const next = { ...program, title: 'Programma sostitutivo', workouts: [{ ...program.workouts[0], title: 'Nuova seduta' }, program.workouts[1]] }
  await saveProgram(a.client, next, 1).throwOnError()
  await saveZones(a.client, { ...zones, 3: { minBpm: 135, maxBpm: 145 } }, 1).throwOnError()
  await route('/scheda')
  await tab.evaluate('dispatchEvent(new Event("online"))')
  await setDate(monday)
  await tab.until('document.querySelector(".running-card h2")?.textContent === "Nuova seduta"')
  assert.match(await tab.evaluate('document.querySelector(".running-card").textContent'), /135–145 BPM/)
  assert.equal(await tab.evaluate('document.querySelector(".running-card-actions button").textContent'), 'Registra corsa svolta')
  await tab.click('.run-log-list button')
  await pause(250)
  await tab.click('.run-log-dialog .run-log-optional summary')
  assert.match(await tab.evaluate('document.querySelector(".run-log-dialog").innerText'), /130–149 BPM/)
  await tab.key('Escape', 'Escape', 27)
  pass('Cambio programma e zone: il nuovo piano resta da svolgere, lo storico conserva prescrizione e BPM originali')

  await openManager()
  assert.equal(await tab.evaluate('document.querySelector(".running-free-action").textContent'), 'Registra corsa libera')
  await tab.key('Escape', 'Escape', 27)
  await tab.until('document.activeElement.matches(".section-menu-button")')
  await setDate(today)
  await tab.until('!!document.querySelector(".running-free-action") && !document.querySelector(".running-card")')
  assert.equal(await tab.evaluate('document.body.innerText.includes("Nessuna corsa prevista")'), false)
  await tab.click('.running-free-action')
  await pause(250)
  await setFields({ distanceKm: '1.05', 'totalSeconds-min': '60', 'totalSeconds-sec': '02' })
  await tab.click(primary)
  await queue(0)
  const afterFree = (await readLogs(a.client)).data
  const freeLog = afterFree.find(row => row.id.startsWith('free:'))
  assert.deepEqual(freeLog?.payload.actual, { distanceKm: 1.05, totalSeconds: 3602 })
  assert.equal(freeLog.payload.plan, null)
  assert.equal(freeLog.date, today)
  assert.equal(afterFree.length, 2)
  assert.match(await tab.evaluate('document.querySelector(".run-log-list").textContent'), /Corsa liberaCorsa completata/)
  await setDate(future)
  await tab.until('document.querySelector(".running-card h2")?.textContent === "Fondo facile"')
  assert.equal(await tab.evaluate('!!document.querySelector(".running-card-actions button")'), false)
  await openManager()
  assert.equal(await tab.evaluate('!!document.querySelector(".running-free-action")'), false)
  await tab.key('Escape', 'Escape', 27)
  await setDate(shiftDate(future, 1))
  assert.equal(await tab.evaluate('!!document.querySelector(".running-card, .running-free-action")'), false)
  pass('Corsa libera con due soli valori dalla Scheda senza card vuota, accesso nei giorni programmati e sola consultazione futura')

  await setDate(monday)
  for (const width of [320, 390, 1440]) {
    for (const theme of ['light', 'dark']) {
      await tab.viewport(width, 940, width < 721)
      await tab.evaluate(`document.documentElement.dataset.theme = "${theme}"`)
      await openForm()
      await tab.click('.run-log-optional > summary')
      assert.equal(await tab.evaluate('document.documentElement.scrollWidth <= innerWidth && document.querySelector("dialog[open]").scrollWidth <= document.querySelector("dialog[open]").clientWidth + 1'), true)
      await tab.screenshot(resolve(directory, `form-${width}-${theme}.png`))
      await tab.key('Escape', 'Escape', 27)
      await tab.until('document.activeElement.matches(".running-card-actions button")')
      await route('/scheda/storico/corsa')
      await tab.until('document.querySelectorAll(".run-log-list button").length === 2')
      assert.equal(await tab.evaluate('document.documentElement.scrollWidth <= innerWidth'), true)
      await tab.screenshot(resolve(directory, `history-${width}-${theme}.png`))
      await route('/scheda')
      await setDate(monday)
      pass(`Layout e tastiera ${width} px ${theme}`)
    }
  }
  await route('/scheda/storico/corsa')
  await tab.until('document.querySelectorAll(".run-log-list button").length === 2')
  await tab.click('.run-log-list button:nth-child(2)')
  await tab.until('document.querySelector(".run-log-dialog")?.textContent.includes("Nota aggiunta offline")')
  await pause(250)
  await tab.click('.run-log-dialog .program-actions .danger')
  await tab.click('.run-log-dialog .program-actions .secondary')
  assert.equal(await tab.evaluate('document.querySelectorAll(".run-log-list button").length'), 2)
  await tab.click('.run-log-dialog .program-actions .danger')
  offline = true
  await tab.click('.run-log-dialog .program-actions .danger')
  await queue(1)
  await tab.send('Page.reload')
  await tab.until('document.querySelectorAll(".run-log-list button").length === 1')
  await goOnline()
  assert.equal((await readLogs(a.client)).data.find(row => row.id === plannedId).payload, null)
  assert.equal((await a.client.rpc('load_running_documents').throwOnError()).data.find(row => row.kind === 'program').document.title, next.title)
  assert.deepEqual((await b.client.from('running_logs').select('id').eq('owner_id', a.owner).throwOnError()).data, [])
  await tab.send('Fetch.disable')
  assert.deepEqual((await Promise.all(fetchCommands)).filter(result => result instanceof Error), [])
  assert.ok(tab.requests.every(url => !/^https?:/.test(url) || [server.origin, config.apiUrl].includes(new URL(url).origin)))
  assert.deepEqual(tab.errors.filter(message => !/ERR_INTERNET_DISCONNECTED|net::ERR_FAILED/.test(message)), [])
  pass('Eliminazione con conferma e ricarica offline, piano conservato, isolamento e nessuna richiesta remota')
} catch (error) {
  if (tab) {
    console.log(await tab.evaluate('document.body.innerText'))
    console.log(tab.errors)
    await tab.screenshot(resolve(directory, 'failure.png'))
  }
  throw error
} finally {
  await tab?.close()
  await server?.stop()
  await chrome?.stop()
  await fixture.cleanup()
}
