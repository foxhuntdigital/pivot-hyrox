-- Treadmill speed, logged per run.
--
-- A 1 km repeat on a treadmill used to reach the record as the prescribed
-- distance and the phone's timer, which includes stepping on, stepping off and
-- the belt spinning up. The athlete knows the number that actually describes
-- the effort, the speed the belt was set to, and there was nowhere to put it.
--
-- Each running step can now carry an optional belt speed in the unit the
-- athlete reads off their machine, and whether the run was on a treadmill or
-- outdoors. Outdoor runs, and treadmill runs logged without a speed, are
-- recorded exactly as before.
--
-- ── Pace comes from the speed when there is one ──────────────────────────
--
-- `pace_seconds_per_km` has existed since 0002 and every reader prefers it to
-- distance over time (`_shared/comparable.ts`), but nothing ever wrote it. It is
-- now written from the belt speed inside the transaction, so a 6.5 mph rep
-- trends as 5:44 /km whatever the timer said.
--
-- ── The target is recorded with the rep ──────────────────────────────────
--
-- `target_pace_seconds_per_km` is the pace the app suggested for that rep. It is
-- null until pace targets ship. Keeping it on the row is what lets Progress say
-- "hit 4 of 6" later without recomputing what the target was on a past day.
--
-- ── Preferences ─────────────────────────────────────────────────────────
--
-- `athlete_profiles.speed_unit` is the unit the speed field asks in, mph by
-- default. `run_surface` is the last surface the athlete chose, so the next
-- session opens on it. It is null until they have chosen one.

alter table public.athlete_profiles
  add column if not exists speed_unit text not null default 'mph'
    check (speed_unit in ('mph','kmh')),
  add column if not exists run_surface text
    check (run_surface in ('treadmill','outdoor'));

alter table public.cardio_logs
  add column if not exists treadmill_speed real
    check (treadmill_speed > 0 and treadmill_speed <= 32),
  add column if not exists speed_unit text
    check (speed_unit in ('mph','kmh')),
  add column if not exists surface text
    check (surface in ('treadmill','outdoor')),
  add column if not exists target_pace_seconds_per_km integer
    check (target_pace_seconds_per_km > 0),
  add constraint cardio_logs_speed_has_unit
    check ((treadmill_speed is null) = (speed_unit is null));

comment on column public.cardio_logs.treadmill_speed is
  'Belt speed the athlete entered, in speed_unit. Null for outdoor runs and for runs logged without one.';
comment on column public.cardio_logs.target_pace_seconds_per_km is
  'The pace the app suggested for this rep, as shown at the time. Null when none was shown.';

-- Same signature as 0022, so the grants and comment carry over. Only the cardio
-- insert changed.
create or replace function public.complete_workout_tx(
  p_session_id  uuid,
  p_revision    integer,
  p_session_rpe integer,
  p_notes       text,
  p_ended_early boolean,
  p_blocks      jsonb,
  p_set_logs    jsonb,
  p_cardio_logs jsonb,
  p_splits      jsonb,
  -- Resolved by the caller before the transaction opens. Which week a session
  -- belongs to is a read, and a read does not need to be inside this to be
  -- correct; passing it keeps the periodisation rules in one language.
  p_cycle_id    uuid,
  p_stimulus    text
)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_session        public.workout_sessions%rowtype;
  v_already        boolean;
  v_credited       text := null;
  v_has_blocks     boolean;
