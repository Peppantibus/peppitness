import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { DietToday } from './app/DietToday'
import { parseProgramShareHash } from './app/program-share-route'
import { navigate, useRoute } from './app/route'
import { useDietToday } from './app/use-diet-today'
import { useEditors } from './app/use-editors'
import { StaleSessionPrompt } from './app/StaleSession'
import { useWorkoutToday } from './app/use-workout-today'
import { CloseWorkoutCycle, DailyProgram, WorkoutToday } from './app/WorkoutToday'
import { DateContext, DatePicker } from './components/DatePicker'
import { Icon } from './components/Icon'
import { Layout } from './components/Layout'
import { Modal } from './components/Modal'
import { PwaUpdate } from './components/PwaUpdate'
import { RestTimer } from './components/RestTimer'
import { SectionMenu } from './components/SectionMenu'
import { SubpageHeader } from './components/SubpageHeader'
import { SyncIndicator, SyncStatus } from './components/SyncStatus'
import { Toast } from './components/Toast'
import type { ToastMessage } from './components/Toast'
import { formatDate, localDate } from './domain/dates'
import { mealLogKey, workoutDaysFromProgram } from './domain/diary'
import { cycleRecapKey } from './domain/cycle-recap'
import { fitsMealWizard } from './domain/meal-plans'
import { morningRoutineDefaultTitle } from './domain/morning-routine'
import { sameCycle, withCatalogMuscleGroups } from './domain/programs'
import { cycleInfo } from './domain/progress'
import { fitsWizard, isWeekly } from './domain/weekly'
import { filledUnchecked, findPreviousExercise } from './domain/workout'
import { historyRoute } from './domain/workout-history'
import { inWorkoutSchedule, workoutSchedule } from './domain/workout-schedule'
import type { Meal, SetResult, WorkoutSession } from './domain/types'
import type { ImportReceipt } from './import/contracts/index.ts'
import { MealDetail } from './features/Diet'
import { History } from './features/History'
import { Progress } from './features/Progress'
import { FreeWorkoutEntry } from './features/FreeWorkout'
import { ProgramStartChoice } from './features/ProgramStartChoice'
import { CycleReport } from './features/CycleReport'
import './features/cycle-report.css'
import { SessionSummaryDialog } from './features/SessionSummary'
import { Settings } from './features/Settings'
import { BodyData } from './features/BodyData'
import { ExerciseDetail, SessionView } from './features/Workout'
import { forgetSessionOrder } from './persistence/session-order'
import { WorkoutReplacement } from './features/WorkoutReplacement'
import { MorningRoutineCard, MorningRoutineStatus } from './features/MorningRoutine'
import { RunningToday } from './features/Running'
import { RunLogStatus } from './features/RunningLog'
import { useDiary } from './persistence/use-diary'
import { useExercises } from './persistence/use-exercises'
import { useImports } from './persistence/use-imports'
import { usePlans } from './persistence/use-plans'
import { usePrograms } from './persistence/use-programs'
import { useSettings } from './persistence/use-settings'
import { useMorningRoutine } from './persistence/use-morning-routine'
import { useRunning } from './persistence/use-running'

const Programs = lazy(() => import('./features/ProgramEditor').then(module => ({ default: module.Programs })))
const ProgramShareDialog = lazy(() => import('./features/ProgramShareDialog').then(module => ({ default: module.ProgramShareDialog })))
const MorningRoutinePage = lazy(() => import('./features/MorningRoutinePage').then(module => ({ default: module.MorningRoutinePage })))
const ExerciseCatalog = lazy(() => import('./features/ExerciseCatalog').then(module => ({ default: module.ExerciseCatalog })))
const MealPlans = lazy(() => import('./features/MealPlans').then(module => ({ default: module.MealPlans })))
const ImportPlan = lazy(() => import('./features/import/ImportPlan').then(module => ({ default: module.ImportPlan })))

const pageTitles: [keyof ReturnType<typeof useRoute>, string][] = [
  ['isProgramStarter', 'Crea un nuovo programma'],
  ['isSettings', 'Impostazioni'], ['isPrograms', 'I tuoi programmi'], ['isProgress', 'I tuoi progressi'], ['isCycleReport', 'Il tuo riepilogo'], ['isCatalog', 'I tuoi esercizi'], ['isMealPlans', 'I tuoi piani alimentari'],
]

