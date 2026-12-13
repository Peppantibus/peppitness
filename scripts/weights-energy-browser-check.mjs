// Preview con API simulate. Avvio, registrazione e chiusura dalla UI, poi dettaglio offline.
import assert from 'node:assert/strict'
import { fixtureSession, fixtureStorageKey, installAuthFixture } from './lib/browser-auth-fixture.mjs'
import { diaryFixture, sampleMeals, sampleWorkoutDays, seedFollowedPlans } from './lib/diary-fixture.mjs'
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
  const { versionId } = seedFollowedPlans(mock, account.user.id, { workoutDays: [{ ...day, exercises: [...day.exercises, treadmill] }], meals: sampleMeals })
  mock.diary.body_measurements = [{ id: 'aaaaaaaa-0000-4000-8000-000000000001', owner_id: account.user.id,
    measured_on: '2025-01-01', recorded_at: '2025-01-01T10:00:00Z', weight_kg: 78, body_fat_percent: null, revision: 1 }]
  const historyIds = ['aaaaaaaa-0000-4000-8000-000000000002', 'aaaaaaaa-0000-4000-8000-000000000003']
  for (const [index, date] of ['2025-01-02', '2024-12-30'].entries()) {
    const url = new URL('/rest/v1/rpc/start_workout_session', baseUrl)
    const { status, data: row } = diaryFixture({
      headers: { authorization: `Bearer ${account.access_token}` },
      postData: JSON.stringify({ p_session_id: historyIds[index], p_version_id: versionId, p_day_id: mock.programTables.workout_days[0].id,
        p_diary_date: date, p_time_zone: 'Europe/Rome' }),
    }, url, mock)
    assert.equal(status, 200)
    Object.assign(row, { status: 'completed', started_at: date + 'T09:00:00Z', completed_at: date + 'T10:06:00Z' })
    for (const [exerciseIndex, amount] of [[0, 10], [3, 30], [4, 960]]) {
      const { id, exercise_id } = row.day_snapshot.exercises[exerciseIndex]
      mock.diary.workout_set_logs.push({ owner_id: account.user.id, session_id: row.id, prescription_id: id,
        exercise_id, set_index: 0, load: null, amount, completed: true, revision: 1, change_id: null })
    }
  }
  await tab.send('Storage.clearDataForOrigin', { origin: baseUrl, storageTypes: 'local_storage,indexeddb' })
  await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem(${JSON.stringify(fixtureStorageKey)}, ${JSON.stringify(JSON.stringify(account))})` })
  await tab.viewport(390, 844, true)
  await tab.navigate(baseUrl + '/#/scheda/storico/' + historyIds[0], "document.querySelector('.session-timing summary')?.textContent === 'Pesi · circa 170 kcal attive'")
  await tab.click('.session-timing summary')
  assert.ok(await tab.evaluate("document.querySelector('.session-timing details').innerText.includes('Durata stimata dagli orari')"))
  await tab.evaluate(`location.hash = '#/scheda/storico/${historyIds[1]}'`)
  await tab.until("document.querySelector('.session-timing a')?.getAttribute('href') === '#/impostazioni'")
  assert.ok(await tab.evaluate("document.querySelector('.session-timing').innerText.includes('entro il giorno della seduta')"))
  await tab.evaluate("location.hash = '#/scheda'")
  await tab.until('Boolean(document.querySelector(".workout-summary .primary"))')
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
      const el = document.querySelector('input[aria-label*=", ${field}"]')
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