begin
  -- Held for the rest of the transaction. Everything below reasons about this
  -- row's status and revision, and neither may move underneath it.
  select * into v_session
  from public.workout_sessions
  where id = p_session_id
  for update;

  if not found then
    raise exception 'session_not_found' using errcode = 'P0002';
  end if;

  -- Already applied at this revision or beyond. Answering with the stored state
  -- is what makes a retrying outbox safe.
  if v_session.status = 'completed' and v_session.revision >= p_revision then
    return jsonb_build_object(
      'session_id', v_session.id,
      'status', v_session.status,
      'credited_stimulus', null,
      'replayed', true);
  end if;

  -- Another device already advanced this session past the revision being sent.
  if p_revision < v_session.revision then
    raise exception 'stale_revision' using errcode = '40001';
  end if;

  /*
   * Whether this session had already been counted.
   *
   * A *later* finish for a completed session is a correction — a corrected RPE,
   * a re-sent set of logs — and it must rewrite the record without incrementing
   * the week a second time. Crediting by stimulus has no marker of its own to
   * prevent that, so the guard has to be explicit.
   */
  v_already := v_session.status = 'completed';

  update public.workout_sessions
     set status       = 'completed',
         ended_at     = now(),
         session_rpe  = p_session_rpe,
         notes        = p_notes,
         ended_early  = coalesce(p_ended_early, false),
         revision     = p_revision
   where id = p_session_id;

  -- ── Per-block actuals ────────────────────────────────────────────────────
  if p_blocks is not null and jsonb_array_length(p_blocks) > 0 then
    update public.session_blocks sb
       set actual_json  = j.actual_json,
           completed_at = j.completed_at,
           skipped      = coalesce(j.skipped, false)
      from jsonb_to_recordset(p_blocks)
        as j(block_order integer, actual_json jsonb,
             completed_at timestamptz, skipped boolean)
     where sb.session_id = p_session_id
       and sb.block_order = j.block_order;
  end if;

  select exists(select 1 from public.session_blocks where session_id = p_session_id)
    into v_has_blocks;

  /*
   * Logs are replaced, never appended.
   *
   * A finish is a statement about the whole session, so a corrected or re-sent
   * one has to overwrite what it said before. Appending would double every set
   * the athlete performed, and an upsert would leave the tail of a session that
   * ended early still claiming steps it never reached.
   *
   * They are keyed by `block_order` on the wire because that is what the client
   * knows — the prescription's shape, not the row ids the server minted — and
   * resolved to `session_blocks.id` by the join here. With no block rows there
   * is nothing to attach them to; that is a session whose blocks failed to
   * write, and its logs are dropped rather than orphaned.
   */
  if v_has_blocks then
    delete from public.set_logs
     where session_block_id in (
       select id from public.session_blocks where session_id = p_session_id);

    delete from public.cardio_logs
     where session_block_id in (
       select id from public.session_blocks where session_id = p_session_id);

    if p_set_logs is not null and jsonb_array_length(p_set_logs) > 0 then
      insert into public.set_logs (
        session_block_id, exercise_id, set_index,
        prescribed_reps, actual_reps, prescribed_load, actual_load,
        load_unit, rpe, prescribed_reps_min, prescribed_reps_max,
        prescribed_rpe, notes, source, client_event_id)
      select sb.id, j.exercise_id, j.set_index,
             j.prescribed_reps, j.actual_reps, j.prescribed_load, j.actual_load,
             j.load_unit, j.rpe, j.prescribed_reps_min, j.prescribed_reps_max,
             j.prescribed_rpe, j.notes,
             -- A client that does not send it is an older build, whose rows are
             -- asserted by construction.
             coalesce(j.source, 'asserted'),
             gen_random_uuid()
        from jsonb_to_recordset(p_set_logs)
          as j(block_order integer, exercise_id text, set_index integer,
               prescribed_reps integer, actual_reps integer,
               prescribed_load real, actual_load real,
               load_unit text, rpe integer,
               prescribed_reps_min integer, prescribed_reps_max integer,
               prescribed_rpe real, notes text, source text)
        join public.session_blocks sb
          on sb.session_id = p_session_id and sb.block_order = j.block_order;
    end if;

    if p_cardio_logs is not null and jsonb_array_length(p_cardio_logs) > 0 then
      insert into public.cardio_logs (
        session_block_id, exercise_id, duration_seconds, distance_meters,
        avg_hr, calories, rpe, source,
        treadmill_speed, speed_unit, surface, target_pace_seconds_per_km,
        pace_seconds_per_km, client_event_id)
      select sb.id, j.exercise_id, j.duration_seconds, j.distance_meters,
             j.avg_hr, j.calories, j.rpe,
             -- The default flips here: a distance step is timed whether or not
             -- anyone typed anything, so an existing row is a real measurement.
             coalesce(j.source, 'timer'),
             s.speed, s.unit, j.surface, j.target_pace_seconds_per_km,
             -- Pace is derived here from the belt speed, so there is one
             -- formula and the client cannot disagree with it. Without a speed
             -- it stays null, and readers derive it from distance over time as
             -- they always have.
             case when s.speed is not null
                  then 3600.0 / (s.speed * case s.unit when 'mph' then 1.609344 else 1 end)
             end,
             gen_random_uuid()
        from jsonb_to_recordset(p_cardio_logs)
          as j(block_order integer, exercise_id text,
               duration_seconds integer, distance_meters real,
               avg_hr integer, calories integer, rpe integer, source text,
               treadmill_speed real, speed_unit text, surface text,
               target_pace_seconds_per_km integer)
        -- A speed is kept only with a unit it can be read in, and only inside
        -- the range a treadmill belt actually runs. Anything else is dropped
        -- rather than failing the whole finish over one mistyped field.
        cross join lateral (
          select case when j.speed_unit in ('mph','kmh')
                       and j.treadmill_speed > 0
                       and j.treadmill_speed <= case j.speed_unit when 'mph' then 20 else 32 end
                      then j.treadmill_speed end as speed,
                 case when j.speed_unit in ('mph','kmh')
                       and j.treadmill_speed > 0
                       and j.treadmill_speed <= case j.speed_unit when 'mph' then 20 else 32 end
                      then j.speed_unit end as unit
        ) s
        join public.session_blocks sb
          on sb.session_id = p_session_id and sb.block_order = j.block_order;
    end if;
  end if;

  /*
   * Splits hang off the session rather than off its blocks, so unlike the logs
   * they can be written even when the block rows are missing. Deleted before
   * inserting for the same reason: a session re-sent after ending early is
   * shorter than the one before it, and an upsert would leave the earlier laps
   * past its end in place.
   */
  if p_splits is not null then
    delete from public.session_splits where session_id = p_session_id;

    if jsonb_array_length(p_splits) > 0 then
      insert into public.session_splits (
        session_id, split_index, block_order, round, exercise_id,
        label, prescribed, kind, seconds, cumulative_seconds, rest)
      select p_session_id, j.index, j.block_order, coalesce(j.round, 1),
             nullif(j.exercise_id, ''), j.label, j.prescribed, j.kind,
             greatest(0, round(j.seconds)::integer),
             greatest(0, round(j.cumulative_seconds)::integer),
             coalesce(j.rest, false)
        from jsonb_to_recordset(p_splits)
          as j(index integer, block_order integer, round integer,
               exercise_id text, label text, prescribed text, kind text,
               seconds real, cumulative_seconds real, rest boolean);
    end if;
  end if;

  /*
   * Reconcile the week. A completed session credits its stimulus once, whatever
   * day it landed on.
   *
   * The caller decides whether there is anything to credit — a supplemental
   * passes a null stimulus, because the week asked for a primary session and
   * already got one.
   */
  if p_stimulus is not null and p_cycle_id is not null and not v_already then
    update public.stimulus_requirements
       set completed_exposures = least(target_exposures, completed_exposures + 1)
     where weekly_cycle_id = p_cycle_id
       and stimulus_type = p_stimulus
    returning stimulus_type into v_credited;
  end if;

  if v_session.queue_item_id is not null and not v_already then
    update public.session_queue_items
       set state = 'completed'
     where id = v_session.queue_item_id;
  end if;

  return jsonb_build_object(
    'session_id', v_session.id,
    'status', 'completed',
    'credited_stimulus', v_credited,
    'replayed', false);
end;
$$;
