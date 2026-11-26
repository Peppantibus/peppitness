import { inCycle, scheduledDay, scheduleExpectation } from '../domain/day-swaps'
import type { DaySwap } from '../domain/day-swaps'
import { useMemo, useState } from 'react'
import { demoWorkoutDays } from '../data/demo'
import { cycleRecapKey } from '../domain/cycle-recap'
import { formatDate, weekDates } from '../domain/dates'
import { suggestedDay, workoutDaysFromProgram } from '../domain/diary'
import type { CatalogExercise } from '../domain/exercises'
import { withCatalogMuscleGroups } from '../domain/programs'
import type { ProgramIndex, SavedProgram } from '../domain/programs'
import { adherence, cycleInfo, weeklyProgress } from '../domain/progress'
import type { WorkoutSession } from '../domain/types'
import { isWeekly } from '../domain/weekly'
import type { CycleSummary } from '../features/Workout'
import { datedDay } from '../domain/exercise-changes'
import type { ExerciseChange } from '../domain/exercise-changes'

/**
 * Scheda della data mostrata: versione corrente del programma seguito (nessun programma inventato sotto
 * un account), seduta prevista o scelta, ciclo e date con sedute. Nel programma settimanale la seduta
 * segue il giorno e una scelta diversa vale solo per quella data.
 */
export function useWorkoutToday({ configured, workout, programs, catalogRows, sessions, date, today, changes = [], swaps = [], closedCycles }: {
  swaps?: DaySwap[]
  changes?: ExerciseChange[]
  configured: boolean; workout: SavedProgram | null; programs: ProgramIndex[]; catalogRows: readonly CatalogExercise[]
  sessions: WorkoutSession[]; date: string; today: string
  closedCycles: ReadonlySet<string>
}) {
  const [dayId, setDayId] = useState<string | null>(null)
  const [dayChoice, setDayChoice] = useState<{ date: string; id: string } | null>(null)
  const baseDays = useMemo(() => workout ? workoutDaysFromProgram(withCatalogMuscleGroups(workout.document, catalogRows)) : configured ? [] : demoWorkoutDays, [configured, workout, catalogRows])
  const workoutDays = baseDays.map(day => datedDay(day, date, workout?.version.id ?? 'local', changes))
  const weekly = isWeekly(workoutDays)
  const planned = weekly ? scheduledDay(workoutDays, date, workout?.version.id ?? 'local', swaps, workout?.plan.cycle) : undefined
  const programSessions = sessions.filter(session => session.planId === workout?.plan.id || session.kind === 'free')
  const suggestion = weekly ? planned : suggestedDay(workoutDays, workout ? programSessions : sessions)
  const chosen = weekly ? (dayChoice?.date === date ? workoutDays.find(item => item.id === dayChoice.id) : undefined) : workoutDays.find(item => item.id === dayId)
  const day = weekly ? chosen ?? planned : chosen ?? suggestion ?? workoutDays[0]
  const selectDay = (id: string) => { if (weekly) setDayChoice({ date, id }); else setDayId(id) }

  // Ciclo del programma seguito: settimana corrente e sedute fatte su quelle previste finora.
  const cycle = workout?.plan.cycle ?? null
  const cycleStatus = cycle ? cycleInfo(cycle, today).status : null
  const cycleNow = cycle ? cycleInfo(cycle, date) : null
  const cycleScore = cycle && workoutDays.length ? adherence(weeklyProgress(workoutDays, programSessions, cycle, today, swaps, workout?.version.id)) : null
  const cycleSummary: CycleSummary | undefined = !cycleNow ? undefined
    : cycleNow.status === 'upcoming' ? { label: `Inizia il ${formatDate(cycleNow.start, { day: 'numeric', month: 'long' })}`, ratio: 0 }
      : cycleNow.status === 'finished' ? { label: 'Ciclo concluso', ratio: 1 }
        : { label: `Settimana ${cycleNow.week} di ${cycleNow.weeks}`, detail: cycleScore && cycleScore.due > 0 ? `${cycleScore.done} di ${cycleScore.due} sedute fatte` : undefined, ratio: cycleNow.week / cycleNow.weeks }

  const shownWeek = weekDates(date)
  return {
    workoutDays, baseDays, weekly, planned, suggestion, day, selectDay,
    expectedSchedule: weekly ? { ...scheduleExpectation(baseDays, date, workout?.version.id ?? 'local', swaps, workout?.plan.cycle), manualChoice: Boolean(chosen && chosen.id !== planned?.id) } : undefined,
    /** Ripristina la proposta del programma, incluso il riposo nei giorni senza seduta. */
    resetDay: () => { setDayId(null); setDayChoice(null) },
    followable: programs.filter(({ plan }) => plan.activeVersionId && !plan.archivedAt && (!plan.cycle
      || (cycleInfo(plan.cycle, today).status !== 'finished' && !closedCycles.has(cycleRecapKey(plan.id, plan.cycle))))),
    activeSession: sessions.find(session => !session.completedAt),
    cycleFinished: cycleStatus === 'finished', cycleUpcoming: cycleStatus === 'upcoming', cycleSummary, programSessions,
    // Giorni con una seduta prevista nella settimana mostrata (solo programmi settimanali).
    trainingDates: weekly && workout ? shownWeek.filter(value => inCycle(workout.plan.cycle, value) && scheduledDay(baseDays, value, workout.version.id, swaps, workout.plan.cycle)) : [],
    // Giorni della settimana mostrata con una seduta completata.
    sessionDates: shownWeek.filter(value => sessions.some(session => session.completedAt && session.date === value)),
    /** Tipo di giornata proposto dalla scheda settimanale seguita: riposo se quel giorno non ha seduta. */
    programDayType: weekly && workout ? (planned ? 'training' as const : 'rest' as const) : undefined,
  }
}
export type WorkoutToday = ReturnType<typeof useWorkoutToday>
