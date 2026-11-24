begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions, pg_catalog;
select no_plan();

select ok(not has_table_privilege('anon', 'peppitness_private.workout_program_shares', 'select'), 'Anonimo senza accesso alla tabella dei link');
select ok(not has_table_privilege('authenticated', 'peppitness_private.workout_program_share_copies', 'select'), 'Ricevute private');
select ok(has_function_privilege('anon', 'public.read_workout_program_share(uuid)', 'execute'), 'Anteprima aperta agli anonimi');
select ok(not has_function_privilege('anon', 'public.save_workout_program_share(uuid)', 'execute'), 'Salvataggio riservato agli account');

insert into auth.users(id, aud, role, email) values
  ('22111111-1111-4111-8111-111111111111', 'authenticated', 'authenticated', 'share-a@example.invalid'),
  ('22222222-2222-4222-8222-222222222222', 'authenticated', 'authenticated', 'share-b@example.invalid');
insert into public.exercises(id, owner_id, name, measurement_mode) values
  ('22aaaaaa-0000-4000-8000-000000000001', '22111111-1111-4111-8111-111111111111', 'Squat sintetico', 'reps');

create function pg_temp.share_days(p_sets integer) returns jsonb language sql as $$
  select jsonb_build_array(jsonb_build_object('id', '22dddddd-0000-4000-8000-000000000001',
    'label', 'A', 'title', 'Gambe', 'exercises', jsonb_build_array(jsonb_build_object(
      'id', '22eeeeee-0000-4000-8000-000000000001', 'exercise_id', '22aaaaaa-0000-4000-8000-000000000001',
      'sets', p_sets, 'reps_min', 8, 'reps_max', 12, 'rest_seconds', 90))))
$$;
grant execute on function pg_temp.share_days(integer) to authenticated;

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"22111111-1111-4111-8111-111111111111","role":"authenticated","aal":"aal2"}', true);
select lives_ok($q$ select public.save_workout_draft('22bbbbbb-0000-4000-8000-000000000001',
  '22cccccc-0000-4000-8000-000000000001', 0, 'Programma A', 'Istruzioni A', pg_temp.share_days(3)) $q$, 'Bozza originale salvata');
select set_config('test.share_token', public.create_workout_program_share('22cccccc-0000-4000-8000-000000000001', 1)::text, true);
select lives_ok($q$ select public.save_workout_draft('22bbbbbb-0000-4000-8000-000000000001',
  '22cccccc-0000-4000-8000-000000000001', 1, 'Programma A', 'Istruzioni aggiornate', pg_temp.share_days(4)) $q$, 'Stessa bozza aggiornata');
select throws_ok($q$ select public.create_workout_program_share('22cccccc-0000-4000-8000-000000000001', 1) $q$,
  'PT409', 'Program revision changed', 'Revisione obsoleta rifiutata');
select isnt(public.create_workout_program_share('22cccccc-0000-4000-8000-000000000001', 2),
  current_setting('test.share_token')::uuid, 'Nuovo link per una revisione della stessa versione');

reset role;
-- Fallimento dopo la creazione di esercizio, programma, giornata e prescrizione.
create function pg_temp.reject_share_receipt() returns trigger language plpgsql as $$
begin
  raise exception using errcode = '55000', message = 'Ricevuta di prova rifiutata';
end;
$$;
create trigger reject_share_receipt before insert on peppitness_private.workout_program_share_copies
  for each row execute function pg_temp.reject_share_receipt();
update peppitness_private.security_settings set mfa_required = true;

set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select is(public.read_workout_program_share(current_setting('test.share_token')::uuid)#>>'{days,0,exercises,0,sets}',
  '3', 'Lettura anonima delle serie originali dopo modifica, anche con MFA obbligatoria');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"22222222-2222-4222-8222-222222222222","role":"authenticated","aal":"aal1"}', true);
select throws_ok($q$ select public.save_workout_program_share(current_setting('test.share_token')::uuid) $q$,
  '42501', 'MFA required', 'Copia protetta dalla MFA');
select set_config('request.jwt.claims', '{"sub":"22222222-2222-4222-8222-222222222222","role":"authenticated","aal":"aal2"}', true);
select throws_ok($q$ select public.save_workout_program_share(current_setting('test.share_token')::uuid) $q$,
  '55000', 'Ricevuta di prova rifiutata', 'Il salvataggio fallisce alla ricevuta');
select is((select count(*) from public.workout_plans), 0::bigint, 'Rollback del programma');
select is((select count(*) from public.workout_plan_versions), 0::bigint, 'Rollback della versione');
select is((select count(*) from public.workout_days), 0::bigint, 'Rollback della giornata');
select is((select count(*) from public.workout_prescriptions), 0::bigint, 'Rollback della prescrizione');
select is((select count(*) from public.exercises), 0::bigint, 'Rollback del catalogo');

reset role;
drop trigger reject_share_receipt on peppitness_private.workout_program_share_copies;
set local role authenticated;
select set_config('test.copy_plan', public.save_workout_program_share(current_setting('test.share_token')::uuid)::text, true);
select is((select sets from public.workout_prescriptions), 3, 'Retry riuscito con la prescrizione originale');
select is(public.save_workout_program_share(current_setting('test.share_token')::uuid),
  current_setting('test.copy_plan')::uuid, 'Retry dopo esito positivo riusa la copia');

select set_config('request.jwt.claims', '{"sub":"22111111-1111-4111-8111-111111111111","role":"authenticated","aal":"aal2"}', true);
select lives_ok($q$ select public.delete_workout_plans('22bbbbbb-0000-4000-8000-000000000001') $q$, 'Eliminazione del programma originale');
select is(public.read_workout_program_share(current_setting('test.share_token')::uuid), null::jsonb, 'Eliminazione chiude i link di origine');
select set_config('request.jwt.claims', '{"sub":"22222222-2222-4222-8222-222222222222","role":"authenticated","aal":"aal2"}', true);
select is((select id from public.workout_plans), current_setting('test.copy_plan')::uuid, 'La copia resta dopo eliminazione dell’origine');

select * from finish();
rollback;
