import type { SupabaseClient } from '@supabase/supabase-js'
import type { PrescriptionDraft, ProgramDay, ProgramDocument, ProgramExercise, ProgramPreviewDocument, ProgramVersion } from '../domain/programs'
import { isExerciseId } from '../domain/exercises'

type SharedExercise = {
  name: string; variant: string; equipment: string; note: string; per_side: boolean
  load_convention: ProgramExercise['loadConvention']; load_unit: ProgramExercise['loadUnit']
  mode: ProgramExercise['measurementMode']; muscle_group: ProgramExercise['muscleGroup']
}
type SharedPrescription = {
  exercise: SharedExercise; sets: number; optional_sets: number; rest_seconds: number
  reps_min: number | null; reps_max: number | null; duration_seconds: number | null
  rir: number | null; rpe: number | null; note: string
}
type SharedDay = Pick<ProgramDay, 'label' | 'title' | 'note'> & { exercises: SharedPrescription[] }
type SharedDocument = Pick<ProgramDocument, 'title' | 'guidance'> & { days: SharedDay[] }
export interface ProgramShareLink { token: string; version_number: number; title: string; created_at: string }

export class ProgramShareFailure extends Error {
  constructor(readonly code: string | undefined) { super(code) }
}

export async function readProgramShare(client: SupabaseClient, token: string, signal: AbortSignal): Promise<ProgramPreviewDocument | null> {
  const { data, error } = await client.rpc('read_workout_program_share', { p_token: token }).abortSignal(signal).retry(false)
  if (error) throw new ProgramShareFailure(error.code)
  if (data === null) return null
  const shared = data as SharedDocument
  const input = (value: number | null) => value === null ? '' : String(value)
  return { title: shared.title, guidance: shared.guidance, days: shared.days.map((day, dayIndex) => ({
    id: String(dayIndex), label: day.label, title: day.title, note: day.note,
    exercises: day.exercises.map((item, index): PrescriptionDraft => ({
      id: String(index), exercise: {
        id: String(index), name: item.exercise.name, variant: item.exercise.variant, equipment: item.exercise.equipment,
        loadConvention: item.exercise.load_convention, loadUnit: item.exercise.load_unit, measurementMode: item.exercise.mode,
        perSide: item.exercise.per_side, note: item.exercise.note, muscleGroup: item.exercise.muscle_group,
      },
      sets: input(item.sets), optionalSets: input(item.optional_sets), restSeconds: input(item.rest_seconds),
      repsMin: input(item.reps_min), repsMax: input(item.reps_max), durationSeconds: input(item.duration_seconds),
      rir: input(item.rir), rpe: input(item.rpe), note: item.note,
    })),
  })) }
}

export function createProgramSharesRepository(client: SupabaseClient, owner: string) {
  async function rpc(name: string, args: Record<string, string | number>, signal = AbortSignal.timeout(15_000)) {
    const { data: auth, error: sessionError } = await client.auth.getSession()
    signal.throwIfAborted()
    if (sessionError || auth.session?.user.id !== owner) throw new ProgramShareFailure('42501')
    const { data, error } = await client.rpc(name, args).setHeader('Authorization', `Bearer ${auth.session.access_token}`)
      .abortSignal(signal).retry(false)
    if (error) throw new ProgramShareFailure(error.code)
    return data
  }
  return {
    async list(planId: string, signal?: AbortSignal): Promise<ProgramShareLink[]> {
      return await rpc('list_workout_program_shares', { p_plan_id: planId }, signal)
    },
    async create(version: ProgramVersion) {
      return await rpc('create_workout_program_share', { p_version_id: version.id, p_expected_revision: version.revision }) as string
    },
    async revoke(token: string) {
      await rpc('revoke_workout_program_share', { p_token: token })
    },
    async save(token: string) {
      const planId: unknown = await rpc('save_workout_program_share', { p_token: token })
      if (typeof planId !== 'string' || !isExerciseId(planId)) throw new ProgramShareFailure(undefined)
      return planId
    },
  }
}
