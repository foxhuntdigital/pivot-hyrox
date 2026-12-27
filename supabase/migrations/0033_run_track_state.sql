-- Running track progression (docs/running-coach.md, "Progression rules").
--
-- One row per program and track: where the athlete stands on it between
-- sessions. Written only by `complete_workout_tx`, inside the transaction that
-- completes the session, so a track never moves for a session that did not
-- finish and never moves twice for one that did.

create table if not exists public.run_track_state (
  id                 uuid primary key default gen_random_uuid(),
  user_id            uuid not null references public.users(id) on delete cascade,
  program_id         uuid not null references public.programs(id) on delete cascade,
  track              text not null check (track in ('long', 'quality', 'compromised', 'easy')),
  -- The phase `position` is a position in; null before the first session.
  phase              text check (phase in ('foundation','build','specific','peak','taper','race')),
  -- Index into that phase's ladder (-1: the reduced entry rung). Unused by Long.
  position           integer not null default 0,
  -- Long only: the next Long run, in minutes, before the phase caps it.
  long_minutes       integer check (long_minutes between 1 and 240),
  consecutive_misses integer not null default 0 check (consecutive_misses >= 0),
  status             text not null default 'active' check (status in ('active', 'paused', 'resuming')),
  little_pain        integer not null default 0 check (little_pain >= 0),
  awaiting_effort    boolean not null default false,
  -- The state before the last session moved the track, so a corrected finish
  -- of that session is decided again from it rather than on top of itself.
  prev_state         jsonb,
  last_session_id    uuid references public.workout_sessions(id) on delete set null,
  last_reason_code   text,
  rules_version      text,
  updated_at         timestamptz not null default now(),
  unique (program_id, track)
);

comment on table public.run_track_state is
  'Where an athlete stands on each running track of a program (Long, Quality, Compromised, Easy). Moved once per completed session by complete_workout_tx, using the pure advanceTrack rules; rules_version records which rules made each move.';

alter table public.run_track_state enable row level security;
drop policy if exists run_track_state_owner on public.run_track_state;
create policy run_track_state_owner on public.run_track_state for all to authenticated
  using (user_id = public.current_app_user_id())
  with check (user_id = public.current_app_user_id());

grant select, insert, update, delete on public.run_track_state to authenticated;
grant all on public.run_track_state to service_role;

alter table public.workout_sessions
  add column if not exists run_pain text check (run_pain in ('none', 'little', 'yes'));
comment on column public.workout_sessions.run_pain is
  'The finish screen''s answer after a run: "Any pain during or after this run?" Null when not asked or not answered. Health data: never sent to analytics.';

alter table public.cardio_logs
  add column if not exists run_context text check (run_context in ('fresh', 'compromised'));
comment on column public.cardio_logs.run_context is
  'For running: fresh, or compromised (run straight out of station work). Fresh and compromised runs never share a pace comparison set.';

