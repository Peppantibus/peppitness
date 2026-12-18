import { useEffect, useId, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { Icon } from '../components/Icon'
import { Modal } from '../components/Modal'
import { formatDate } from '../domain/dates'
import { formatRunClock, freeRunId, parseRunActual, plannedRunId, runDurations, runMetrics, runNumbers, runSurfaces } from '../domain/running-log'
import type { RunActual, RunDurationField, RunLog, RunPrescription } from '../domain/running-log'
import { runningTiming } from '../domain/running'
import type { RunningZones } from '../domain/running'
import type { LoggedRun, RunLogState, RunLogStore } from '../persistence/running-log-store'
import { RunningDetails, runningDuration } from './RunningPlanDetails'

export type RunDialogRequest = { kind: 'create'; date: string; plan: RunPrescription | null } | { kind: 'detail'; id: string }
export interface RunLogAccess { store: RunLogStore; state: RunLogState }
const dateLabel = (date: string) => formatDate(date, { day: 'numeric', month: 'long', year: 'numeric' })
const distance = new Intl.NumberFormat('it-IT', { useGrouping: false, maximumSignificantDigits: 17 })
const percentage = new Intl.NumberFormat('it-IT', { maximumFractionDigits: 1 })
const runName = (log: RunLog) => log.plan?.workout.title ?? 'Corsa libera'

function PlanSummary({ plan }: { plan: RunPrescription }) {
  const { workout } = plan
  const timing = runningTiming(workout)
  return <section className="run-log-plan" aria-label="Seduta prevista">
    <span className="eyebrow">Previsto</span><strong>{workout.title}</strong>
    <p>{runningDuration(timing.totalSeconds)} totali · {runningDuration(timing.runSeconds)} di corsa</p>
    {workout.estimatedKm !== undefined && <p>Distanza stimata {distance.format(workout.estimatedKm)} km</p>}
    {workout.targetKm !== undefined && <p>Obiettivo {distance.format(workout.targetKm)} km</p>}
  </section>
}

export function RunComparison({ log }: { log: RunLog }) {
  const { actual, plan } = log
  const { paceSeconds, runPercent } = runMetrics(actual)
  return <div className="run-log-comparison">
    {plan && <PlanSummary plan={plan} />}
    <section className="run-log-actual" aria-label="Dati svolti">
      <span className="eyebrow">Svolto</span>
      <strong>{distance.format(actual.distanceKm)} km · {formatRunClock(actual.totalSeconds)}</strong>
      <p>Passo medio {formatRunClock(paceSeconds)}/km</p>
      {runPercent !== undefined && <p>{percentage.format(runPercent)}% di corsa</p>}
    </section>
  </div>
}

function ActualDetails({ actual }: { actual: RunActual }) {
  return <>
    <dl className="running-phases">
      {runDurations.map(({ field, label }) => actual[field] !== undefined && <div key={field}><dt>{label}</dt><dd>{formatRunClock(actual[field])}</dd></div>)}
      {runNumbers.map(({ field, label }) => actual[field] !== undefined && <div key={field}><dt>{label}</dt><dd>{actual[field]}</dd></div>)}
      {actual.surface && <div><dt>Superficie</dt><dd>{runSurfaces[actual.surface]}</dd></div>}
    </dl>
    {actual.notes && <div className="running-notes"><strong>Note</strong><p>{actual.notes}</p></div>}
  </>
}

function RunLogForm({ initial, plan, onSave }: {
  initial?: RunActual; plan: RunPrescription | null; onSave: (actual: RunActual) => boolean
}) {
  const help = useId()
  const submitted = useRef(false)
  const [errors, setErrors] = useState<ReturnType<typeof parseRunActual>['errors']>({})
  const [stale, setStale] = useState(false)
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (submitted.current) return
    const form = event.currentTarget
    const data = new FormData(form)
    const read = (name: string) => {
      const value = data.get(name)
      return typeof value === 'string' ? value : ''
    }
    const invalidDurations: Partial<Record<RunDurationField, { unit: 'min' | 'sec'; message: string }>> = {}
    const { actual, errors } = parseRunActual(read, name => {
      const minutes = read(`${name}-min`).trim()
      const seconds = read(`${name}-sec`).trim()
      if (!minutes && !seconds) return undefined
      if (!/^\d*$/.test(minutes)) invalidDurations[name] = { unit: 'min', message: 'Usa un numero intero di minuti.' }
      else if (!/^\d*$/.test(seconds) || Number(seconds) > 59) invalidDurations[name] = { unit: 'sec', message: 'Inserisci da 0 a 59 secondi.' }
      return invalidDurations[name] ? NaN : Number(minutes) * 60 + Number(seconds)
    })
    for (const [name, issue] of Object.entries(invalidDurations)) errors[name as RunDurationField] = issue.message
    setErrors(errors)
    setStale(false)
    const field = Object.keys(errors)[0]
    if (field) {
      const unit = invalidDurations[field as RunDurationField]?.unit ?? 'min'
      const input = form.elements.namedItem(field) ?? form.elements.namedItem(`${field}-${unit}`)
      if (input instanceof HTMLElement) {
        const group = input.closest('details')
        if (group) group.open = true
        input.focus()
      }
      return
    }
    submitted.current = true
    if (!onSave(actual)) {
      submitted.current = false
      setStale(true)
    }
  }
  function field(name: keyof RunActual, label: string, value: string | number | undefined, mode: 'decimal' | 'numeric', placeholder?: string, required?: boolean) {
    const error = errors[name]
    const description = error ? `${help}-${name}-error` : undefined
    return <label className="routine-field" key={name}>{label}
      <input name={name} defaultValue={value} inputMode={mode} placeholder={placeholder} required={required}
        aria-invalid={Boolean(error)} aria-describedby={description} />
      {error && <span className="running-error" id={description} role="alert">{error}</span>}
    </label>
  }
  function durationField(name: RunDurationField, label: string, value: number | undefined) {
    const error = errors[name]
    const description = error ? `${help}-${name}-error` : undefined
    return <fieldset className="run-log-duration" key={name}>
      <legend>{label}</legend>
      <div className="run-log-duration-fields">
        <label className="routine-field">Minuti
          <input name={`${name}-min`} inputMode="numeric" placeholder="0" defaultValue={value === undefined ? undefined : Math.floor(value / 60)}
            aria-invalid={Boolean(error)} aria-describedby={description} />
        </label>
        <label className="routine-field">Secondi
          <input name={`${name}-sec`} inputMode="numeric" placeholder="00" defaultValue={value === undefined ? undefined : String(value % 60).padStart(2, '0')}
            aria-invalid={Boolean(error)} aria-describedby={description} />
        </label>
      </div>
      {error && <span className="running-error" id={description} role="alert">{error}</span>}
    </fieldset>
  }
  return <>
    {plan && <PlanSummary plan={plan} />}
    <form className="run-log-form" noValidate onSubmit={submit}>
      <fieldset>
        <legend>Dati svolti</legend>
        <div className="run-log-fields run-log-required">
          {field('distanceKm', 'Distanza (km)', initial && distance.format(initial.distanceKm), 'decimal', '0,00', true)}
          {durationField('totalSeconds', 'Durata totale', initial?.totalSeconds)}
        </div>
      </fieldset>
      <details className="run-log-optional" open={initial && Object.keys(initial).length > 2 ? true : undefined}>
        <summary>Altri dati (facoltativi)<Icon name="chevronDown" size={16} /></summary>
        <div className="run-log-fields">
          {runDurations.map(({ field: name, label }) => durationField(name, label, initial?.[name]))}
          {runNumbers.map(({ field: name, label }) => field(name, label, initial?.[name], 'numeric'))}
          <label className="routine-field">Superficie<select name="surface" defaultValue={initial?.surface ?? ''}>
            <option value="">Seleziona</option>
            {Object.entries(runSurfaces).map(([value, label]) => <option value={value} key={value}>{label}</option>)}
          </select></label>
          <label className="routine-field run-log-note-field">Note<textarea name="notes" rows={3} defaultValue={initial?.notes} maxLength={4000}
            aria-invalid={Boolean(errors.notes)} aria-describedby={errors.notes ? `${help}-notes-error` : undefined} />
            {errors.notes && <span className="running-error" id={`${help}-notes-error`} role="alert">{errors.notes}</span>}
          </label>
        </div>
      </details>
      {stale && <p className="running-error" role="alert">La corsa è cambiata. Riapri la registrazione per caricare l’ultima versione.</p>}
      <div className="program-actions"><button type="submit" className="button primary">{initial ? 'Salva modifiche' : 'Salva corsa'}</button></div>
    </form>
  </>
}

