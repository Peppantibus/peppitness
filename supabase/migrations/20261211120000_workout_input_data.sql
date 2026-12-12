create table public.body_profiles (
  owner_id uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  height_cm numeric check (height_cm > 0 and height_cm <= 300),
  birth_date date check (birth_date between date '0001-01-01' and date '9999-12-31'),
  revision integer not null default 1 check (revision > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.body_measurements (
  id uuid primary key,
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  measured_on date not null check (measured_on between date '0001-01-01' and date '9999-12-31'),
  recorded_at timestamptz not null check (isfinite(recorded_at)),
  weight_kg numeric not null check (weight_kg > 0 and weight_kg <= 1000),
  body_fat_percent numeric check (body_fat_percent between 0 and 100),
  revision integer not null default 1 check (revision > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index body_measurements_owner_date_idx on public.body_measurements(owner_id, measured_on desc, recorded_at desc);

do $$
declare table_name text;
begin
  foreach table_name in array array['body_profiles', 'body_measurements'] loop
    execute format('alter table public.%I enable row level security', table_name);
    execute format('alter table public.%I force row level security', table_name);
    execute format('revoke all on public.%I from public, anon, authenticated', table_name);
    execute format('grant select on public.%I to authenticated', table_name);
    execute format('create policy own_body_data on public.%I for all to authenticated
      using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()))', table_name);
    execute format('create policy mfa_aal2_required on public.%I as restrictive for all to authenticated
      using ((select public.is_mfa_satisfied())) with check ((select public.is_mfa_satisfied()))', table_name);
    execute format('create trigger a_stamp_record before insert or update on public.%I
      for each row execute function peppitness_private.stamp_record()', table_name);
  end loop;
end $$;

grant insert (height_cm, birth_date), update (height_cm, birth_date, revision)
  on public.body_profiles to authenticated;
grant insert (id, measured_on, recorded_at, weight_kg, body_fat_percent),
  update (measured_on, weight_kg, body_fat_percent, revision) on public.body_measurements to authenticated;

alter table public.workout_sessions
  add column timing_started_at timestamptz check (isfinite(timing_started_at)),
  add column elapsed_seconds integer check (elapsed_seconds >= 0),
  add column weights_seconds_override integer check (weights_seconds_override >= 0),
  add column cardio_seconds_override integer check (cardio_seconds_override >= 0),
  add column cardio_overlap text check (cardio_overlap in ('included', 'excluded')),
  add constraint workout_timing_completion check (
    status = 'completed' or (elapsed_seconds is null and weights_seconds_override is null
      and cardio_seconds_override is null and cardio_overlap is null)
  ),
  add constraint workout_elapsed_requires_start check (elapsed_seconds is null or timing_started_at is not null);
grant update (elapsed_seconds, weights_seconds_override, cardio_seconds_override, cardio_overlap)
  on public.workout_sessions to authenticated;

create function peppitness_private.guard_elapsed_seconds()
returns trigger language plpgsql set search_path = '' as $$
begin
  if old.status = 'completed' and new.elapsed_seconds is distinct from old.elapsed_seconds then
    raise exception using errcode = '23514', message = 'Observed duration cannot change after completion';
  end if;
  return new;
end $$;
revoke all on function peppitness_private.guard_elapsed_seconds() from public, anon, authenticated;
create trigger c_guard_elapsed_seconds before update on public.workout_sessions
  for each row execute function peppitness_private.guard_elapsed_seconds();

-- Avvio e fotografia dell'istante sul dispositivo insieme, anche quando il diario invia in ritardo.
-- Le RPC esistenti verificano anche lock, calendario e retry.
create function public.start_timed_workout_session(
  p_session_id uuid, p_diary_date date, p_time_zone text, p_started_at timestamptz,
  p_version_id uuid default null, p_day_id uuid default null, p_check_schedule boolean default false,
  p_expected_day_id uuid default null, p_expected_swap_id uuid default null, p_manual_choice boolean default false
) returns public.workout_sessions language plpgsql security definer set search_path = '' as $$
declare session_row public.workout_sessions;
begin
  perform peppitness_private.require_mfa();
  if p_started_at is null or not isfinite(p_started_at) then
    raise exception using errcode = '22023', message = 'Invalid workout start time';
  end if;
  if p_version_id is null and p_day_id is null then
    session_row := public.start_free_workout_session(p_session_id, p_diary_date, p_time_zone);
  elsif p_check_schedule then
    session_row := public.start_workout_session(p_session_id, p_version_id, p_day_id, p_diary_date, p_time_zone,
      p_expected_day_id, p_expected_swap_id, p_manual_choice);
  else
    session_row := public.start_workout_session(p_session_id, p_version_id, p_day_id, p_diary_date, p_time_zone);
  end if;
  if session_row.status = 'active' and session_row.timing_started_at is null then
    update public.workout_sessions set timing_started_at = p_started_at, revision = revision + 1
      where id = session_row.id and owner_id = auth.uid() and status = 'active' and timing_started_at is null
      returning * into session_row;
    if not found then
      select * into strict session_row from public.workout_sessions where id = p_session_id and owner_id = auth.uid();
    end if;
  end if;
  return session_row;
end $$;
revoke all on function public.start_timed_workout_session(uuid,date,text,timestamptz,uuid,uuid,boolean,uuid,uuid,boolean)
  from public, anon, authenticated;
grant execute on function public.start_timed_workout_session(uuid,date,text,timestamptz,uuid,uuid,boolean,uuid,uuid,boolean)
  to authenticated;
notify pgrst, 'reload schema';
