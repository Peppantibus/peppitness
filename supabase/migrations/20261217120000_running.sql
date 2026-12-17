create function peppitness_private.running_integer(value jsonb, low integer, high integer)
returns boolean language sql immutable set search_path = '' as $$
  select case when jsonb_typeof(value) = 'number' then
    (value::numeric between low and high and trunc(value::numeric) = value::numeric)
  else false end;
$$;

create function peppitness_private.valid_running_document(kind text, doc jsonb)
returns boolean language plpgsql immutable set search_path = '' as $$
declare
  item jsonb;
  effort jsonb;
  zone jsonb;
  date_text text;
  dates text[] := '{}';
  previous_max integer := 0;
  zone_number integer;
begin
  if jsonb_typeof(doc) is distinct from 'object' or octet_length(doc::text) > 1048576 then return false; end if;
  if kind = 'zones' then
    if not doc ?& array['1','2','3','4','5'] or doc - array['1','2','3','4','5'] <> '{}' then return false; end if;
    for zone_number in 1..5 loop
      zone := doc->zone_number::text;
      if jsonb_typeof(zone) <> 'object' or not zone ?& array['minBpm','maxBpm'] or zone - array['minBpm','maxBpm'] <> '{}'
        or not peppitness_private.running_integer(zone->'minBpm',previous_max+1,300)
        or not peppitness_private.running_integer(zone->'maxBpm',(zone->>'minBpm')::numeric::integer,300)
      then return false; end if;
      previous_max := (zone->>'maxBpm')::numeric::integer;
    end loop;
    return true;
  end if;
  if kind is distinct from 'program' or not doc ?& array['version','title','workouts'] or doc - array['version','title','workouts'] <> '{}'
    or doc->'version' <> '1'::jsonb or jsonb_typeof(doc->'title') <> 'string'
    or doc->>'title' !~ '[^[:space:]]' or char_length(doc->>'title') > 120 or jsonb_typeof(doc->'workouts') <> 'array'
  then return false; end if;
  if jsonb_array_length(doc->'workouts') not between 1 and 1000 then return false; end if;
  for item in select value from jsonb_array_elements(doc->'workouts') loop
    if jsonb_typeof(item) <> 'object'
      or not item ?& array['date','title','type','week','zone','warmupSeconds','cooldownSeconds','effort','notes']
      or item - array['date','title','type','week','zone','warmupSeconds','cooldownSeconds','effort','notes','estimatedKm','targetKm'] <> '{}'
      or jsonb_typeof(item->'date') <> 'string'
      or jsonb_typeof(item->'title') <> 'string' or item->>'title' !~ '[^[:space:]]' or char_length(item->>'title') > 120
      or jsonb_typeof(item->'type') <> 'string' or item->>'type' !~ '[^[:space:]]' or char_length(item->>'type') > 60
      or jsonb_typeof(item->'notes') <> 'string' or char_length(item->>'notes') > 2000
      or not peppitness_private.running_integer(item->'week',1,520)
      or not peppitness_private.running_integer(item->'zone',1,5)
      or not peppitness_private.running_integer(item->'warmupSeconds',0,86400)
      or not peppitness_private.running_integer(item->'cooldownSeconds',0,86400)
    then return false; end if;
    date_text := item->>'date';
    if date_text !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' or date_text not between '2000-01-01' and '2100-12-31'
      or date_text = any(dates) then return false; end if;
    perform date_text::date;
    dates := array_append(dates,date_text);
    if item ? 'estimatedKm' then
      if jsonb_typeof(item->'estimatedKm') <> 'number' or (item->'estimatedKm')::numeric <= 0 or (item->'estimatedKm')::numeric > 1000 then return false; end if;
    end if;
    if item ? 'targetKm' then
      if jsonb_typeof(item->'targetKm') <> 'number' or (item->'targetKm')::numeric <= 0 or (item->'targetKm')::numeric > 1000 then return false; end if;
    end if;
    effort := item->'effort';
    if jsonb_typeof(effort) <> 'object' or not effort ?& array['kind','runSeconds']
      or not peppitness_private.running_integer(effort->'runSeconds',1,86400) then return false; end if;
    case effort->>'kind'
      when 'continuous' then
        if effort - array['kind','runSeconds'] <> '{}' then return false; end if;
      when 'intervals' then
        if effort - array['kind','runSeconds','repetitions','recoverySeconds'] <> '{}'
          or not peppitness_private.running_integer(effort->'repetitions',1,100)
          or not peppitness_private.running_integer(effort->'recoverySeconds',0,86400) then return false; end if;
      else return false;
    end case;
  end loop;
  return true;