export function RunLogDialog({ request, history, today, zones, onClose }: {
  request: RunDialogRequest; history: RunLogAccess; today: string; zones?: RunningZones | null; onClose: () => void
}) {
  const [id] = useState(() => request.kind === 'detail' ? request.id
    : request.plan ? plannedRunId(request.plan.activationId, request.date) : freeRunId())
  const [editing, setEditing] = useState<LoggedRun | null>(null)
  const [deleting, setDeleting] = useState<LoggedRun | null>(null)
  const [deleteError, setDeleteError] = useState(false)
  const heading = useRef<HTMLHeadingElement>(null)
  const entry = history.state.entries.find(row => row.log.id === id)
  const date = request.kind === 'create' ? request.date : (editing ?? deleting ?? entry)?.log.date
  const title = request.kind === 'create' ? request.plan ? 'Registra corsa' : 'Registra corsa libera'
    : editing ? 'Modifica corsa' : deleting ? 'Eliminare la corsa?' : 'Dettagli corsa'
  const log = entry?.log
  useEffect(() => { heading.current?.focus({ preventScroll: true }) }, [title])
  return <Modal label={title} variant="sheet" onClose={onClose}>
    <div className="running-manager run-log-dialog">
      <h2 ref={heading} tabIndex={-1}>{title}</h2>
      {date && <p className="small muted"><time dateTime={date}>{dateLabel(date)}</time></p>}
      {request.kind === 'create' ? <RunLogForm plan={request.plan} onSave={actual => {
        const saved = history.store.create({ id, date: request.date, plan: request.plan, zones: zones ?? null, actual, recordedAt: new Date().toISOString() }, today)
        if (saved) onClose()
        return saved
      }} /> : editing ? <RunLogForm initial={editing.log.actual} plan={editing.log.plan} onSave={actual => {
        const saved = history.store.update(id, editing.log.date, actual, editing.revision, today)
        if (saved) setEditing(null)
        return saved
      }} /> : deleting ? <>
        <p>{deleting.log.plan ? 'Eliminerai i dati svolti. La seduta prevista resterà nel programma.' : 'La corsa verrà rimossa dallo storico.'}</p>
        {deleteError && <p role="alert" className="running-error">La corsa è cambiata. Torna al dettaglio e riprova.</p>}
        <div className="program-actions">
          <button type="button" className="button secondary" onClick={() => setDeleting(null)}>Annulla</button>
          <button type="button" className="button danger" onClick={() => {
            if (!history.store.remove(id, deleting.log.date, deleting.revision, today)) {
              setDeleteError(true)
              return
            }
            onClose()
            requestAnimationFrame(() => {
              if (document.activeElement === document.body) document.getElementById('main-content')?.focus({ preventScroll: true })
            })
          }}>Elimina registrazione</button>
        </div>
      </> : log && entry ? <>
        <h3>{runName(log)}</h3>
        <RunComparison log={log} />
        <ActualDetails actual={log.actual} />
        {log.plan && <details className="run-log-optional">
          <summary>Prescrizione salvata<Icon name="chevronDown" size={16} /></summary>
          <p className="small muted">{log.plan.programTitle}</p>
          <RunningDetails workout={log.plan.workout} zones={log.zones} />
        </details>}
        {log.date <= today && <div className="program-actions">
          <button type="button" className="button secondary" onClick={() => setEditing(entry)}>Modifica</button>
          <button type="button" className="button secondary danger" onClick={() => { setDeleteError(false); setDeleting(entry) }}>Elimina</button>
        </div>}
      </> : <p role="status">Registrazione non disponibile.</p>}
    </div>
  </Modal>
}

