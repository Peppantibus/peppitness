import { useEffect, useMemo, useState } from 'react'
import { useAuth } from '../auth/AuthProvider'
import { programShareHash } from '../app/program-share-route'
import { Icon } from '../components/Icon'
import { Modal } from '../components/Modal'
import type { ProgramVersion } from '../domain/programs'
import { createProgramSharesRepository, ProgramShareFailure } from '../persistence/program-shares-repository'
import type { ProgramShareLink } from '../persistence/program-shares-repository'

const urlFor = (token: string) => new URL(programShareHash(token), window.location.origin + window.location.pathname).href

export function ProgramShareDialog({ planId, versions, preferredId, onClose }: {
  planId: string; versions: ProgramVersion[]; preferredId?: string; onClose: () => void
}) {
  const { client, state } = useAuth()
  const owner = state.session?.user.id
  const repository = useMemo(() => client && owner ? createProgramSharesRepository(client, owner) : null, [client, owner])
  const [versionId, setVersionId] = useState(preferredId ?? versions[0]?.id)
  const version = versions.find(item => item.id === versionId)
  const [links, setLinks] = useState<ProgramShareLink[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [confirm, setConfirm] = useState<string | null>(null)
  const [manual, setManual] = useState<string | null>(null)

  useEffect(() => {
    if (!repository) return
    const controller = new AbortController()
    void repository.list(planId, AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]))
      .then(items => { if (!controller.signal.aborted) setLinks(items) })
      .catch(() => { if (!controller.signal.aborted) setError('Impossibile caricare i link. Controlla la connessione e riprova.') })
    return () => controller.abort()
  }, [repository, planId, attempt])

  const mutate = async (action: () => Promise<string>) => {
    if (!repository || busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const message = await action()
      setLinks(await repository.list(planId))
      setNotice(message)
    } catch (failure) {
      const code = failure instanceof ProgramShareFailure ? failure.code : undefined
      setError(code === 'PT409' ? 'La versione è cambiata. Riapri la scheda aggiornata e riprova.'
        : code === 'PT422' ? 'Aggiungi almeno una giornata e un esercizio per ogni giornata prima di creare il link.'
          : 'Operazione non confermata. Controlla la connessione e riprova.')
    } finally {
      setBusy(false)
    }
  }

  const copy = async (token: string) => {
    setNotice('')
    try {
      await navigator.clipboard.writeText(urlFor(token))
      setManual(null)
      setNotice('Link copiato.')
    } catch { setManual(token) }
  }
  const share = async (link: ProgramShareLink) => {
    setNotice('')
    try { await navigator.share({ title: link.title, url: urlFor(link.token) }) }
    catch (failure) {
      if (!(failure instanceof DOMException && failure.name === 'AbortError')) setManual(link.token)
    }
  }

  return <Modal label="Condividi scheda" variant="sheet" onClose={onClose}>
    <div className="program-share-dialog">
      <h2>Condividi scheda</h2>
      <p>Chiunque abbia il link potrà leggere questa versione della scheda, comprese le istruzioni e le note incluse. Le modifiche successive richiedono un nuovo link.</p>
      {versions.length > 1 && <label>Versione da condividere
        <select value={versionId} disabled={busy} onChange={event => setVersionId(event.target.value)}>
          {versions.map(item => <option key={item.id} value={item.id}>Versione {item.number} · {item.title}{item.status === 'draft' ? ' (bozza salvata)' : ''}</option>)}
        </select>
      </label>}
      {repository && version && <button type="button" className="button primary" disabled={busy || !links}
        onClick={() => void mutate(async () => { await repository.create(version); return 'Link pronto.' })}><Icon name="link" size={20} />Crea link</button>}
      {links === null && !error && <p role="status">Caricamento dei link…</p>}
      {links === null && error && <button className="button secondary" onClick={() => { setError(''); setAttempt(value => value + 1) }}>Riprova</button>}
      {error && <p className="form-error" role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {Boolean(links?.length) && <section aria-label="Link attivi"><h3>Link attivi</h3>
        <ul className="program-share-links">{links?.map(link => <li key={link.token}>
          <strong>{link.title}</strong>
          <p className="small muted">Versione {link.version_number} · {new Date(link.created_at).toLocaleString('it-IT', { dateStyle: 'short', timeStyle: 'short' })}</p>
          {confirm === link.token ? <>
            <p>Revocare il link? Le copie già salvate resteranno disponibili ai destinatari.</p>
            <div className="program-actions"><button className="button secondary" disabled={busy} onClick={() => setConfirm(null)}>Annulla</button>
              <button className="button danger" disabled={busy} onClick={() => void mutate(async () => {
                await repository?.revoke(link.token)
                setConfirm(null)
                return 'Link revocato.'
              })}>Revoca link</button></div>
          </> : <div className="program-actions">
            {typeof navigator.share === 'function' && <button className="button secondary" onClick={() => void share(link)}><Icon name="link" size={20} />Condividi</button>}
            <button className="button secondary" onClick={() => void copy(link.token)}><Icon name="copy" size={20} />Copia link</button>
            <button className="text-button delete-link" disabled={busy} onClick={() => setConfirm(link.token)}>Revoca</button>
          </div>}
          {manual === link.token && <label>Copia il link da qui<input readOnly value={urlFor(link.token)} onFocus={event => event.target.select()} /></label>}
        </li>)}</ul>
      </section>}
    </div>
  </Modal>
}
