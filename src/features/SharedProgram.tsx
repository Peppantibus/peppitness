import { useEffect, useMemo, useRef, useState } from 'react'
import { programShareHash } from '../app/program-share-route'
import { navigate } from '../app/route'
import { useAuth } from '../auth/AuthProvider'
import { BrandLogo } from '../components/BrandLogo'
import { createProgramSharesRepository, ProgramShareFailure, readProgramShare } from '../persistence/program-shares-repository'
import type { ProgramPreviewDocument } from '../domain/programs'
import { ProgramPreview } from './ProgramPreview'

type Preview = { status: 'loading' | 'missing' | 'error' } | { status: 'ready'; document: ProgramPreviewDocument }

export function SharedProgram({ token }: { token: string | null }) {
  const { client, state } = useAuth()
  const owner = state.session?.user.id
  const repository = useMemo(() => client && owner ? createProgramSharesRepository(client, owner) : null, [client, owner])
  const [preview, setPreview] = useState<Preview>({ status: 'loading' })
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    document.title = 'Scheda condivisa · peppitness'
    window.scrollTo({ top: 0 })
  }, [token])

  useEffect(() => {
    if (!token || !client) return
    const controller = new AbortController()
    void readProgramShare(client, token, AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]))
      .then(document => { if (!controller.signal.aborted) setPreview(document ? { status: 'ready', document } : { status: 'missing' }) })
      .catch(() => { if (!controller.signal.aborted) setPreview({ status: 'error' }) })
    return () => controller.abort()
  }, [token, client, attempt])

  const missing = !token || preview.status === 'missing'
  return <main id="main-content" className="shared-program-page">
    <a className="shared-program-brand" href="/" aria-label="Home Peppitness"><BrandLogo title="peppitness" /></a>
    {missing ? <section className="panel shared-program-status"><h1>Scheda non disponibile</h1><p>Il link potrebbe essere errato o essere stato revocato. Chiedi un nuovo link a chi ti ha inviato la scheda.</p></section>
      : !client || preview.status === 'error' ? <section className="panel shared-program-status"><h1>Impossibile aprire la scheda</h1><p>Controlla la connessione e riprova.</p>
        <button className="button secondary" onClick={() => { setPreview({ status: 'loading' }); setAttempt(value => value + 1) }}>Riprova</button>
      </section>
        : preview.status === 'ready' ? <>
          <header className="shared-program-heading"><p className="eyebrow">Scheda condivisa</p><h1>{preview.document.title}</h1></header>
          <ProgramPreview document={preview.document} shared />
          <section className="panel shared-program-status">
            <SaveSharedProgram key={owner ?? 'visitor'} token={token} repository={repository} loading={state.status === 'loading'}
              onMissing={() => setPreview({ status: 'missing' })} />
          </section>
        </> : <p role="status">Caricamento della scheda…</p>}
  </main>
}

function SaveSharedProgram({ token, repository, loading, onMissing }: {
  token: string; repository: ReturnType<typeof createProgramSharesRepository> | null; loading: boolean; onMissing: () => void
}) {
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const mounted = useRef(false)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const save = async () => {
    if (!repository || saving) return
    const originHash = window.location.hash
    setSaving(true)
    setError('')
    try {
      const copy = await repository.save(token)
      if (mounted.current && window.location.hash === originHash) navigate(`/scheda/programmi/ricevuta/${copy}`)
    } catch (failure) {
      if (!mounted.current || window.location.hash !== originHash) return
      const code = failure instanceof ProgramShareFailure ? failure.code : undefined
      if (code === 'PT404') onMissing()
      else if (code === '42501') window.location.hash = programShareHash(token, true)
      else setError(code === 'PT410' ? 'Hai già salvato e poi eliminato questa copia.' : 'Salvataggio non confermato. Controlla la connessione e riprova.')
    } finally {
      if (mounted.current) setSaving(false)
    }
  }

  return <>
    <p>{repository ? 'La copia sarà una bozza modificabile. Da lì potrai scegliere quando iniziare.' : 'Accedi con il tuo account Peppitness per salvarne una copia.'}</p>
    {repository && <p className="small muted">Gli esercizi comuni della scheda già presenti nel tuo archivio verranno riattivati se necessario.</p>}
    {loading ? <p role="status">Verifica dell’accesso…</p> : repository
      ? <button className="button primary" disabled={saving} onClick={() => void save()}>{saving ? 'Salvataggio…' : 'Salva tra le mie schede'}</button>
      : <a className="button primary" href={programShareHash(token, true)}>Salva tra le mie schede</a>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </>
}