export function RunLogList({ entries, onOpen, daily = false }: { entries: LoggedRun[]; onOpen: (id: string) => void; daily?: boolean }) {
  if (!entries.length) return null
  return <div className="history-list run-log-list">{entries.map(({ log }) => <button key={log.id} type="button"
    className="history-card panel" aria-haspopup="dialog" onClick={() => onOpen(log.id)}>
    <span className="meal-icon"><Icon name="check" size={20} /></span>
    <span>
      <strong>{runName(log)}</strong>
      {!daily && <small><time dateTime={log.date}>{dateLabel(log.date)}</time></small>}
      <small>{daily && 'Corsa completata · '}{distance.format(log.actual.distanceKm)} km · {formatRunClock(log.actual.totalSeconds)}
        {!daily && ` · ${formatRunClock(runMetrics(log.actual).paceSeconds)}/km`}
      </small>
    </span>
    <Icon name="chevron" size={20} />
  </button>)}</div>
}

export function RunningHistory({ history, today }: { history: RunLogAccess; today: string }) {
  const [dialog, setDialog] = useState<RunDialogRequest | null>(null)
  const { state } = history
  return <>
    {state.entries.length ? <RunLogList entries={state.entries} onOpen={id => setDialog({ kind: 'detail', id })} />
      : <p className="panel workout-history-empty">{state.ready ? 'Le corse registrate compariranno qui.' : 'Caricamento delle corse…'}</p>}
    {dialog && <RunLogDialog request={dialog} history={history} today={today} onClose={() => setDialog(null)} />}
  </>
}