export function App() {
  const page = useRoute()
  const { route, section, isCatalog, isPrograms, isMealPlans, isProgress, isCycleReport, isImport, importKind, isHistory, isSettings, isSession, isMorning, isMorningEditor } = page
  const settings = useSettings()
  // Il catalogo serve anche alla revisione della scheda importata (scelte esistente/comune/nuovo).
  const catalog = useExercises(route.startsWith('/scheda'))
  const programs = usePrograms(isPrograms)
  // Rilettura dei piani al ritorno dagli editor verso le pagine quotidiane.
  const plans = usePlans(isCatalog || isPrograms ? 'programs' : isMealPlans ? 'meal-plans' : 'daily')
  // Dopo un'importazione confermata dal server: rilettura di piani, programmi e catalogo. Un errore qui resta
  // distinto dall'esito (il piano è salvato) e si può ripetere dalla pagina d'importazione.
  const plansStore = plans.store, catalogStore = catalog.store, programsStore = programs.store
  const onImportSaved = useCallback(async (receipt: ImportReceipt) => {
    if (!plansStore) return
    await plansStore.load()
    const loaded = plansStore.getSnapshot()
    if (loaded.phase !== 'ready' || loaded.cached) throw new Error('Piani non riletti')
    if (receipt.kind !== 'workout') return
    if (catalogStore) { await catalogStore.load(); if (catalogStore.getSnapshot().phase === 'error') throw new Error('Catalogo non riletto') }
    if (programsStore && programsStore.getSnapshot().phase !== 'idle') { await programsStore.load(); if (programsStore.getSnapshot().phase === 'error') throw new Error('Programmi non riletti') }
  }, [plansStore, catalogStore, programsStore])
  // Importazione: il motore si carica sulla sua pagina o in Impostazioni (logout).
  const importReview = useImports(isImport || isSettings, onImportSaved)
  const diary = useDiary()
  const morning = useMorningRoutine()
  const running = useRunning()
  const [runningManagerOpen, setRunningManagerOpen] = useState(false)
  const [morningDirty, setMorningDirty] = useState(false)
  const configured = Boolean(plans.store)
  const view = diary.state.view
  const timeZone = settings.state.saved?.timeZone ?? running.history.state.timeZone ?? 'Europe/Rome'
  const accountTimeZone = settings.state.saved
  const runLogStore = running.history.store
  useEffect(() => {
    if (accountTimeZone) runLogStore.cacheTimeZone(accountTimeZone.timeZone, accountTimeZone.revision)
  }, [accountTimeZone, runLogStore])
  const [clock, setClock] = useState(() => new Date().getTime())
  const today = localDate(new Date(clock), timeZone)
  useEffect(() => {
    const update = () => setClock(previous => {
      const now = new Date().getTime()
      return localDate(new Date(previous), timeZone) === localDate(new Date(now), timeZone) ? previous : now
    })
    const timer = window.setInterval(update, 30_000)
    window.addEventListener('focus', update)
    document.addEventListener('visibilitychange', update)
    return () => { window.clearInterval(timer); window.removeEventListener('focus', update); document.removeEventListener('visibilitychange', update) }
  }, [timeZone])
  const [selectedDate, selectDate] = useState<string | null>(null)
  const date = selectedDate ?? today
  const setDate = (value: string) => selectDate(value === today ? null : value)
  const closedCycles = useMemo(() => new Set(Object.keys(view.cycleRecaps ?? {})), [view.cycleRecaps])
  const dailyPrograms = useMemo(() => workoutSchedule(plans.state.workout, plans.state.plannedWorkouts, today, date,
    plans.state.dailyWorkoutChoice, closedCycles, view.swaps), [plans.state.workout, plans.state.plannedWorkouts, today, date, plans.state.dailyWorkoutChoice, closedCycles, view.swaps])
  const workout = dailyPrograms.workout
  const closingWorkout = page.closingPlanId ? [plans.state.workout, ...plans.state.plannedWorkouts].find(item => item && item.plan.id === page.closingPlanId && !item.plan.archivedAt) : undefined
  const recapKey = page.archivedCycleKey ?? (workout?.plan.cycle && cycleRecapKey(workout.plan.id, workout.plan.cycle))
  const savedRecap = recapKey ? view.cycleRecaps?.[recapKey] : undefined
  const editors = useEditors({ route, programs, plans, workout, today })
  const [online, setOnline] = useState(navigator.onLine)
  const [announcement, setAnnouncement] = useState('')
  const [toast, setToast] = useState<ToastMessage | null>(null)
  const toastId = useRef(0)
  const [discardingSessionId, setDiscardingSessionId] = useState<string | null>(null)
  const [summarySessionId, setSummarySessionId] = useState<string | null>(null)
  const [shareWorkout, setShareWorkout] = useState<typeof workout>(null)
  const [confirmShareExit, setConfirmShareExit] = useState(false)
  const allowShareExit = useRef(false)

  // Gruppi muscolari letti online conservati nella copia offline della scheda.
  useEffect(() => {
    if (catalog.state.phase === 'ready') plans.store?.applyCatalogMuscleGroups(catalog.state.rows)
  }, [catalog.state.phase, catalog.state.rows, plans.store, plans.state.workout, plans.state.plannedWorkouts, plans.state.cached])

  const schedule = useWorkoutToday({ configured, workout, programs: plans.state.programs, catalogRows: catalog.state.rows, sessions: view.sessions, date, today, changes: view.changes, swaps: view.swaps, closedCycles })
  useEffect(() => {
    if (configured && isHistory && section === 'scheda' && page.historyTab !== 'corsa') void diary.store.refresh()
  }, [configured, diary.store, isHistory, section, workout?.plan.id, page.historyTab])
  const menu = useDietToday({ configured, mealPlans: plans.state.mealPlans, mealPlanId: plans.state.selection?.mealPlanId, view, date,
    programDayType: dailyPrograms.combinedTrainingDates?.includes(date) ? 'training' : schedule.programDayType })
  const { activeSession } = schedule
  const sessionWorkout = isSession && activeSession && activeSession.kind !== 'free'
    ? [plans.state.workout, ...plans.state.plannedWorkouts].find(item => item
      && item.plan.id === activeSession.planId && item.version.id === activeSession.versionId
      && inWorkoutSchedule(item.plan, plans.state.selection?.workoutPlanId))
    : undefined
  const sessionDays = useMemo(() => sessionWorkout
    ? workoutDaysFromProgram(withCatalogMuscleGroups(sessionWorkout.document, catalog.state.rows))
    : [], [sessionWorkout, catalog.state.rows])

  const summarySession = summarySessionId ? view.sessions.find(session => session.id === summarySessionId && session.completedAt) : undefined
  const historySession = page.historySessionId ? view.sessions.find(session => session.id === page.historySessionId && session.completedAt) : undefined
  const meal = page.mealId ? menu.meals.find(item => item.id === page.mealId) ?? view.mealLogs[mealLogKey(date, page.mealId)]?.snapshot : undefined
  const exercise = page.exerciseId ? schedule.workoutDays.flatMap(item => item.exercises).find(item => item.id === page.exerciseId) : undefined
  const validRoute = route === '/dieta' || route === '/scheda' || isHistory || isSettings || isSession || isCatalog || isPrograms || isMealPlans || isProgress || isCycleReport || isImport || isMorning || Boolean(meal || exercise || historySession || page.closingPlanId)
  const inDetail = Boolean(meal || exercise)
  // Pagine secondarie: intestazione propria (← e titolo); su mobile la barra superiore si nasconde.
  const subpage = isHistory || isProgress || isCycleReport || isSettings || isCatalog || isPrograms || isMealPlans || isImport || isMorning || Boolean(page.closingPlanId)
  const showDaily = validRoute && !subpage && !isSession && !historySession
  if (runningManagerOpen && (!showDaily || section !== 'scheda')) setRunningManagerOpen(false)
  const programDocument = programs.state.document, mealDraft = plans.state.editor.draft
  const programWizard = isPrograms && !page.isProgramStarter && Boolean(programDocument) && editors.programMode === 'wizard'
    && (editors.programStep === 'done' || programs.state.revising || (fitsWizard(programDocument!) && programs.state.base?.version.status !== 'published'))
  const mealWizard = isMealPlans && Boolean(mealDraft) && editors.mealMode === 'wizard' && (editors.mealStep === 'done' || fitsMealWizard(mealDraft!.document))

  const pendingPreferences = settings.dirty || ['saving', 'checking', 'uncertain', 'conflict'].includes(settings.state.phase)
  const volatile = diary.store.hasVolatileData || !diary.state.storage
  const pendingEditors = pendingPreferences || catalog.pending || programs.pending || plans.pending || morningDirty
  // Il logout cancella anche le letture d'importazione di questo account: conferma se c'è qualcosa da perdere.
  const localStorageAvailable = morning.state.storage && running.state.storage && running.history.state.storage
  const hasUnsavedData = pendingEditors || volatile || diary.store.hasPending || importReview.logoutRisk || morning.store.hasPending || running.store.hasPending || running.history.store.hasPending || !localStorageAvailable
  const editorsBusy = ['saving', 'checking'].includes(catalog.state.phase) || ['saving', 'publishing', 'checking'].includes(programs.state.phase) || ['saving', 'checking'].includes(plans.state.editor.phase)

  useEffect(() => {
    const updateNetwork = () => setOnline(navigator.onLine)
    window.addEventListener('online', updateNetwork)
    window.addEventListener('offline', updateNetwork)
    return () => { window.removeEventListener('online', updateNetwork); window.removeEventListener('offline', updateNetwork) }
  }, [])

  const pageTitle = page.closingPlanId ? 'Fine ciclo' : isMorning ? (isMorningEditor ? 'Modifica routine' : morningRoutineDefaultTitle) : isImport ? (importKind === 'diet' ? 'Importa un piano alimentare' : 'Importa una scheda')
    : pageTitles.find(([key]) => page[key])?.[1] ?? (section === 'dieta' ? 'Dieta' : 'Scheda')
  useEffect(() => {
    document.title = `${pageTitle} · peppitness`
    if (!inDetail) { window.scrollTo({ top: 0 }); document.getElementById('main-content')?.focus({ preventScroll: true }) }
  }, [route, pageTitle, inDetail])

  useEffect(() => {
    // Il diario sincronizzabile è già sul dispositivo: l'avviso resta per bozze in memoria e letture in corso.
    if (!pendingEditors && !volatile && localStorageAvailable && !importReview.busy && !importReview.unsaved) return
    const onBeforeUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = '' }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [pendingEditors, volatile, localStorageAvailable, importReview.busy, importReview.unsaved])

  useEffect(() => {
    const receivedProgramId = page.receivedProgramId
    if (!receivedProgramId || !programsStore) return
    const confirmReturnToShare = () => {
      if (allowShareExit.current || !parseProgramShareHash(window.location.hash)) return
      const { base } = programsStore.getSnapshot()
      if (base?.plan.id !== receivedProgramId || !programsStore.pending) return
      window.history.pushState(null, '', `#${route}`)
      setConfirmShareExit(true)
    }
    // Intercetta il ritorno al link prima che la pagina pubblica smonti l’editor.
    window.addEventListener('popstate', confirmReturnToShare, true)
    window.addEventListener('hashchange', confirmReturnToShare, true)
    return () => {
      window.removeEventListener('popstate', confirmReturnToShare, true)
      window.removeEventListener('hashchange', confirmReturnToShare, true)
    }
  }, [page.receivedProgramId, programsStore, route])

  const refreshProgram = async (planId: string) => {
    if (!plans.store) return null
    const previous = plans.store.getSnapshot()
    const before = [previous.workout, ...previous.plannedWorkouts].find(item => item?.plan.id === planId)?.plan
    await plans.store.load()
    const refreshed = plans.store.getSnapshot()
    const plan = refreshed.programs.find(item => item.plan.id === planId)?.plan
    if (before && plan && !refreshed.cached && !sameCycle(before.cycle, plan.cycle)) await diary.store.refresh()
    return refreshed
  }
  const followProgram = async (planId: string) => {
    if (!plans.store) return false
    const refreshed = await refreshProgram(planId)
    if (!refreshed) return false
    const plan = refreshed.programs.find(item => item.plan.id === planId)?.plan
    if (refreshed.phase !== 'ready' || refreshed.cached || !plan?.activeVersionId || plan.archivedAt) return false
    if (plan.cycle && (cycleInfo(plan.cycle, today).status === 'finished' || closedCycles.has(cycleRecapKey(plan.id, plan.cycle)))) return false
    const preferred = refreshed.selection?.workoutPlanId
    if (plan.cycle && (plan.scheduleEnabled === false || (preferred && preferred !== planId))) {
      const scheduled = plan.scheduleEnabled === true || await plans.store.scheduleWorkout(planId, true)
      if (scheduled) await programsStore?.load()
      return scheduled
    }
    if (preferred !== planId) await plans.store.choose({ workoutPlanId: planId })
    const current = plans.store.getSnapshot()
    return current.selection?.workoutPlanId === planId && current.workout?.plan.id === planId
  }
  const updateResult = (session: string) => (exerciseId: string, index: number, result: SetResult) => diary.store.updateSet(session, exerciseId, index, result)
  const updateNote = (session: string) => (note: string) => diary.store.setSessionNote(session, note)
  // Seduta rimasta aperta: stessa chiusura di «Termina», con le serie compilate segnate solo su richiesta.
  const finishSession = (session: WorkoutSession, markFilled: boolean) => {
    if (markFilled) filledUnchecked(session).forEach(item => diary.store.updateSet(session.id, item.exerciseId, item.index, { ...item.result, completed: true }))
    const sessionWorkout = dailyPrograms.active.find(item => item.plan.id === session.planId) ?? workout
    const cycle = sessionWorkout?.plan.cycle
    const matchesCycle = session.cycle
      ? Boolean(cycle && session.cycle.start === cycle.start && session.cycle.weeks === cycle.weeks)
      : !cycle || (!session.cycleRecorded && cycleInfo(cycle, session.date).status === 'active')
    const current = session.planId === (sessionWorkout?.plan.id ?? 'local') && matchesCycle
      && (!cycle || cycleInfo(cycle, today).status !== 'finished')
    diary.store.completeSession(session.id)
    navigate(historyRoute(session.kind === 'free' ? 'liberi' : current ? 'attuale' : 'passati'))
    setSummarySessionId(session.id)
    setAnnouncement('Allenamento completato.')
  }
  const start = () => {
    if (activeSession) { navigate('/scheda/seduta'); return }
    if (schedule.cycleFinished || schedule.cycleUpcoming || savedRecap) return
    if (workout?.plan.cycle && cycleInfo(workout.plan.cycle, date).status !== 'active') return
    const day = schedule.day
    if (!day || (configured && (!workout || diary.state.phase !== 'ready'))) return
    if (diary.store.startSession({ date, day, planId: workout?.plan.id ?? 'local', versionId: workout?.version.id ?? 'local', timeZone, cycle: workout?.plan.cycle, expectedSchedule: schedule.expectedSchedule })) navigate('/scheda/seduta')
  }
  const startFree = () => {
    if (activeSession) { navigate('/scheda/seduta'); return }
    if (configured && diary.state.phase !== 'ready') return
    if (diary.store.startFreeSession(date, timeZone)) navigate('/scheda/seduta')
  }
  // Registrazione rapida dalla card: «Seguito» con un tocco, oppure lo toglie; «Annulla» ripristina lo stato precedente.
  const quickFollow = (meal: Meal) => {
    const log = view.mealLogs[mealLogKey(date, meal.id)]
    const previous = { status: log?.status ?? 'unrecorded', note: log?.note ?? '' }
    const next = previous.status === 'followed' ? 'unrecorded' : 'followed'
    const planId = menu.mealPlan?.id ?? 'local', mealDate = date, mealDayType = menu.dayType
    diary.store.recordMeal(mealDate, planId, meal, next, previous.note, mealDayType)
    const message = next === 'followed' ? `${meal.name}: seguito` : `${meal.name}: da registrare`
    setToast({ id: ++toastId.current, message, undo: () => { diary.store.recordMeal(mealDate, planId, meal, previous.status, previous.note, mealDayType); setAnnouncement(`${meal.name}: registrazione ripristinata.`) } })
    setAnnouncement(`${message}. Puoi annullare dall’avviso in basso.`)
  }

  const additionalSync = [
    { label: morningRoutineDefaultTitle, pending: morning.state.pending, conflict: morning.state.sync === 'conflict', sending: morning.state.sync === 'sending', storage: morning.state.storage, onRetry: morning.store.retry },
    { label: 'Corsa', pending: running.state.pending, conflict: Boolean(running.state.conflict), sending: running.state.sync === 'sending', storage: running.state.storage, onRetry: running.store.retry },
    { label: 'Storico corsa', pending: running.history.state.pending, conflict: Boolean(running.history.state.conflict), sending: running.history.state.sync === 'sending', storage: running.history.state.storage, onRetry: running.history.store.retry },
  ]
  const syncIndicator = <SyncIndicator store={diary.store} state={diary.state} localOnly={!configured} additional={additionalSync} />
  const importContext = {
    online, catalog: { personal: catalog.state.rows, shared: catalog.state.sharedRows, complete: catalog.state.phase === 'ready' }, selection: plans.state.selection,
    selectionKnown: configured && plans.state.phase === 'ready' && !plans.state.cached,
    followedName: importKind === 'workout' ? workout?.plan.name ?? null : menu.mealPlan?.name ?? null,
    onSelectionStale: () => void plans.store?.load(), onCatalogStale: () => void catalog.store?.load(),
  }
  const deletionBlocked = diary.store.hasPending || diary.store.hasVolatileData
  const mealLog = meal ? view.mealLogs[mealLogKey(date, meal.id)] : undefined
  const showCycleEnd = section === 'scheda' && (schedule.cycleFinished || Boolean(savedRecap))
  const runningWorkouts = running.state.program?.workouts
  const run = runningWorkouts?.find(workout => workout.date === date)
  const runDates = [...new Set(running.history.state.entries.map(({ log }) => log.date))]
  const hasRun = Boolean(run) || runDates.includes(date)
  const workoutToday = section === 'scheda' && showDaily && <WorkoutToday configured={configured} plans={plans} workout={workout} diary={diary} schedule={schedule} date={date} today={today}
    hasRun={hasRun} onFollow={followProgram} workoutWeekdays={settings.state.saved?.workoutWeekdays} onStart={start} onStartFree={startFree} onDiscard={setDiscardingSessionId} timeZone={timeZone} />

  return <Layout userName={settings.state.saved?.displayName} section={isSettings ? null : section} hasTimer={Boolean(diary.state.restTimer)} focus={programWizard || mealWizard || isMorningEditor} session={isSession || Boolean(historySession)} subpage={subpage}
    status={syncIndicator} sidebarStatus={<SyncIndicator store={diary.store} state={diary.state} localOnly={!configured} additional={additionalSync} withLabel />}>
    <div className="sr-only" role="status" aria-live="polite">{announcement}</div>
    {!online && <div className="network-notice" role="status"><Icon name="info" size={20} /><span>Rete assente. {configured ? 'Le registrazioni restano sul dispositivo e verranno inviate al ritorno della connessione.' : ''}</span></div>}
    {plans.state.message && showDaily && <p className="small muted plans-message" role="status">{plans.state.message}</p>}
    {configured && (showDaily || isSession) && <SyncStatus store={diary.store} state={diary.state} />}
    {showDaily && <>
      <div className="day-header"><h1>{section === 'dieta' ? 'La tua dieta' : 'La tua scheda'}<span className="heading-dot">.</span></h1><SectionMenu section={section} full={configured} current={section === 'scheda' ? workout?.plan.name : menu.mealPlan?.name}
        onShare={section === 'scheda' && workout ? () => setShareWorkout(workout) : undefined}
        onManageRunning={section === 'scheda' ? () => setRunningManagerOpen(true) : undefined} /></div>
      {route === '/scheda' && shareWorkout && <Suspense fallback={<p role="status">Apertura della condivisione…</p>}>
        <ProgramShareDialog planId={shareWorkout.plan.id} versions={[shareWorkout.version]} onClose={() => setShareWorkout(null)} />
      </Suspense>}
      {showCycleEnd && workoutToday}
      <DatePicker date={date} onChange={setDate} today={today} running={section === 'scheda' ? runningWorkouts?.map(workout => workout.date) : undefined} runningDone={section === 'scheda' ? runDates : undefined} planned={section === 'scheda' ? dailyPrograms.combinedTrainingDates ?? schedule.trainingDates : []} done={section === 'scheda' ? schedule.sessionDates : menu.mealDates} doneLabel={section === 'scheda' ? value => view.sessions.some(session => session.date === value && session.completedAt && session.kind !== 'free') ? 'seduta completata' : 'allenamento libero completato' : 'pasti registrati'} />
      <DateContext date={date} today={today} onToday={() => setDate(today)} />
      {section === 'scheda' && <MorningRoutineCard state={morning.state} date={date} />}
      {section === 'scheda' && <RunningToday workout={run} state={running.state} store={running.store} date={date} today={today} history={running.history}
        managerOpen={runningManagerOpen} onCloseManager={() => setRunningManagerOpen(false)} />}
      {section === 'scheda' && workout && !showCycleEnd && !schedule.cycleUpcoming && (!hasRun || schedule.day || dailyPrograms.options.length > 1) && <DailyProgram date={date} workout={workout} options={dailyPrograms.options} onChooseProgram={planId => {
        if (!dailyPrograms.options.some(option => option.workout.plan.id === planId)) return
        schedule.resetDay()
        plansStore?.chooseDailyWorkout({ date, planId })
      }} />}
      {showCycleEnd && !activeSession && <FreeWorkoutEntry date={date} onStart={startFree} disabled={diary.state.phase !== 'ready'} />}
      {section === 'dieta'
        ? <DietToday configured={configured} plans={plans} diary={diary} menu={menu} date={date} today={today} onQuickFollow={quickFollow} />
        : !showCycleEnd && workoutToday}
    </>}
    {isHistory && <History section={section} state={view} onDate={setDate} programs={plans.state.programs}
      current={workout?.plan ?? null} alsoCurrent={dailyPrograms.active.map(item => item.plan)} today={today} tab={page.historyTab} running={running.history} />}
    {section === 'scheda' && (showDaily || isHistory && page.historyTab === 'corsa') && <RunLogStatus history={running.history} />}
    {section === 'scheda' && (showDaily || isMorning) && <MorningRoutineStatus store={morning.store} state={morning.state} />}
    {isMorning && <Suspense fallback={<p role="status">Apertura della routine…</p>}><MorningRoutinePage store={morning.store} state={morning.state} editing={isMorningEditor} date={date} today={today} onDate={setDate} onDirty={setMorningDirty} /></Suspense>}
    {isCatalog && <Suspense fallback={<p role="status">Apertura del catalogo…</p>}><ExerciseCatalog store={catalog.store} state={catalog.state} /></Suspense>}
    {page.isProgramStarter && <ProgramStartChoice previousTitle={savedRecap && workout?.plan.cycle ? workout.plan.name : undefined} />}
    {isPrograms && !page.isProgramStarter && <Suspense fallback={<p role="status">Apertura dei programmi…</p>}><Programs store={programs.store} state={programs.state} catalog={catalog} mode={editors.programMode} setMode={editors.setProgramMode} step={editors.programStep} setStep={editors.setProgramStep}
      followedPlanId={workout?.plan.id ?? null} preferredPlanId={plans.state.selection?.workoutPlanId ?? null} followedDays={workout?.document.days ?? null} onFollow={followProgram}
      onProgramChanged={async id => { await refreshProgram(id) }}
      onUnschedule={async id => { if (await plansStore?.scheduleWorkout(id, false)) await programsStore?.load() }}
      closedCycles={closedCycles} selecting={plans.state.selecting} scheduleMessage={plans.state.message} onDeleted={async () => { await plans.store?.load() }} deletionBlocked={deletionBlocked} today={today} receivedProgramId={page.receivedProgramId} /></Suspense>}
    {confirmShareExit && <Modal label="Uscire dalla modifica?" onClose={() => setConfirmShareExit(false)}>
      <h2>Uscire dalla modifica?</h2>
      <p>Le modifiche non salvate andranno perse. La copia resterà nei tuoi programmi.</p>
      <div className="program-actions">
        <button className="button secondary" onClick={() => setConfirmShareExit(false)}>Resta qui</button>
        <button className="button danger" onClick={() => { allowShareExit.current = true; setConfirmShareExit(false); window.history.back() }}>Esci</button>
      </div>
    </Modal>}
    {isProgress && <Progress workout={workout} days={schedule.baseDays} sessions={schedule.programSessions} today={today} swaps={view.swaps ?? []} />}
    {page.closingPlanId && <><SubpageHeader back="#/scheda/programmi" backLabel="Torna a Programmi" title="Fine ciclo" />
      {closingWorkout?.plan.cycle && cycleInfo(closingWorkout.plan.cycle, today).status === 'finished'
        ? <CloseWorkoutCycle workout={closingWorkout} days={workoutDaysFromProgram(withCatalogMuscleGroups(closingWorkout.document, catalog.state.rows))}
          plans={plans} diary={diary} today={today} review onExtend={() => navigate('/scheda')} />
        : <p role="status">{plans.state.phase === 'loading' ? 'Caricamento del programma…' : 'Ciclo non disponibile.'}</p>}
    </>}
    {isCycleReport && <CycleReport workout={workout} today={today}
      savedRecap={savedRecap} archiveBack={page.archivedCycleKey ? `#${historyRoute('passati')}` : undefined} onViewed={diary.store.markCycleViewed}
      loading={diary.state.phase === 'loading' || (!page.archivedCycleKey && plans.state.phase === 'loading')} />}
    {isMealPlans && <Suspense fallback={<p role="status">Apertura dei piani…</p>}><MealPlans store={plans.store} state={plans.state} mode={editors.mealMode} setMode={editors.setMealMode} step={editors.mealStep} setStep={editors.setMealStep} deletionBlocked={deletionBlocked} /></Suspense>}
    {isImport && <Suspense fallback={<p role="status">Apertura dell’importazione…</p>}><ImportPlan key={importKind} kind={importKind} engine={importReview.engine} loadFailed={importReview.loadFailed} onRetryLoad={importReview.retryLoad} context={importContext} /></Suspense>}
    {isSettings && <Settings backSection={page.lastSection} weeklyProgram={schedule.weekly && Boolean(workout)} hasUnsavedData={hasUnsavedData} catalogBusy={editorsBusy}
      bodyData={configured && <BodyData state={diary.state} store={diary.store} today={today} />}
      onSignedOut={() => { diary.store.clearDevice(); morning.store.clearDevice(); running.store.clearDevice(); running.history.store.clearDevice(); plans.store?.clearDevice(); catalog.store?.clearDevice(); forgetSessionOrder(); void importReview.clearDevice() }} {...settings} />}
    {isSession && (activeSession ? <SessionView key={activeSession.id} session={activeSession} sessions={view.sessions} onChange={updateResult(activeSession.id)} onNote={updateNote(activeSession.id)}
      onDifferentMachine={(id, checked) => diary.store.setDifferentMachine(activeSession.id, id, checked)} onTrial={checked => diary.store.setTrial(activeSession.id, checked)} syncSlot={syncIndicator}
      editing={{ store: diary.store, catalog, context: diary.state.workoutContext?.[activeSession.id] }}
      exerciseActions={exercise => <WorkoutReplacement exercise={exercise} session={activeSession} sessions={view.sessions} days={sessionDays} changes={view.changes ?? []} swaps={view.swaps ?? []} catalog={catalog} store={diary.store} today={today}
        enabled={isWeekly(sessionDays)} announce={setAnnouncement}
        onApplied={change => {
          const message = change.partner ? 'Esercizi scambiati' : 'Esercizio sostituito'
          setAnnouncement(message)
          setToast({ id: ++toastId.current, message, undo: () => {
            if (diary.store.undoChange(change.id)) setAnnouncement('Modifica annullata')
            else { setAnnouncement('Non è più possibile annullare: sono presenti registrazioni.'); setToast({ id: ++toastId.current, message: 'Non è più possibile annullare: sono presenti registrazioni.' }) }
          } })
        }} />}
      onDiscard={() => { diary.store.discardSession(activeSession.id); navigate('/scheda'); setAnnouncement('Seduta eliminata.') }}
      onComplete={() => finishSession(activeSession, false)} />
      : <section className="panel empty-state"><h1>Nessun allenamento in corso</h1><p>Seleziona una seduta dalla scheda per iniziare.</p><a href="#/scheda" className="button primary">Vai alla scheda</a></section>)}
    {historySession && <SessionView key={historySession.id} session={historySession} sessions={view.sessions} bodyData={view} historyBack={`#${historyRoute(page.historyTab)}`} onChange={updateResult(historySession.id)} onComplete={() => undefined} onEndCorrection={() => diary.store.discardIncomplete(historySession.id)} onNote={updateNote(historySession.id)}
      onDifferentMachine={(id, checked) => diary.store.setDifferentMachine(historySession.id, id, checked)} onTrial={checked => diary.store.setTrial(historySession.id, checked)} syncSlot={syncIndicator} />}
    {!validRoute && <section className="panel empty-state"><h1>Questa pagina non è disponibile</h1><a className="button primary" href={`#/${section}`}>Torna al tuo spazio</a></section>}
    {meal && <Modal label={`${meal.name}, ${formatDate(date)}`} onClose={() => navigate('/dieta')}>
      <MealDetail key={`${date}:${meal.id}`} meal={mealLog?.snapshot ?? meal} log={mealLog} onClose={() => navigate('/dieta')}
        onSave={(status, note) => { diary.store.recordMeal(date, menu.mealPlan?.id ?? 'local', meal, status, note, menu.dayType); setAnnouncement(`${meal.name}: registrazione aggiornata.`) }} />
    </Modal>}
    {exercise && <Modal label={exercise.name} onClose={() => navigate('/scheda')}><ExerciseDetail exercise={exercise} previous={findPreviousExercise(view.sessions, exercise, { id: '', date, startedAt: new Date().toISOString() })} /></Modal>}
    {activeSession && discardingSessionId === activeSession.id && <Modal label="Annullare l’allenamento?" onClose={() => setDiscardingSessionId(null)}>
      <h2>Annullare l’allenamento?</h2>
      <p><strong>{activeSession.day.title}</strong> · {formatDate(activeSession.date)}</p>
      <p>Verranno eliminate questa seduta in corso e le serie annotate. Le sedute completate restano nello storico.</p>
      <div className="program-actions workout-cancel-actions"><button type="button" className="button secondary workout-cancel-keep" onClick={() => setDiscardingSessionId(null)}>Continua</button>
        <button type="button" className="button danger workout-cancel-confirm" onClick={() => { diary.store.discardSession(activeSession.id); setDiscardingSessionId(null); setAnnouncement('Allenamento annullato.') }}>Annulla</button></div>
    </Modal>}
    {activeSession && diary.state.phase === 'ready' && !discardingSessionId && <StaleSessionPrompt session={activeSession} today={today} onFinish={markFilled => finishSession(activeSession, markFilled)} onResume={() => navigate('/scheda/seduta')} />}
    {summarySession && <SessionSummaryDialog session={summarySession} view={view} onClose={() => setSummarySessionId(null)} />}
    {diary.state.restTimer && <RestTimer timer={diary.state.restTimer} onChange={diary.store.setRestTimer} />}
    <div className="toast-stack">
      {toast && <Toast key={toast.id} toast={toast} onClose={() => setToast(current => current?.id === toast.id ? null : current)} />}
      <PwaUpdate hidden={isSession || Boolean(historySession)} busy={Boolean(activeSession) || inDetail || pendingEditors || diary.state.sync === 'sending' || morning.state.sync === 'sending' || running.state.sync === 'sending' || running.history.state.sync === 'sending' || editorsBusy || importReview.busy} hasDemoData={pendingEditors || volatile || !localStorageAvailable || importReview.unsaved} />
    </div>
  </Layout>
}
