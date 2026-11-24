import { MuscleGroupBadge } from '../components/MuscleGroupBadge'
import { loadLabels } from '../domain/exercises'
import { exerciseMuscleGroup, isTimedCardio } from '../domain/muscle-groups'
import type { ProgramPreviewDocument } from '../domain/programs'

export function ProgramPreview({ document, shared = false }: { document: ProgramPreviewDocument; shared?: boolean }) {
  return <div className="program-preview">
    {!shared && <h3>{document.title}</h3>}
    {(document.guidance || !shared) && <p className="catalog-note">{document.guidance || 'Nessuna istruzione generale'}</p>}
    {document.days.map(day => <section key={day.id} className={shared ? 'panel shared-program-day' : undefined}>
      {shared ? <h2>{day.label} · {day.title}</h2> : <h4>{day.label} · {day.title}</h4>}
      {day.note && <p className="catalog-note">{day.note}</p>}
      <ol>{day.exercises.map(item => <li key={item.id}>
        <strong>{item.exercise.name}</strong> {(!shared || exerciseMuscleGroup(item.exercise)) && <MuscleGroupBadge exercise={item.exercise} />}
        <p className="small muted">{[item.exercise.variant, item.exercise.equipment, loadLabels[item.exercise.loadConvention],
          item.exercise.loadUnit, item.exercise.perSide ? 'Per lato' : ''].filter(Boolean).join(' · ')}</p>
        <p>{isTimedCardio(item.exercise) && !shared ? `${Math.round(Number(item.durationSeconds) / 60 * 100) / 100} minuti` : <>
          {item.sets} serie{Number(item.optionalSets) > 0 ? ` + ${item.optionalSets} facoltative` : ''} · {
            item.exercise.measurementMode === 'reps' ? `${item.repsMin}–${item.repsMax} ripetizioni` : `${item.durationSeconds} secondi`
          } · Recupero {item.restSeconds} s
        </>}{item.rir !== '' ? ` · RIR ${item.rir}` : ''}{item.rpe !== '' ? ` · RPE ${item.rpe}` : ''}</p>
        {shared && item.exercise.note && <p className="catalog-note">{item.exercise.note}</p>}
        {item.note && <p className="catalog-note">{item.note}</p>}
      </li>)}</ol>
      {!day.exercises.length && <p>Nessun esercizio</p>}
    </section>)}
  </div>
}
