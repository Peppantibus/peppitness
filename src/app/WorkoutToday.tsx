import { FreeWorkoutEntry } from '../features/FreeWorkout'
import { useState } from 'react'
import { Modal } from '../components/Modal'
import { WorkoutDaySwap, WorkoutDaySwapStatus } from '../features/WorkoutDaySwap'
import { Icon } from '../components/Icon'
import { cycleRecapHref, cycleRecapKey } from '../domain/cycle-recap'
import { formatDate } from '../domain/dates'
import { cycleInfo } from '../domain/progress'
import type { SavedProgram } from '../domain/programs'
import type { workoutSchedule } from '../domain/workout-schedule'
import { cycleReport } from '../domain/cycle-report'
import { weekdayOfDate, weekdays } from '../domain/weekly'
import { Workout } from '../features/Workout'
import { WorkoutCycleEnd } from '../features/WorkoutCycleEnd'
import { cycleRecapReport } from '../features/CycleReportDetails'
import type { DiaryState, DiaryStore } from '../persistence/diary-store'
import type { PlansState, PlansStore } from '../persistence/plans-store'
import type { WorkoutToday as Schedule } from './use-workout-today'

interface Props {
  configured: boolean
  plans: { store: PlansStore | null; state: PlansState }
  workout: SavedProgram | null
  diary: { store: DiaryStore; state: DiaryState }
  schedule: Schedule
  date: string
  timeZone: string
  today: string
  hasRun: boolean
  workoutWeekdays: number[] | undefined
  onStartFree: () => void
  onStart: () => void
  onDiscard: (sessionId: string) => void
  onFollow: (planId: string) => Promise<boolean>
}

export function DailyProgram({ date, workout, options, onChooseProgram }: {
  date: string; workout: SavedProgram; options: ReturnType<typeof workoutSchedule>['options']; onChooseProgram: (planId: string) => void
}) {
  const [openDate, setOpenDate] = useState<string | null>(null)
  return <div className="daily-program">
    <p className="small muted">{workout.plan.name}</p>
    {options.length > 1 && <button type="button" className="text-button daily-program-change" aria-haspopup="dialog" onClick={() => setOpenDate(date)}>Cambia programma</button>}
    {openDate === date && options.length > 1 && <Modal label="Cambia programma" variant="sheet" onClose={() => setOpenDate(null)}>
      <div className="section-menu">
        <h2>Cambia programma</h2>
        <p className="small muted">La scelta vale solo per oggi.</p>
        {options.map(option => <button type="button" className="section-menu-action daily-program-option" aria-pressed={option.workout.plan.id === workout.plan.id}
          key={option.workout.plan.id} onClick={() => { setOpenDate(null); onChooseProgram(option.workout.plan.id) }}>
          <Icon name="dumbbell" size={20} /><span><strong>{option.workout.plan.name}</strong><small>{option.dayTitle ?? (option.weekly ? 'Riposo previsto' : 'Scegli una seduta')}</small></span>
          <Icon name={option.workout.plan.id === workout.plan.id ? 'check' : 'chevron'} size={20} />
        </button>)}
      </div>
    </Modal>}
  </div>
}

function RetryPlans({ store }: { store: PlansStore | null }) {
  return <button className="button primary" onClick={() => void store?.load()}>Riprova</button>
}

export function CloseWorkoutCycle({ workout, days, today, diary, plans, onExtend, review = false }: Pick<Props, 'today' | 'diary' | 'plans'> & {
  workout: SavedProgram; days: Schedule['baseDays']; onExtend?: (weeks: number) => void; review?: boolean
}) {
  const cycle = workout.plan.cycle
  if (!cycle) return null
  const key = cycleRecapKey(workout.plan.id, cycle)
  const recap = diary.state.view.cycleRecaps?.[key]
  if (diary.state.phase === 'error') return <section className="panel"><p role="alert">{diary.state.message}</p><button className="button secondary" onClick={() => void diary.store.refresh()}>Riprova</button></section>
  return <WorkoutCycleEnd key={key} info={cycleInfo(cycle, today)} name={workout.plan.name} today={today}
    recap={recap ?? undefined} waiting={diary.state.phase === 'loading'} blocked={diary.state.view.sessions.some(session => !session.completedAt && session.planId === workout.plan.id)}
    recapHref={review ? cycleRecapHref(key) : undefined} nextHref={review ? '#/scheda/programmi/nuovo' : undefined}
    onFinish={async () => {
      const result = await diary.store.finishCycle(key, workout.plan.revision, sessions => ({ schema: 1, key, title: workout.plan.name,
        report: cycleRecapReport(cycleReport(workout.plan.id, sessions, cycle, today, days)), unseen: true }))
      if (result === 'changed') void plans.store?.load()
      return result
    }} onExtend={plans.store ? async weeks => {
      const success = await plans.store?.extendWorkoutCycle(weeks, workout)
      if (success) { onExtend?.(weeks); await diary.store.refresh() }
      return Boolean(success)
    } : undefined} />
}

