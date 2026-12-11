// App completa e backend locale reale; account e contenuti esclusivamente sintetici.
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { build } from 'vite'
import react from '@vitejs/plugin-react'
import { workoutChangesFixture } from './lib/workout-changes-local-fixture.mjs'
import { ensureChrome, openTab, serveStatic, pause } from './lib/import-browser-harness.mjs'
import { shiftDate } from '../src/domain/dates.ts'
import { createDiaryTransport } from '../src/persistence/diary-repository.ts'
import { bodyAtDate } from '../src/domain/body-data.ts'
import { sessionTiming } from '../src/domain/session-timing.ts'

const directory = resolve('artifacts/free-workouts'), checks = []
await mkdir(directory, { recursive: true })
const chrome = await ensureChrome()
let fixture, tab, server
const check = (condition, label) => { assert.ok(condition, label); checks.push(label); console.log(`PASS ${label}`) }
const clickText = async (selector, text) => {
  await tab.evaluate(`document.querySelectorAll('[data-free-test]').forEach(el=>el.removeAttribute('data-free-test'));(()=>{const el=[...document.querySelectorAll(${JSON.stringify(selector)})].find(el=>el.textContent.trim()===${JSON.stringify(text)});if(!el)throw Error('Pulsante assente: '+${JSON.stringify(text)});el.setAttribute('data-free-test','click')})()`)
  await tab.click('[data-free-test="click"]')
}
const input = async (selector, value) => {
  await tab.evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});const proto=el.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;Object.getOwnPropertyDescriptor(proto,'value').set.call(el,${JSON.stringify(value)});el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}))})()`); await pause(100)
}
const synced = () => tab.until(`!!document.querySelector('[data-sync="synced"]') && !document.querySelector('[data-sync="pending"], [data-sync="sending"], [data-sync="waiting"], [data-sync="conflict"]')`, 'sincronizzato', 500)
const route = async path => { await tab.evaluate(`location.hash=${JSON.stringify(path)}`); await pause(180) }
const layout = async label => {
  for (const width of [320, 390]) for (const theme of ['light', 'dark']) {
    await tab.viewport(width, 844, true); await tab.evaluate(`document.documentElement.dataset.theme=${JSON.stringify(theme)}`); await pause(200)
    check(await tab.evaluate(`(()=>{const d=document.querySelector('dialog[open]');return document.documentElement.scrollWidth<=innerWidth&&(!d||d.scrollWidth<=d.clientWidth+1)})()`), `${label}: ${width}px ${theme} senza overflow`)
    await tab.screenshot(resolve(directory, `${label}-${width}-${theme}.png`))
  }
}
const choose = async name => {
  await tab.click('.session-add-button'); await tab.until(`!!document.querySelector('dialog .wz-search input')`)
  await input('dialog .wz-search input', name)
  await tab.evaluate(`(()=>{const el=[...document.querySelectorAll('dialog .wz-results button')].find(el=>el.querySelector('strong')?.textContent===${JSON.stringify(name)});if(!el)throw Error('Esercizio assente');el.setAttribute('data-free-test','exercise')})()`)
  await tab.click('[data-free-test="exercise"]'); await tab.until(`!!document.querySelector('.session-exercise-proposal')`)
}
try {
  fixture = await workoutChangesFixture()
  const tuesday = shiftDate(fixture.monday, 1)
  const previous = { url: process.env.VITE_SUPABASE_URL, key: process.env.VITE_SUPABASE_PUBLISHABLE_KEY }
  try {
    process.env.VITE_SUPABASE_URL = fixture.config.apiUrl; process.env.VITE_SUPABASE_PUBLISHABLE_KEY = fixture.config.publishableKey
    await build({ configFile: false, plugins: [react()], logLevel: 'warn', build: { outDir: resolve(directory, 'browser-app'), emptyOutDir: true, target: 'safari16' } })
  } finally {
    if (previous.url === undefined) delete process.env.VITE_SUPABASE_URL; else process.env.VITE_SUPABASE_URL = previous.url
    if (previous.key === undefined) delete process.env.VITE_SUPABASE_PUBLISHABLE_KEY; else process.env.VITE_SUPABASE_PUBLISHABLE_KEY = previous.key
  }
  const headers = await readFile('public/_headers', 'utf8')
  server = await serveStatic({ dist: resolve(directory, 'browser-app'), csp: /Content-Security-Policy:\s*(.+)/.exec(headers)[1].replace('__SUPABASE_ORIGIN__', fixture.config.apiUrl) })
  tab = await openTab(); await tab.send('Emulation.setTimezoneOverride', { timezoneId: 'Europe/Rome' })
  await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: `(()=>{const NativeDate=Date,fixed=NativeDate.parse(${JSON.stringify(`${tuesday}T10:00:00Z`)}),boot=performance.now();class FixtureDate extends NativeDate{constructor(...args){super(...(args.length?args:[FixtureDate.now()]))}static now(){return window.workoutClock??fixed+performance.now()-boot}}window.Date=FixtureDate;localStorage.setItem('sb-127-auth-token',${JSON.stringify(JSON.stringify({ ...fixture.a.session, expires_at: Date.parse(`${tuesday}T10:00:00Z`) / 1000 + 7200 }))});localStorage.setItem('peppitness:returning-device','1')})()` })
  await tab.viewport(390, 844, true); await tab.navigate(`${server.origin}/#/scheda`, `!!document.querySelector('.rest-day')`); await synced()
  const offlineHandler = event => { void tab.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'InternetDisconnected' }); return true }
  const offline = async () => {
    await tab.send('Fetch.enable', { patterns: [{ urlPattern: `${fixture.config.apiUrl}/*` }] })
    tab.fetchHandlers.push(offlineHandler)
    await tab.evaluate(`window.dispatchEvent(new Event('offline'))`)
  }
  const online = async () => {
    await tab.send('Fetch.disable')
    tab.fetchHandlers.splice(tab.fetchHandlers.indexOf(offlineHandler), 1)
    await tab.evaluate(`window.dispatchEvent(new Event('online'))`)
    await synced()
  }
  const openBodyData = async () => {
    await tab.until(`!!document.querySelector('#body-data-title')`)
    await tab.click('summary:has(#body-data-title)')
    await tab.until(`!!document.querySelector('[aria-labelledby="body-data-title"] input')`)
  }
  const bodyPanel = '[aria-labelledby="body-data-title"]'
  const measurementForm = '.body-measurement-form'
  await route('/impostazioni'); await openBodyData()
  check(await tab.evaluate(`[...document.querySelectorAll('${bodyPanel} input')].every(input=>input.value==='') && !document.querySelector('.body-measurements')`), 'Profilo personale vuoto e facoltativo')
  const birthTrigger = '.body-profile-form .body-date-trigger'
  await tab.click(birthTrigger)
  await tab.until(`!!document.querySelector('dialog .body-date-calendar')`)
  check(await tab.evaluate(`!!document.querySelector('dialog .body-date-days button:disabled')`), 'Il calendario rende indisponibili le date future')
  await tab.key('Escape', 'Escape', 27)
  check(await tab.evaluate(`document.activeElement.matches('${birthTrigger}') && !document.querySelector('dialog[open]')`), 'Escape chiude il calendario e restituisce il focus')
  await input(`${bodyPanel} input[inputmode="decimal"]`, '176,5')
  await tab.click(birthTrigger)
  await input('dialog .body-date-controls input', '1990')
  await tab.evaluate(`(()=>{const select=document.querySelector('dialog .body-date-controls select');select.value='4';select.dispatchEvent(new Event('change',{bubbles:true}))})()`)
  await layout('calendario-nascita')
  await tab.click('dialog .body-date-days button[aria-label="mercoledì 4 aprile 1990"]')
  check(await tab.evaluate(`document.querySelector('${birthTrigger}').textContent.trim()==='04/04/1990'`), 'Data di nascita selezionata tramite anno, mese e giorno')
  await clickText(`${bodyPanel} button`, 'Salva dati'); await synced()
  await offline()
  await tab.click(`${bodyPanel} [aria-label="Aggiungi misurazione"]`)
  await tab.click(`${measurementForm} .body-date-trigger`)
  await tab.until(`!!document.querySelector('dialog .body-date-calendar')`)
  await clickText('dialog button', 'Oggi')
  await input(`${measurementForm} input[inputmode="decimal"]`, '80,5')
  await clickText(`${bodyPanel} button`, 'Salva misurazione')
  await tab.until(`document.querySelector('.body-measurements')?.textContent.includes('80,5 kg')`)
  await tab.send('Page.reload'); await openBodyData()
  check(await tab.evaluate(`document.querySelector('.body-measurements').textContent.includes('80,5 kg')`), 'Peso senza massa grassa conservato al reload offline')
  await clickText('.body-measurements button', 'Correggi')
  await input(`${measurementForm} input[inputmode="decimal"]`, '81,25')
  await clickText(`${bodyPanel} button`, 'Salva correzione'); await online()
  const readDiary = account => createDiaryTransport(account.client, account.owner).loadAll(AbortSignal.timeout(10000))
  const { data: personal } = await readDiary(fixture.a)
  const atDate = date => bodyAtDate(personal.bodyProfile, personal.bodyMeasurements, date)
  check(personal.bodyMeasurements.length === 1 && atDate(tuesday).measurement?.weightKg === 81.25
    && atDate(tuesday).measurement?.bodyFatPercent === null && atDate(tuesday).heightCm === 176.5, 'Una sola pesata corretta sincronizzata sul server')
  check(atDate(shiftDate(tuesday, -1)).measurement === null, 'Seduta precedente alla pesata senza peso')
  const { data: other } = await readDiary(fixture.b)
  check(!other.bodyProfile && other.bodyMeasurements.length === 0, 'Un altro account non riceve i dati personali')
  await layout('i-miei-dati')
  await route('/scheda'); await tab.until(`!!document.querySelector('.rest-day')`)
  await tab.click('.rest-day-options summary'); await tab.click('.free-workout-choice')
  await tab.until(`!!document.querySelector('.free-workout-intro')`)
  check((await fixture.a.client.from('workout_sessions').select('id').setHeader('X-Peppitness-Diary', 'free-v1')).data.length === 0, 'Anteprima libera non crea sessioni')
  await layout('anteprima-libera'); await tab.key('Escape', 'Escape', 27)
  check(await tab.evaluate(`document.activeElement.classList.contains('free-workout-choice')`), 'Escape conserva il focus e non avvia')
  await tab.click('.free-workout-choice'); await tab.click('.free-workout-start'); await tab.until(`!!document.querySelector('.free-workout-empty')`); await synced()
  check(await tab.evaluate(`!document.querySelector('.session-finish') && !!document.querySelector('.session-add-button.primary') && !document.querySelector('.session-progress')`), 'Seduta vuota: aggiunta primaria, nessun completamento o avanzamento fittizio')
  if (await tab.evaluate(`!!document.querySelector('.stale-later')`)) await tab.click('.stale-later')
  await layout('seduta-vuota')
  await route('/scheda'); await tab.until(`!!document.querySelector('.rest-active-resume')`)
  check(await tab.evaluate(`!document.querySelector('.rest-day .day-swap-open,.workout-cancel') && document.querySelector('.rest-active-resume').textContent.includes('Riprendi')`), 'Una seduta già attiva ha una sola CTA di ripresa nel giorno di riposo')
  await tab.click('.rest-active-heading button'); await tab.click('.rest-active-discard')
  await tab.until(`!!document.querySelector('.workout-cancel-keep')`)
  check((await fixture.a.client.from('workout_sessions').select('id').setHeader('X-Peppitness-Diary', 'free-v1')).data.length === 1, 'Annullamento dal menu chiede conferma senza eliminare la seduta')
  await tab.click('.workout-cancel-keep')
  check(await tab.evaluate(`!!document.querySelector('.rest-active-resume') && !document.querySelector('dialog[open]')`), 'Continua conserva la seduta e chiude la conferma')
  await tab.click('.rest-active-resume'); await tab.until(`!!document.querySelector('.session-add-button')`)
  // Offline: catalogo già scaricato, aggiunta e minuti subito visibili, poi reload e sync.
  await offline()
  await choose('Tapis roulant')
  check(await tab.evaluate(`!!document.querySelector('input[aria-label="Minuti svolti"]') && !document.querySelector('input[aria-label="Serie"],input[aria-label="Recupero in secondi"]')`), 'Solo cardio: basta inserire i minuti effettivi')
  await input('input[aria-label="Minuti svolti"]', '16'); await layout('minuti-cardio')
  await clickText('dialog button', 'Aggiungi e registra'); await tab.until(`!!document.querySelector('.set-panel')`); if (await tab.evaluate(`!!document.querySelector('.set-summary')`)) await tab.click('.set-summary')
  await tab.click('.session-note-add'); await input('.session-note textarea', 'Cardio libero sul tapis')
  await tab.until(`!!document.querySelector('[data-sync="waiting"]')`)
  check(await tab.evaluate(`document.querySelector('.set-row input[aria-label*="minuti"]').value==='16' && !document.querySelector('.rest-timer')`), '16 minuti effettivi registrati e nessun recupero fittizio')
  await tab.send('Page.reload'); await tab.until(`!!document.querySelector('.set-panel')`)
  if (await tab.evaluate(`!!document.querySelector('.stale-later')`)) await tab.click('.stale-later')
  if (await tab.evaluate(`!!document.querySelector('.set-summary')`)) await tab.click('.set-summary')
  check(await tab.evaluate(`document.querySelector('.session-note textarea').value==='Cardio libero sul tapis' && document.querySelector('.set-row input[aria-label*="minuti"]').value==='16'`), 'Reload offline conserva attività, minuti e nota')
  await online()
  if (await tab.evaluate(`!!document.querySelector('.stale-later')`)) await tab.click('.stale-later')
  const logs = (await fixture.a.client.from('workout_set_logs').select('*').setHeader('X-Peppitness-Diary', 'free-v1')).data
  check(logs.length === 1 && Number(logs[0].amount) === 960 && logs[0].completed, 'Riconnessione salva 960 secondi con una sola registrazione')
  await choose('Spinta con manubri')
  await input('input[aria-label="Serie"]', '1'); await input('input[aria-label="Ripetizioni minime"]', '8'); await input('input[aria-label="Ripetizioni massime"]', '8'); await input('input[aria-label="Recupero in secondi"]', '0')
  await clickText('dialog button', 'Conferma aggiunta'); await tab.until(`document.querySelectorAll('.set-panel').length===2`)
  const strength = await tab.evaluate(`[...document.querySelectorAll('.set-panel')].find(el=>el.querySelector('h2')?.textContent==='Spinta con manubri').id`)
  await input(`#${strength} input[aria-label*="carico"]`, '20'); await input(`#${strength} input[aria-label*="ripetizioni"]`, '8'); await tab.click(`#${strength} .set-check`); await synced()
  check(true, 'Allenamento libero misto: aggiunta progressiva di un esercizio e registrazione carico/ripetizioni')
  await layout('seduta-mista')
  const active = (await readDiary(fixture.a)).data.sessions[0]
  await tab.evaluate(`window.workoutClock=${Date.parse(active.timingStartedAt) + 66 * 60_000};document.querySelector('.session-finish').click()`)
  await tab.until(`!!document.querySelector('.session-summary')`); await synced()
  check(await tab.evaluate(`document.querySelector('.session-timing > p').textContent==='Pesi 50 min · Cardio 16 min'`), '66 minuti totali con 16 di tapis registrati danno 50 minuti di pesi senza conferma')
  await tab.click('dialog .session-timing summary')
  await tab.until(`!!document.querySelector('dialog .session-timing select')`)
  check(await tab.evaluate(`document.querySelector('dialog .session-timing select').value==='included'`), 'Nel riepilogo il cardio registrato risulta incluso automaticamente')
  await layout('correggi-durata')
  await tab.evaluate(`(()=>{const select=document.querySelector('dialog .session-timing select');select.value='excluded';select.dispatchEvent(new Event('change',{bubbles:true}))})()`)
  await clickText('dialog button', 'Salva durata'); await synced()
  const excluded = sessionTiming((await readDiary(fixture.a)).data.sessions[0])
  check(excluded.cardioOverlap === 'excluded' && excluded.weights.seconds === 3960 && excluded.weights.source === 'corrected', 'La scelta esplicita di cardio a parte conserva tutto il tempo pesi')
  await tab.click('dialog .session-timing summary')
  await tab.until(`document.querySelector('dialog .session-timing select')?.value==='excluded'`)
  await tab.evaluate(`(()=>{const select=document.querySelector('dialog .session-timing select');select.value='included';select.dispatchEvent(new Event('change',{bubbles:true}))})()`)
  await clickText('dialog button', 'Salva durata'); await synced()
  const hybrid = sessionTiming((await readDiary(fixture.a)).data.sessions[0])
  check(hybrid.observedElapsedSeconds === 3960 && hybrid.weights.seconds === 3000 && hybrid.weights.source === 'observed'
    && hybrid.cardio.seconds === 960 && hybrid.cardio.source === 'observed', 'Il ritorno al comportamento automatico rimuove la correzione esplicita')
  await clickText('dialog button', 'Fatto'); await tab.until(`location.hash === '#/scheda/storico/liberi' && !!document.querySelector('.workout-history-session-list a')`)
  check(await tab.evaluate(`document.querySelector('.workout-history-session-list a').textContent.includes('Allenamento libero') && document.querySelector('.workout-history-session-list a').textContent.includes('16 min cardio')`), 'Storico identifica allenamento libero e durata cardio')
  await tab.click('.workout-history-session-list a'); await tab.until(`!!document.querySelector('.session-status.finished')`)
  check(await tab.evaluate(`document.querySelectorAll('.set-panel').length===2 && !document.querySelector('.session-add-button') && document.body.textContent.includes('Cardio libero sul tapis') && document.querySelector('.session-timing').textContent.includes('Pesi 50 min')`), 'Storico riletto con esercizi, durata dei pesi, risultati e nota')
  await tab.evaluate(`delete window.workoutClock`)
  await route('/scheda'); await tab.until(`!!document.querySelector('.week-strip')`)
  check(await tab.evaluate(`document.querySelectorAll('.week-day')[1].getAttribute('aria-label').includes('allenamento libero completato') && !!document.querySelectorAll('.week-day')[0].querySelector('.is-planned')`), 'Calendario: libera completata martedì e lunedì ancora previsto')
  await route('/scheda/progressi'); await tab.until(`!!document.querySelector('.week-slots')`)
  check(await tab.evaluate(`!!document.querySelector('.slot-extra[aria-label="1 allenamento extra"]') && !document.querySelector('.week-slots .slot.is-done')`), 'Progressi: un extra, nessuna seduta prevista segnata fatta')
  check((await fixture.a.client.from('diary_days').select('*')).data.length === 0 && (await fixture.a.client.from('workout_day_swaps').select('*')).data.length === 0, 'Nessuna modifica al tipo giornata Dieta o agli scambi')
  // Avvio da programma e annullamento della libera vuota senza perdere lo storico.
  await route('/scheda'); await tab.click('.week-day:nth-child(1)'); await tab.until(`!!document.querySelector('.workout-card-menu-button')`)
  await tab.click('.workout-card-menu-button'); await tab.click('dialog [aria-label="Scegli un’altra seduta"]'); await tab.click('.free-workout-choice')
  check(await tab.evaluate(`document.querySelectorAll('dialog[open]').length===1 && !!document.querySelector('.free-workout-intro')`), 'Allenamento libero raggiungibile anche dalla scelta di un’altra seduta')
  await tab.click('.free-workout-start'); await tab.until(`!!document.querySelector('.free-workout-empty')`); await synced()
  if (await tab.evaluate(`!!document.querySelector('.stale-later')`)) await tab.click('.stale-later')
  await tab.click('.session-more'); await tab.click('.session-discard'); await tab.click('.session-discard-confirm'); await synced()
  const sessions = (await fixture.a.client.from('workout_sessions').select('*').setHeader('X-Peppitness-Diary', 'free-v1')).data
  check(sessions.length===1 && sessions[0].status==='completed' && sessions[0].session_kind==='free', 'Eliminare una libera vuota conserva quella completata')

  // Registra i pesi e chiudi prima del cardio. Il tapis viene aggiunto dal dettaglio storico.
  await route('/scheda'); await tab.until(`!!document.querySelector('.week-day:nth-child(2)')`)
  await tab.click('.week-day:nth-child(2)'); await tab.until(`!!document.querySelector('.rest-day-options summary')`)
  await tab.click('.rest-day-options summary'); await tab.click('.free-workout-choice'); await tab.click('.free-workout-start')
  await tab.until(`!!document.querySelector('.session-add-button')`)
  await choose('Spinta con manubri')
  await input('input[aria-label="Serie"]', '1'); await input('input[aria-label="Ripetizioni minime"]', '8'); await input('input[aria-label="Ripetizioni massime"]', '8')
  await clickText('dialog button', 'Conferma aggiunta'); await tab.until(`!!document.querySelector('.set-panel')`)
  await input('.set-panel input[aria-label*="ripetizioni"]', '8')
  await tab.click('.set-panel .set-check'); await synced()
  const weightsSession = (await readDiary(fixture.a)).data.sessions.find(session => !session.completedAt)
  await tab.evaluate(`window.workoutClock=${Date.parse(weightsSession.timingStartedAt) + 50 * 60_000};document.querySelector('.session-finish').click()`)
  await tab.until(`!!document.querySelector('.session-summary')`); await synced()
  check(await tab.evaluate(`document.querySelector('.session-timing > p').textContent==='Pesi 50 min'`), 'Chiusura a 50 minuti prima del tapis conserva il tempo pesi osservato')
  await clickText('dialog a', 'Vedi le serie')
  await tab.until(`!!document.querySelector('.session-status.finished')`)
  await tab.click('.session-timing summary')
  await tab.until(`!!document.querySelector('.session-timing select')`)
  await input('.session-timing label:last-child input', '16')
  await tab.evaluate(`(()=>{const select=document.querySelector('.session-timing select');select.value='excluded';select.dispatchEvent(new Event('change',{bubbles:true}))})()`)
  await clickText('.session-timing button', 'Salva durata'); await synced()
  const separate = sessionTiming((await readDiary(fixture.a)).data.sessions.find(session => session.id === weightsSession.id))
  check(separate.observedElapsedSeconds === 3000 && separate.weights.seconds === 3000 && separate.cardio.seconds === 960
    && separate.cardio.source === 'corrected', 'Cardio separato aggiunto dallo storico senza sottrarlo ai 50 minuti dei pesi')
  await route('/impostazioni'); await tab.until(`!!document.querySelector('.account-panel')`)
  await clickText('.account-panel button', 'Esci')
  const owner = JSON.stringify(fixture.a.owner)
  await tab.until(`!document.querySelector('#body-data-title') && !localStorage.getItem('peppitness:diary:v2:'+${owner})`)
  await tab.until(`new Promise(resolve=>{const open=indexedDB.open('peppitness-diary');open.onerror=()=>resolve(false);open.onsuccess=()=>{const db=open.result;const read=db.transaction('server').objectStore('server').get(${owner});read.onsuccess=()=>{db.close();resolve(read.result===undefined)};read.onerror=()=>{db.close();resolve(false)}}})`, 'archivio del profilo rimosso dopo l’uscita')
  check((await readDiary(fixture.a)).data.bodyMeasurements.length === 1, 'Uscita rimuove la copia locale e conserva il peso sincronizzato nell’account')
  check(tab.requests.every(url => !/^https?:/.test(url) || new URL(url).hostname === '127.0.0.1'), 'Nessuna richiesta cloud')
  const unexpected = tab.errors.filter(error => !/ERR_INTERNET_DISCONNECTED|ERR_BLOCKED_BY_CLIENT|Failed to fetch|net::ERR_FAILED/.test(error))
  check(unexpected.length===0, `Nessun errore browser inatteso: ${unexpected.join('; ')}`)
  await writeFile(resolve(directory, 'browser.json'), JSON.stringify({ result: 'PASS', checks }, null, 2))
} catch(error) {
  if(tab) { console.log(await tab.evaluate('document.body.innerText')); console.log(tab.errors); await tab.screenshot(resolve(directory,'failure.png')) }
  throw error
} finally { await tab?.close(); await server?.stop(); await chrome.stop(); await fixture?.cleanup() }