-- A new signature: three parameters join the end. The old one is dropped
-- rather than left as an overload, so there is exactly one way to finish a
-- session.
drop function if exists public.complete_workout_tx(uuid, integer, integer, text, boolean, jsonb, jsonb, jsonb, jsonb, uuid, text);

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
  p_stimulus    text,
  -- The finish screen's pain answer after a run: none, little or yes.
  p_run_pain    text,
  -- Whether this session's running was fresh or compromised (cardio_logs).
  p_run_context text,
  /*
   * The running track this session moves, decided by the caller with the
   * pure `advanceTrack`: { program_id, track, state, prev_state, reason_code,
   * rules_version }. Written here so the track and the session it came from
   * are committed together or not at all.
   */
  p_track       jsonb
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
  v_track_state    jsonb := p_track -> 'state';
  v_track_written  boolean := false;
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
         run_pain     = case when p_run_pain in ('none', 'little', 'yes') then p_run_pain end,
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
        pace_seconds_per_km, run_context, client_event_id)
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
             -- Fresh and compromised running never share a comparison set.
             case when j.exercise_id = 'ex_run' and p_run_context in ('fresh', 'compromised')
                  then p_run_context end,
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

  /*
   * The running track, moved once per session.
   *
   * A first finish writes the caller's decision and keeps the state it was
   * made from. A later finish of the same session (a correction: the RPE
   * arriving after a provisional finish, a pain answer) was decided by the
   * caller from that kept state, so it replaces the first decision instead of
   * stacking on it — and only while this session is still the one that last
   * moved the track. A replay at the same revision returned above and writes
   * nothing.
   */
  if p_track is not null and v_track_state is not null then
    if not v_already then
      insert into public.run_track_state as t (
        user_id, program_id, track, phase, position, long_minutes,
        consecutive_misses, status, little_pain, awaiting_effort,
        prev_state, last_session_id, last_reason_code, rules_version, updated_at)
      values (
        v_session.user_id, (p_track ->> 'program_id')::uuid, p_track ->> 'track',
        v_track_state ->> 'phase', (v_track_state ->> 'position')::integer,
        (v_track_state ->> 'long_minutes')::integer,
        coalesce((v_track_state ->> 'consecutive_misses')::integer, 0),
        coalesce(v_track_state ->> 'status', 'active'),
        coalesce((v_track_state ->> 'little_pain')::integer, 0),
        coalesce((v_track_state ->> 'awaiting_effort')::boolean, false),
        p_track -> 'prev_state', p_session_id, p_track ->> 'reason_code',
        p_track ->> 'rules_version', now())
      on conflict (program_id, track) do update set
        phase = excluded.phase, position = excluded.position,
        long_minutes = excluded.long_minutes,
        consecutive_misses = excluded.consecutive_misses, status = excluded.status,
        little_pain = excluded.little_pain, awaiting_effort = excluded.awaiting_effort,
        prev_state = excluded.prev_state, last_session_id = excluded.last_session_id,
        last_reason_code = excluded.last_reason_code, rules_version = excluded.rules_version,
        updated_at = now();
      v_track_written := true;
    else
      update public.run_track_state set
        phase = v_track_state ->> 'phase',
        position = (v_track_state ->> 'position')::integer,
        long_minutes = (v_track_state ->> 'long_minutes')::integer,
        consecutive_misses = coalesce((v_track_state ->> 'consecutive_misses')::integer, 0),
        status = coalesce(v_track_state ->> 'status', 'active'),
        little_pain = coalesce((v_track_state ->> 'little_pain')::integer, 0),
        awaiting_effort = coalesce((v_track_state ->> 'awaiting_effort')::boolean, false),
        last_reason_code = p_track ->> 'reason_code',
        rules_version = p_track ->> 'rules_version',
        updated_at = now()
       where program_id = (p_track ->> 'program_id')::uuid
         and track = p_track ->> 'track'
         and last_session_id = p_session_id;
      v_track_written := found;
    end if;
  end if;

  return jsonb_build_object(
    'session_id', v_session.id,
    'status', 'completed',
    'credited_stimulus', v_credited,
    'track_reason_code', case when v_track_written then p_track ->> 'reason_code' end,
    'replayed', false);
end;
$$;

revoke all on function public.complete_workout_tx(uuid, integer, integer, text, boolean, jsonb, jsonb, jsonb, jsonb, uuid, text, text, text, jsonb) from public;
revoke all on function public.complete_workout_tx(uuid, integer, integer, text, boolean, jsonb, jsonb, jsonb, jsonb, uuid, text, text, text, jsonb) from anon;
grant execute on function public.complete_workout_tx(uuid, integer, integer, text, boolean, jsonb, jsonb, jsonb, jsonb, uuid, text, text, text, jsonb) to authenticated;

comment on function public.complete_workout_tx(uuid, integer, integer, text, boolean, jsonb, jsonb, jsonb, jsonb, uuid, text, text, text, jsonb) is
  'Finalises a workout session and reconciles the week in one transaction: logs, splits, the week''s stimulus credit, the queue item, the pain answer, and the running track the session moves. Runs as the caller, so RLS scopes every write. Locks the session row, so the replay and stale-revision guards hold against concurrent finishes.';
