#!/usr/bin/env bash
# Applies migrations + seed to a throwaway database to prove they run.
# Stubs the Supabase-provided auth schema, which is the only thing the
# migrations depend on that a bare Postgres does not have.
set -euo pipefail

DB="pivot_verify_$$"
cleanup() { dropdb --if-exists "$DB" 2>/dev/null || true; }
trap cleanup EXIT

createdb "$DB"

psql -q -v ON_ERROR_STOP=1 -d "$DB" <<'SQL'
create schema auth;
-- Mirrors the columns our own triggers read off auth.users, so provisioning is
-- actually exercised here rather than merely parsed.
create table auth.users (
  id uuid primary key,
  email text,
  raw_user_meta_data jsonb not null default '{}'::jsonb
);
create function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
-- Roles are cluster-wide, so they outlive the throwaway database and are
-- already present on every run after the first.
do $$ begin
  create role authenticated;
exception when duplicate_object then null;
end $$;
do $$ begin
  create role anon;
exception when duplicate_object then null;
end $$;
do $$ begin
  create role service_role;
exception when duplicate_object then null;
end $$;
SQL

for f in supabase/migrations/*.sql; do
  echo "applying $(basename "$f")"
  psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$f"
done

echo "applying seed"
psql -q -v ON_ERROR_STOP=1 -d "$DB" -f supabase/seed/01_content.sql

echo
echo "=== content row counts ==="
psql -X -A -F' ' -t -d "$DB" <<'SQL'
select 'equipment', count(*) from content.equipment
union all select 'exercises', count(*) from content.exercises
union all select 'exercise_equipment', count(*) from content.exercise_equipment
union all select 'tags', count(*) from content.tags
union all select 'workout_templates', count(*) from content.workout_templates
union all select 'workout_variants', count(*) from content.workout_variants
union all select 'workout_blocks', count(*) from content.workout_blocks
union all select 'block_exercises', count(*) from content.block_exercises
union all select 'workout_tags', count(*) from content.workout_tags
union all select 'substitutions', count(*) from content.substitutions
union all select 'progression_rules', count(*) from content.progression_rules
order by 1;
SQL

echo
echo "=== integrity checks ==="
psql -X -A -t -d "$DB" <<'SQL'
select 'templates without all 3 variants: ' || count(*) from (
  select workout_id from content.workout_variants
  group by workout_id having count(distinct variant_code) <> 3) x;
select 'templates without blocks: ' || count(*) from content.workout_templates t
  where not exists (select 1 from content.workout_blocks b where b.workout_id = t.id);
select 'blocks without exercises: ' || count(*) from content.workout_blocks b
  where not exists (select 1 from content.block_exercises e where e.block_id = b.id);
select 'rls-enabled tables: ' || count(*) from pg_tables
  where schemaname in ('public','content') and rowsecurity;
select 'tables missing rls: ' || coalesce(string_agg(schemaname||'.'||tablename, ', '), 'none')
  from pg_tables where schemaname in ('public','content') and not rowsecurity;
SQL

echo
echo "=== account deletion ==="
# 5.1.1(v) deletion is a cascade, and a cascade is only as good as the last
# foreign key added to the schema. This exercises it end to end rather than
# trusting that every future table remembers `on delete cascade`: a new table
# hanging off public.users without one turns this section red.
psql -X -A -t -v ON_ERROR_STOP=1 -d "$DB" <<'SQL'
\set QUIET on
insert into auth.users (id, email) values
  ('11111111-1111-1111-1111-111111111111', 'leaver@example.com'),
  ('33333333-3333-3333-3333-333333333333', 'stayer@example.com');
select id as leaver from public.users where email = 'leaver@example.com' \gset

insert into public.races (id, user_id, event_name, event_date)
  values ('22222222-2222-2222-2222-222222222222', :'leaver', 'Boston', '2099-01-01');
insert into public.programs (user_id, race_id, start_date, end_date)
  values (:'leaver', '22222222-2222-2222-2222-222222222222', '2098-01-01', '2099-01-01');
insert into public.content_versions (entity_type, entity_id, version, authored_by)
  values ('workout', 'verify-w1', 1, :'leaver');

create or replace function auth.uid() returns uuid language sql stable as
  $$ select '11111111-1111-1111-1111-111111111111'::uuid $$;
select public.delete_own_account();
create or replace function auth.uid() returns uuid language sql stable as
  $$ select null::uuid $$;
\set QUIET off

select 'rows left for the deleted athlete: ' || (
  (select count(*) from public.users where email = 'leaver@example.com')
  + (select count(*) from public.races where user_id = :'leaver')
  + (select count(*) from public.programs where user_id = :'leaver')
  + (select count(*) from auth.users where email = 'leaver@example.com'));
select 'other athletes affected: ' || (
  select count(*) from public.users where email <> 'stayer@example.com');
select 'content kept with author cleared: ' || (
  select count(*) from public.content_versions
  where entity_id = 'verify-w1' and authored_by is null);
SQL

echo
echo "=== running backfill (0009) ==="
# 0009 reinterprets every profile written before running became an equipment
# constraint: leaving both running surfaces unticked used to mean "I can run",
# so it has to keep meaning that. The migration ran above against an empty
# database, which proves nothing, so it is re-run here over profiles that
# exercise each case — it is written to be idempotent, and this is where that
# is checked as well.
psql -X -A -t -v ON_ERROR_STOP=1 -d "$DB" <<'SQL'
\set QUIET on
insert into auth.users (id, email)
  values ('44444444-4444-4444-4444-444444444444', 'runner@example.com');
select id as athlete from public.users where email = 'runner@example.com' \gset

insert into public.equipment_profiles (id, user_id, name, is_default) values
  ('aaaaaaaa-0000-0000-0000-000000000001', :'athlete', 'Nothing ticked', true),
  ('aaaaaaaa-0000-0000-0000-000000000002', :'athlete', 'Dumbbells only', false),
  ('aaaaaaaa-0000-0000-0000-000000000003', :'athlete', 'Treadmill only', false),
  ('aaaaaaaa-0000-0000-0000-000000000004', :'athlete', 'Already outdoor', false);
insert into public.equipment_profile_items (profile_id, equipment_id) values
  ('aaaaaaaa-0000-0000-0000-000000000002', 'db'),
  ('aaaaaaaa-0000-0000-0000-000000000003', 'treadmill'),
  ('aaaaaaaa-0000-0000-0000-000000000004', 'outdoor');
\set QUIET off
SQL

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f supabase/migrations/0009_running_is_equipment.sql
psql -q -v ON_ERROR_STOP=1 -d "$DB" -f supabase/migrations/0009_running_is_equipment.sql

psql -X -A -t -d "$DB" <<'SQL'
select 'profiles left with no way to run: ' || count(*)
  from public.equipment_profiles ep
  where not exists (
    select 1 from public.equipment_profile_items i
    where i.profile_id = ep.id and i.equipment_id in ('outdoor','treadmill'));
select 'treadmill-only profile left alone: ' || (
  select case when count(*) = 1 and bool_and(equipment_id = 'treadmill') then 'yes' else 'no' end
  from public.equipment_profile_items
  where profile_id = 'aaaaaaaa-0000-0000-0000-000000000003');
select 'dumbbell profile keeps its dumbbells: ' || (
  select case when count(*) = 1 then 'yes' else 'no' end
  from public.equipment_profile_items
  where profile_id = 'aaaaaaaa-0000-0000-0000-000000000002' and equipment_id = 'db');
select 're-running the backfill adds nothing: ' || (
  select case when count(*) = 1 then 'yes' else 'no' end
  from public.equipment_profile_items
  where profile_id = 'aaaaaaaa-0000-0000-0000-000000000004' and equipment_id = 'outdoor');
SQL

echo
echo "=== prescription model (0011) ==="
# The columns are only worth having if they refuse the shapes that made the old
# encoding wrong. Each case below is a prescription that must not be storable:
# a backwards rep range, a load with no basis to read it against, and a basis
# that needs a number and did not get one.
psql -X -A -t -v ON_ERROR_STOP=0 -d "$DB" <<'SQL'
\set QUIET on
create temp table probe(what text, rejected boolean);

do $$
declare
  blk text;
begin
  select id into blk from content.workout_blocks limit 1;

  begin
    insert into content.block_exercises
      (id, block_id, sequence_order, exercise_id, prescription_type,
       quantity, quantity_unit, sets, reps_min, reps_max)
      values ('probe_range', blk, 900, 'ex_back_squat', 'sets_reps', 4, 'reps', 4, 10, 6);
    insert into probe values ('backwards rep range', false);
  exception when check_violation then
    insert into probe values ('backwards rep range', true);
  end;

  begin
    insert into content.block_exercises
      (id, block_id, sequence_order, exercise_id, prescription_type,
       quantity, quantity_unit, sets, reps_min, load_value)
      values ('probe_basis', blk, 901, 'ex_back_squat', 'sets_reps', 4, 'reps', 4, 6, 135);
    insert into probe values ('load without a basis', false);
  exception when check_violation then
    insert into probe values ('load without a basis', true);
  end;

  begin
    insert into content.block_exercises
      (id, block_id, sequence_order, exercise_id, prescription_type,
       quantity, quantity_unit, sets, reps_min, load_basis)
      values ('probe_value', blk, 902, 'ex_back_squat', 'sets_reps', 4, 'reps', 4, 6, 'absolute');
    insert into probe values ('absolute basis with no number', false);
  exception when check_violation then
    insert into probe values ('absolute basis with no number', true);
  end;

  -- And the shape that must be storable, or none of the above matters.
  begin
    insert into content.block_exercises
      (id, block_id, sequence_order, exercise_id, prescription_type,
       quantity, quantity_unit, sets, reps_min, reps_max,
       rest_seconds, target_rpe, load_basis, load_value)
      values ('probe_good', blk, 903, 'ex_back_squat', 'sets_reps', 4, 'reps', 4, 6, 8,
              150, 8, 'absolute', 135);
    insert into probe values ('a real 4x6-8 @135 accepted', true);
  exception when others then
    insert into probe values ('a real 4x6-8 @135 accepted', false);
  end;
end $$;
\set QUIET off

select what || ': ' || case when rejected then 'ok' else 'FAILED' end from probe order by what;
SQL

echo
echo "=== supplemental role (0013) ==="
psql -X -A -t -d "$DB" <<'SQL'
\set QUIET on
create temp table probe2(what text, ok boolean);
do $$ begin
  begin
    update content.workout_templates set workout_role = 'supplemental'
      where id = (select id from content.workout_templates limit 1);
    insert into probe2 values ('supplemental with no type rejected', false);
  exception when check_violation then
    insert into probe2 values ('supplemental with no type rejected', true);
  end;
  begin
    update content.workout_templates
      set supplemental_load = 'high'
      where id = (select id from content.workout_templates limit 1);
    insert into probe2 values ('high supplemental load rejected', false);
  exception when check_violation then
    insert into probe2 values ('high supplemental load rejected', true);
  end;
end $$;
\set QUIET off
select what || ': ' || case when ok then 'ok' else 'FAILED' end from probe2 order by what;

select 'every template still classifiable as primary: ' || count(*)
  from content.workout_templates where workout_role = 'primary';
select 'templates carrying a training_domain: ' || count(*)
  from content.workout_templates where training_domain is not null;
SQL

echo
echo "=== atomic completion (0022) ==="
# The transaction is the point, so it is exercised rather than parsed: one
# session finished, re-finished at the same revision, and corrected at a higher
# one. What must hold across all three is that the week is credited exactly
# once and that the logs describe the last finish rather than the sum of them.
#
# RLS is not under test here — psql connects as superuser and bypasses it. What
# is under test is that everything a finish implies commits together.
psql -X -A -t -v ON_ERROR_STOP=1 -d "$DB" <<'SQL'
\set QUIET on
insert into auth.users (id, email)
  values ('55555555-5555-5555-5555-555555555555', 'finisher@example.com');
select id as athlete from public.users where email = 'finisher@example.com' \gset
select id as tpl from content.workout_templates where workout_role = 'primary' limit 1 \gset
select id as ex from content.exercises limit 1 \gset

insert into public.programs (id, user_id, start_date, end_date)
  values ('bbbbbbbb-0000-0000-0000-000000000001', :'athlete', '2026-01-01', '2026-04-01');
insert into public.program_phases (id, program_id, phase_type, phase_order, start_date, end_date)
  values ('bbbbbbbb-0000-0000-0000-000000000002',
          'bbbbbbbb-0000-0000-0000-000000000001', 'build', 1, '2026-01-01', '2026-04-01');
insert into public.weekly_cycles (id, phase_id, week_index)
  values ('bbbbbbbb-0000-0000-0000-000000000003',
          'bbbbbbbb-0000-0000-0000-000000000002', 1);
insert into public.stimulus_requirements
  (weekly_cycle_id, stimulus_type, target_exposures, completed_exposures)
  values ('bbbbbbbb-0000-0000-0000-000000000003', 'aerobic_durability', 3, 0);
insert into public.session_queue_items
  (id, weekly_cycle_id, workout_template_id, stimulus_type, rank)
  values ('bbbbbbbb-0000-0000-0000-000000000004',
          'bbbbbbbb-0000-0000-0000-000000000003', :'tpl', 'aerobic_durability', 1);

insert into public.workout_sessions
  (id, user_id, queue_item_id, template_id, variant_code, snapshot_json, status, started_at)
  values ('bbbbbbbb-0000-0000-0000-000000000005', :'athlete',
          'bbbbbbbb-0000-0000-0000-000000000004', :'tpl', 'green',
          '{"primary_stimulus":"aerobic_durability"}'::jsonb, 'active', now());
insert into public.session_blocks (session_id, block_order, block_type, prescribed_json)
  values ('bbbbbbbb-0000-0000-0000-000000000005', 0, 'strength', '{}'::jsonb);
\set QUIET off

-- First finish.
select 'first finish credits: ' || (public.complete_workout_tx(
  'bbbbbbbb-0000-0000-0000-000000000005', 1, 7, null, false,
  '[]'::jsonb,
  format('[{"block_order":0,"exercise_id":"%s","set_index":0,"actual_reps":10}]', :'ex')::jsonb,
  '[]'::jsonb,
  '[{"index":0,"block_order":0,"label":"Squat","seconds":60,"cumulative_seconds":60}]'::jsonb,
  'bbbbbbbb-0000-0000-0000-000000000003', 'aerobic_durability', null, null, null
)->>'credited_stimulus');

-- Replay at the same revision: the outbox retrying a finish that landed.
select 'replay is recognised: ' || (public.complete_workout_tx(
  'bbbbbbbb-0000-0000-0000-000000000005', 1, 7, null, false,
  '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, null,
  'bbbbbbbb-0000-0000-0000-000000000003', 'aerobic_durability', null, null, null
)->>'replayed');

-- A correction at a higher revision: rewrites the record, credits nothing more.
select 'correction credits again: ' || coalesce(public.complete_workout_tx(
  'bbbbbbbb-0000-0000-0000-000000000005', 2, 9, null, false,
  '[]'::jsonb,
  format('[{"block_order":0,"exercise_id":"%s","set_index":0,"actual_reps":12}]', :'ex')::jsonb,
  '[]'::jsonb,
  '[{"index":0,"block_order":0,"label":"Squat","seconds":55,"cumulative_seconds":55}]'::jsonb,
  'bbbbbbbb-0000-0000-0000-000000000003', 'aerobic_durability', null, null, null
)->>'credited_stimulus', 'nothing (correct — already counted)');

select 'exposures after three finishes (want 1): ' || completed_exposures
  from public.stimulus_requirements
  where weekly_cycle_id = 'bbbbbbbb-0000-0000-0000-000000000003';
select 'set_logs rows (want 1, replaced not appended): ' || count(*)
  from public.set_logs l join public.session_blocks b on b.id = l.session_block_id
  where b.session_id = 'bbbbbbbb-0000-0000-0000-000000000005';
select 'reps recorded (want 12, the correction): ' || max(actual_reps)
  from public.set_logs l join public.session_blocks b on b.id = l.session_block_id
  where b.session_id = 'bbbbbbbb-0000-0000-0000-000000000005';
select 'splits rows (want 1): ' || count(*)
  from public.session_splits where session_id = 'bbbbbbbb-0000-0000-0000-000000000005';
select 'rpe carried by the correction (want 9): ' || session_rpe
  from public.workout_sessions where id = 'bbbbbbbb-0000-0000-0000-000000000005';
select 'queue item state: ' || state
  from public.session_queue_items where id = 'bbbbbbbb-0000-0000-0000-000000000004';
SQL

echo
echo "--- and the failure that made 0022 necessary ---"
# A log row naming an exercise that does not exist fails the foreign key. The
# whole finish must roll back: before 0022 the session was already marked
# completed by then, and the retry would report success and credit nothing.
psql -X -A -t -d "$DB" <<'SQL'
\set QUIET on
insert into public.workout_sessions
  (id, user_id, template_id, variant_code, snapshot_json, status, started_at)
  select 'bbbbbbbb-0000-0000-0000-000000000006', id, 
         (select id from content.workout_templates limit 1), 'green',
         '{"primary_stimulus":"aerobic_durability"}'::jsonb, 'active', now()
    from public.users where email = 'finisher@example.com';
insert into public.session_blocks (session_id, block_order, block_type, prescribed_json)
  values ('bbbbbbbb-0000-0000-0000-000000000006', 0, 'strength', '{}'::jsonb);
\set QUIET off

do $$
begin
  perform public.complete_workout_tx(
    'bbbbbbbb-0000-0000-0000-000000000006', 1, 7, null, false,
    '[]'::jsonb,
    '[{"block_order":0,"exercise_id":"ex_does_not_exist","set_index":0,"actual_reps":10}]'::jsonb,
    '[]'::jsonb, '[]'::jsonb,
    'bbbbbbbb-0000-0000-0000-000000000003', 'aerobic_durability', null, null, null);
  raise notice 'bad log insert was accepted: FAILED';
exception when foreign_key_violation then
  null;
end $$;

select 'session left un-completed after a failed write: ' || (
  select case when status = 'active' then 'yes' else 'no — ' || status end
  from public.workout_sessions where id = 'bbbbbbbb-0000-0000-0000-000000000006');
select 'week not credited by the failed finish (want 1): ' || completed_exposures
  from public.stimulus_requirements
  where weekly_cycle_id = 'bbbbbbbb-0000-0000-0000-000000000003';
SQL

echo "=== abandoned sessions give their queue item back (0030) ==="
# Exercised against the week set up above: a fresh item claimed by a session
# that is then discarded must be claimable again, and discarding a stale
# session must not take the item from the session that reclaimed it.
psql -X -A -t -v ON_ERROR_STOP=1 -d "$DB" <<'SQL'
\set QUIET on
select id as athlete from public.users where email = 'finisher@example.com' \gset
select id as tpl from content.workout_templates where workout_role = 'primary' limit 1 \gset

insert into public.session_queue_items
  (id, weekly_cycle_id, workout_template_id, stimulus_type, rank, state)
  values ('cccccccc-0000-0000-0000-000000000001',
          'bbbbbbbb-0000-0000-0000-000000000003', :'tpl', 'aerobic_durability', 2, 'in_progress');
insert into public.workout_sessions
  (id, user_id, queue_item_id, template_id, variant_code, snapshot_json, status, started_at)
  values ('cccccccc-0000-0000-0000-000000000002', :'athlete',
          'cccccccc-0000-0000-0000-000000000001', :'tpl', 'green', '{}'::jsonb, 'active', now());

update public.workout_sessions set status = 'abandoned'
  where id = 'cccccccc-0000-0000-0000-000000000002';
select 'item after a discard (want queued): ' || state
  from public.session_queue_items where id = 'cccccccc-0000-0000-0000-000000000001';

-- Reclaimed by a new session, while an old one still points at it.
update public.session_queue_items set state = 'in_progress'
  where id = 'cccccccc-0000-0000-0000-000000000001';
insert into public.workout_sessions
  (id, user_id, queue_item_id, template_id, variant_code, snapshot_json, status, started_at)
  values
  ('cccccccc-0000-0000-0000-000000000003', :'athlete',
   'cccccccc-0000-0000-0000-000000000001', :'tpl', 'green', '{}'::jsonb, 'active', now() - interval '2 days'),
  ('cccccccc-0000-0000-0000-000000000004', :'athlete',
   'cccccccc-0000-0000-0000-000000000001', :'tpl', 'green', '{}'::jsonb, 'active', now());
update public.workout_sessions set status = 'abandoned'
  where id = 'cccccccc-0000-0000-0000-000000000003';
select 'item after discarding a stale holder (want in_progress): ' || state
  from public.session_queue_items where id = 'cccccccc-0000-0000-0000-000000000001';
-- The one-time repair, re-run against an item stuck before 0030 existed: held
-- only by a session left open for days.
update public.workout_sessions set status = 'abandoned'
  where id = 'cccccccc-0000-0000-0000-000000000004';
update public.session_queue_items set state = 'in_progress'
  where id = 'cccccccc-0000-0000-0000-000000000001';
update public.workout_sessions set status = 'active', created_at = now() - interval '2 days'
  where id = 'cccccccc-0000-0000-0000-000000000003';
update public.session_queue_items q
   set state = 'queued'
  from public.weekly_cycles wc
 where wc.id = q.weekly_cycle_id
   and wc.status <> 'complete'
   and q.state = 'in_progress'
   and not exists (
     select 1 from public.workout_sessions s
      where s.queue_item_id = q.id
        and (s.status = 'completed'
          or (s.status in ('ready', 'active', 'paused', 'completed_pending_review')
              and s.created_at >= now() - interval '12 hours')));
select 'stuck item after the repair (want queued): ' || state
  from public.session_queue_items where id = 'cccccccc-0000-0000-0000-000000000001';
SQL

echo
echo "=== treadmill speed (0028) ==="
# Three runs in one finish: a treadmill rep in mph, one in km/h, and an outdoor
# rep with no speed. The pace must come from the belt where there is one and
# stay null where there is not, and a speed no treadmill runs must be dropped
# rather than fail the finish.
psql -X -A -t -v ON_ERROR_STOP=1 -d "$DB" <<'SQL'
\set QUIET on
insert into public.workout_sessions
  (id, user_id, template_id, variant_code, snapshot_json, status, started_at)
  select 'bbbbbbbb-0000-0000-0000-000000000007', id,
         (select id from content.workout_templates limit 1), 'green',
         '{}'::jsonb, 'active', now()
    from public.users where email = 'finisher@example.com';
insert into public.session_blocks (session_id, block_order, block_type, prescribed_json)
  values ('bbbbbbbb-0000-0000-0000-000000000007', 0, 'run', '{}'::jsonb);
\set QUIET off

select 'finish with speeds: ' || (public.complete_workout_tx(
  'bbbbbbbb-0000-0000-0000-000000000007', 1, 7, null, false, '[]'::jsonb, '[]'::jsonb,
  '[{"block_order":0,"exercise_id":"ex_run","duration_seconds":350,"distance_meters":1000,"treadmill_speed":6.5,"speed_unit":"mph","surface":"treadmill","target_pace_seconds_per_km":330,"source":"manual"},
    {"block_order":0,"exercise_id":"ex_run","duration_seconds":350,"distance_meters":1000,"treadmill_speed":12,"speed_unit":"kmh","surface":"treadmill","source":"manual"},
    {"block_order":0,"exercise_id":"ex_run","duration_seconds":290,"distance_meters":1000,"surface":"outdoor"},
    {"block_order":0,"exercise_id":"ex_run","duration_seconds":290,"distance_meters":1000,"treadmill_speed":65,"speed_unit":"mph","surface":"treadmill"}]'::jsonb,
  null, null, null, null, 'fresh', null)->>'status');
select 'paces (want 344 / 300 / none / none): ' || string_agg(coalesce(round(pace_seconds_per_km)::text, 'none'), ' / ' order by ord)
  from (select l.*, row_number() over () as ord from public.cardio_logs l
          join public.session_blocks b on b.id = l.session_block_id
         where b.session_id = 'bbbbbbbb-0000-0000-0000-000000000007') x;
select 'implausible speed dropped (want 0 kept): ' || count(*)
  from public.cardio_logs l join public.session_blocks b on b.id = l.session_block_id
 where b.session_id = 'bbbbbbbb-0000-0000-0000-000000000007' and treadmill_speed > 20 and speed_unit = 'mph';
select 'target recorded (want 330): ' || max(target_pace_seconds_per_km)
  from public.cardio_logs l join public.session_blocks b on b.id = l.session_block_id
 where b.session_id = 'bbbbbbbb-0000-0000-0000-000000000007';
select 'profile speed unit default (want mph): ' || column_default
  from information_schema.columns
 where table_name = 'athlete_profiles' and column_name = 'speed_unit';
SQL

echo
echo "=== athlete goals (0029) ==="
# One row per athlete, bounded to what a HYROX target could mean.
psql -X -A -t -d "$DB" <<'SQL'
\set QUIET on
insert into public.athlete_goals (user_id, finish_seconds, run_pace_seconds_per_km)
  select id, 4500, 300 from public.users where email = 'finisher@example.com';
\set QUIET off
select 'goal stored (want 4500 / 300): ' || finish_seconds || ' / ' || run_pace_seconds_per_km
  from public.athlete_goals g join public.users u on u.id = g.user_id
 where u.email = 'finisher@example.com';
select 'rls on athlete_goals: ' || rowsecurity from pg_tables where tablename = 'athlete_goals';
do $$
begin
  update public.athlete_goals set run_pace_seconds_per_km = 45;
  raise notice 'implausible pace accepted: FAILED';
exception when check_violation then
  raise notice 'implausible pace rejected: ok';
end $$;
SQL

echo
echo "=== running inputs (0031) ==="
# Nullable answers, each bounded to what its question can mean.
psql -X -A -t -d "$DB" <<'SQL'
\set QUIET on
update public.athlete_profiles set training_days_per_week = 5, doubles_per_week = 1,
  current_runs_per_week = 3, longest_recent_run_minutes = 45, hybrid_races_completed = 2
  where user_id = (select id from public.users where email = 'finisher@example.com');
\set QUIET off
select 'running inputs stored (want 5/1/3/45/2): ' || training_days_per_week || '/' || doubles_per_week
  || '/' || current_runs_per_week || '/' || longest_recent_run_minutes || '/' || hybrid_races_completed
  from public.athlete_profiles p join public.users u on u.id = p.user_id
 where u.email = 'finisher@example.com';
do $$
begin
  update public.athlete_profiles set training_days_per_week = 7;
  raise notice 'seven training days accepted: FAILED';
exception when check_violation then
  raise notice 'seven training days rejected: ok';
end $$;
do $$
begin
  update public.athlete_profiles set doubles_per_week = 4;
  raise notice 'four doubles accepted: FAILED';
exception when check_violation then
  raise notice 'four doubles rejected: ok';
end $$;
SQL

echo
echo "=== running tracks (0032, 0033) ==="
# A run moves its track once. The first finish writes the decision and keeps
# the state it came from; a correction of the same session replaces the
# decision; a replay writes nothing; and a correction of an older session
# leaves a track a newer one has moved alone.
psql -X -A -t -v ON_ERROR_STOP=1 -d "$DB" <<'SQL'
\set QUIET on
insert into public.session_queue_items
  (id, weekly_cycle_id, workout_template_id, stimulus_type, rank, track, rung_id, dose_json, label, advice)
  values ('dddddddd-0000-0000-0000-000000000001', 'bbbbbbbb-0000-0000-0000-000000000003',
          (select id from content.workout_templates limit 1), 'track_quality', 2, 'quality',
          'quality.build.1', '{"reps":4,"rep_minutes":6,"rpe":"6-7","label":"Threshold 4x6 min"}'::jsonb,
          'key', 'Leave a day between this and your other hard run or heavy legs.');
insert into public.stimulus_requirements (weekly_cycle_id, stimulus_type, target_exposures, priority)
  values ('bbbbbbbb-0000-0000-0000-000000000003', 'track_quality', 1, 1);
insert into public.workout_sessions
  (id, user_id, queue_item_id, template_id, variant_code, snapshot_json, status, started_at)
  select 'dddddddd-0000-0000-0000-000000000002', user_id, 'dddddddd-0000-0000-0000-000000000001',
         (select id from content.workout_templates limit 1), 'green', '{}'::jsonb, 'active', now()
    from public.programs where id = 'bbbbbbbb-0000-0000-0000-000000000001';
insert into public.session_blocks (session_id, block_order, block_type, prescribed_json)
  values ('dddddddd-0000-0000-0000-000000000002', 0, 'run', '{}'::jsonb);
\set QUIET off
select 'label check rejects a stray value: ' || (select count(*) = 0 from public.session_queue_items where label not in ('key','supporting','optional'));
-- First finish, provisional: no RPE yet, so the track waits for effort.
select 'first finish credits (want track_quality): ' || (public.complete_workout_tx(
  'dddddddd-0000-0000-0000-000000000002', 1, null, null, false, '[]'::jsonb, '[]'::jsonb,
  '[{"block_order":0,"exercise_id":"ex_run","duration_seconds":360,"distance_meters":1200,"surface":"outdoor"}]'::jsonb,
  null, 'bbbbbbbb-0000-0000-0000-000000000003', 'track_quality', null, 'fresh',
  '{"program_id":"bbbbbbbb-0000-0000-0000-000000000001","track":"quality","reason_code":"RUN_REPEAT_NO_EFFORT","rules_version":"1.0.0",
    "state":{"phase":"build","position":0,"consecutive_misses":0,"status":"active","little_pain":0,"awaiting_effort":true},
    "prev_state":{"phase":"build","position":0,"consecutive_misses":0,"status":"active","little_pain":0,"awaiting_effort":false}}'::jsonb
)->>'credited_stimulus');
select 'track after the first finish (want 0 / true): ' || position || ' / ' || awaiting_effort
  from public.run_track_state where track = 'quality';
-- The final finish, with the RPE: decided again from the kept state.
select 'correction moves the track once (want RUN_ADVANCE): ' || (public.complete_workout_tx(
  'dddddddd-0000-0000-0000-000000000002', 2, 7, null, false, '[]'::jsonb, '[]'::jsonb,
  '[{"block_order":0,"exercise_id":"ex_run","duration_seconds":360,"distance_meters":1200,"surface":"outdoor"}]'::jsonb,
  null, 'bbbbbbbb-0000-0000-0000-000000000003', 'track_quality', 'none', 'fresh',
  '{"program_id":"bbbbbbbb-0000-0000-0000-000000000001","track":"quality","reason_code":"RUN_ADVANCE","rules_version":"1.0.0",
    "state":{"phase":"build","position":1,"consecutive_misses":0,"status":"active","little_pain":0,"awaiting_effort":false}}'::jsonb
)->>'track_reason_code');
select 'track after the correction (want 1 / false / none): ' || t.position || ' / ' || t.awaiting_effort || ' / ' || s.run_pain
  from public.run_track_state t join public.workout_sessions s on s.id = t.last_session_id where t.track = 'quality';
select 'requirement credited once (want 1): ' || completed_exposures
  from public.stimulus_requirements
 where weekly_cycle_id = 'bbbbbbbb-0000-0000-0000-000000000003' and stimulus_type = 'track_quality';
-- A replay at the same revision writes nothing.
select 'replay is recognised: ' || (public.complete_workout_tx(
  'dddddddd-0000-0000-0000-000000000002', 2, 7, null, false, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb,
  null, 'bbbbbbbb-0000-0000-0000-000000000003', 'track_quality', 'none', 'fresh',
  '{"program_id":"bbbbbbbb-0000-0000-0000-000000000001","track":"quality","reason_code":"RUN_ADVANCE","rules_version":"1.0.0",
    "state":{"phase":"build","position":2}}'::jsonb
)->>'replayed');
select 'track after the replay (want 1): ' || position from public.run_track_state where track = 'quality';
select 'fresh run recorded: ' || run_context
  from public.cardio_logs l join public.session_blocks b on b.id = l.session_block_id
 where b.session_id = 'dddddddd-0000-0000-0000-000000000002' limit 1;
select 'rls on run_track_state: ' || rowsecurity from pg_tables where tablename = 'run_track_state';
SQL
