-- The activation identity belongs to the write receipt, outside the JSON v1 program.
alter table peppitness_private.running_write_receipts add column activation_id uuid;
create unique index running_activation_identity on peppitness_private.running_write_receipts(owner_id,(coalesce(activation_id,request_id)))
  where kind='program';
create index running_write_revision on peppitness_private.running_write_receipts(owner_id,kind,revision);

create function public.load_running_documents()
returns table(owner_id uuid, kind text, document jsonb, revision integer, activation_id uuid)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform peppitness_private.require_mfa();
  return query
    select d.owner_id,d.kind,d.document,d.revision,coalesce(r.activation_id,r.request_id)
    from public.running_documents d
    left join peppitness_private.running_write_receipts r
      on (r.owner_id,r.kind,r.revision)=(d.owner_id,d.kind,d.revision) and d.kind='program'
    where d.owner_id=(select auth.uid());
end;
$$;

create function public.activate_running_program(p_document jsonb,p_expected_revision integer,p_request_id uuid,p_activation_id uuid)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  previous_activation uuid;
  next_revision integer;
begin
  perform peppitness_private.require_mfa();
  if actor is null then raise exception using errcode='42501',message='Authentication required'; end if;
  if p_activation_id is null then raise exception using errcode='22023',message='Activation required'; end if;
  perform pg_advisory_xact_lock(hashtextextended(actor::text||':running',0));
  select coalesce(activation_id,request_id) into previous_activation
    from peppitness_private.running_write_receipts where owner_id=actor and request_id=p_request_id;
  if found and previous_activation<>p_activation_id then raise exception using errcode='22023',message='Activation identity reused'; end if;
  next_revision := public.save_running_document('program',p_document,p_expected_revision,p_request_id);
  update peppitness_private.running_write_receipts set activation_id=p_activation_id
    where owner_id=actor and request_id=p_request_id and activation_id is null;
  return next_revision;
end;
$$;

create function peppitness_private.valid_run_log_id(log_id text, log_date date)
returns boolean language sql immutable set search_path = '' as $$
  select log_date between date '2000-01-01' and date '2100-12-31'
    and (log_id ~ '^free:[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'
      or log_id ~ '^planned:[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}:[0-9]{4}-[0-9]{2}-[0-9]{2}$'
        and split_part(log_id,':',3)=to_char(log_date,'YYYY-MM-DD'));
$$;

create function peppitness_private.valid_run_log(log_id text, log_date date, payload jsonb)
returns boolean language plpgsql immutable set search_path = '' as $$
declare
  actual jsonb := payload->'actual';
  plan jsonb := payload->'plan';
  seconds integer;
  field text;
  maximum integer;
  distance numeric;
begin
  if jsonb_typeof(payload) is distinct from 'object' or octet_length(payload::text)>32768
    or not payload ?& array['recordedAt','plan','zones','actual']
    or payload - array['recordedAt','plan','zones','actual'] <> '{}'
    or jsonb_typeof(payload->'recordedAt') <> 'string'
    or payload->>'recordedAt' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'
    or jsonb_typeof(actual) <> 'object' or not actual ?& array['distanceKm','totalSeconds']
    or actual - array['distanceKm','totalSeconds','runSeconds','walkSeconds','longestSeconds','averageBpm','maxBpm','exertion','surface','notes'] <> '{}'
    or jsonb_typeof(actual->'distanceKm') <> 'number'
    or not peppitness_private.running_integer(actual->'totalSeconds',1,2147483647)
  then return false; end if;
  perform (payload->>'recordedAt')::timestamptz;
  seconds := (actual->'totalSeconds')::numeric::integer;
  distance := (actual->'distanceKm')::numeric;
  if distance <= 0 or distance < seconds::numeric / 9007199254740991 or distance > 1.7976931348623157e308::numeric then return false; end if;
  foreach field in array array['runSeconds','walkSeconds','longestSeconds','averageBpm','maxBpm','exertion'] loop
    if not actual ? field then continue; end if;
    maximum := case field when 'exertion' then 10 when 'averageBpm' then 300 when 'maxBpm' then 300 else seconds end;
    if not peppitness_private.running_integer(actual->field,case when field like '%Seconds' then 0 else 1 end,maximum)
    then return false; end if;
  end loop;
  if (actual->'runSeconds')::numeric + (actual->'walkSeconds')::numeric > seconds
    or (actual->'longestSeconds')::numeric > (actual->'runSeconds')::numeric
    or (actual->'averageBpm')::numeric > (actual->'maxBpm')::numeric
    or actual ? 'surface' and (jsonb_typeof(actual->'surface') <> 'string' or actual->>'surface' not in ('road','treadmill','track','trail','other'))
    or actual ? 'notes' and (jsonb_typeof(actual->'notes') <> 'string' or char_length(actual->>'notes') > 2000)
    or payload->'zones' <> 'null' and not peppitness_private.valid_running_document('zones',payload->'zones')
  then return false; end if;
  if log_id like 'free:%' then return plan='null'; end if;
  return jsonb_typeof(plan)='object' and plan ?& array['activationId','programTitle','workout']
    and plan - array['activationId','programTitle','workout']='{}'
    and plan->>'activationId'=split_part(log_id,':',2) and plan->'workout'->>'date'=to_char(log_date,'YYYY-MM-DD')
    and peppitness_private.valid_running_document('program',jsonb_build_object('version',1,'title',plan->'programTitle','workouts',jsonb_build_array(plan->'workout')));
