-- Give a week's session back when the workout started against it is abandoned.
--
-- `start-workout` marks the queue item it claims `in_progress`, and only
-- `complete_workout_tx` (0022) ever moved it on, to `completed`. Discarding a
-- session marks the session `abandoned` and left the item where it was. And
-- `in_progress` is not a state a Start may claim, so the next Start of that
-- same workout claimed nothing: the athlete performed the planned session, it
-- was filed as off-plan, the week's counter did not move, and the item stayed
-- `in_progress` for the rest of the week, listed as still to do.
--
-- A trigger rather than a second write in each place a session is abandoned:
-- the app writes `abandoned` straight through PostgREST, and the next place to
-- abandon a session should not have to remember this.
--
-- The item goes back only when nothing else holds it: a later session can have
-- reclaimed it (`start-workout` reclaims an item whose session was left open
-- past the resume window), and abandoning the stale one must not take it away
-- from the one being performed.

create or replace function public.release_abandoned_queue_item()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  update public.session_queue_items q
     set state = 'queued'
   where q.id = new.queue_item_id
     and q.state = 'in_progress'
     and not exists (
       select 1 from public.workout_sessions s
        where s.queue_item_id = q.id
          and s.id <> new.id
          and s.status in ('ready', 'active', 'paused', 'completed_pending_review', 'completed'));
  return new;
end;
$$;

drop trigger if exists release_abandoned_queue_item on public.workout_sessions;
create trigger release_abandoned_queue_item
  after update of status on public.workout_sessions
  for each row
  when (new.status = 'abandoned' and old.status is distinct from 'abandoned'
        and new.queue_item_id is not null)
  execute function public.release_abandoned_queue_item();

comment on function public.release_abandoned_queue_item() is
  'Returns an in_progress queue item to queued when the session holding it is abandoned (0028).';

-- The items already stuck. `in_progress` with nothing performing it: every
-- session that claimed it was abandoned, or was left open past the 12-hour
-- resume window (`RESUMABLE_HOURS` in start-workout), or there is no session
-- at all. Only open weeks are touched; a finished week's leftovers are history.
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
