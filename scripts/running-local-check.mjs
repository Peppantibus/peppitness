import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { build } from 'vite'
import react from '@vitejs/plugin-react'
import { shiftDate } from '../src/domain/dates.ts'
import { parseRunningProgram } from '../src/domain/running.ts'
import { workoutChangesFixture } from './lib/workout-changes-local-fixture.mjs'
import { appCsp, ensureChrome, openTab, pause, serveStatic } from './lib/import-browser-harness.mjs'

const directory = resolve('artifacts/running')
const fixture = await workoutChangesFixture()
let chrome, server, tab
const pass = label => console.log(`PASS ${label}`)
const save = (client, document, revision, request = randomUUID()) => client.rpc('save_running_document', {
  p_kind: 'program', p_document: document, p_expected_revision: revision, p_request_id: request,
})

try {
  await mkdir(directory, { recursive: true })
  const { config, a, b } = fixture
  const program = parseRunningProgram(await readFile('examples/running-program.json', 'utf8'))
  const monday = shiftDate(fixture.monday, 7), tuesday = shiftDate(monday, 1)
  program.workouts[0].date = tuesday
  program.workouts[1].date = monday
  const path = resolve(directory, 'fixture.json')
  const invalidPath = resolve(directory, 'invalid.json')
  await writeFile(path, JSON.stringify(program))
  await writeFile(invalidPath, JSON.stringify({ ...program, workouts: [program.workouts[0], program.workouts[0]] }))
  const invalid = await save(b.client, { ...program, workouts: [{ ...program.workouts[0], date: '2027-02-29' }] }, 0)
  assert.equal(invalid.error?.code, '22023')
  const receipt = randomUUID()
  assert.equal((await save(b.client, program, 0, receipt).throwOnError()).data, 1)
  assert.equal((await save(b.client, { ...program, title: 'Revisione di prova' }, 1).throwOnError()).data, 2)
  assert.equal((await save(b.client, program, 0, receipt).throwOnError()).data, 1)
  assert.equal((await save(b.client, { ...program, title: 'Esempio diverso' }, 0, receipt)).error?.code, '22023')
  assert.equal((await save(b.client, program, 1)).error?.code, 'PT409')
  assert.deepEqual((await a.client.from('running_documents').select('kind').eq('owner_id', b.owner).throwOnError()).data, [])
  const direct = await a.client.from('running_documents').insert({ owner_id: a.owner, kind: 'program', document: program, revision: 1 })
  assert.equal(direct.error?.code, '42501')
  pass('API locale: data invalida, revisioni, retry idempotente dopo sostituzione, RLS e divieto di scrittura diretta')

  await build({
    configFile: false, plugins: [react()], logLevel: 'silent',
    define: {
      'import.meta.env.VITE_SUPABASE_URL': JSON.stringify(config.apiUrl),
      'import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY': JSON.stringify(config.publishableKey ?? config.publicKey),
    },
    build: { outDir: resolve(directory, 'dist'), emptyOutDir: true, target: 'safari16' },
  })
  server = await serveStatic({ dist: resolve(directory, 'dist'), csp: (await appCsp()).replace("connect-src 'self'", `connect-src 'self' ${config.apiUrl}`) })
  chrome = await ensureChrome()
  tab = await openTab()
  await tab.send('Page.bringToFront')
  const authKey = 'sb-' + new URL(config.apiUrl).hostname.split('.')[0] + '-auth-token'
  const now = Date.parse(`${monday}T23:30:00Z`)
  await tab.send('Emulation.setTimezoneOverride', { timezoneId: 'America/Los_Angeles' })
  await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
    const NativeDate = Date, boot = performance.now()
    class FixtureDate extends NativeDate {
      constructor(...args) { super(...(args.length ? args : [FixtureDate.now()])) }
      static now() { return ${now} + performance.now() - boot }
    }
    window.Date = FixtureDate
    localStorage.setItem(${JSON.stringify(authKey)}, ${JSON.stringify(JSON.stringify({ ...a.session, expires_at: now / 1000 + 3600 }))})
    localStorage.setItem('peppitness:returning-device', '1')
  })()` })
  const key = JSON.stringify(`peppitness:running:v1:${a.owner}`)
  const saved = () => tab.until(`JSON.parse(localStorage.getItem(${key}))?.known && JSON.parse(localStorage.getItem(${key})).queue.length === 0`)
  const openManager = async () => {
    await tab.click('.section-menu-button')
    await pause(250)
    await tab.click('.section-menu button[aria-haspopup="dialog"]')
    await tab.until('!!document.querySelector("dialog[open] .running-manager")')
    await pause(250)
  }
  let offline = false
  const fetchCommands = []
  tab.fetchHandlers.push(params => {
    if (!params.request.url.startsWith(config.apiUrl + '/')) return false
    const { requestId } = params
    fetchCommands.push(tab.send(offline ? 'Fetch.failRequest' : 'Fetch.continueRequest', offline ? { requestId, errorReason: 'InternetDisconnected' } : { requestId }).catch(error => error))
    return true
  })
  await tab.send('Fetch.enable', { patterns: [{ urlPattern: config.apiUrl + '/*' }] })
  await tab.viewport(390, 844, true)
  await tab.navigate(server.origin + '/#/scheda', '!!document.querySelector(".running-free-action")')
  await saved()
  assert.equal(await tab.evaluate('document.querySelector(".date-panel input").value'), tuesday)
  await openManager()
  await tab.setFiles('.running-file', [invalidPath])
  await tab.until('document.querySelector(".running-error")?.textContent.includes("più volte")')
  await tab.setFiles('.running-file', [path])
  await tab.until('!!document.querySelector(".running-preview-list")')
  assert.equal(await tab.evaluate('document.querySelector(".running-preview-list").textContent.includes("29 min")'), true)
  assert.deepEqual((await a.client.from('running_documents').select('kind').throwOnError()).data, [])
  await pause(300)
  await tab.click('.running-manager .button.primary')
  await tab.until('document.querySelector(".running-card h2")?.textContent === "Sei ripetute brevi"')
  await saved()
  assert.equal(await tab.evaluate('document.querySelector(".running-intervals strong").textContent'), '6 ripetute da 1 min')
  assert.equal(await tab.evaluate('document.querySelector(".running-intervals small").textContent'), '2 min di recupero tra le ripetute')
  assert.equal(await tab.evaluate('!!document.querySelector(".rest-day, .workout-summary, .daily-program")'), false)
  assert.equal(await tab.evaluate('document.querySelector(".rest-day-options > summary").textContent'), 'Aggiungi allenamento')
  assert.equal(await tab.evaluate('document.querySelector(".rest-day-options").open'), false)
  await tab.click('.rest-day-options > summary')
  assert.equal(await tab.evaluate('!!document.querySelector(".rest-day-actions .free-workout-choice")'), true)
  assert.equal(await tab.evaluate('!!document.querySelector(".rest-day-actions .day-swap-open")'), true)
  await tab.click('.rest-day-sessions > summary')
  await tab.click('.rest-day-session-list button')
  await tab.until('document.querySelector(".workout-return-rest")?.textContent === "Torna alla corsa"')
  await tab.click('.workout-return-rest')
  await tab.until('!!document.querySelector(".rest-day-options:not([open])") && !document.querySelector(".workout-summary")')
  assert.equal(await tab.evaluate('document.querySelector(".week-day.selected").getAttribute("aria-label").includes("corsa prevista")'), true)
  pass('Browser: fuso Roma su dispositivo Los Angeles, anteprima senza scritture, ripetute da 29 minuti e opzioni forza nel menu')

  await openManager()
  await tab.click('.running-manager .segmented button:last-child')
  for (let zone = 1; zone <= 5; zone++) {
    for (const [field, value] of [['min', 70 + zone * 20], ['max', 89 + zone * 20]]) {
      await tab.evaluate(`(() => {
        const input = document.querySelector('input[name="${field}-${zone}"]')
        input.value = ${value}
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })()`)
    }
  }
  offline = true
  await tab.click('.running-manager button[type=submit]')
  await tab.until('document.querySelector(".running-card").textContent.includes("130–149 BPM")')
  await tab.send('Page.reload')
  await tab.until('document.querySelector(".running-card")?.textContent.includes("130–149 BPM")')
  assert.equal(await tab.evaluate(`JSON.parse(localStorage.getItem(${key})).queue.length`), 1)
  offline = false
  await tab.evaluate('dispatchEvent(new Event("online"))')
  await saved()
  assert.deepEqual((await a.client.from('running_documents').select('kind').order('kind').throwOnError()).data.map(row => row.kind), ['program', 'zones'])
  pass('Browser: zone configurate offline, ricaricate dalla cache e sincronizzate con Supabase')

  await tab.click('.week-day:nth-child(1)')
  await tab.until('document.querySelector(".running-card h2")?.textContent === "Fondo facile" && !!document.querySelector(".workout-summary")')
  assert.match(await tab.evaluate('document.querySelector(".week-day.selected").getAttribute("aria-label")'), /seduta prevista, corsa prevista/)
  assert.match(await tab.evaluate('document.querySelector(".running-phases").textContent'), /RecuperiNessuno/)
  assert.equal(await tab.evaluate('document.querySelector(".morning-entry").nextElementSibling.matches(".running-card")'), true)
  pass('Browser: cambio data, zero recuperi, corsa e forza insieme con indicatori accessibili')

  await tab.click('.week-day:nth-child(2)')
  await tab.until('!!document.querySelector(".running-card .running-intervals")')
  for (const width of [320, 390, 1440]) {
    for (const theme of ['light', 'dark']) {
      await tab.viewport(width, 940, width < 721)
      await tab.evaluate(`document.documentElement.dataset.theme = "${theme}"; document.querySelector(".running-card").scrollIntoView({ block: "center" })`)
      await pause(250)
      assert.equal(await tab.evaluate('document.documentElement.scrollWidth <= innerWidth'), true)
      await tab.screenshot(resolve(directory, `card-${width}-${theme}.png`))
      await openManager()
      await tab.setFiles('.running-file', [path])
      await tab.until('!!document.querySelector(".running-preview-list")')
      assert.equal(await tab.evaluate('document.querySelector("dialog[open]").scrollWidth <= document.querySelector("dialog[open]").clientWidth + 1'), true)
      await tab.screenshot(resolve(directory, `import-${width}-${theme}.png`))
      await tab.key('Escape', 'Escape', 27)
      await tab.until('!document.querySelector("dialog[open]")')
      assert.equal(await tab.evaluate('document.activeElement.matches(".section-menu-button")'), true)
      pass(`Layout ${width} px ${theme} con card, anteprima, Escape e ripristino del focus`)
    }
  }
  await openManager()
  await tab.evaluate('location.hash = "/dieta"')
  await tab.until('document.querySelector("h1")?.textContent.includes("La tua dieta")')
  assert.equal(await tab.evaluate('!!document.querySelector(".running-card, .running-free-action, .week-day-mark.is-running")'), false)
  await tab.evaluate('location.hash = "/scheda"')
  await tab.until('!!document.querySelector(".running-card")')
  assert.equal(await tab.evaluate('!!document.querySelector("dialog[open] .running-manager")'), false)
  await tab.send('Fetch.disable')
  assert.deepEqual((await Promise.all(fetchCommands)).filter(result => result instanceof Error), [])
  assert.ok(tab.requests.every(url => !/^https?:/.test(url) || [server.origin, config.apiUrl].includes(new URL(url).origin)))
  assert.deepEqual(tab.errors.filter(message => !/ERR_INTERNET_DISCONNECTED|net::ERR_FAILED/.test(message)), [])
  pass('Dieta senza indicatori corsa, zero errori inattesi e nessuna richiesta remota')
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
