import type { SupabaseClient } from '@supabase/supabase-js'
import { runUuid } from '../domain/running-log.ts'
import { validRunningProgram, validRunningZones } from '../domain/running.ts'
import type { RunningProgram, RunningZones } from '../domain/running.ts'

export type RunningDocument = { kind: 'program'; document: RunningProgram } | { kind: 'zones'; document: RunningZones }
export type RunningKind = RunningDocument['kind']
export type RunningRow = RunningDocument & { revision: number; activationId?: string }
export type RunningWrite = RunningRow & { id: string }

export interface RunningRepository {
  load(signal: AbortSignal): Promise<RunningRow[]>
  save(write: RunningWrite, signal: AbortSignal): Promise<void>
}

export class RunningFailure extends Error {
  readonly code: string
  constructor(code: string) { super(code); this.code = code }
}

export function validRunningRow(value: unknown, minRevision = 1): value is RunningRow {
  if (!value || typeof value !== 'object') return false
  const { kind, revision, document, activationId } = value as RunningRow
  return Number.isInteger(revision) && revision >= minRevision && revision <= 2147483647
    && (activationId === undefined || kind === 'program' && runUuid(activationId))
    && (kind === 'program' ? validRunningProgram(document) : kind === 'zones' && validRunningZones(document))
}

export async function runningAuthorization(client: SupabaseClient, owner: string, signal: AbortSignal) {
  const { data, error } = await client.auth.getSession()
  signal.throwIfAborted()
  if (error || data.session?.user.id !== owner) throw new RunningFailure('session')
  return `Bearer ${data.session.access_token}`
}

export function createRunningRepository(client: SupabaseClient, owner: string): RunningRepository {
  return {
    async load(signal) {
      const token = await runningAuthorization(client, owner, signal)
      const request = client.rpc('load_running_documents').setHeader('Authorization', token).abortSignal(signal).retry(false)
      const { data, error } = await request
      // Older local builds can still read phase-one plans while the history migration is pending.
      if (error?.code === 'PGRST202') {
        const legacy = await client.from('running_documents').select('owner_id,kind,document,revision')
          .eq('owner_id', owner).setHeader('Authorization', token).abortSignal(signal).retry(false)
        if (legacy.error) throw new RunningFailure(legacy.error.code)
        return legacy.data.map(row => runningRow(row, owner))
      }
      if (error) throw new RunningFailure(error.code)
      const rows: unknown = data
      if (!Array.isArray(rows)) throw new RunningFailure('response')
      return rows.map((row: unknown) => runningRow(row, owner))
    },
    async save(write, signal) {
      const token = await runningAuthorization(client, owner, signal)
      const args = { p_document: write.document, p_expected_revision: write.revision, p_request_id: write.id }
      const request = write.kind === 'program'
        ? client.rpc('activate_running_program', { ...args, p_activation_id: write.activationId ?? write.id })
        : client.rpc('save_running_document', { ...args, p_kind: write.kind })
      const { data, error } = await request.setHeader('Authorization', token).abortSignal(signal).retry(false)
      if (error) throw new RunningFailure(error.code)
      if (data !== write.revision + 1) throw new RunningFailure('response')
    },
  }
}

function runningRow(value: unknown, owner: string): RunningRow {
  if (!value || typeof value !== 'object') throw new RunningFailure('response')
  const { owner_id, activation_id, ...fields } = value as { owner_id?: unknown; activation_id?: unknown }
  const row = { ...fields, activationId: activation_id ?? undefined }
  if (owner_id !== owner || !validRunningRow(row)) throw new RunningFailure('response')
  return row
}
