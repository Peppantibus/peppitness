import { useState } from 'react'
import { canUseElapsed, sessionTiming, validDurationSeconds } from '../domain/session-timing'
import type { CardioOverlap, TimingCorrection } from '../domain/session-timing'
import type { WorkoutSession } from '../domain/types'
import { parseNonNegativeNumber } from '../domain/validation'

const minutesFormat = new Intl.NumberFormat('it-IT', { useGrouping: false, maximumFractionDigits: 6 })
const displayMinutes = new Intl.NumberFormat('it-IT', { maximumFractionDigits: 1 })

function TimingForm({ session, onSave }: { session: WorkoutSession; onSave: (value: TimingCorrection | null) => void }) {
  const saved = session.timingCorrection
  const [weights, setWeights] = useState(saved?.weightsSeconds == null ? '' : minutesFormat.format(saved.weightsSeconds / 60))
  const [cardio, setCardio] = useState(saved?.cardioSeconds == null ? '' : minutesFormat.format(saved.cardioSeconds / 60))
  const [overlap, setOverlap] = useState<CardioOverlap | ''>(saved?.cardioOverlap ?? '')
  const [error, setError] = useState('')
  const { observedCardioSeconds, observedElapsedSeconds, defaultCardioOverlap } = sessionTiming(session)
  const effectiveOverlap = overlap || defaultCardioOverlap || ''
  const useElapsed = canUseElapsed(observedElapsedSeconds)
  const readMinutes = (value: string) => {
    const minutes = parseNonNegativeNumber(value)
    if (minutes === null) return null
    const seconds = Math.round(minutes * 60)
    if (!validDurationSeconds(seconds)) throw new Error('Controlla i minuti inseriti.')
    return seconds
  }
  return <form className="preferences-form" onSubmit={event => {
    event.preventDefault()
    try {
      const weightsSeconds = readMinutes(weights), cardioSeconds = readMinutes(cardio)
      const actualCardio = cardioSeconds ?? observedCardioSeconds
      if (effectiveOverlap === 'included' && useElapsed && weightsSeconds === null && actualCardio !== null && actualCardio >= observedElapsedSeconds)
        throw new Error('Per questa durata del cardio, indica i minuti di pesi effettivi.')
      onSave(weightsSeconds === null && cardioSeconds === null && !overlap ? null : { weightsSeconds, cardioSeconds, cardioOverlap: overlap || null })
    } catch (failure) { setError((failure as Error).message) }
  }}>
    <fieldset>
      {useElapsed && <label>Il tempo in app comprendeva il cardio?
        <select value={effectiveOverlap} onChange={event => {
          const value = event.target.value as CardioOverlap | ''
          setOverlap(value === defaultCardioOverlap ? '' : value)
        }}>
          {!defaultCardioOverlap && <option value="">Non indicato</option>}
          <option value="included">{defaultCardioOverlap && !overlap ? 'Sì, incluso automaticamente' : 'Sì, era incluso'}</option>
          <option value="excluded">No, era a parte</option>
        </select>
      </label>}
      <label>Minuti di pesi effettivi<input inputMode="decimal" maxLength={14} value={weights} onChange={event => setWeights(event.target.value)} /></label>
      <p className="field-help">Conta anche i recuperi tra le serie.</p>
      <label>Minuti di cardio effettivi<input inputMode="decimal" maxLength={14} value={cardio} onChange={event => setCardio(event.target.value)}
        placeholder={observedCardioSeconds === null ? undefined : minutesFormat.format(observedCardioSeconds / 60)} /></label>
    </fieldset>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="button-row">
      <button className="button secondary">Salva durata</button>
      {saved && <button className="button secondary" type="button" onClick={() => onSave(null)}>Rimuovi correzione</button>}
    </div>
  </form>
}

export function SessionTiming({ session, onChange }: { session: WorkoutSession; onChange: (value: TimingCorrection | null) => void }) {
  const [open, setOpen] = useState(false)
  const { weights, cardio, observedElapsedSeconds } = sessionTiming(session)
  const durations = [{ label: 'Pesi', value: weights }, { label: 'Cardio', value: cardio }].filter(item => item.value.seconds !== null)
  return <div className="session-timing">
    {durations.length > 0 && <p>
      {durations.map(({ label, value }) => `${label} ${displayMinutes.format(value.seconds! / 60)} min${value.source === 'corrected' ? ' (corretti)' : ''}`).join(' · ')}
    </p>}
    <details open={open} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>Correggi durata</summary>
      {open && <>
        {observedElapsedSeconds !== null && <p className="field-help">Tempo in app rilevato: {displayMinutes.format(observedElapsedSeconds / 60)} min.</p>}
        <TimingForm key={JSON.stringify(session.timingCorrection)} session={session} onSave={value => {
          onChange(value)
          setOpen(false)
        }} />
      </>}
    </details>
  </div>
}
