import { useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { Icon } from '../components/Icon'
import { Modal } from '../components/Modal'
import { Segmented } from '../components/Segmented'
import { formatDate } from '../domain/dates'
import { plannedRunId, validRunDate } from '../domain/running-log'
import { heartRateZones, parseRunningProgram, runningImportMaxBytes, runningTiming, validRunningZones } from '../domain/running'
import type { RunningProgram, RunningWorkout } from '../domain/running'
import type { RunningState, RunningStore } from '../persistence/running-store'
import { RunningDetails, runningDuration as duration } from './RunningPlanDetails'
import { RunLogDialog, RunLogList, RunComparison } from './RunningLog'
import type { RunDialogRequest, RunLogAccess } from './RunningLog'
import './running.css'

type Props = { state: RunningState; store: RunningStore }

function ImportRunning({ state, store, onClose }: Props & { onClose: () => void }) {
  const [preview, setPreview] = useState<{ program: RunningProgram; revision: number } | null>(null)
  const [error, setError] = useState('')
  const [reading, setReading] = useState(false)
  const selection = useRef(0)
  async function read(file: File | undefined) {
    const request = ++selection.current
    setPreview(null)
    setError('')
    setReading(Boolean(file))
    if (!file) return
    try {
      if (file.size > runningImportMaxBytes) throw new Error('Il file JSON può pesare al massimo 512 KB.')
      const input = await file.text().catch(() => { throw new Error('Impossibile leggere il file selezionato.') })
      if (request !== selection.current) return
      setPreview({ program: parseRunningProgram(input), revision: store.getSnapshot().revisions.program })
    } catch (error) {
      if (request === selection.current) setError(error instanceof Error ? error.message : 'Impossibile importare il programma.')
    } finally { if (request === selection.current) setReading(false) }
  }
  return <>
    <p className="small muted">{state.program ? `Programma attivo · ${state.program.title}` : 'Seleziona un file JSON per vedere le sedute prima di attivare il programma.'}</p>
    <label className="routine-field">File JSON<input className="running-file" type="file" accept=".json,application/json" onChange={event => void read(event.target.files?.[0])} /></label>
    {reading && <p className="small muted" role="status">Lettura del programma…</p>}
    {error && <p className="small running-error" role="alert">{error}</p>}
    {preview && <section aria-label="Anteprima programma corsa">
      <h3>{preview.program.title}</h3>
      <p className="small muted">{preview.program.workouts.length} {preview.program.workouts.length === 1 ? 'seduta' : 'sedute'}</p>
      <div className="running-preview-list">
        {preview.program.workouts.map(workout => <details key={workout.date}>
          <summary>
            <span><strong>{workout.title}</strong><small>{formatDate(workout.date, { day: 'numeric', month: 'long', year: 'numeric' })} · {workout.type} · Settimana {workout.week}</small></span>
            <span>{duration(runningTiming(workout).totalSeconds)}</span><Icon name="chevronDown" size={16} />
          </summary>
          <div className="running-preview-details"><RunningDetails workout={workout} zones={state.zones} /></div>
        </details>)}
      </div>
      {state.program && <p className="small">L’attivazione sostituisce il programma di corsa attuale.</p>}
      <div className="program-actions">
        <button type="button" className="button primary" disabled={!state.known || state.conflict === 'program'} onClick={() => {
          if (store.save({ kind: 'program', document: preview.program }, preview.revision)) onClose()
          else setError('Il programma è cambiato. Seleziona di nuovo il file per aggiornare l’anteprima.')
        }}>{state.program ? 'Sostituisci programma' : 'Attiva programma'}</button>
      </div>
    </section>}
  </>
}

function ZonesEditor({ state, store, onClose }: Props & { onClose: () => void }) {
  const [revision] = useState(state.revisions.zones)
  const [error, setError] = useState('')

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const zones = Object.fromEntries(heartRateZones.map(zone => [zone, { minBpm: Number(form.get(`min-${zone}`)), maxBpm: Number(form.get(`max-${zone}`)) }]))
    if (!validRunningZones(zones)) {
      setError('Inserisci cinque intervalli crescenti, senza sovrapposizioni. I valori devono essere interi tra 1 e 300 BPM.')
      return
    }
    if (store.save({ kind: 'zones', document: zones }, revision)) onClose()
    else setError('Le zone sono cambiate. Riapri la configurazione per caricare i valori aggiornati.')
  }

  return <form onSubmit={save}>
    <p className="small muted">Inserisci il minimo e il massimo in BPM per ciascuna zona.</p>
    {heartRateZones.map(zone => <fieldset className="running-zone-fields" key={zone}>
      <legend>Zona {zone}</legend>
      <label className="routine-field">Min BPM<input type="number" inputMode="numeric" name={`min-${zone}`} min="1" max="300" required defaultValue={state.zones?.[zone].minBpm} /></label>
      <label className="routine-field">Max BPM<input type="number" inputMode="numeric" name={`max-${zone}`} min="1" max="300" required defaultValue={state.zones?.[zone].maxBpm} /></label>
    </fieldset>)}
    {error && <p className="small running-error" role="alert">{error}</p>}
    <div className="program-actions"><button type="submit" className="button primary" disabled={!state.known || state.conflict === 'zones'}>Salva zone</button></div>
  </form>
}

