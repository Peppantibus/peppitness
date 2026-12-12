// Preview con API simulate. Avvio, registrazione e chiusura dalla UI, poi dettaglio offline.
import assert from 'node:assert/strict'
import { fixtureSession, fixtureStorageKey, installAuthFixture } from './lib/browser-auth-fixture.mjs'
import { sampleMeals, sampleWorkoutDays, seedFollowedPlans } from './lib/diary-fixture.mjs'
import { baseUrl, ensureChrome, ensurePreview, openTab } from './lib/import-browser-harness.mjs'

const preview = await ensurePreview()
let chrome, tab
try {
  chrome = await ensureChrome()
  tab = await openTab()
  const mock = await installAuthFixture(tab.send, tab.socketProxy, baseUrl)
  const account = fixtureSession()
  const day = sampleWorkoutDays[0]
  const treadmill = { ...day.exercises[3], exerciseId: 'treadmill', name: 'Tapis roulant', sets: 1, target: '960 secondi', restSeconds: 0 }
  seedFollowedPlans(mock, account.user.id, { workoutDays: [{ ...day, exercises: [...day.exercises, treadmill] }], meals: sampleMeals })
  mock.diary.body_measurements = [{ id: 'aaaaaaaa-0000-4000-8000-000000000001', owner_id: account.user.id,
    measured_on: '2025-01-01', recorded_at: '2025-01-01T10:00:00Z', weight_kg: 78, body_fat_percent: null, revision: 1 }]
  await tab.send('Storage.clearDataForOrigin', { origin: baseUrl, storageTypes: 'local_storage,indexeddb' })
  await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem(${JSON.stringify(fixtureStorageKey)}, ${JSON.stringify(JSON.stringify(account))})` })
  await tab.viewport(390, 844, true)
  await tab.navigate(baseUrl + '/#/scheda', 'Boolean(document.querySelector(".workout-summary .primary"))')
  // Fissiamo i due istanti letti dal dispositivo quando l'utente avvia e termina.
  await tab.evaluate(`window.workoutClock = Date.now()
    window.Date = new Proxy(Date, { construct(target, args) {
      return Reflect.construct(target, args.length ? args : [window.workoutClock])
    } })
    true`)
  await tab.click('.workout-summary .primary')
  await tab.until('Boolean(document.querySelector(".session-page.is-active"))')
  // Un esercizio con peso del singolo manubrio senza kg annotati e un plank a tempo.
  for (const [field, value] of [['ripetizioni', '10'], ['secondi', '30'], ['minuti', '16']]) {
    await tab.evaluate(`(() => {
      const el = document.querySelector('input[aria-label$=", ${field}"]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, '${value}')
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.closest('.set-grid').querySelector('.set-check').click()
    })()`)
  }
  await tab.until('Boolean(document.querySelector(".set-panel.is-collapsed")) && document.querySelectorAll(".set-check.is-complete").length === 2')
  await tab.evaluate('window.workoutClock += 66 * 60 * 1000')
  await tab.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 })
  assert.equal(await tab.evaluate('navigator.onLine'), false)
  await tab.click('.session-actions .primary')
  await tab.until('Boolean(document.querySelector(".session-finish-confirm"))')
  await tab.click('.session-finish-confirm')
  for (const container of ['dialog[open] .session-summary', '.session-page']) {
    const timing = container + ' .session-timing'
    const details = timing + ' details'
    await tab.until(`document.querySelector(${JSON.stringify(details + ' summary')})?.textContent === 'Pesi · circa 170 kcal attive'`)
    await tab.click(details + ' summary')
    assert.ok(await tab.evaluate(`document.querySelector(${JSON.stringify(timing)}).innerText.includes('Pesi 50 min · Cardio 16 min')`))
    assert.ok(await tab.evaluate(`document.querySelector(${JSON.stringify(details)}).innerText.includes('78 kg e 50 min di pesi, recuperi inclusi')`))
    if (container.startsWith('dialog')) await tab.click('dialog[open] .program-actions a')
  }
  const historyRoute = await tab.evaluate('location.hash')
  await tab.evaluate("location.hash = '#/impostazioni'")
  await tab.until('Boolean(document.querySelector(".body-data summary"))')
  await tab.click('.body-data summary')
  await tab.click('.body-measurements button')
  await tab.evaluate(`(() => {
    const weight = document.querySelector('.body-measurement-form input[required][inputmode="decimal"]')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(weight, '80')
    weight.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  await tab.click('.body-measurement-form .primary')
  await tab.until("document.querySelector('.body-measurements strong')?.textContent === '80 kg'")
  await tab.evaluate(`location.hash = ${JSON.stringify(historyRoute)}`)
  await tab.until("document.querySelector('.session-timing summary')?.textContent === 'Pesi · circa 180 kcal attive'")
  assert.deepEqual(mock.failures, [])
  console.log('PASS · Chiusura offline, 66 min con 16 min di tapis, 170 kcal attive e spiegazione in entrambe le viste. Storico aggiornato dopo la correzione a 80 kg.')
} catch (error) {
  if (tab) console.error(await tab.evaluate('document.body.innerText'), tab.errors)
  throw error
} finally {
  await tab?.close()
  await chrome?.stop()
  await preview.stop()
}
