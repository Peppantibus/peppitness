-- La durata può cambiare senza avviare un nuovo ciclo. Aggiorna i riferimenti a
-- quel periodo nella stessa transazione di qualsiasi modifica al programma.
create function peppitness_private.move_workout_cycle_duration(
  p_owner uuid, p_plan uuid, p_start date, p_old_weeks smallint, p_new_weeks smallint
) returns void language sql set search_path = '' as $$
  update public.workout_sessions s set cycle_weeks = p_new_weeks, revision = s.revision + 1
    where s.owner_id = p_owner and s.plan_id = p_plan and s.cycle_start = p_start and s.cycle_weeks = p_old_weeks;

  with moved as (
    delete from public.workout_cycle_interruptions i
      where i.owner_id = p_owner and i.plan_id = p_plan and i.cycle_start = p_start and i.cycle_weeks = p_old_weeks
      returning owner_id, plan_id, cycle_start
  )
  insert into public.workout_cycle_interruptions(owner_id, plan_id, cycle_start, cycle_weeks)
    select owner_id, plan_id, cycle_start, p_new_weeks from moved
    on conflict do nothing;
$$;
revoke all on function peppitness_private.move_workout_cycle_duration(uuid,uuid,date,smallint,smallint) from public, anon, authenticated;

create function peppitness_private.sync_workout_cycle_duration()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  -- Il percorso di revisione ha già bloccato il programma. Non attendere un lock
  -- preso prima del programma da un avvio, una chiusura o un'estensione concorrenti.
  if not pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended(new.owner_id::text,280928)) then
    raise exception using errcode = 'PT409', message = 'Workout cycle operation in progress';
  end if;

  if exists (select 1 from public.workout_cycle_recaps r where r.owner_id = new.owner_id
    and r.recap_key in (concat(new.id, '.', new.cycle_start, '.', old.cycle_weeks), concat(new.id, '.', new.cycle_start, '.', new.cycle_weeks))) then
    raise exception using errcode = 'PT422', message = 'Workout cycle already summarized';
  end if;

  if new.cycle_weeks < old.cycle_weeks and exists (
    select 1 from public.workout_sessions s where s.owner_id = new.owner_id and s.plan_id = new.id
      and s.diary_date >= new.cycle_start + new.cycle_weeks * 7
      and ((s.cycle_start = old.cycle_start and s.cycle_weeks = old.cycle_weeks)
        or (not s.cycle_recorded and s.cycle_start is null and s.diary_date < old.cycle_start + old.cycle_weeks * 7))
  ) then
    raise exception using errcode = 'PT422', message = 'Workout sessions outside shortened cycle';
  end if;

  perform peppitness_private.move_workout_cycle_duration(new.owner_id, new.id, new.cycle_start, old.cycle_weeks, new.cycle_weeks);
  return null;
end;
$$;
revoke all on function peppitness_private.sync_workout_cycle_duration() from public, anon, authenticated;

create trigger sync_workout_cycle_duration after update of cycle_weeks on public.workout_plans
for each row when (old.cycle_start = new.cycle_start and old.cycle_weeks <> new.cycle_weeks)
execute function peppitness_private.sync_workout_cycle_duration();

-- Recupera i periodi già divisi da una modifica della durata. Mantieni i
-- Wrapped storici e i periodi che contengono sedute fuori dal ciclo corrente.
do $$
declare period record;
begin
  for period in
    with periods as (
      select owner_id, plan_id, cycle_start, cycle_weeks from public.workout_sessions where cycle_start is not null
      union
      select owner_id, plan_id, cycle_start, cycle_weeks from public.workout_cycle_interruptions
    )
    select i.*, p.cycle_weeks as new_weeks
      from periods i join public.workout_plans p on (p.owner_id, p.id, p.cycle_start) = (i.owner_id, i.plan_id, i.cycle_start)
      where p.cycle_weeks <> i.cycle_weeks and p.archived_at is null
        and not exists (select 1 from public.workout_cycle_recaps r where r.owner_id = i.owner_id
          and r.recap_key in (concat(i.plan_id, '.', i.cycle_start, '.', i.cycle_weeks), concat(i.plan_id, '.', i.cycle_start, '.', p.cycle_weeks)))
        and not exists (select 1 from public.workout_sessions s where (s.owner_id, s.plan_id, s.cycle_start, s.cycle_weeks) = (i.owner_id, i.plan_id, i.cycle_start, i.cycle_weeks)
          and s.diary_date >= p.cycle_start + p.cycle_weeks * 7)
  loop
    perform peppitness_private.move_workout_cycle_duration(period.owner_id, period.plan_id, period.cycle_start, period.cycle_weeks, period.new_weeks);
  end loop;
end;
$$;

create or replace function public.extend_workout_cycle(p_plan_id uuid, p_cycle_start date, p_cycle_weeks integer,
  p_new_weeks integer, p_expected_revision integer)
returns public.workout_plans language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  plan public.workout_plans;
  today date;
begin
  perform peppitness_private.require_mfa();
  if actor is null then raise exception using errcode = '42501', message = 'Authentication required'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(actor::text,280928));
  select * into plan from public.workout_plans p where p.id = p_plan_id and p.owner_id = actor for update;
  if not found then raise exception using errcode = '42501', message = 'Workout plan not available'; end if;
  if p_cycle_start is null or p_cycle_weeks is null or p_new_weeks is null or p_expected_revision is null
    or p_new_weeks <= p_cycle_weeks or p_new_weeks > 52 then
    raise exception using errcode = '22023', message = 'Invalid cycle extension';
  end if;
  if plan.cycle_start = p_cycle_start and plan.cycle_weeks = p_new_weeks and plan.revision = p_expected_revision + 1 then
    return plan;
  end if;
  today := (pg_catalog.statement_timestamp() at time zone
    coalesce((select s.time_zone from public.user_settings s where s.owner_id = actor), 'Europe/Rome'))::date;
  if plan.archived_at is not null or plan.cycle_start is distinct from p_cycle_start
    or plan.cycle_weeks is distinct from p_cycle_weeks or plan.revision <> p_expected_revision
    or exists (select 1 from public.workout_cycle_recaps r where r.owner_id = actor
      and r.recap_key = concat(p_plan_id, '.', p_cycle_start, '.', p_cycle_weeks)) then
    raise exception using errcode = 'PT409', message = 'Workout cycle changed or already closed';
  end if;
  if today < p_cycle_start + p_cycle_weeks * 7 or today >= p_cycle_start + p_new_weeks * 7 then
    raise exception using errcode = '22023', message = 'Extension must continue an expired cycle through today';
  end if;
  update public.workout_plans p set cycle_weeks = p_new_weeks, revision = p.revision + 1
    where p.id = p_plan_id and p.owner_id = actor returning * into plan;
  -- L'estensione riprende il periodo e rimuove la marcatura di interruzione.
  delete from public.workout_cycle_interruptions i
    where i.owner_id = actor and i.plan_id = p_plan_id and i.cycle_start = p_cycle_start and i.cycle_weeks = p_new_weeks;
  return plan;
end;
$$;