function ActiveRestSession({ title, date, onDiscard }: { title: string; date: string; onDiscard: () => void }) {
  const [optionsOpen, setOptionsOpen] = useState(false)
  return <section className="rest-active-session" aria-label="Allenamento in corso">
    <div className="rest-active-heading"><span className="rest-active-icon"><Icon name="play" size={20} /></span><div><strong>Hai una seduta in corso</strong><p>{formatDate(date, { weekday: 'long', day: 'numeric', month: 'long' })} · {title}</p></div>
      <button type="button" className="icon-button" aria-label="Opzioni della seduta in corso" aria-haspopup="dialog" onClick={() => setOptionsOpen(true)}><Icon name="more" size={20} /></button>
    </div>
    <a className="button primary rest-active-resume" href="#/scheda/seduta">Riprendi allenamento<Icon name="arrow" size={20} /></a>
    {optionsOpen && <Modal label="Seduta in corso" variant="sheet" onClose={() => setOptionsOpen(false)}><div className="workout-card-menu"><h2>Seduta in corso</h2><button type="button" className="rest-active-discard" aria-haspopup="dialog" onClick={() => { setOptionsOpen(false); onDiscard() }}><Icon name="close" size={20} /><span><strong>Annulla allenamento</strong><small>Ti chiederemo conferma prima di eliminarlo.</small></span><Icon name="chevron" size={20} /></button></div></Modal>}
  </section>
}

