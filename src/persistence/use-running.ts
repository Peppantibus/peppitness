import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { useAuth } from '../auth/AuthProvider'
import { browserStorage } from './diary-store'
import { createRunningRepository } from './running-repository'
import { RunningStore } from './running-store'
import { createRunLogRepository } from './running-log-repository'
import { RunLogStore } from './running-log-store'

export function useRunning() {
  const { client, state: auth } = useAuth()
  const owner = auth.session?.user.id
  const store = useMemo(() => new RunningStore(client && owner ? createRunningRepository(client, owner) : null, browserStorage, owner ?? 'local'), [client, owner])
  const logStore = useMemo(() => new RunLogStore(client && owner ? createRunLogRepository(client, owner) : null, browserStorage, owner ?? 'local'), [client, owner])
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const logState = useSyncExternalStore(logStore.subscribe, logStore.getSnapshot)
  useEffect(() => {
    store.start()
    logStore.start()
    const retry = () => { store.retry(); logStore.retry() }
    const resume = () => { if (document.visibilityState === 'visible') retry() }
    const storage = (event: StorageEvent) => {
      if (event.key === store.storageKey) store.reloadFromDevice()
      if (event.key === logStore.storageKey) logStore.reloadFromDevice()
    }
    window.addEventListener('online', retry)
    window.addEventListener('storage', storage)
    document.addEventListener('visibilitychange', resume)
    return () => {
      window.removeEventListener('online', retry)
      window.removeEventListener('storage', storage)
      document.removeEventListener('visibilitychange', resume)
      store.stop()
      logStore.stop()
    }
  }, [store, logStore])
  return { store, state, history: { store: logStore, state: logState } }
}
