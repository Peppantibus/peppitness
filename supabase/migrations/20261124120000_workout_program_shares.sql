-- Solo la fotografia esplicita della scheda è leggibile tramite il link.
create table peppitness_private.workout_program_shares (
  token uuid primary key default gen_random_uuid(),
  owner_id uuid not null,
  plan_id uuid not null,
  version_id uuid not null,
  version_number integer not null,
  version_revision integer not null,
  document jsonb not null,
  templates jsonb not null,
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  foreign key (owner_id, plan_id) references public.workout_plans(owner_id, id) on delete cascade
);
create index workout_program_shares_plan_idx on peppitness_private.workout_program_shares(owner_id, plan_id);
create unique index workout_program_shares_active_version_idx
  on peppitness_private.workout_program_shares(version_id, version_revision) where revoked_at is null;

create table peppitness_private.workout_program_share_copies (
  token uuid not null references peppitness_private.workout_program_shares(token) on delete cascade,
  recipient_id uuid not null references auth.users(id) on delete cascade,
  -- La ricevuta sopravvive anche all'eliminazione esplicita della copia.
  plan_id uuid not null,
  primary key (token, recipient_id)
);
create index workout_program_share_copies_recipient_idx on peppitness_private.workout_program_share_copies(recipient_id);

alter table peppitness_private.workout_program_shares enable row level security;
alter table peppitness_private.workout_program_shares force row level security;
alter table peppitness_private.workout_program_share_copies enable row level security;
alter table peppitness_private.workout_program_share_copies force row level security;
revoke all on peppitness_private.workout_program_shares, peppitness_private.workout_program_share_copies
  from public, anon, authenticated;

create function public.create_workout_program_share(p_version_id uuid, p_expected_revision integer)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  source_plan uuid;
  source_version public.workout_plan_versions;
  snapshot jsonb;
  catalog_templates jsonb;
  share_token uuid;
begin
  if actor is null then raise exception using errcode = '42501', message = 'Authentication required'; end if;
  perform peppitness_private.require_mfa();

  -- Stesso ordine dei lock delle modifiche: programma, poi versione.
  select p.id into source_plan from public.workout_plans p
    join public.workout_plan_versions v on v.plan_id = p.id and v.owner_id = p.owner_id
    where p.owner_id = actor and v.id = p_version_id for share of p;
  select * into source_version from public.workout_plan_versions
    where id = p_version_id and owner_id = actor and plan_id = source_plan for share;
  if not found then raise exception using errcode = 'PT404', message = 'Program not available'; end if;
  if source_version.revision is distinct from p_expected_revision then
    raise exception using errcode = 'PT409', message = 'Program revision changed';
  end if;
  if not exists (select 1 from public.workout_days where owner_id = actor and version_id = p_version_id)
    or exists (
      select 1 from public.workout_days d where d.owner_id = actor and d.version_id = p_version_id
        and not exists (select 1 from public.workout_prescriptions p where p.owner_id = actor and p.day_id = d.id)
    ) then
    raise exception using errcode = 'PT422', message = 'Each shared day needs prescriptions';
  end if;

  with days as (
    select id, position, label, title, note from public.workout_days
      where owner_id = actor and version_id = p_version_id
  ), prescriptions as (
    select p.*, dense_rank() over (order by p.exercise_id) as exercise_key, e.source_template_id
      from days d join public.workout_prescriptions p on p.day_id = d.id and p.owner_id = actor
      join public.exercises e on e.id = p.exercise_id and e.owner_id = actor
  ), day_exercises as (
    select p.day_id, jsonb_agg(jsonb_build_object(
      'exercise_key', p.exercise_key,
      'exercise', jsonb_build_object(
        'name', p.exercise_snapshot->'name', 'variant', p.exercise_snapshot->'variant',
        'equipment', p.exercise_snapshot->'equipment', 'load_convention', p.exercise_snapshot->'load_convention',
        'load_unit', p.exercise_snapshot->'load_unit', 'mode', p.mode, 'per_side', p.exercise_snapshot->'per_side',
        'note', p.exercise_snapshot->'note', 'muscle_group', p.exercise_snapshot->'muscle_group'
      ),
      'sets', p.sets, 'optional_sets', p.optional_sets, 'reps_min', p.reps_min, 'reps_max', p.reps_max,
      'duration_seconds', p.duration_seconds, 'rest_seconds', p.rest_seconds, 'rir', p.rir, 'rpe', p.rpe, 'note', p.note
    ) order by p.position) as items
    from prescriptions p group by p.day_id
  )
  select jsonb_build_object('title', source_version.title, 'guidance', source_version.guidance, 'days',
    (select jsonb_agg(jsonb_build_object('label', d.label, 'title', d.title, 'note', d.note,
       'exercises', x.items) order by d.position) from days d join day_exercises x on x.day_id = d.id)),
    coalesce((select jsonb_object_agg(p.exercise_key, p.source_template_id)
      from prescriptions p where p.source_template_id is not null), '{}'::jsonb)
  into snapshot, catalog_templates;

  insert into peppitness_private.workout_program_shares
    (owner_id, plan_id, version_id, version_number, version_revision, document, templates)
    values (actor, source_plan, source_version.id, source_version.version_number, source_version.revision, snapshot, catalog_templates)
    on conflict (version_id, version_revision) where revoked_at is null
    do update set version_revision = excluded.version_revision
    returning token into share_token;
  return share_token;