exception when invalid_datetime_format or datetime_field_overflow or invalid_text_representation or numeric_value_out_of_range then
  return false;
end;
$$;

create table public.running_logs (
  owner_id uuid not null references auth.users(id) on delete cascade,
  id text not null,
  date date not null,
  payload jsonb,
  revision integer not null check(revision>0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key(owner_id,id),
  check(peppitness_private.valid_run_log_id(id,date)),
  check(payload is null or peppitness_private.valid_run_log(id,date,payload) is true)
);

create table peppitness_private.running_log_receipts (
  owner_id uuid not null references auth.users(id) on delete cascade,
  request_id uuid not null,
  revision integer not null,
  fingerprint bytea not null,
  primary key(owner_id,request_id)
);

create trigger a_stamp_record before insert or update on public.running_logs
  for each row execute function peppitness_private.stamp_record();
alter table public.running_logs enable row level security;
alter table public.running_logs force row level security;
revoke all on public.running_logs,peppitness_private.running_log_receipts from public,anon,authenticated;
grant select on public.running_logs to authenticated;
create policy own_running_logs on public.running_logs for select to authenticated using(owner_id=(select auth.uid()));
create policy mfa_aal2_required on public.running_logs as restrictive for all to authenticated
  using((select public.is_mfa_satisfied())) with check((select public.is_mfa_satisfied()));

create function public.save_running_log(p_id text,p_date date,p_payload jsonb,p_expected_revision integer,p_request_id uuid)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  receipt peppitness_private.running_log_receipts;
  current_row public.running_logs;
  next_revision integer;
  fingerprint bytea;
  zone text;
begin
  perform peppitness_private.require_mfa();
  if actor is null then raise exception using errcode='42501',message='Authentication required'; end if;
  if p_request_id is null or p_expected_revision is null or p_expected_revision not between 0 and 2147483646
    or peppitness_private.valid_run_log_id(p_id,p_date) is not true
    or p_payload is not null and peppitness_private.valid_run_log(p_id,p_date,p_payload) is not true
  then raise exception using errcode='22023',message='Invalid running log'; end if;

  perform pg_advisory_xact_lock(hashtextextended(actor::text||':running-log',0));
  fingerprint := sha256(convert_to(jsonb_build_array(p_id,p_date,p_payload,p_expected_revision)::text,'UTF8'));
  select * into receipt from peppitness_private.running_log_receipts where owner_id=actor and request_id=p_request_id;
  if found then
    if receipt.fingerprint<>fingerprint then raise exception using errcode='22023',message='Request identity reused'; end if;
    return receipt.revision;
  end if;
  select time_zone into zone from public.user_settings where owner_id=actor;
  if p_date>(now() at time zone coalesce(zone,'Europe/Rome'))::date then
    raise exception using errcode='22023',message='Future running log';
  end if;
  select * into current_row from public.running_logs where owner_id=actor and id=p_id;
  if coalesce(current_row.revision,0)<>p_expected_revision then raise exception using errcode='PT409',message='Revision conflict'; end if;
  if current_row.payload is not null and p_payload is not null
    and current_row.payload-'actual' is distinct from p_payload-'actual'
  then raise exception using errcode='22023',message='The saved prescription is immutable'; end if;

  next_revision := p_expected_revision+1;
  if current_row.owner_id is null then
    if p_payload is null then raise exception using errcode='22023',message='No running log to delete'; end if;
    insert into public.running_logs(owner_id,id,date,payload,revision) values(actor,p_id,p_date,p_payload,next_revision);
  else
    if current_row.date<>p_date then raise exception using errcode='22023',message='The saved date is immutable'; end if;
    update public.running_logs set payload=p_payload,revision=next_revision where owner_id=actor and id=p_id;
  end if;
  insert into peppitness_private.running_log_receipts values(actor,p_request_id,next_revision,fingerprint);
  return next_revision;
end;
$$;

revoke all on function peppitness_private.valid_run_log_id(text,date),peppitness_private.valid_run_log(text,date,jsonb)
  from public,anon,authenticated;
revoke all on function public.load_running_documents(),public.activate_running_program(jsonb,integer,uuid,uuid),
  public.save_running_log(text,date,jsonb,integer,uuid) from public,anon,authenticated;
grant execute on function public.load_running_documents(),public.activate_running_program(jsonb,integer,uuid,uuid),
  public.save_running_log(text,date,jsonb,integer,uuid) to authenticated;
