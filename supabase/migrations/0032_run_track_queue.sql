-- Running tracks on the week's queue (docs/running-coach.md).
--
-- A run the running coach queues is the athlete's rung on a track, not a pick
-- from a pool, so the row has to say which rung and how much of the template:
-- two rungs can share a template (a 49-minute and a 63-minute Long run are one
-- session at two doses), which is also why a Start claims by item id.
--
-- All nullable: every other session, and every week planned before the tracks,
-- has none of these.

alter table public.session_queue_items
  add column if not exists track text
    check (track in ('long', 'quality', 'compromised', 'easy')),
  add column if not exists rung_id text,
  add column if not exists dose_json jsonb,
  add column if not exists label text
    check (label in ('key', 'supporting', 'optional')),
  add column if not exists advice text;

comment on column public.session_queue_items.track is
  'The running track this session is a rung of. Null for every other session.';
comment on column public.session_queue_items.rung_id is
  'The ladder rung, e.g. quality.build.2 (data/running-ladders.json) or long.58 for a Long run in minutes.';
comment on column public.session_queue_items.dose_json is
  'The dose override the template is run at (packages/engine/src/dose.ts): minutes, reps, rep length, rest, target RPE, station, and the label the week lists it under.';
comment on column public.session_queue_items.label is
  'key, supporting or optional. A compressed week drops supporting first; an optional session is never owed and is left out of the week''s planned total.';
comment on column public.session_queue_items.advice is
  'One line of spacing advice. Never a day: the week is a list the athlete schedules.';