end;
$$;

create function public.list_workout_program_shares(p_plan_id uuid)
returns table(token uuid, version_number integer, title text, created_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
  if auth.uid() is null then raise exception using errcode = '42501', message = 'Authentication required'; end if;
  perform peppitness_private.require_mfa();
  return query select s.token, s.version_number, s.document->>'title', s.created_at
    from peppitness_private.workout_program_shares s
    where s.owner_id = auth.uid() and s.plan_id = p_plan_id and s.revoked_at is null
    order by s.created_at desc, s.token;
end;
$$;

create function public.revoke_workout_program_share(p_token uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null then raise exception using errcode = '42501', message = 'Authentication required'; end if;
  perform peppitness_private.require_mfa();
  update peppitness_private.workout_program_shares set revoked_at = now()
    where token = p_token and owner_id = auth.uid() and revoked_at is null;
end;
$$;

create function public.read_workout_program_share(p_token uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select document from peppitness_private.workout_program_shares
    where token = p_token and revoked_at is null;
$$;

create function public.save_workout_program_share(p_token uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  share peppitness_private.workout_program_shares;
  copy_plan uuid;
  copy_version uuid := gen_random_uuid();
  copy_days jsonb;
  copy_title text;
  copy_suffix text;
  copy_number integer := 1;
  exercise_ids jsonb := '{}'::jsonb;
  exercise_item record;
  exercise_data jsonb;
  exercise_id uuid;
begin
  if actor is null then raise exception using errcode = '42501', message = 'Authentication required'; end if;
  perform peppitness_private.require_mfa();
  -- Serializza salvataggi e revoca dello stesso link, prima di creare riferimenti.
  select * into share from peppitness_private.workout_program_shares
    where token = p_token and revoked_at is null for update;
  if not found then raise exception using errcode = 'PT404', message = 'Share not available'; end if;
  select c.plan_id into copy_plan from peppitness_private.workout_program_share_copies c
    where c.token = p_token and c.recipient_id = actor;
  if found then
    if not exists (select 1 from public.workout_plans where owner_id = actor and id = copy_plan) then
      raise exception using errcode = 'PT410', message = 'Saved copy deleted';
    end if;
    return copy_plan;
  end if;
  copy_plan := gen_random_uuid();

  -- Due link diversi per lo stesso destinatario devono vedere i nomi già assegnati.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('peppitness.program-share:' || actor::text, 0));
  copy_title := share.document->>'title';
  while exists (select 1 from public.workout_plans where owner_id = actor and lower(name) = lower(copy_title)) loop
    copy_suffix := case when copy_number = 1 then ' (copia)' else ' (copia ' || copy_number || ')' end;
    copy_title := rtrim(left(share.document->>'title', 160 - char_length(copy_suffix))) || copy_suffix;
    copy_number := copy_number + 1;
  end loop;

  for exercise_item in
    select * from (
      select distinct on (p.value->>'exercise_key') p.value->>'exercise_key' as key,
        p.value->'exercise' as value, (share.templates->>(p.value->>'exercise_key'))::uuid as template_id
      from jsonb_array_elements(share.document->'days') with ordinality d
      cross join lateral jsonb_array_elements(d.value->'exercises') with ordinality p
      order by p.value->>'exercise_key', d.ordinality, p.ordinality
    ) exercises order by template_id, key
  loop
    exercise_data := exercise_item.value;
    if exercise_item.template_id is not null then
      exercise_id := public.adopt_shared_exercise(exercise_item.template_id);
      -- L'editor richiede esercizi attivi al successivo salvataggio della bozza.
      update public.exercises set archived_at = null, revision = revision + 1
        where owner_id = actor and id = exercise_id and archived_at is not null;
    else
      insert into public.exercises (owner_id, name, variant, equipment, load_convention,
        load_unit, measurement_mode, per_side, note, muscle_group)
      values (actor, exercise_data->>'name', exercise_data->>'variant', exercise_data->>'equipment',
        exercise_data->>'load_convention', exercise_data->>'load_unit', exercise_data->>'mode',
        (exercise_data->>'per_side')::boolean, exercise_data->>'note', exercise_data->>'muscle_group')
      returning id into exercise_id;
    end if;
    exercise_ids := exercise_ids || jsonb_build_object(exercise_item.key, exercise_id);
  end loop;

  select jsonb_agg(jsonb_build_object('id', gen_random_uuid(), 'label', d.value->'label',
    'title', d.value->'title', 'note', d.value->'note', 'exercises', '[]'::jsonb) order by d.ordinality)
    into copy_days from jsonb_array_elements(share.document->'days') with ordinality d;
  perform public.save_workout_draft(copy_plan, copy_version, 0, copy_title,
    share.document->>'guidance', copy_days);

  -- Usa i riferimenti del destinatario e le istruzioni congelate nella fotografia.
  insert into public.workout_prescriptions (id, owner_id, day_id, exercise_id, position, exercise_snapshot,
    mode, sets, optional_sets, reps_min, reps_max, duration_seconds, rest_seconds, rir, rpe, note)
  select gen_random_uuid(), actor, d.id, remapped.id, p.ordinality - 1,
    p.value->'exercise' || jsonb_build_object('id', remapped.id),
    p.value->'exercise'->>'mode', (p.value->>'sets')::integer, (p.value->>'optional_sets')::integer,
    (p.value->>'reps_min')::integer, (p.value->>'reps_max')::integer, (p.value->>'duration_seconds')::integer,
    (p.value->>'rest_seconds')::integer, (p.value->>'rir')::numeric, (p.value->>'rpe')::numeric, p.value->>'note'
  from jsonb_array_elements(share.document->'days') with ordinality source_day
  join public.workout_days d on d.owner_id = actor and d.version_id = copy_version and d.position = source_day.ordinality - 1
  cross join lateral jsonb_array_elements(source_day.value->'exercises') with ordinality p
  cross join lateral (select (exercise_ids->>(p.value->>'exercise_key'))::uuid as id) remapped;

  insert into peppitness_private.workout_program_share_copies (token, recipient_id, plan_id)
    values (p_token, actor, copy_plan);
  return copy_plan;
end;
$$;

revoke all on function public.create_workout_program_share(uuid, integer), public.list_workout_program_shares(uuid),
  public.revoke_workout_program_share(uuid), public.read_workout_program_share(uuid), public.save_workout_program_share(uuid)
  from public, anon, authenticated;
grant execute on function public.create_workout_program_share(uuid, integer), public.list_workout_program_shares(uuid),
  public.revoke_workout_program_share(uuid), public.save_workout_program_share(uuid) to authenticated;
grant execute on function public.read_workout_program_share(uuid) to anon, authenticated;
