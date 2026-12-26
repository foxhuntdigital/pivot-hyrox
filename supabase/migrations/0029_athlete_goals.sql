-- What the athlete is aiming for, as numbers.
--
-- `races.goal_type` says what kind of outcome an athlete wants (finish healthy,
-- performance, something else) and `races.goal_value` was meant to say what
-- it is in words, but nothing ever wrote it. There was nowhere to say
-- "under 1:15, every run leg under 5:00", which is the goal the training should
-- move towards.
--
-- ── Why its own table, not columns on `races` ────────────────────────────
--
-- A race row does not survive the plan changes an athlete actually makes.
-- Switching to "No race yet" archives it, and entering a race again inserts a
-- fresh one. A run-pace goal is one an athlete keeps through all of that, and a
-- training block with no race has no race row to hold it at all. So the goal
-- hangs off the athlete, one row each, and `race_id` records which race it was
-- last set for.
--
-- ── What is stored ──────────────────────────────────────────────────────
--
--   finish_seconds        whole-race target. Only meaningful with a race.
--   run_pace_seconds_per_km   the pace every 1 km run leg should be under.
--   roxzone_seconds       optional override for transition time. Null means
--                         the app's estimate (8% of the finish time).
--
-- Station time is never stored. It is what is left once the runs and the
-- Roxzone are taken out of the finish time, so storing it as well would let
-- the three disagree with the total.
--
-- The checks bound each value to what a HYROX athlete could mean, so a typo
-- (7:50 typed as 750 minutes) is rejected here rather than charted later.

create table if not exists public.athlete_goals (
  user_id                  uuid primary key references public.users(id) on delete cascade,
  race_id                  uuid references public.races(id) on delete set null,
  finish_seconds           integer
    check (finish_seconds between 2400 and 14400),            -- 40:00 to 4:00:00
  run_pace_seconds_per_km  integer
    check (run_pace_seconds_per_km between 150 and 600),      -- 2:30 to 10:00 /km
  roxzone_seconds          integer
    check (roxzone_seconds between 60 and 1800),              -- 1:00 to 30:00
  updated_at               timestamptz not null default now()
);

comment on table public.athlete_goals is
  'The athlete''s numeric targets: whole-race finish time, run-leg pace, and an optional Roxzone override. One row per athlete; survives plan rebuilds.';

alter table public.athlete_goals enable row level security;
drop policy if exists athlete_goals_owner on public.athlete_goals;
create policy athlete_goals_owner on public.athlete_goals for all to authenticated
  using (user_id = public.current_app_user_id())
  with check (user_id = public.current_app_user_id());

grant select, insert, update, delete on public.athlete_goals to authenticated;
grant all on public.athlete_goals to service_role;
