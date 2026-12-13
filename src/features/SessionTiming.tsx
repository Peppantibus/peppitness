import { sessionTiming } from '../domain/session-timing'
import { weightsEnergy, type BodyDiary } from '../domain/weights-energy'
import type { WorkoutSession } from '../domain/types'

const decimal = new Intl.NumberFormat('it-IT', { maximumFractionDigits: 1 })

function kcalLabel(kcal: number) {
  if (kcal === 0) return '0'
  if (kcal < 5) return 'meno di 10'
  return `circa ${Math.round(kcal / 10) * 10}`
}

export function SessionTiming({ session, view }: { session: WorkoutSession; view: BodyDiary }) {
  const { weights, cardio, cardioCoversElapsed } = sessionTiming(session)
  const energy = weightsEnergy(session, view)
  const durations = [
    weights.seconds === null ? '' : `Pesi ${weights.source === 'historical' ? 'circa ' : ''}${decimal.format(weights.seconds / 60)} min`,
    cardio.seconds === null ? '' : `Cardio ${decimal.format(cardio.seconds / 60)} min`,
  ].filter(Boolean)

  return <div className="session-timing">
    {durations.length > 0 && <p>{durations.join(' · ')}</p>}
    {cardioCoversElapsed && <p className="small muted">Il cardio registrato copre tutto il tempo in app. Durata dei pesi sconosciuta.</p>}
    {energy.method === null ? <p className="small muted">Pesi · Stima kcal non disponibile. {energy.reason}
      {energy.missingWeight && <> <a href="#/impostazioni">Apri Impostazioni per aggiungere una pesata</a>.</>}
    </p>
      : <details>
        <summary>Pesi · {kcalLabel(energy.activeKcal)} kcal attive</summary>
        {energy.method === 'cardio-only' ? <p>Hai registrato solo cardio.</p> : <>
          <p>Basata su {decimal.format(energy.weightKg)} kg e {decimal.format(energy.seconds / 60)} min di pesi, recuperi inclusi.
            {' '}Si assumono {decimal.format(energy.grossMet)} MET medi nel blocco e si sottrae 1 MET per il consumo a riposo.</p>
          {weights.source === 'historical' && <p className="small muted">Durata stimata dagli orari di avvio e chiusura salvati. I ritardi di sincronizzazione possono alterarla.</p>}
          <p className="small muted">Lo storico si aggiorna se correggi la pesata usata per questa seduta.</p>
        </>}
      </details>}
  </div>
}