function RunningStatus({ state, store }: Props) {
  const [choice, setChoice] = useState<boolean | null>(null)
  const [error, setError] = useState(false)
  const conflictMessage = state.conflict === 'program' ? 'Risolvi il conflitto del programma corsa.' : 'Risolvi il conflitto delle zone cardiache.'
  if (!state.conflict && state.storage && state.sync === 'synced') return null
  return <div className="morning-sync">
    <p role="status">{!state.storage ? 'Archivio locale della corsa non disponibile. Tieni aperta la pagina fino alla sincronizzazione.'
      : state.conflict ? conflictMessage
        : state.sync === 'waiting' ? state.pending ? 'Corsa salvata sul dispositivo. Invio appena torna la connessione.' : 'Aggiornamento della corsa non disponibile.'
          : state.sync === 'sending' ? 'Sincronizzazione corsa…' : 'Corsa salvata sul dispositivo, in attesa di invio.'}</p>
    {state.sync === 'waiting' && <button type="button" className="text-button" onClick={store.retry}>Riprova</button>}
    {state.conflict && <div className="program-actions">
      <button type="button" className="button secondary" onClick={() => { setChoice(false); setError(false) }}>Usa dati online</button>
      <button type="button" className="button secondary" onClick={() => { setChoice(true); setError(false) }}>Mantieni modifiche corsa</button>
    </div>}
    {state.conflict && choice !== null && <Modal label="Conferma sincronizzazione corsa" onClose={() => setChoice(null)}>
      <h2>{choice ? 'Inviare le tue modifiche?' : 'Usare i dati online?'}</h2>
      <p>{choice ? 'Le modifiche locali sostituiranno i dati online in conflitto.' : 'Le modifiche locali in conflitto saranno scartate.'}</p>
      {error && <p role="alert" className="running-error">Sincronizzazione non disponibile. Riprova.</p>}
      <div className="program-actions"><button type="button" className="button secondary" onClick={() => setChoice(null)}>Annulla</button>
        <button type="button" className="button primary" disabled={state.resolving} onClick={async () => {
          if (await store.resolve(state.conflict!, choice)) setChoice(null)
          else setError(true)
        }}>Conferma</button>
      </div>
    </Modal>}
  </div>
}

export function RunningToday({ workout, state, store, date, today, history }: Props & {
  workout: RunningWorkout | undefined; date: string; today: string; history: RunLogAccess
}) {
  const [view, setView] = useState<'program' | 'zones' | null>(null)
  const [dialog, setDialog] = useState<RunDialogRequest | null>(null)
  const close = () => setView(null)
  const canRecord = validRunDate(date) && date <= today
  const plan = workout && state.activationId && state.program ? { activationId: state.activationId, programTitle: state.program.title, workout } : null
  const entries = history.state.entries.filter(entry => entry.log.date === date)
  const completed = plan ? entries.find(entry => entry.log.id === plannedRunId(plan.activationId, date)) : undefined
  return <>
    {workout ? <section className="panel running-card" aria-label={completed ? 'Corsa completata' : 'Corsa prevista'}>
      <header className="running-card-header">
        <span className="morning-entry-icon"><Icon name="trend" /></span>
        <div><span className="eyebrow">Corsa · Settimana {workout.week}</span><h2>{workout.title}</h2><p className="small muted">{workout.type}</p></div>
        <button type="button" className="icon-button" aria-label="Gestisci corsa" aria-haspopup="dialog" onClick={() => setView('program')}><Icon name="more" size={20} /></button>
      </header>
      {completed ? <>
        <p className="running-completed" role="status"><Icon name="check" size={16} /> Corsa completata</p>
        <RunComparison log={completed.log} />
      </> : <RunningDetails workout={workout} zones={state.zones} />}
      {(completed || canRecord && plan) && <div className="running-card-actions">
        <button type="button" className={`button ${completed ? 'secondary' : 'primary'}`} aria-haspopup="dialog" onClick={() => {
          setDialog(completed ? { kind: 'detail', id: completed.log.id } : { kind: 'create', plan, date })
        }}>{completed ? 'Dettagli corsa' : 'Registra corsa'}</button>
      </div>}
      {canRecord && !plan && <p className="small muted">Sincronizza il programma per collegare la registrazione alla seduta.</p>}
    </section> : <button type="button" className="morning-entry running-entry" aria-haspopup="dialog" onClick={() => setView('program')}>
      <span className="morning-entry-icon"><Icon name="trend" /></span>
      <span className="morning-entry-copy"><strong>Corsa</strong><small>{state.program ? 'Nessuna corsa prevista per questa data' : state.known ? 'Importa un programma' : 'Programma di corsa'}</small></span>
      <span className="morning-entry-side"><Icon name="chevron" size={16} /></span>
    </button>}
    <RunLogList daily entries={entries.filter(entry => entry !== completed)} onOpen={id => setDialog({ kind: 'detail', id })} />
    {view && <Modal label="Gestisci corsa" variant="sheet" onClose={close}>
      <div className="running-manager">
        <h2>Gestisci corsa</h2>
        {canRecord && <button className="button secondary running-free-action" type="button" onClick={() => {
          close()
          setDialog({ kind: 'create', date, plan: null })
        }}><Icon name="plus" size={20} />Registra corsa libera</button>}
        <Segmented label="Gestione corsa" value={view} onChange={setView} options={[
          { value: 'program', label: 'Programma' }, { value: 'zones', label: 'Zone cardiache' },
        ]} />
        {!state.known && <p className="small muted" role="status">In attesa dei dati della corsa.</p>}
        {view === 'program' ? <ImportRunning state={state} store={store} onClose={close} />
          : state.known && <ZonesEditor state={state} store={store} onClose={close} />}
      </div>
    </Modal>}
    {dialog && <RunLogDialog request={dialog} history={history} today={today} zones={state.zones} onClose={() => setDialog(null)} />}
    <RunningStatus state={state} store={store} />
  </>
}
