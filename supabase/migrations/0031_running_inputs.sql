-- Running coach inputs: the five answers the weekly run count and the starting
-- rungs are sized from (docs/running-coach.md).
--
-- All nullable. Null is "not answered", which is every athlete who onboarded
-- before this migration; the planner reads null as the conservative default
-- (5 training days, 0 doubles, 2 current runs) and the app asks them once to
-- confirm. Nothing here is back-filled, because a back-filled answer is one the
-- athlete never gave and the confirm prompt could no longer tell the two apart.

alter table public.athlete_profiles
  add column if not exists training_days_per_week integer
    check (training_days_per_week between 3 and 6),
  add column if not exists doubles_per_week integer
    check (doubles_per_week between 0 and 3),
  add column if not exists current_runs_per_week integer
    check (current_runs_per_week between 0 and 7),
  add column if not exists longest_recent_run_minutes integer
    check (longest_recent_run_minutes between 0 and 180),
  add column if not exists hybrid_races_completed integer
    check (hybrid_races_completed between 0 and 2),
  add column if not exists running_inputs_confirmed_at timestamptz;

comment on column public.athlete_profiles.training_days_per_week is
  '3-6. "How many days a week can you train?" Training days plus doubles, capped at 7, is the week''s session budget.';
comment on column public.athlete_profiles.doubles_per_week is
  '0-3. "2 a day": days the athlete can train twice. An allowance the planner may use, never a quota. Stored as 0, and not asked, when load_capacity is 1.';
comment on column public.athlete_profiles.current_runs_per_week is
  '0-7. Runs a week right now. Sets where the run count ramp starts, and with hybrid_races_completed whether the athlete counts as an experienced racer.';
comment on column public.athlete_profiles.longest_recent_run_minutes is
  '0-180. Longest run in the last 30 days, in minutes. The Long track''s first rung, until completed runs replace it.';
comment on column public.athlete_profiles.hybrid_races_completed is
  '0, 1 or 2, where 2 means two or more. Hybrid races finished.';
comment on column public.athlete_profiles.running_inputs_confirmed_at is
  'When the athlete last answered or confirmed the running inputs. Null shows the one-time confirm prompt to athletes who onboarded before 0031.';
