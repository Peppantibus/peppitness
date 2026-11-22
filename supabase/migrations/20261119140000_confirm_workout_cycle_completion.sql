-- Conclude con la fotografia del diario sulla quale il client ha calcolato il Wrapped.
create function public.finish_workout_cycle(p_recap_key text, p_payload jsonb, p_plan_revision integer, p_diary_hash text)
returns public.workout_cycle_recaps language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  saved public.workout_cycle_recaps;
  plan_revision integer;
  diary_hash text;
begin
  perform peppitness_private.require_mfa();
  if actor is null then raise exception using errcode = '42501', message = 'Authentication required'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(actor::text,280928));

  -- Verifica un tentativo già confermato prima di rileggere il periodo o il diario.
  select * into saved from public.workout_cycle_recaps r where r.owner_id = actor and r.recap_key = p_recap_key;
  if found then return saved; end if;

  select p.revision into plan_revision from public.workout_plans p
    where p.owner_id = actor and p.id::text = split_part(p_recap_key, '.', 1) for update;
  if not found or plan_revision is distinct from p_plan_revision then
    raise exception using errcode = 'PT409', message = 'Workout program changed before completion';
  end if;

  -- Una sola lettura MVCC per sedute e serie. Anche gli allenamenti precedenti
  -- e liberi possono essere la base di confronto per un record personale.
  select pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
    coalesce(string_agg(entries.key || '=' || entries.revision, E'\n' order by entries.key collate "C"), ''), 'UTF8')), 'hex')
  into diary_hash from (
    select 'session:' || s.id as key, s.revision from public.workout_sessions s where s.owner_id = actor
    union all
    select concat('set:', l.session_id, ':', l.prescription_id, ':', l.set_index), l.revision
      from public.workout_set_logs l where l.owner_id = actor
  ) entries;
  if diary_hash is distinct from p_diary_hash then
    raise exception using errcode = 'PT409', message = 'Workout diary changed before completion';
  end if;

  -- Il trigger esistente verifica periodo, scadenza e sedute ancora attive.
  insert into public.workout_cycle_recaps(owner_id, recap_key, payload, viewed)
    values (actor, p_recap_key, p_payload, false) returning * into saved;
  return saved;
end;
$$;
revoke all on function public.finish_workout_cycle(text,jsonb,integer,text) from public, anon, authenticated;
grant execute on function public.finish_workout_cycle(text,jsonb,integer,text) to authenticated;
revoke insert(recap_key, payload, viewed) on public.workout_cycle_recaps from authenticated;
drop policy cycle_recaps_insert_own on public.workout_cycle_recaps;

create or replace function peppitness_private.snapshot_workout_session_cycle()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.cycle_recorded := true;
  select p.cycle_start, p.cycle_weeks into new.cycle_start, new.cycle_weeks
    from public.workout_plans p
    where p.id = new.plan_id and p.owner_id = new.owner_id
      and new.diary_date >= p.cycle_start and new.diary_date < p.cycle_start + p.cycle_weeks * 7;
  -- Gli avvii acquisiscono lo stesso lock prima di eseguire questo trigger.
  -- Un retry di un avvio già confermato restituisce la seduta esistente.
  if new.cycle_start is not null and exists (
    select 1 from public.workout_cycle_recaps r where r.owner_id = new.owner_id
      and r.recap_key = concat(new.plan_id, '.', new.cycle_start, '.', new.cycle_weeks)
  ) then
    raise exception using errcode = '22023', message = 'Workout cycle already closed';
  end if;
  return new;
end;
$$;
