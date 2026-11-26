-- NULL mantiene la selezione dei client precedenti. TRUE pianifica il ciclo;
-- FALSE consente di togliere dalla pianificazione anche il programma preferito.
alter table public.workout_plans add column schedule_enabled boolean;

create function public.set_workout_schedule(p_plan_id uuid, p_enabled boolean)
returns public.workout_plans language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  plan public.workout_plans;
  local_today date;
begin
  perform peppitness_private.require_mfa();
  if actor is null then raise exception using errcode = '42501', message = 'Authentication required'; end if;
  if p_enabled is null then raise exception using errcode = '22023', message = 'Invalid schedule state'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(actor::text, 280928));
  select * into plan from public.workout_plans p where p.id = p_plan_id and p.owner_id = actor for update;
  if not found then raise exception using errcode = '42501', message = 'Workout plan not available'; end if;
  local_today := (pg_catalog.statement_timestamp() at time zone
    coalesce((select s.time_zone from public.user_settings s where s.owner_id = actor), 'Europe/Rome'))::date;

  if p_enabled and (plan.cycle_start is null or plan.active_version_id is null or plan.archived_at is not null
    or local_today >= plan.cycle_start + plan.cycle_weeks * 7
    or exists (select 1 from public.workout_cycle_recaps r where r.owner_id = actor
      and r.recap_key = concat(plan.id, '.', plan.cycle_start, '.', plan.cycle_weeks))) then
    raise exception using errcode = '22023', message = 'A published, open cycle is required';
  end if;
  if plan.schedule_enabled is not distinct from p_enabled then return plan; end if;

  if p_enabled then
    delete from public.workout_cycle_interruptions i where i.owner_id = actor and i.plan_id = plan.id
      and i.cycle_start = plan.cycle_start and i.cycle_weeks = plan.cycle_weeks;
  elsif local_today >= plan.cycle_start and local_today < plan.cycle_start + plan.cycle_weeks * 7
    and (plan.schedule_enabled is true or (plan.schedule_enabled is null and exists (
      select 1 from public.active_plans a where a.owner_id = actor and a.workout_plan_id = plan.id))) then
    insert into public.workout_cycle_interruptions (owner_id, plan_id, cycle_start, cycle_weeks)
      values (actor, plan.id, plan.cycle_start, plan.cycle_weeks) on conflict do nothing;
  end if;

  update public.workout_plans p set schedule_enabled = p_enabled, revision = p.revision + 1
    where p.id = p_plan_id and p.owner_id = actor returning * into plan;
  return plan;
end $$;
revoke all on function public.set_workout_schedule(uuid, boolean) from public, anon, authenticated;
grant execute on function public.set_workout_schedule(uuid, boolean) to authenticated;

-- Un cambio del preferito non interrompe un ciclo pianificato.
-- Le sostituzioni della seduta continuano a verificare versione e proprietario.
do $$
declare def text; patched text;
begin
  def := pg_get_functiondef('peppitness_private.track_workout_cycle_interruption()'::regprocedure);
  patched := replace(def, 'and local_today >= p.cycle_start', 'and p.schedule_enabled is not true and local_today >= p.cycle_start');
  if patched = def then raise exception 'Cycle interruption guard not found'; end if;
  execute patched;

  def := pg_get_functiondef('public.apply_workout_change(uuid,jsonb,integer)'::regprocedure);
  patched := replace(def, $old$if exists (select 1 from public.active_plans where owner_id = actor and workout_plan_id is distinct from (p_change->>'planId')::uuid) then$old$,
    $new$if exists (select 1 from public.active_plans where owner_id = actor and workout_plan_id is distinct from (p_change->>'planId')::uuid)
      and not exists (select 1 from public.workout_plans p where p.owner_id = actor and p.id = (p_change->>'planId')::uuid
        and p.schedule_enabled is true and source_date >= p.cycle_start and source_date < p.cycle_start + p.cycle_weeks * 7) then$new$);
  if patched = def then raise exception 'Workout change selection guard not found'; end if;
  def := patched;
  patched := replace(def, $old$partner_date <= source_date or partner_date >= source_date$old$,
    $new$partner_date <= source_date
      or (s.cycle_start is not null and (partner_date < s.cycle_start or partner_date >= s.cycle_start + s.cycle_weeks * 7))
      or partner_date >= source_date$new$);
  if patched = def then raise exception 'Workout change partner date guard not found'; end if;
  execute patched;
end $$;

notify pgrst, 'reload schema';
