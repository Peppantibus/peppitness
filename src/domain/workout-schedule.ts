import { cycleRecapKey } from './cycle-recap.ts'
import { weekDates } from './dates.ts'
import { inCycle, scheduledDay } from './day-swaps.ts'
import type { DaySwap } from './day-swaps.ts'
import { workoutDaysFromProgram } from './diary.ts'
import type { ProgramRoot, SavedProgram } from './programs.ts'
import { cycleInfo } from './progress.ts'
import { isWeekly } from './weekly.ts'

export interface DailyProgramChoice { date: string; planId: string }

export function inWorkoutSchedule(plan: ProgramRoot, preferredId: string | null | undefined) {
  return Boolean(plan.activeVersionId && !plan.archivedAt && ((plan.cycle && plan.scheduleEnabled === true) || (plan.scheduleEnabled !== false && plan.id === preferredId)))
}

export function workoutSchedule(preferred: SavedProgram | null, planned: readonly SavedProgram[], today: string,
  date: string, choice: DailyProgramChoice | null, closed: ReadonlySet<string>, swaps: readonly DaySwap[] = []) {
  const workouts = new Map<string, SavedProgram>()
  if (preferred && inWorkoutSchedule(preferred.plan, preferred.plan.id)) workouts.set(preferred.plan.id, preferred)
  for (const item of planned) if (inWorkoutSchedule(item.plan, preferred?.plan.id)) workouts.set(item.plan.id, item)
  const candidates = [...workouts.values()].map(workout => {
    const cycle = workout.plan.cycle
    return { workout, cycle, info: cycle ? cycleInfo(cycle, today) : null, closed: Boolean(cycle && closed.has(cycleRecapKey(workout.plan.id, cycle))) }
  })
  const active = candidates.filter(item => item.info?.status === 'active' && !item.closed)
  const activeSchedule = active.map(({ workout, cycle }) => {
    const days = workoutDaysFromProgram(workout.document)
    const weekly = isWeekly(days)
    const plannedDay = weekly ? scheduledDay(days, date, workout.version.id, swaps, cycle) : undefined
    return { workout, dayTitle: plannedDay?.title, weekly, days, cycle }
  })
  const manual = choice?.date === date && date === today ? activeSchedule.find(item => item.workout.plan.id === choice.planId) : undefined
  const covering = activeSchedule.filter(item => item.cycle && cycleInfo(item.cycle, date).status === 'active')
  const visible = covering.length ? covering : activeSchedule
  const suggested = visible.filter(item => item.dayTitle)
  const ranked = suggested.length ? suggested : visible
  const selected = manual ?? ranked.find(item => item.workout.plan.id === preferred?.plan.id) ?? ranked[0]
  const undated = candidates.find(item => !item.cycle)
  const next = candidates.filter(item => item.info?.status === 'upcoming' && !item.closed)
    .sort((a, b) => a.info!.start.localeCompare(b.info!.start))[0]
  const last = candidates.filter(item => item.info?.status === 'finished' || item.closed)
    .sort((a, b) => b.info!.end.localeCompare(a.info!.end))[0]
  const combinedTrainingDates = activeSchedule.length > 1 ? weekDates(date).filter(day => activeSchedule.some(item =>
    item.weekly && inCycle(item.cycle, day) && scheduledDay(item.days, day, item.workout.version.id, swaps, item.cycle))) : null
  return {
    workout: selected?.workout ?? undated?.workout ?? (last && !last.closed ? last.workout : next?.workout ?? last?.workout) ?? null,
    options: date === today && activeSchedule.length > 1 ? activeSchedule.map(({ workout, dayTitle, weekly }) => ({ workout, dayTitle, weekly })) : [],
    active: active.map(item => item.workout),
    combinedTrainingDates,
  }
}
