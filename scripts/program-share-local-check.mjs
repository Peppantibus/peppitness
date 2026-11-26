import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createClient } from '@supabase/supabase-js'
import react from '@vitejs/plugin-react'
import { build } from 'vite'
import { shiftDate } from '../src/domain/dates.ts'
import { workoutDaysFromProgram } from '../src/domain/diary.ts'
import { newPrescription, programPayload } from '../src/domain/programs.ts'
import { createDiaryTransport } from '../src/persistence/diary-repository.ts'
import { DiaryStore, memoryStorage } from '../src/persistence/diary-store.ts'
import { createExercisesRepository } from '../src/persistence/exercises-repository.ts'
import { createProgramsRepository } from '../src/persistence/programs-repository.ts'
import { appCsp, ensureChrome, openTab, serveStatic } from './lib/import-browser-harness.mjs'
import { localWorkdir, projectRoot } from './lib/local-supabase.mjs'
import { workoutChangesFixture } from './lib/workout-changes-local-fixture.mjs'
import { totp } from './lib/totp.mjs'

const workdir = localWorkdir()
const testMfa = process.env.PEPPITNESS_TEST_SHARE_MFA === '1'
assert.ok(!testMfa || workdir, 'Per la prova MFA indica uno stack QA locale dedicato con PEPPITNESS_SUPABASE_WORKDIR')
const configFile = await readFile(resolve(workdir ?? projectRoot, 'supabase/config.toml'), 'utf8')
const localProjectId = /^project_id\s*=\s*"([a-zA-Z0-9_-]+)"\s*$/m.exec(configFile)?.[1]
assert.ok(localProjectId, 'ID dello stack Docker locale')
const { config, a, b, today, document: original, cleanup } = await workoutChangesFixture()
const auth = { persistSession: false, autoRefreshToken: false }
const anon = createClient(config.apiUrl, config.publicKey, { auth })
const templateId = randomUUID()
const out = resolve('artifacts/program-share')
const signal = () => AbortSignal.timeout(15_000)
const result = async request => {
  const { data, error } = await request
  assert.ifError(error)
  return data
}
const rpc = (client, name, args) => result(client.rpc(name, args))
const tokenArg = token => ({ p_token: token })
const check = message => console.log(`PASS ${message}`)
const repoB = createProgramsRepository(b.client, b.owner)
const sharedTitle = 'Settimana A/B da condividere'
const copyTitle = `${sharedTitle} (copia)`
let tab, chrome, server, restoreMfa
const button = label => `[...document.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(label)})`
const click = async label => {
  await tab.until(`Boolean(${button(label)} && !${button(label)}.disabled)`, label)
  await tab.evaluate(`${button(label)}.click()`)
}
const textVisible = value => tab.until(`document.body.innerText.includes(${JSON.stringify(value)})`, value)
const go = async hash => tab.evaluate(`location.hash = ${JSON.stringify(hash)}`)
const input = async (selector, value) => tab.evaluate(`(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(value)});
  el.dispatchEvent(new Event('input', { bubbles: true }));
})()`)
const overflow = () => tab.evaluate('document.documentElement.scrollWidth > innerWidth')
const fixtureSql = sql => {
  // Il catalogo comune si amministra con SQL. Le verifiche applicative usano solo le sessioni A/B e anon.
  const run = spawnSync('docker', ['exec', '-i', `supabase_db_${localProjectId}`, 'psql',
    '-X', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'postgres'], { input: sql, encoding: 'utf8', windowsHide: true })
  assert.equal(run.status, 0, run.stderr)
}