exception when invalid_datetime_format or datetime_field_overflow or invalid_text_representation or numeric_value_out_of_range then
  return false;
end;
$$;

revoke all on function peppitness_private.running_integer(jsonb,integer,integer),
  peppitness_private.valid_running_document(text,jsonb) from public,anon,authenticated;

create table public.running_documents (
  owner_id uuid not null references auth.users(id) on delete cascade,
  kind text not null check(kind in ('program','zones')),
  document jsonb not null check(peppitness_private.valid_running_document(kind,document)),
  revision integer not null check(revision > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key(owner_id,kind)
);

create table peppitness_private.running_write_receipts (
  owner_id uuid not null references auth.users(id) on delete cascade,
  request_id uuid not null,
  kind text not null,
  revision integer not null,
  document_hash bytea not null,
  primary key(owner_id,request_id)
);

revoke all on peppitness_private.running_write_receipts from public,anon,authenticated;
create trigger a_stamp_record before insert or update on public.running_documents
  for each row execute function peppitness_private.stamp_record();
alter table public.running_documents enable row level security;
alter table public.running_documents force row level security;
revoke all on public.running_documents from public,anon,authenticated;
grant select on public.running_documents to authenticated;
create policy own_running_documents on public.running_documents for select to authenticated using(owner_id=(select auth.uid()));
create policy mfa_aal2_required on public.running_documents as restrictive for all to authenticated
  using((select public.is_mfa_satisfied())) with check((select public.is_mfa_satisfied()));

create function public.save_running_document(p_kind text,p_document jsonb,p_expected_revision integer,p_request_id uuid)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  current_revision integer;
  next_revision integer;
  fingerprint bytea;
  receipt peppitness_private.running_write_receipts;
begin
  perform peppitness_private.require_mfa();
  if actor is null then raise exception using errcode='42501',message='Authentication required'; end if;
  if p_request_id is null or p_expected_revision is null or p_expected_revision not between 0 and 2147483646
    or not peppitness_private.valid_running_document(p_kind,p_document)
  then raise exception using errcode='22023',message='Invalid running document'; end if;

  perform pg_advisory_xact_lock(hashtextextended(actor::text||':running',0));
  fingerprint := sha256(convert_to(p_document::text,'UTF8'));
  select * into receipt from peppitness_private.running_write_receipts where owner_id=actor and request_id=p_request_id;
  if found then
    if receipt.kind <> p_kind or receipt.revision <> p_expected_revision + 1 or receipt.document_hash <> fingerprint then
      raise exception using errcode='22023',message='Request identity reused';
    end if;
    return receipt.revision;
  end if;
  select revision into current_revision from public.running_documents where owner_id=actor and kind=p_kind;
  if coalesce(current_revision,0) <> p_expected_revision then raise exception using errcode='PT409',message='Revision conflict'; end if;

  next_revision := p_expected_revision + 1;
  if current_revision is null then
    insert into public.running_documents(owner_id,kind,document,revision) values(actor,p_kind,p_document,next_revision);
  else
    update public.running_documents set document=p_document,revision=next_revision where owner_id=actor and kind=p_kind;
  end if;
  insert into peppitness_private.running_write_receipts values(actor,p_request_id,p_kind,next_revision,fingerprint);
  return next_revision;
end;
$$;

revoke all on function public.save_running_document(text,jsonb,integer,uuid) from public,anon,authenticated;
grant execute on function public.save_running_document(text,jsonb,integer,uuid) to authenticated;
