import type { SupabaseClient } from '@supabase/supabase-js'
import { validRunDate, validRunId, validRunLog } from '../domain/running-log.ts'
import type { RunLog } from '../domain/running-log.ts'
import { RunningFailure, runningAuthorization } from './running-repository.ts'

export interface RunLogRow { id: string; date: string; log: RunLog | null; revision: number }
export interface RunLogWrite extends RunLogRow { requestId: string }
export interface RunLogRepository {
  load(signal: AbortSignal): Promise<RunLogRow[]>
  save(write: RunLogWrite, signal: AbortSignal): Promise<void>
}

export function validRunLogRow(value: unknown, minRevision = 1): value is RunLogRow {
  if (!value || typeof value !== 'object') return false
  const { id, date, revision, log } = value as RunLogRow
  return typeof id === 'string' && typeof date === 'string' && validRunDate(date) && validRunId(id, date)
    && Number.isInteger(revision) && revision >= minRevision && revision <= 2147483647
    && (log === null || validRunLog(log) && log.date === date && log.id === id)
}

export function createRunLogRepository(client: SupabaseClient, owner: string): RunLogRepository {
  return {
    async load(signal) {
      const token = await runningAuthorization(client, owner, signal)
      const rows: RunLogRow[] = []
      const size = 200
      let cursor = ''
      while (true) {
        let query = client.from('running_logs').select('owner_id,id,date,revision,payload').eq('owner_id', owner).order('id').limit(size)
        if (cursor) query = query.gt('id', cursor)
        const { data, error } = await query.setHeader('Authorization', token).abortSignal(signal).retry(false)
        if (error) throw new RunningFailure(error.code)
        for (const { owner_id, id, date, revision, payload } of data) {
          const row = { id, date, revision, log: payload === null ? null : { ...payload, id, date } }
          if (owner_id !== owner || !validRunLogRow(row) || row.id <= cursor) throw new RunningFailure('response')
          rows.push(row)
          cursor = row.id
        }
        if (data.length < size) return rows
      }
    },
    async save(write, signal) {
      const token = await runningAuthorization(client, owner, signal)
      const { id, date, log, revision, requestId } = write
      const payload = log && { actual: log.actual, plan: log.plan, zones: log.zones, recordedAt: log.recordedAt }
      const { data, error } = await client.rpc('save_running_log', {
        p_id: id, p_date: date, p_payload: payload, p_expected_revision: revision, p_request_id: requestId,
      }).setHeader('Authorization', token).abortSignal(signal).retry(false)
      if (error) throw new RunningFailure(error.code)
      if (data !== revision + 1) throw new RunningFailure('response')
    },
  }
}