try {
  fixtureSql(`insert into public.shared_exercises (id, name, measurement_mode, load_convention, note, muscle_group)
    values ('${templateId}', 'Press comune sintetica', 'reps', 'total', 'Tecnica comune congelata', 'Petto');`)
  const adoptedA = await rpc(a.client, 'adopt_shared_exercise', { p_template_id: templateId })
  const adoptedB = await rpc(b.client, 'adopt_shared_exercise', { p_template_id: templateId })
  await result(b.client.from('exercises').update({ archived_at: new Date().toISOString(), revision: 2, name: 'Press rinominata da B' }).eq('id', adoptedB))
  const customA = randomUUID(), customB = randomUUID()
  await result(a.client.from('exercises').insert([
    { id: customA, name: 'Personale omonimo', variant: 'Isometrico', measurement_mode: 'seconds', note: 'Tecnica isometrica' },
    { id: customB, name: 'Personale omonimo', variant: 'Dinamico', measurement_mode: 'reps', note: 'Tecnica dinamica' },
  ]))
  const catalog = await createExercisesRepository(a.client, a.owner).list(signal())
  const dose = (id, values) => ({ ...newPrescription(catalog.find(exercise => exercise.id === id)), sets: '3',
    restSeconds: '75', note: 'Prescrizione sintetica', ...values })
  const source = { planId: randomUUID(), id: randomUUID(), title: sharedTitle, guidance: 'Istruzioni della versione originale', days: [
    { id: randomUUID(), label: 'A', title: 'Spinta', note: 'Nota della giornata A', exercises: [
      dose(adoptedA, { repsMin: '8', repsMax: '12', optionalSets: '2', rir: '2', rpe: '7.5' }),
      dose(customA, { durationSeconds: '45' }),
    ] },
    { id: randomUUID(), label: 'B', title: 'Trazione', note: 'Nota della giornata B', exercises: [
      dose(customB, { repsMin: '10', repsMax: '10' }), dose(customA, { durationSeconds: '30' }),
    ] },
  ] }
  await rpc(a.client, 'save_workout_draft', { ...programPayload(source), p_expected_revision: 0 })
  await rpc(a.client, 'publish_workout_version', { p_version_id: source.id, p_expected_revision: 1, p_expected_plan_revision: 1 })
  const start = shiftDate(today, -2)
  await result(a.client.from('workout_plans').update({ note: 'NOTA PRIVATA DEL PIANO', cycle_start: start, cycle_weeks: 3, revision: 3 }).eq('id', source.planId))
  await result(a.client.from('active_plans').update({ workout_plan_id: source.planId, revision: 2 }).eq('owner_id', a.owner))
  const diary = new DiaryStore(createDiaryTransport(a.client, a.owner), memoryStorage(), a.owner)
  const day = workoutDaysFromProgram(source)[0]
  const sessionId = diary.startSession({ day, date: today, planId: source.planId, versionId: source.id, timeZone: 'Europe/Rome', cycle: { start, weeks: 3 } })
  assert.ok(sessionId)
  diary.updateSet(sessionId, day.exercises[0].id, 0, { load: '71', amount: '11', completed: true })
  diary.setSessionNote(sessionId, 'REGISTRAZIONE PRIVATA SINTETICA')
  diary.completeSession(sessionId)
  try { await diary.flush(); assert.equal(diary.getSnapshot().pending, 0) } finally { diary.stop() }
  const bPlan = { ...source, planId: randomUUID(), id: randomUUID(), days: [
    { ...source.days[0], id: randomUUID(), exercises: [{ ...source.days[0].exercises[0], id: randomUUID(), exercise: { ...source.days[0].exercises[0].exercise, id: adoptedB } }] },
  ] }
  await result(b.client.from('exercises').update({ archived_at: null, revision: 3 }).eq('id', adoptedB))
  await rpc(b.client, 'save_workout_draft', { ...programPayload(bPlan), p_expected_revision: 0 })
  await rpc(b.client, 'publish_workout_version', { p_version_id: bPlan.id, p_expected_revision: 1, p_expected_plan_revision: 1 })
  await result(b.client.from('workout_plans').update({ cycle_start: '2026-11-23', cycle_weeks: 8, revision: 3 }).eq('id', bPlan.planId))
  await result(b.client.from('active_plans').insert({ workout_plan_id: bPlan.planId }))
  await result(b.client.from('exercises').update({ archived_at: new Date().toISOString(), revision: 4 }).eq('id', adoptedB))

  const apiPort = new URL(config.apiUrl).port
  const localPort = { name: 'program-share-test-port', transform(source, id) {
    if (!id.replaceAll('\\', '/').endsWith('/src/auth/config.ts') || apiPort === '54321') return
    const replacement = source.replace(/parsed\.port\s*===\s*['"]54321['"]/, `parsed.port === '${apiPort}'`)
    assert.notEqual(replacement, source)
    return replacement
  } }
  await build({ configFile: false, envFile: false, logLevel: 'warn', plugins: [localPort, react()],
    define: { 'import.meta.env.VITE_SUPABASE_URL': JSON.stringify(config.apiUrl), 'import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY': JSON.stringify(config.publishableKey) },
    build: { outDir: resolve(out, 'app'), emptyOutDir: true, target: 'safari16' } })
  server = await serveStatic({ dist: resolve(out, 'app'), csp: (await appCsp()).replace(/connect-src ([^;]+)/, `connect-src $1 ${config.apiUrl}`) })
  chrome = await ensureChrome()
  tab = await openTab()
  await tab.viewport(390, 844, true)
  const bootstrap = await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    localStorage.setItem('sb-127-auth-token', ${JSON.stringify(JSON.stringify(a.session))});
    Object.defineProperty(navigator, 'share', { configurable: true, value: async data => { window.shared = data } });
  ` })
  await tab.navigate(`${server.origin}/#/scheda`, 'Boolean(document.querySelector(".section-menu-button"))')
  await tab.send('Page.removeScriptToEvaluateOnNewDocument', bootstrap)
  await tab.click('.section-menu-button')
  await tab.until('Boolean(document.querySelector(".section-menu-action"))')
  await tab.click('.section-menu-action')
  await textVisible('Chiunque abbia il link')
  await click('Crea link')
  await click('Condividi')
  const url = await tab.evaluate('window.shared?.url')
  const token = new URL(url).hash.split('/').at(-1)
  assert.match(token, /^[a-f0-9-]{36}$/)
  assert.equal(await tab.evaluate('window.shared.title'), sharedTitle)
  await tab.send('Browser.grantPermissions', { origin: server.origin, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] })
  await click('Copia link')
  await textVisible('Link copiato.')
  assert.equal(await tab.evaluate('navigator.clipboard.readText()'), url)
  await tab.evaluate(`Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('Clipboard unavailable') } } })`)
  await click('Copia link')
  await textVisible('Copia il link da qui')
  assert.equal(await tab.evaluate('document.querySelector(".program-share-links input").value'), url)
  assert.equal(await overflow(), false)
  check('Scheda a 390 px, creazione, Web Share simulata, clipboard e copia manuale')

  const shareBefore = await rpc(anon, 'read_workout_program_share', tokenArg(token))
  assert.deepEqual(Object.keys(shareBefore).sort(), ['days', 'guidance', 'title'])
  assert.deepEqual(shareBefore.days.map(day => day.label), ['A', 'B'])
  for (const day of shareBefore.days) {
    assert.deepEqual(Object.keys(day).sort(), ['exercises', 'label', 'note', 'title'])
    for (const item of day.exercises) {
      assert.deepEqual(Object.keys(item).sort(), ['duration_seconds', 'exercise', 'exercise_key', 'note', 'optional_sets', 'reps_max', 'reps_min', 'rest_seconds', 'rir', 'rpe', 'sets'])
      assert.deepEqual(Object.keys(item.exercise).sort(), ['equipment', 'load_convention', 'load_unit', 'mode', 'muscle_group', 'name', 'note', 'per_side', 'variant'])
      assert.ok(Number.isSafeInteger(item.exercise_key))
    }
  }
  assert.equal(shareBefore.days[0].exercises[0].optional_sets, 2)
  assert.equal(shareBefore.days[0].exercises[0].rpe, 7.5)
  assert.equal(shareBefore.days[0].exercises[1].duration_seconds, 45)
  for (const secret of [a.owner, a.session.user.email, source.planId, source.id, sessionId, start, customA, templateId, ...source.days.flatMap(day => [day.id, ...day.exercises.map(item => item.id)]), 'NOTA PRIVATA', 'REGISTRAZIONE PRIVATA', original.title]) {
    assert.ok(!JSON.stringify(shareBefore).includes(secret))
  }
  assert.equal(await rpc(anon, 'read_workout_program_share', tokenArg(randomUUID())), null)
  assert.ok((await anon.from('workout_plans').select('id')).error)
  assert.ok((await anon.rpc('save_workout_program_share', tokenArg(token))).error)
  assert.ok((await anon.rpc('list_workout_program_shares', { p_plan_id: source.planId })).error)
  assert.ok((await anon.rpc('revoke_workout_program_share', tokenArg(token))).error)
  assert.ok((await anon.rpc('create_workout_program_share', { p_version_id: source.id, p_expected_revision: 2 })).error)
  for (const table of ['workout_sessions', 'workout_set_logs', 'active_plans']) {
    assert.ok((await anon.from(table).select('*')).error)
    assert.deepEqual(await result(b.client.from(table).select('*').eq('owner_id', a.owner)), [])
  }
  assert.deepEqual(await rpc(b.client, 'list_workout_program_shares', { p_plan_id: source.planId }), [])
  assert.ok((await b.client.rpc('create_workout_program_share', { p_version_id: source.id, p_expected_revision: 2 })).error)
  await rpc(b.client, 'revoke_workout_program_share', tokenArg(token))
  assert.deepEqual(await rpc(anon, 'read_workout_program_share', tokenArg(token)), shareBefore)
  check('Anteprima anonima mirata, dati privati esclusi, gestione riservata al proprietario')

  const updated = { ...source, id: randomUUID(), guidance: 'Istruzioni aggiornate', days: source.days.map(day => ({
    ...day, id: randomUUID(), exercises: day.exercises.map(item => ({ ...item, id: randomUUID() })),
  })) }
  await rpc(a.client, 'save_workout_draft', { ...programPayload(updated), p_expected_revision: 0 })
  const updateToken = await rpc(a.client, 'create_workout_program_share', { p_version_id: updated.id, p_expected_revision: 1 })
  assert.notEqual(updateToken, token)
  assert.equal(await rpc(a.client, 'create_workout_program_share', { p_version_id: updated.id, p_expected_revision: 1 }), updateToken)
  assert.equal((await rpc(anon, 'read_workout_program_share', tokenArg(updateToken))).guidance, updated.guidance)
  await result(a.client.from('exercises').update({ name: 'Personale rinominato dopo invio', archived_at: new Date().toISOString(), revision: 2 }).eq('id', customA))
  assert.deepEqual(await rpc(anon, 'read_workout_program_share', tokenArg(token)), shareBefore)
  const repoA = createProgramsRepository(a.client, a.owner)
  const unchangedSource = await repoA.get(source.id, signal())
  check('Nuova versione condivisibile, link precedente e istruzioni congelati')

  await tab.evaluate('localStorage.clear()')
  await go(new URL(url).hash)
  await tab.send('Page.reload', { ignoreCache: true })
  await textVisible('Accedi con il tuo account Peppitness')
  for (const width of [320, 390]) {
    await tab.viewport(width, 844, true)
    assert.equal(await overflow(), false)
    await tab.screenshot(resolve(out, `anteprima-${width}.png`))
  }
  await textVisible('2 facoltative')
  await textVisible('45 secondi')
  await textVisible('Recupero 75 s')
  await textVisible('Tecnica isometrica')
  assert.equal(await tab.evaluate("matchMedia('(display-mode: standalone)').matches"), false)
  await tab.click('.shared-program-status a.button')
  await tab.until('Boolean(document.querySelector("#login-email"))')
  await input('#login-email', b.session.user.email)
  await input('#login-password', b.password)
  await tab.click('.auth-form button[type=submit]')
  await tab.until(`location.hash === ${JSON.stringify(new URL(url).hash)} && Boolean(${button('Salva tra le mie schede')})`, 'Ritorno alla stessa scheda')
  assert.deepEqual((await repoB.list(signal())).map(item => item.plan.id), [bPlan.planId])
  check('Visita anonima da browser a 320 e 390 px, login reale e conferma ancora da dare')

  await click('Salva tra le mie schede')
  await textVisible('Scheda salvata tra i tuoi programmi.')
  await tab.until(`document.querySelector('.program-card.is-received h2')?.textContent === ${JSON.stringify(copyTitle)} && Boolean(document.querySelector('.program-card.is-followed'))`)
  assert.equal(await tab.evaluate('Boolean(document.querySelector(".program-form"))'), false)
  assert.deepEqual(await tab.evaluate('[...document.querySelectorAll(".program-card h2")].map(heading => heading.textContent)'), [copyTitle, sharedTitle])
  const copyPlan = await tab.evaluate('location.hash.split("/").at(-1)')
  assert.deepEqual(await Promise.all([1, 2].map(() => rpc(b.client, 'save_workout_program_share', tokenArg(token)))), [copyPlan, copyPlan])
  const plans = await repoB.list(signal())
  assert.equal(plans.length, 2)
  const copy = await repoB.get(plans.find(item => item.plan.id === copyPlan).versions[0].id, signal())
  assert.equal(copy.plan.name, copyTitle)
  assert.equal(copy.document.title, copyTitle)
  assert.equal(copy.version.status, 'draft')
  assert.equal(copy.plan.cycle, null)
  assert.equal(copy.plan.activeVersionId, null)
  const selection = await result(b.client.from('active_plans').select('workout_plan_id').single())
  assert.equal(selection.workout_plan_id, bPlan.planId)
  assert.equal(plans.find(item => item.plan.id === bPlan.planId).plan.cycle.weeks, 8)
  assert.deepEqual(copy.document.days.map(day => day.label), ['A', 'B'])
  const [common, timed] = copy.document.days[0].exercises
  const [reps, repeated] = copy.document.days[1].exercises
  assert.equal(common.exercise.id, adoptedB)
  assert.equal(common.exercise.note, 'Tecnica comune congelata')
  assert.deepEqual([common.sets, common.optionalSets, common.repsMin, common.repsMax, common.restSeconds, common.rir, common.rpe],
    ['3', '2', '8', '12', '75', '2', '7.5'])
  assert.equal(timed.exercise.name, reps.exercise.name)
  assert.notEqual(timed.exercise.id, customA)
  assert.notEqual(timed.exercise.id, reps.exercise.id)
  assert.equal(timed.exercise.id, repeated.exercise.id)
  assert.equal(timed.exercise.name, 'Personale omonimo')
  const restored = await result(b.client.from('exercises').select('archived_at').eq('id', adoptedB).single())
  assert.equal(restored.archived_at, null)
  check('Salvataggio in un passaggio, copia visibile in Programmi accanto all’omonimo seguito, catalogo rimappato')

  // Due richieste concorrenti sullo stesso link prima che esista una ricevuta.
  const concurrent = await Promise.all([1, 2].map(() => rpc(b.client, 'save_workout_program_share', tokenArg(updateToken))))
  assert.equal(concurrent[0], concurrent[1])
  const withSecondCopy = await repoB.list(signal())
  assert.equal(withSecondCopy.length, 3)
  assert.equal(withSecondCopy.find(item => item.plan.id === concurrent[0]).plan.name, `${sharedTitle} (copia 2)`)
  await tab.click('.program-card.is-received .program-edit')
  await tab.until('Boolean(document.querySelector("#program-title"))')
  assert.equal(await tab.evaluate('document.querySelector("#program-title").value'), copyTitle)
  await input('#program-title', 'Modifica temporanea')
  await tab.until('Boolean(document.querySelector(".program-dirty-dot"))')
  await tab.evaluate('history.back()')
  await textVisible('Uscire dalla modifica?')
  await click('Resta qui')
  assert.equal(await tab.evaluate('document.querySelector("#program-title").value'), 'Modifica temporanea')
  assert.equal(await tab.evaluate('location.hash.split("/").at(-1)'), copyPlan)
  await tab.evaluate('history.back()')
  await textVisible('Uscire dalla modifica?')
  await click('Esci')
  await tab.until(`location.hash === ${JSON.stringify(new URL(url).hash)} && Boolean(${button('Salva tra le mie schede')})`)
  await click('Salva tra le mie schede')
  await click('Modifica copia')
  await tab.until(`document.querySelector('#program-title')?.value === ${JSON.stringify(copyTitle)}`)
  check('Indietro chiede conferma: annullando restano le modifiche, uscendo resta la copia salvata')
  await click('Imposta durata e inizio')
  await tab.until('Boolean(document.querySelector(".program-cycle-fields input[type=date]"))')
  const date = await tab.evaluate('document.querySelector(".program-cycle-fields input[type=date]").value')
  await click('Torna ai programmi')
  await textVisible('Scartare le modifiche alla bozza?')
  await click('Annulla')
  assert.equal(await tab.evaluate('document.querySelector(".program-cycle-fields input[type=date]").value'), date)
  await input('#program-title', 'La mia copia modificata')
  await click('Salva modifiche')
  await tab.until('Boolean(document.querySelector(".program-publish:not(:disabled)"))')
  const edited = await repoB.get(copy.version.id, signal())
  assert.equal(edited.document.title, 'La mia copia modificata')
  assert.equal(edited.plan.cycle.start, date)
  await click('Pubblica versione')
  await click('Conferma')
  await textVisible('Versione 1 · Pubblicata')
  assert.equal((await repoB.get(copy.version.id, signal())).version.status, 'published')
  assert.equal((await result(b.client.from('active_plans').select('workout_plan_id').single())).workout_plan_id, bPlan.planId)
  assert.deepEqual(await repoA.get(source.id, signal()), unchangedSource)
  assert.deepEqual(await rpc(anon, 'read_workout_program_share', tokenArg(token)), shareBefore)
  check('Doppio salvataggio iniziale concorrente, modifica indipendente e data dall’editor')

  await tab.evaluate(`localStorage.setItem('sb-127-auth-token', ${JSON.stringify(JSON.stringify(a.session))})`)
  await go('#/scheda/programmi')
  await tab.send('Page.reload', { ignoreCache: true })
  await tab.until(`[...document.querySelectorAll('.program-card h2')].some(h => h.textContent === ${JSON.stringify(sharedTitle)})`)
  await tab.evaluate(`[...document.querySelectorAll('.program-card')].find(c => c.querySelector('h2').textContent === ${JSON.stringify(sharedTitle)}).querySelector('.program-options').click()`)
  await click('Condividi scheda')
  await textVisible('Versione da condividere')
  await textVisible('Link attivi')
  await tab.evaluate(`[...document.querySelectorAll('.program-share-links li')].find(li => li.innerText.includes('Versione 1')).querySelector('.delete-link').click()`)
  await click('Revoca link')
  await textVisible('Link revocato.')
  assert.equal(await rpc(anon, 'read_workout_program_share', tokenArg(token)), null)
  assert.equal((await b.client.rpc('save_workout_program_share', tokenArg(token))).error?.code, 'PT404')
  assert.ok(await repoB.get(copy.version.id, signal()))
  await go(new URL(url).hash)
  await textVisible('Scheda non disponibile')
  assert.equal((await tab.evaluate('document.body.innerText')).includes(sharedTitle), false)
  check('Revoca dalla UI, anteprima e salvataggi bloccati, copia conservata')
  assert.deepEqual(tab.errors, [])

  await rpc(a.client, 'revoke_workout_program_share', tokenArg(updateToken))
  const updatedVersion = { p_version_id: updated.id, p_expected_revision: 1 }
  const revoked = await rpc(a.client, 'create_workout_program_share', updatedVersion)
  assert.notEqual(revoked, updateToken)
  await rpc(a.client, 'revoke_workout_program_share', tokenArg(revoked))
  assert.equal(await rpc(anon, 'read_workout_program_share', tokenArg(revoked)), null)
  assert.equal((await b.client.rpc('save_workout_program_share', tokenArg(revoked))).error?.code, 'PT404')
  assert.equal((await repoB.list(signal())).length, 3)
  check('Revoca prima di qualsiasi salvataggio: nessuna copia creata')
  if (testMfa) {
    const mfaToken = await rpc(a.client, 'create_workout_program_share', updatedVersion)
    const enrolled = await result(b.client.auth.mfa.enroll({ factorType: 'totp', friendlyName: 'Condivisione sintetica' }))
    await result(b.client.auth.mfa.challengeAndVerify({ factorId: enrolled.id, code: totp(enrolled.totp.secret) }))
    await result(b.client.auth.signInWithPassword({ email: b.session.user.email, password: b.password }))

    // Solo in uno stack QA dedicato. Il valore viene ripristinato anche se il test fallisce.
    const mfaState = spawnSync('docker', ['exec', `supabase_db_${localProjectId}`, 'psql', '-XAt', '-U', 'postgres',
      '-c', 'select mfa_required from peppitness_private.security_settings'], { encoding: 'utf8', windowsHide: true })
    assert.equal(mfaState.status, 0, mfaState.stderr)
    const wasRequired = mfaState.stdout.trim()
    assert.match(wasRequired, /^[tf]$/)
    restoreMfa = () => fixtureSql(`update peppitness_private.security_settings set mfa_required = ${wasRequired === 't' ? 'true' : 'false'};`)
    fixtureSql('update peppitness_private.security_settings set mfa_required = true;')
    assert.equal((await b.client.rpc('save_workout_program_share', tokenArg(mfaToken))).error?.code, '42501')
    assert.equal((await a.client.rpc('list_workout_program_shares', { p_plan_id: source.planId })).error?.code, '42501')
    assert.equal((await a.client.rpc('revoke_workout_program_share', tokenArg(mfaToken))).error?.code, '42501')
    assert.equal((await a.client.rpc('create_workout_program_share', updatedVersion)).error?.code, '42501')
    assert.equal((await rpc(anon, 'read_workout_program_share', tokenArg(mfaToken))).guidance, updated.guidance)
    await tab.evaluate('localStorage.clear()')
    await go(`#/condivisa/${mfaToken}`)
    await tab.send('Page.reload', { ignoreCache: true })
    await textVisible('Accedi con il tuo account Peppitness')
    await tab.click('.shared-program-status a.button')
    await tab.until('Boolean(document.querySelector("#login-email"))')
    await input('#login-email', b.session.user.email)
    await input('#login-password', b.password)
    await tab.click('.auth-form button[type=submit]')
    await textVisible('Inserisci il codice')
    await input('#mfa-code', totp(enrolled.totp.secret))
    await click('Verifica')
    await click('Salva tra le mie schede')
    await textVisible('Scheda salvata tra i tuoi programmi.')
    const ownerFactor = await result(a.client.auth.mfa.enroll({ factorType: 'totp', friendlyName: 'Mittente sintetico' }))
    await result(a.client.auth.mfa.challengeAndVerify({ factorId: ownerFactor.id, code: totp(ownerFactor.totp.secret) }))
    assert.equal(await rpc(a.client, 'create_workout_program_share', updatedVersion), mfaToken)
    assert.ok((await rpc(a.client, 'list_workout_program_shares', { p_plan_id: source.planId })).some(link => link.token === mfaToken))
    await rpc(a.client, 'revoke_workout_program_share', tokenArg(mfaToken))
    assert.equal(await rpc(anon, 'read_workout_program_share', tokenArg(mfaToken)), null)
    check('RPC negate ad AAL1, challenge TOTP interattivo e copia con AAL2')
  }
} finally {
  await tab?.close()
  await chrome?.stop()
  await server?.stop()
  try { restoreMfa?.() } finally {
    try { await cleanup() } finally { fixtureSql(`delete from public.shared_exercises where id = '${templateId}';`) }
  }
}
