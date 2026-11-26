import { createContext, lazy, Suspense, useContext, useEffect, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import { BrandLogo } from '../components/BrandLogo'
import { parseProgramShareHash, programShareHash } from '../app/program-share-route'
import type { SupabaseClient } from '@supabase/supabase-js'
import { getSupabaseClient } from './client'
import { authErrorMessage } from './errors'
import { Landing, landingUrl, legacyLandingHash, signInHash } from './Landing'
import { ForgotPassword, PasswordRecovery } from './PasswordRecovery'
import { captureRecovery, recoveryActive, recoveryRevision } from './recovery-client'
import { forgotHash } from './recovery-url'
import { MfaGate } from './MfaGate'
import { observeSession } from './session'
import type { AuthState } from './session'

const SharedProgram = lazy(() => import('../features/SharedProgram').then(module => ({ default: module.SharedProgram })))

interface AuthContextValue { state: AuthState; client: SupabaseClient | null; logoutUnconfirmed: boolean; reportLogoutFailure: () => void }
const AuthContext = createContext<AuthContextValue>({ state: { status: 'unconfigured', session: null }, client: null, logoutUnconfirmed: false, reportLogoutFailure: () => undefined })
export function useAuth() { return useContext(AuthContext) }

export function AuthProvider({ children }: { children: ReactNode }) {
  const [client] = useState(getSupabaseClient)
  const [state, setState] = useState<AuthState>({ status: client ? 'loading' : 'unconfigured', session: null })
  const [logoutUnconfirmed, setLogoutUnconfirmed] = useState(false)
  useEffect(() => client ? observeSession(client, next => {
    setState(next)
    if (next.session) setLogoutUnconfirmed(false)
  }) : undefined, [client])
  return <AuthContext.Provider value={{ state, client, logoutUnconfirmed, reportLogoutFailure: () => setLogoutUnconfirmed(true) }}>{children}</AuthContext.Provider>
}

function subscribeHash(callback: () => void) { const handler = () => { captureRecovery(); callback() }; window.addEventListener('hashchange', handler); return () => window.removeEventListener('hashchange', handler) }
const currentHash = () => `${window.location.hash}|${recoveryActive()}|${recoveryRevision()}`

export function AuthGate({ children }: { children: ReactNode }) {
  const { state, client, logoutUnconfirmed } = useAuth()
  useSyncExternalStore(subscribeHash, currentHash)
  const hash = window.location.hash
  const recovering = recoveryActive()
  const forgot = hash === forgotHash
  const signedIn = state.status === 'signed-in'
  const home = !hash || hash === '#/' || hash === legacyLandingHash
  const share = parseProgramShareHash(hash)
  const showSharePreview = Boolean(share && (!share.login || !client))
  useEffect(() => {
    if (!signedIn || recovering || forgot) return
    if (home || hash === signInHash) window.location.replace('#/dieta')
  }, [signedIn, hash, home, recovering, forgot])
  useEffect(() => {
    if (state.status !== 'signed-out' || !home || !hash || recovering) return
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`)
    window.dispatchEvent(new HashChangeEvent('hashchange'))
  }, [state.status, home, hash, recovering])
  const showLanding = state.status === 'signed-out' && Boolean(client) && home && !recovering
  useEffect(() => {
    if (state.status === 'signed-out' && !showSharePreview) document.title = showLanding ? 'peppitness · Un giorno alla volta' : 'Accedi · peppitness'
  }, [state.status, showLanding, showSharePreview])
  if (recovering && client) return <PasswordRecovery key={recoveryRevision()} />
  if (showSharePreview) return <Suspense fallback={<main id="main-content"><p role="status">Caricamento della scheda…</p></main>}>
    <SharedProgram key={share?.token} token={share?.token ?? null} />
  </Suspense>
  if (signedIn && share?.token && client) return <MfaGate client={client} session={state.session} requireOnline
    onExit={() => window.location.replace(programShareHash(share.token!))}>
    <ReturnToSharedProgram token={share.token} />
  </MfaGate>
  if (state.status === 'unconfigured') return children
  if (signedIn && !forgot) return client ? <MfaGate client={client} session={state.session}>{children}</MfaGate> : children
  if (showLanding) return <Landing />
  return <main className="auth-page" id="main-content">
    <section className="panel auth-card" aria-labelledby="auth-title">
      <BrandLogo className="auth-logo" title="peppitness" />
      {forgot && client ? <ForgotPassword client={client} /> : state.status === 'loading' ? <><h1 id="auth-title">Il tuo spazio</h1><p role="status">Verifica dell’accesso…</p></>
        : state.status === 'error' ? <><h1 id="auth-title">Accesso non disponibile</h1><p role="alert">Non riesco a ripristinare la sessione. Controlla la connessione e riprova.</p><button className="button primary" onClick={() => window.location.reload()}>Riprova</button></>
          : client && <>{logoutUnconfirmed && <p role="status">Sei uscito da questo dispositivo. La chiusura della sessione online non è stata confermata.</p>}<SignIn client={client} /></>}
      {share?.token && <p><a className="text-link" href={programShareHash(share.token)}>Torna alla scheda condivisa</a></p>}
    </section>
  </main>
}

function ReturnToSharedProgram({ token }: { token: string }) {
  useEffect(() => { window.location.replace(programShareHash(token)) }, [token])
  return <main id="main-content"><p role="status">Ritorno alla scheda condivisa…</p></main>
}

function SignIn({ client }: { client: SupabaseClient }) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  return <>
    <span className="eyebrow">Il tuo spazio</span><h1 id="auth-title">Bentornato.</h1>
    <p>Accedi con il tuo account.</p>
    <form className="auth-form" onSubmit={async event => {
      event.preventDefault()
      if (pending) return
      setPending(true); setError('')
      try {
        const { error: failure } = await client.auth.signInWithPassword({ email: email.trim(), password })
        if (failure) setError(authErrorMessage(failure))
      } catch { setError(authErrorMessage(null)) }
      finally { setPassword(''); setPending(false) }
    }}>
      <label htmlFor="login-email">Email<input id="login-email" type="email" autoComplete="username" inputMode="email" autoCapitalize="none" spellCheck={false} required value={email} onChange={event => setEmail(event.target.value)} disabled={pending} /></label>
      <label htmlFor="login-password">Password<input id="login-password" type="password" autoComplete="current-password" required value={password} onChange={event => setPassword(event.target.value)} disabled={pending} /></label>
      {error && <p className="form-error" role="alert">{error}</p>}
      <button className="button primary full-width" type="submit" disabled={pending}>{pending ? 'Accesso in corso…' : 'Accedi'}</button>
    </form>
    <nav className="auth-links" aria-label="Aiuto per l’accesso">
      <a href={forgotHash}>Password dimenticata?</a>
      <a href={landingUrl}>Cos’è peppitness?</a>
    </nav>
  </>
}
