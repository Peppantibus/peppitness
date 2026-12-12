import { useState } from 'react'
import { formatDate } from '../domain/dates'
import { formatDecimal } from '../domain/diary'
import { isBodyDate, newestMeasurementFirst, validBodyProfile } from '../domain/body-data'
import type { BodyMeasurement, BodyProfile } from '../domain/body-data'
import { parseNonNegativeNumber } from '../domain/validation'
import type { DiaryState, DiaryStore } from '../persistence/diary-store'
import { Icon } from '../components/Icon'
import { BodyDateField } from './BodyDateField'

function ProfileForm({ profile, today, onSave }: {
  profile?: BodyProfile; today: string; onSave: (value: BodyProfile) => void
}) {
  const [height, setHeight] = useState(formatDecimal(profile?.heightCm ?? null))
  const [birth, setBirth] = useState(profile?.birthDate ?? '')
  const [error, setError] = useState('')
  const initialHeight = formatDecimal(profile?.heightCm ?? null), initialBirth = profile?.birthDate ?? ''
  return <form className="body-form body-profile-form" onSubmit={event => {
    event.preventDefault()
    try {
      const value = { heightCm: parseNonNegativeNumber(height), birthDate: birth || null }
      if (!validBodyProfile(value) || birth > today) throw new Error('Controlla l’altezza e la data di nascita.')
      onSave(value)
      setHeight(formatDecimal(value.heightCm))
      setError('')
    } catch (failure) { setError((failure as Error).message) }
  }}>
    <fieldset className="body-profile-fields">
      <label>Altezza (cm)<input inputMode="decimal" maxLength={14} value={height} onChange={event => setHeight(event.target.value)} /></label>
      <BodyDateField label="Data di nascita" value={birth} today={today} optional onChange={setBirth} />
    </fieldset>
    {error && <p className="form-error" role="alert">{error}</p>}
    <button className="button secondary" disabled={height === initialHeight && birth === initialBirth}>Salva dati</button>
  </form>
}

function MeasurementForm({ measurement, today, onSave, onCancel }: {
  measurement?: BodyMeasurement; today: string
  onSave: DiaryStore['saveBodyMeasurement']; onCancel: () => void
}) {
  const [date, setDate] = useState(measurement?.date ?? today)
  const [weight, setWeight] = useState(formatDecimal(measurement?.weightKg ?? null))
  const [fat, setFat] = useState(formatDecimal(measurement?.bodyFatPercent ?? null))
  const [error, setError] = useState('')
  return <form className="body-form body-measurement-form" onSubmit={event => {
    event.preventDefault()
    try {
      const weightKg = parseNonNegativeNumber(weight)
      const bodyFatPercent = parseNonNegativeNumber(fat)
      if (!isBodyDate(date) || date > today || weightKg === null || weightKg <= 0 || weightKg > 1000)
        throw new Error('Controlla la data e il peso.')
      if (bodyFatPercent !== null && bodyFatPercent > 100) throw new Error('Inserisci una percentuale tra 0 e 100.')
      if (!onSave({ date, weightKg, bodyFatPercent }, measurement?.id)) throw new Error('Riapri la misurazione e riprova.')
      onCancel()
    } catch (failure) { setError((failure as Error).message) }
  }}>
    <fieldset className="body-profile-fields">
      <BodyDateField label="Data della misurazione" value={date} today={today} onChange={setDate} />
      <label>Peso (kg)<input inputMode="decimal" required maxLength={14} value={weight} onChange={event => setWeight(event.target.value)} /></label>
      <label>Massa grassa (%)<input inputMode="decimal" maxLength={14} placeholder="Facoltativa" value={fat} onChange={event => setFat(event.target.value)} /></label>
    </fieldset>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="button-row">
      <button className="button primary">{measurement ? 'Salva correzione' : 'Salva misurazione'}</button>
      <button className="button secondary" type="button" onClick={onCancel}>Annulla</button>
    </div>
  </form>
}

export function BodyData({ state, store, today }: { state: DiaryState; store: DiaryStore; today: string }) {
  const [editing, setEditing] = useState<string | null>(null)
  const { bodyProfile, bodyMeasurements } = state.view
  const measurements = [...(bodyMeasurements ?? [])].sort(newestMeasurementFirst)
  const measurement = measurements.find(item => item.id === editing)
  return <details className="panel settings-panel body-data" aria-labelledby="body-data-title">
    <summary><Icon name="user" size={20} /><strong id="body-data-title">I miei dati</strong><Icon name="chevronDown" size={16} /></summary>
    {state.phase === 'loading' && <p role="status">Caricamento dei dati…</p>}
    {state.phase === 'error' && <button className="button secondary" onClick={() => void store.refresh()}>Ricarica i dati</button>}
    {state.phase === 'ready' && <>
      <p className="field-help">Tutti i dati del profilo sono facoltativi.</p>
      <ProfileForm key={JSON.stringify(bodyProfile)} profile={bodyProfile} today={today} onSave={store.saveBodyProfile} />
      <section className="body-measurement-section" aria-labelledby="body-measurements-title">
        <header><h3 id="body-measurements-title">Misurazioni</h3>
          {!editing && <button className="text-button" aria-label="Aggiungi misurazione" onClick={() => setEditing('new')}><Icon name="plus" size={16} />Aggiungi</button>}
        </header>
        {(editing === 'new' || measurement) && <MeasurementForm key={editing} measurement={measurement} today={today} onSave={store.saveBodyMeasurement} onCancel={() => setEditing(null)} />}
        {measurements.length > 0 && <ul className="body-measurements">
          {measurements.map(item => {
            const date = formatDate(item.date, { day: 'numeric', month: 'long', year: 'numeric' })
            return <li key={item.id}>
              <div><strong>{formatDecimal(item.weightKg)} kg</strong><time dateTime={item.date}>{date}</time>
                {item.bodyFatPercent !== null && <small>{formatDecimal(item.bodyFatPercent)}% massa grassa</small>}</div>
              <button type="button" className="button secondary" aria-label={`Correggi misurazione del ${date}, ${formatDecimal(item.weightKg)} kg`} onClick={() => setEditing(item.id)}>Correggi</button>
            </li>
          })}
        </ul>}
      </section>
    </>}
  </details>
}
