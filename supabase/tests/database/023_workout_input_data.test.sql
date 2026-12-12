begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions, pg_catalog;
select no_plan();
select set_config('request.headers','{"x-peppitness-diary":"free-v1"}',true);

insert into auth.users(id,aud,role,email) values
 ('23111111-1111-4111-8111-111111111111','authenticated','authenticated','body-a@example.invalid'),
 ('23222222-2222-4222-8222-222222222222','authenticated','authenticated','body-b@example.invalid');
set local role anon;
select throws_ok($$ select * from public.body_profiles $$,'42501',null::text,'profilo privato per anonimo');
select throws_ok($$ select * from public.body_measurements $$,'42501',null::text,'misurazioni private per anonimo');
select throws_ok($$ select public.start_timed_workout_session(gen_random_uuid(),current_date,'Europe/Rome',now()) $$,
 '42501',null::text,'avvio con tempo privato per anonimo');

set local role authenticated;
select set_config('request.jwt.claims','{"sub":"23111111-1111-4111-8111-111111111111","role":"authenticated","aal":"aal1"}',true);
select is((select count(*)::int from public.body_profiles),0,'nessuna riga richiesta per usare il diario');
select lives_ok($$ insert into public.body_profiles(height_cm,birth_date) values(176.5,date '1990-04-04') $$,'salva profilo A');
select lives_ok($$ insert into public.body_measurements(id,measured_on,recorded_at,weight_kg)
 values('23ffffff-0000-4000-8000-000000000001','2026-01-05','2026-01-05 08:00:00Z',80.5) $$,'solo peso');
select ok((select body_fat_percent is null from public.body_measurements),'massa grassa assente');
select lives_ok($$ update public.body_measurements set weight_kg=81.25, measured_on='2026-01-06', revision=2 $$,'correzione peso e data');
select is((select measured_on from public.body_measurements),date '2026-01-06','correzione sulla stessa riga');
select throws_ok($$ update public.body_measurements set revision=2,weight_kg=82 $$,'PT409',null::text,'revisione concorrente respinta');
select throws_ok($$ update public.body_measurements set revision=3,body_fat_percent=101 $$,'23514',null::text,'percentuale fuori intervallo respinta');
select throws_ok($$ update public.body_profiles set revision=2,height_cm='NaN' $$,'23514',null::text,'altezza non finita respinta');
select throws_ok($$ update public.body_measurements set revision=3,recorded_at=now() $$,'42501',null::text,'istante di registrazione protetto');

select throws_ok($$ select public.start_timed_workout_session(gen_random_uuid(),current_date,'Europe/Rome',null) $$,
 '22023','Invalid workout start time','avvio privo di istante respinto');
select lives_ok($$ select public.start_timed_workout_session('23ffffff-0000-4000-8000-000000000002',date '2026-01-08','Europe/Rome','2026-01-08 10:00:00Z') $$,'avvio con istante del dispositivo');
select lives_ok($$ select public.start_timed_workout_session('23ffffff-0000-4000-8000-000000000002',date '2026-01-08','Europe/Rome','2026-01-08 10:42:00Z') $$,'retry con risposta persa');
select is((select timing_started_at from public.workout_sessions),timestamptz '2026-01-08 10:00:00Z','retry conserva avvio originale');
select is((select revision from public.workout_sessions),2,'retry non riscrive la seduta');
select throws_ok($$ update public.workout_sessions set weights_seconds_override=3000,revision=3 $$,'23514',null::text,'correzione riservata alla seduta conclusa');

select set_config('request.jwt.claims','{"sub":"23222222-2222-4222-8222-222222222222","role":"authenticated","aal":"aal1"}',true);
select is((select count(*)::int from public.body_profiles),0,'B non legge il profilo di A');
select is((select count(*)::int from public.body_measurements),0,'B non legge le misurazioni di A');
with updated as (update public.body_measurements set weight_kg=99,revision=3 returning id)
select is((select count(*)::int from updated),0,'B non modifica il peso di A');
select throws_ok($$ insert into public.body_profiles(owner_id,height_cm) values('23111111-1111-4111-8111-111111111111',180) $$,
 '42501',null::text,'B non sceglie il proprietario');
select throws_ok($$ select public.start_timed_workout_session('23ffffff-0000-4000-8000-000000000002',date '2026-01-08','Europe/Rome',now()) $$,
 '42501','Session not available','B non ripete l’avvio di A');

reset role;
insert into auth.mfa_factors(id,user_id,friendly_name,factor_type,status,created_at,updated_at)
 values(gen_random_uuid(),'23111111-1111-4111-8111-111111111111','test','totp','verified',now(),now());
set local role authenticated;
select set_config('request.jwt.claims','{"sub":"23111111-1111-4111-8111-111111111111","role":"authenticated","aal":"aal1"}',true);
select is((select count(*)::int from public.body_profiles),0,'MFA blocca lettura profilo a livello aal1');
select is((select count(*)::int from public.body_measurements),0,'MFA blocca lettura peso a livello aal1');
select throws_ok($$ insert into public.body_measurements(id,measured_on,recorded_at,weight_kg)
 values(gen_random_uuid(),current_date,now(),80) $$,'42501',null::text,'MFA blocca scrittura a livello aal1');
select throws_ok($$ select public.start_timed_workout_session('23ffffff-0000-4000-8000-000000000002',date '2026-01-08','Europe/Rome',now()) $$,
 '42501','MFA required','MFA richiesta anche per retry di avvio');
select set_config('request.jwt.claims','{"sub":"23111111-1111-4111-8111-111111111111","role":"authenticated","aal":"aal2"}',true);
select is((select height_cm from public.body_profiles),176.5::numeric,'profilo leggibile con aal2');
select is((select weight_kg from public.body_measurements),81.25::numeric,'peso corretto leggibile con aal2');

reset role;
insert into public.workout_sessions(id,owner_id,diary_date,time_zone,session_kind,status,started_at,completed_at,day_snapshot)
  values('23ffffff-0000-4000-8000-000000000003','23111111-1111-4111-8111-111111111111','2025-12-28',
  'Europe/Rome','free','completed','2025-12-28 10:00Z','2025-12-28 10:50Z',
  '{"label":"Libero","title":"Seduta storica","note":"","plan_title":"","version_number":0,"exercises":[]}');
set local role authenticated;
select ok((select elapsed_seconds is null and cardio_overlap is null from public.workout_sessions
  where id='23ffffff-0000-4000-8000-000000000003'),'seduta storica leggibile con tempi sconosciuti');
select lives_ok($$ update public.workout_sessions set weights_seconds_override=3000,revision=2
  where id='23ffffff-0000-4000-8000-000000000003' $$,'correzione su seduta storica');
select is((select weights_seconds_override from public.workout_sessions
  where id='23ffffff-0000-4000-8000-000000000003'),3000,'correzione storica persistente');
select throws_ok($$ update public.workout_sessions set elapsed_seconds=3000,revision=3
  where id='23ffffff-0000-4000-8000-000000000003' $$,'23514','Observed duration cannot change after completion','misurazione originale immutabile');

select * from finish();
rollback;
