/**
 * POST /v1/run-tracks/resume — the athlete confirms they are pain-free.
 *
 * Pain pauses all hard running (docs/running-coach.md, "Pain and
 * substitutions"): each paused track's runs become easy low-impact work until
 * this is called. Resuming puts each paused track one rung lower and marks it
 * `resuming`, so its next session is an easy run; the rest of this week's
 * pain substitutes are replaced with the runs the athlete is now back on.
 *
 * Pivot does not diagnose. The app asks, the athlete answers, and the
 * severe-symptom stop in the engine still runs before any of this.
 */
import { recoveryFromEnergy, type EngineInput } from '../../../packages/engine/src/index.ts';
import {
  clientFor, corsHeaders, HttpError, json, loadAthleteState, loadContent,
  localDate, requireEntitlement, requireUser,
} from '../_shared/context.ts';
import { captureFailure } from '../_shared/monitoring.ts';
import { queueRow, type QueueItem } from '../_shared/queue.ts';
import { RUNNING_RULES_VERSION, resumeTrack } from '../_shared/running.ts';
import { loadTrackRows, planTracksWeek, trackStateOf } from '../_shared/running-week.ts';

Deno.serve(async (req) => {
  const origin = req.headers.get('Origin');
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders(origin) });

  try {
    if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed');
    const db = clientFor(req);
    const user = await requireUser(db);
    await requireEntitlement(db, user.id);
    const today = localDate(user.timezone);

    const [content, state] = await Promise.all([
      loadContent(db),
      loadAthleteState(db, user.id, today),
    ]);
    if (!state.programId) return json({ resumed: 0, replaced: 0 }, 200, origin);

    const rows = await loadTrackRows(db, state.programId);
    const paused = Object.values(rows).filter(r => r?.status === 'paused');
    for (const row of paused) {
      const next = resumeTrack(trackStateOf(row));
      const { error } = await db.from('run_track_state').update({
        status: next.status, position: next.position, long_minutes: next.long_minutes,
        little_pain: 0, consecutive_misses: 0,
        // Not a session's decision: nothing may correct it.
        prev_state: null, last_session_id: null,
        last_reason_code: 'RUN_RESUMED', rules_version: RUNNING_RULES_VERSION,
        updated_at: new Date().toISOString(),
      }).eq('id', row.id);
      if (error) throw new HttpError(500, `Could not resume the track: ${error.message}`);
    }

    // This week's pain substitutes still to do, replaced with the resumed runs.
    let replaced = 0;
    const items = (state.currentCycle?.session_queue_items ?? []) as QueueItem[];
    const open = items.filter(q => ['queued', 'recommended'].includes(q.state)
      && q.dose_json?.substitute === 'pain');
    if (paused.length && open.length && state.currentCycle?.id) {
      const input: EngineInput = {
        local_date: today,
        phase_type: state.currentPhase?.phase_type ?? 'build',
        days_to_race: state.daysToRace,
        stimulus_requirements: state.stimulus_requirements,
        recent_sessions: [],
        recovery_state: recoveryFromEnergy(undefined),
        energy: 'normal',
        sleep_hours: null,
        available_minutes: state.profile?.typical_session_minutes ?? 45,
        available_equipment: state.available_equipment,
        low_impact_required: state.profile?.impact_tolerance === 'low',
        load_capacity: state.effective_load_capacity,
        technical_capacity: state.profile?.technical_capacity ?? null,
        symptom_flags: [],
        considerations: state.profile?.considerations ?? [],
        candidates: content.candidates,
        substitutions: content.substitutions,
      };
      const { items: planned } = await planTracksWeek({
        db, userId: user.id, today, state,
        templates: content.candidates, exercises: content.exercises, input,
        rotation: (state.programWeek ?? 1) - 1,
      });
      const add = open.map(q => {
        const p = planned.find(i => i.track === q.track && i.label === q.label && !i.dose_json?.substitute);
        return p ? { ...p, rank: q.rank } : null;
      }).filter((p): p is NonNullable<typeof p> => !!p);
      if (add.length) {
        const { error } = await db.from('session_queue_items')
          .insert(add.map(p => queueRow(state.currentCycle.id, p)));
        if (error) throw new HttpError(500, `Could not add the resumed runs: ${error.message}`);
        await db.from('session_queue_items').update({ state: 'expired' })
          .in('id', open.filter(q => add.some(a => a.track === q.track)).map(q => q.id))
          .in('state', ['queued', 'recommended']);
        replaced = add.length;
      }
    }

    return json({ resumed: paused.length, replaced, local_date: today }, 200, origin);
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    await captureFailure(err, status, { fn: 'run-tracks' });
    return json({ error: (err as Error).message }, status, origin);
  }
});