export function RunLogStatus({ history }: { history: RunLogAccess }) {
  const { state, store } = history
  const [choice, setChoice] = useState<{ conflict: NonNullable<RunLogState['conflict']>; keep: boolean } | null>(null)
  const [error, setError] = useState(false)
  if (!state.conflict && state.storage && state.sync === 'synced') return null
  return <div className="morning-sync">
    <p role="status">{!state.storage ? 'Archivio locale dello storico corsa non disponibile.'
      : state.conflict ? `La corsa del ${dateLabel(state.conflict.date)} richiede una scelta per sincronizzare le modifiche.`
        : state.sync === 'waiting' && state.pending === 0 ? 'Aggiornamento dello storico corsa non disponibile.'
          : state.sync === 'sending' ? 'Sincronizzazione dello storico corsa…' : 'Modifiche alle corse salvate sul dispositivo, in attesa di invio.'}</p>
    {state.sync === 'waiting' && <button className="text-button" type="button" onClick={store.retry}>Riprova</button>}
    {state.conflict && <div className="program-actions">
      <button className="button secondary" type="button" onClick={() => { setError(false); setChoice({ conflict: state.conflict!, keep: false }) }}>Usa corsa online</button>
      {!state.conflict.invalid && <button className="button secondary" type="button" onClick={() => { setError(false); setChoice({ conflict: state.conflict!, keep: true }) }}>Mantieni modifiche alla corsa</button>}
    </div>}
    {choice && <Modal label="Conferma sincronizzazione dello storico corsa" onClose={() => setChoice(null)}>
      <h2>{choice.keep ? 'Inviare le tue modifiche?' : 'Usare i dati online?'}</h2>
      <p>{choice.keep ? 'Applicherai le modifiche locali alla corsa online.' : 'Le modifiche locali a questa corsa saranno scartate.'}</p>
      {error && <p className="running-error" role="alert">Sincronizzazione non disponibile. Riprova.</p>}
      <div className="program-actions">
        <button type="button" className="button secondary" onClick={() => setChoice(null)}>Annulla</button>
        <button type="button" className="button primary" disabled={state.resolving} onClick={async () => {
          if (await store.resolve(choice.conflict, choice.keep)) setChoice(null)
          else setError(true)
        }}>Conferma</button>
      </div>
    </Modal>}
  </div>
}
