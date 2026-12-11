import { sessionTiming } from '../domain/session-timing'
import type { WorkoutSession } from '../domain/types'

const minutesFormat = new Intl.NumberFormat('it-IT', { maximumFractionDigits: 1 })

export function SessionTiming({ session }: { session: WorkoutSession }) {
  const { weights, cardio, cardioCoversElapsed } = sessionTiming(session)
  const durations = [
    weights.seconds === null ? '' : `Pesi ${minutesFormat.format(weights.seconds / 60)} min`,
    cardio.seconds === null ? '' : `Cardio ${minutesFormat.format(cardio.seconds / 60)} min`,
  ].filter(Boolean)

  if (!durations.length) return null
  return <div className="session-timing">
    <p>{durations.join(' · ')}</p>
    {cardioCoversElapsed && <p className="small muted">Il cardio registrato copre tutto il tempo in app. Durata dei pesi sconosciuta.</p>}
  </div>
}
