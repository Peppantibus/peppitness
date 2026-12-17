import { runningTiming } from '../domain/running'
import type { RunningWorkout, RunningZones } from '../domain/running'

const km = new Intl.NumberFormat('it-IT', { maximumSignificantDigits: 4, notation: 'standard' })

export function runningDuration(seconds: number) {
  const minutes = Math.floor(seconds / 60)
  const remainder = seconds % 60
  if (!minutes) return `${remainder} s`
  return remainder ? `${minutes} min ${remainder} s` : `${minutes} min`
}

export function RunningDetails({ workout, zones }: { workout: RunningWorkout; zones: RunningZones | null }) {
  const { effort } = workout
  const timing = runningTiming(workout)
  const zone = zones?.[workout.zone]
  return <>
    <dl className="running-metrics">
      <div><dt>Durata totale</dt><dd>{runningDuration(timing.totalSeconds)}</dd></div>
      <div><dt>Corsa effettiva</dt><dd>{runningDuration(timing.runSeconds)}</dd></div>
      <div><dt>Zona {workout.zone}</dt><dd>{zone ? `${zone.minBpm}–${zone.maxBpm} BPM` : 'BPM da configurare'}</dd></div>
      {workout.estimatedKm !== undefined && <div><dt>Distanza stimata</dt><dd>{km.format(workout.estimatedKm)} km</dd></div>}
      {workout.targetKm !== undefined && <div><dt>Obiettivo</dt><dd>{km.format(workout.targetKm)} km</dd></div>}
    </dl>
    <dl className="running-phases">
      <div><dt>Riscaldamento</dt><dd>{runningDuration(workout.warmupSeconds)}</dd></div>
      <div><dt>{effort.kind === 'continuous' ? 'Corsa continua' : 'Intervalli'}</dt><dd>{effort.kind === 'continuous' ? runningDuration(effort.runSeconds) : `${effort.repetitions} × ${runningDuration(effort.runSeconds)}`}</dd></div>
      <div><dt>Recuperi</dt><dd>{timing.recoveries && effort.kind === 'intervals' ? `${timing.recoveries} × ${runningDuration(effort.recoverySeconds)}` : 'Nessuno'}</dd></div>
      <div><dt>Defaticamento</dt><dd>{runningDuration(workout.cooldownSeconds)}</dd></div>
    </dl>
    {workout.notes.trim() && <div className="running-notes"><strong>Indicazioni</strong><p>{workout.notes}</p></div>}
  </>
}