/** Contenuto quotidiano della Scheda: caricamento, riposo, scelta del programma o seduta del giorno. */
export function WorkoutToday({ configured, plans, workout, diary, schedule, date, today, hasRun, workoutWeekdays, onStart, onStartFree, onDiscard, timeZone, onFollow }: Props) {
  const { state } = plans
  const { day, weekly, workoutDays, activeSession, followable } = schedule
  const swapProps = configured && weekly && workout ? { workout, days: schedule.baseDays, date, today, timeZone, store: diary.store, state: diary.state, onApplied: schedule.resetDay } : null
  const scheduleStatus = swapProps && <WorkoutDaySwapStatus key={`${workout!.version.id}:${date}`} {...swapProps} />
  const cycle = workout?.plan.cycle
  const archived = workout && cycle && diary.state.view.cycleRecaps?.[cycleRecapKey(workout.plan.id, cycle)]
  const cancel = activeSession && <button type="button" className="button secondary danger workout-cancel" aria-haspopup="dialog" onClick={() => onDiscard(activeSession.id)}>Annulla allenamento</button>

  if (configured && state.phase === 'loading') return <section className="panel empty-state" role="status"><h2>Caricamento del programma…</h2></section>
  if (configured && state.phase === 'error') return <section className="panel empty-state"><h2>Programma non disponibile</h2><p role="alert">{state.message}</p><RetryPlans store={plans.store} /></section>

  if (workout && cycle && (schedule.cycleFinished || archived)) return <>
    {activeSession && <ActiveRestSession key={activeSession.id} title={activeSession.day.title} date={activeSession.date} onDiscard={() => onDiscard(activeSession.id)} />}
    <CloseWorkoutCycle workout={workout} days={schedule.baseDays} today={today} diary={diary} plans={plans} onExtend={schedule.resetDay} />
  </>

  if (workout && cycle && schedule.cycleUpcoming) return <>
    {activeSession && <ActiveRestSession key={activeSession.id} title={activeSession.day.title} date={activeSession.date} onDiscard={() => onDiscard(activeSession.id)} />}
    <section className="rest-day cycle-upcoming" aria-labelledby="cycle-upcoming-title">
      <span className="rest-day-icon" aria-hidden="true"><Icon name="calendar" size={24} /></span>
      <div className="rest-day-copy">
        <span className="eyebrow">{workout.plan.name}</span>
        <h2 id="cycle-upcoming-title">Il tuo programma inizia {formatDate(cycle.start, { weekday: 'long', day: 'numeric', month: 'long' })}</h2>
      </div>
    </section>
    {!activeSession && <FreeWorkoutEntry date={date} onStart={onStartFree} disabled={diary.state.phase !== 'ready'} />}
  </>

  if (cycle && cycleInfo(cycle, date).status !== 'active') return <>
    {activeSession && <ActiveRestSession key={activeSession.id} title={activeSession.day.title} date={activeSession.date} onDiscard={() => onDiscard(activeSession.id)} />}
    <section className="panel empty-state"><h2>Data fuori dal ciclo</h2><p>Scegli una data compresa nel tuo programma.</p></section>
    {!activeSession && <FreeWorkoutEntry date={date} onStart={onStartFree} disabled={diary.state.phase !== 'ready'} />}
  </>

  if (!day && (hasRun || weekly && workout)) {
    const swap = !activeSession && swapProps && <WorkoutDaySwap key={`${swapProps.workout.version.id}:${date}`} {...swapProps} />
    return <>
      {activeSession && <ActiveRestSession key={activeSession.id} title={activeSession.day.title} date={activeSession.date} onDiscard={() => onDiscard(activeSession.id)} />}
      {!hasRun && <section className="rest-day" aria-labelledby="rest-day-title">
        <span className="rest-day-icon" aria-hidden="true"><Icon name="moon" size={24} /></span>
        <div className="rest-day-copy"><span className="eyebrow">{weekdays[weekdayOfDate(date)]!.name}</span>
          <h2 id="rest-day-title">Giorno di riposo</h2>
          <p>Nessuna seduta prevista. Prenditi il tempo per recuperare.</p>
        </div>
        {swap}
      </section>}
      {scheduleStatus}
      <details key={date} className={`rest-day-options${hasRun ? ' is-running-day' : ''}`}>
        <summary>
          {hasRun
            ? <><Icon name="plus" size={20} /><span>Aggiungi allenamento</span></>
            : <span>Allenati senza cambiare programma<small>Allenamento libero o una seduta extra</small></span>}
          <Icon name="chevronDown" size={20} />
        </summary>
        <div className="rest-day-actions">
          {activeSession ? <p className="rest-active-hint">Puoi consultare le altre sedute. Per iniziare un altro allenamento, termina o annulla quello in corso.</p> : <FreeWorkoutEntry date={date} onStart={onStartFree} disabled={configured && diary.state.phase !== 'ready'} />}
          {workoutDays.length > 0 && <details className="rest-day-sessions"><summary><Icon name="dumbbell" size={20} /><span><strong>Usa una seduta del programma</strong><small>Solo per questa data, senza spostarla</small></span><Icon name="chevronDown" size={16} /></summary>
            <div className="rest-day-session-list">{workoutDays.map(item => <button key={item.id} type="button" onClick={() => schedule.selectDay(item.id)}><span>{weekdays.find(weekday => weekday.code === item.label)?.name ?? item.label}<strong>{item.title}</strong></span><Icon name="chevron" size={16} /></button>)}</div>
          </details>}
          {hasRun && swap}
        </div>
      </details>
    </>
  }

  if (!day) return <section className="panel empty-state plan-empty">
    {followable.length ? <>
      <h2>Scegli il programma da seguire</h2><p>Puoi organizzare le date dei tuoi cicli in Programmi.</p>
      <div className="plan-choices">{followable.map(item => <button key={item.plan.id} className="button secondary plan-choice" disabled={state.selecting} onClick={() => void onFollow(item.plan.id)}>{item.plan.name}</button>)}</div>
    </> : <>
      <span className="empty-icon"><Icon name="calendar" size={32} /></span><h2>Nessun programma da seguire</h2><p>Imposta la tua settimana: per ogni giorno scegli gli esercizi oppure il riposo.</p>
      <a className="button primary" href="#/scheda/programmi/nuovo">Crea il tuo programma<Icon name="arrow" size={20} /></a><a className="text-link" href="#/scheda/importa">Oppure importalo dal modello Word</a>
    </>}
    <FreeWorkoutEntry date={date} onStart={onStartFree} active={Boolean(activeSession)} disabled={configured && diary.state.phase !== 'ready'} />
    {activeSession && <><a className="button secondary" href="#/scheda/seduta">Riprendi l’allenamento in corso</a>{cancel}</>}
  </section>

  return <>
    {configured && diary.state.phase === 'loading' && <p className="small muted" role="status">Caricamento del diario…</p>}
    {configured && diary.state.phase === 'error' && <section className="panel"><p role="alert">{diary.state.message}</p><button className="button secondary" onClick={() => void diary.store.refresh()}>Riprova</button></section>}
    <Workout scheduleStatus={scheduleStatus} scheduleActions={swapProps ? onChooseDay => <WorkoutDaySwap key={`${workout!.version.id}:${date}`} {...swapProps} variant="menu" onChooseDay={onChooseDay} /> : undefined} day={day} days={workoutDays} planId={workout?.plan.id ?? 'local'} planTitle={workout ? workout.plan.name : 'Full body'} planGuidance={workout?.version.guidance || undefined} date={date} today={today}
      sessions={diary.state.view.sessions} onDay={schedule.selectDay} cycle={schedule.cycleSummary} progressHref={workout ? '#/scheda/progressi' : undefined}
      activeSession={activeSession} suggestedDayId={weekly ? schedule.planned?.id : workoutDays.length > 1 ? schedule.suggestion?.id : undefined} weekly={weekly}
      workoutWeekdays={weekly ? [] : workoutWeekdays} onStart={onStart} onStartFree={onStartFree} freeAvailable={!configured || diary.state.phase === 'ready'} onDiscard={activeSession ? () => onDiscard(activeSession.id) : undefined}
      onCancelSelection={weekly && !schedule.planned ? schedule.resetDay : undefined} cancelSelectionLabel={hasRun ? 'Torna alla corsa' : undefined} />
  </>
}
