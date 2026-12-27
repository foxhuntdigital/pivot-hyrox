/**
 * POST /v1/workout-sessions/{id}/complete — finalise a session and reconcile
 * the plan (PRD §6.2 step 7).
 *
 * Idempotent by construction: completion carries a client-generated event id
 * and a monotonic revision, so a replayed offline event updates the same row
 * rather than double-counting a stimulus (PRD §15.1).
 *
 * The writes themselves are one transaction (`complete_workout_tx`, migration
 * 0022), and the replay and revision guards live inside it behind a row lock.
 * Everything that follows from a session being finished — its logs, its splits,
 * the week's credit — commits with the status change or not at all, so there is
 * no state in which the session reads as completed and the week disagrees.
 */
import { ENGINE_VERSION, matchesStimulus } from '../../../packages/engine/src/index.ts';
import { isRunningStimulus, OPTIONAL_STIMULUS } from '../_shared/running.ts';
import { trackMoveForFinish } from '../_shared/running-week.ts';
import {
  exerciseHistory, loadPerformanceLogs, reducedByVariant,
} from '../_shared/exercise-history.ts';
import { cardioReadings, evidenceFromSession } from '../_shared/evidence.ts';
import {
  clientFor, corsHeaders, HttpError, json, loadAthleteState, loadContent, localDate,
  requireEntitlement, requireUser,
} from '../_shared/context.ts';
import { captureFailure, captureProblem } from '../_shared/monitoring.ts';

interface CompleteBody {
  session_id: string;
  client_event_id: string;
  revision: number;
  session_rpe?: number;
  notes?: string;
  ended_early?: boolean;
  /**
   * The finish screen's answer after a run: "Any pain during or after this
   * run?" Moves the running track (docs/running-coach.md, "Pain and
   * substitutions"). Health data: stored on the session, never sent on.
   */
  run_pain?: 'none' | 'little' | 'yes' | null;
  /** Per-block actuals captured during execution. */
  blocks?: { block_order: number; actual_json: unknown; completed_at?: string; skipped?: boolean }[];
  /**
   * What was performed, per set and per cardio effort. Written against the
   * session's own block rows, which `start-workout` created.
   *
   * These are replaced rather than appended: a finish states the whole session,
   * so a corrected or re-sent one must not double-count. `client_event_id` is
   * assigned here rather than by the client — the tables require a uuid, and
   * replacement is what makes the write idempotent, not the id.
   */
  set_logs?: {
    block_order: number; exercise_id: string; set_index: number;
    prescribed_reps?: number | null; actual_reps?: number | null;
    prescribed_load?: number | null; actual_load?: number | null;
    load_unit?: string | null; rpe?: number | null;
    /** The range and ceiling this set was performed against (migration 0012). */
    prescribed_reps_min?: number | null; prescribed_reps_max?: number | null;
    prescribed_rpe?: number | null; notes?: string | null;
    /**
     * 'manual' where the athlete typed something, 'asserted' where the row
     * exists only because they tapped Complete. Only the first is evidence: an
     * asserted row restates the prescription and cannot show a miss, so
     * trending it would read the library back as achievement. Absent means
     * asserted, matching the column default.
     */
    source?: 'asserted' | 'manual' | 'carried' | 'timer' | null;
  }[];
  cardio_logs?: {
    block_order: number; exercise_id: string;
    duration_seconds?: number | null; distance_meters?: number | null;
    avg_hr?: number | null; calories?: number | null; rpe?: number | null;
    /**
     * 'timer' where the player measured it, 'manual' where the athlete
     * corrected or entered it. Defaults to 'timer' because a distance step is
     * timed whether or not anyone typed anything — the opposite of a set,
     * which knows nothing unless asked.
     */
    source?: 'timer' | 'manual' | 'integration' | null;
    /**
     * The belt speed for a treadmill run, in `speed_unit` (migration 0028).
     * The transaction derives `pace_seconds_per_km` from it, and drops a speed
     * no treadmill runs rather than failing the finish over one typo.
     */
    treadmill_speed?: number | null;
    speed_unit?: 'mph' | 'kmh' | null;
    surface?: 'treadmill' | 'outdoor' | null;
    /** The pace the app suggested for this run, as shown at the time. */
    target_pace_seconds_per_km?: number | null;
  }[];
  /**
   * The laps the player's clock recorded, in order — one per completed step,
   * rest included. Keyed by `split_index` rather than by block, because a split
   * is a position in the session rather than a position in the prescription.
   *
   * Replaced on every finish for the same reason the logs are: a finish states
   * the whole session, and a re-sent one must not leave the previous ordering
   * interleaved with the new.
   */
  splits?: {
    index: number; block_order: number; round: number;
    exercise_id?: string | null; label: string; prescribed?: string | null;
    kind?: string | null; seconds: number; cumulative_seconds: number;
    rest?: boolean;
  }[];
}

Deno.serve(async (req) => {
  const origin = req.headers.get('Origin');
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders(origin) });

  try {
    const db = clientFor(req);
    const user = await requireUser(db);
    await requireEntitlement(db, user.id);
    const today = localDate(user.timezone);
    const body = await req.json() as CompleteBody;

    if (!body.session_id || !body.client_event_id) {
      throw new HttpError(400, 'session_id and client_event_id are required');
    }

    const { data: session, error } = await db
      .from('workout_sessions')
      .select('*')
      .eq('id', body.session_id)
      .single();
    if (error || !session) throw new HttpError(404, 'Session not found');

    /**
     * Which week this session credits, resolved before the transaction opens.
     *
     * A read, and it does not need to be inside the transaction to be correct:
     * the worst a concurrent change could do is credit the week the athlete was
     * in a moment ago, which is the same answer the old code gave. Keeping it
     * here keeps the periodisation rules in one language rather than half of
     * them in plpgsql.
     *
     * The queue item is preferred — it names the exact requirement the session
     * was queued against. Without one, the athlete's current cycle is resolved
     * the same way `today` resolves it, so the counter this credits is the
     * counter they saw. Crediting used to *require* the queue item, which made
     * the week's counter a measure of queue adherence rather than of training
     * done: a session started off plan completed and credited nothing, and the
     * athlete read "0 / 7 stimuli" after finishing a workout.
     */
    const snapshot = session.snapshot_json as { primary_stimulus?: string } | null;

    /**
     * A supplemental credits nothing, however well it matches.
     *
     * It carries a stimulus like any session, and the fallback below matches a
     * session's own stimulus against the week when there is no queue item to
     * name a requirement — which a supplemental never has. Without this it would
     * land squarely in that branch and count the optional extra as the week's
     * work, which inverts what a supplemental is.
     */
    const isSupplemental = (session.workout_role ?? 'primary') === 'supplemental';
    let stimulus = isSupplemental ? null : (snapshot?.primary_stimulus ?? null);

    let cycleId: string | null = null;
    let queued: {
      weekly_cycle_id: string; stimulus_type: string; track: string | null;
      label: string | null; dose_json: any;
    } | null = null;
    if (stimulus) {
      if (session.queue_item_id) {
        const { data: queueItem } = await db
          .from('session_queue_items')
          .select('weekly_cycle_id, stimulus_type, track, label, dose_json')
          .eq('id', session.queue_item_id)
          .maybeSingle();
        queued = queueItem ?? null;
        cycleId = queueItem?.weekly_cycle_id ?? null;
      }
      /**
       * A running coach week credits the requirement the item was queued for:
       * the template's own goal (`aerobic_durability` for a Long run) is not a
       * stimulus such a week asks for. An Optional session credits nothing —
       * it was never owed, so skipping it leaves the week complete and doing
       * it does not stand in for anything else.
       */
      if (queued && (queued.track || isRunningStimulus(queued.stimulus_type))) {
        stimulus = queued.label === 'optional' || queued.stimulus_type === OPTIONAL_STIMULUS
          ? null : queued.stimulus_type;
      }
      if (!cycleId && stimulus) {
        const state = await loadAthleteState(db, user.id, today);
        cycleId = state.currentCycle?.id ?? null;
        /**
         * Off plan, in a week the running coach planned: the template's goal
         * names no requirement, so credit the first open one the session
         * actually serves (a run for a run slot, easy erg work for an erg one).
         */
        const reqs = (state.currentCycle?.stimulus_requirements ?? []) as any[];
        if (stimulus && !reqs.some(r => r.stimulus_type === stimulus)
            && reqs.some(r => isRunningStimulus(r.stimulus_type))) {
          const content = await loadContent(db);
          const tpl = content.templates.find(t => t.id === session.template_id);
          const open = reqs
            .filter(r => r.completed_exposures < r.target_exposures)
            .sort((a, b) => a.priority - b.priority);
          stimulus = (tpl && open.find(r => matchesStimulus(tpl, r.stimulus_type))?.stimulus_type) ?? stimulus;
        }
      }
    }

    /**
     * Everything that follows from the session being finished, committed
     * together or not at all (migration 0022).
     *
     * This used to be six sequential writes. The session was marked `completed`
     * first and the week credited last, so anything that threw between them
     * returned 500 with the session already finished — and the retry then hit
     * the replay guard, reported success, and credited nothing. The athlete had
     * trained, the app agreed, and the week's counter disagreed permanently.
     */
    /**
     * The running track this session moves, decided here with the pure rules
     * and written by the transaction below with everything else, so the track
     * moves once for a session that finished and never for one that did not.
     */
    const runMinutes = (body.cardio_logs ?? [])
      .filter(c => c.exercise_id === 'ex_run')
      .reduce((n, c) => n + (c.duration_seconds ?? 0) / 60, 0);
    const pain = body.run_pain && ['none', 'little', 'yes'].includes(body.run_pain) ? body.run_pain : null;
    const trackMove = queued
      ? await trackMoveForFinish({
          db, userId: user.id, today, sessionId: body.session_id, item: queued,
          variant: session.variant_code, endedEarly: body.ended_early ?? false,
          repsMissed: (body.blocks ?? []).some(b => {
            const a = (b.actual_json ?? {}) as { steps_completed?: number; steps_prescribed?: number };
            return a.steps_prescribed != null && (a.steps_completed ?? 0) < a.steps_prescribed;
          }),
          sessionRpe: body.session_rpe ?? null, pain, runMinutes,
        })
      : null;

    const { data: result, error: txError } = await db.rpc('complete_workout_tx', {
      p_session_id: body.session_id,
      p_revision: body.revision,
      p_session_rpe: body.session_rpe ?? null,
      p_notes: body.notes ?? null,
      p_ended_early: body.ended_early ?? false,
      p_blocks: body.blocks ?? [],
      p_set_logs: body.set_logs ?? [],
      p_cardio_logs: body.cardio_logs ?? [],
      p_splits: body.splits ?? null,
      p_cycle_id: cycleId,
      p_stimulus: stimulus,
      p_run_pain: pain,
      // Fresh and compromised running never share a pace comparison set.
      p_run_context: runMinutes > 0 ? (queued?.track === 'compromised' ? 'compromised' : 'fresh') : null,
      p_track: trackMove,
    });

    if (txError) {
      // The two the function raises deliberately, mapped back to the answers
      // the client already knows how to read.
      if (txError.message?.includes('stale_revision')) {
        throw new HttpError(409, 'Stale revision');
      }
      if (txError.message?.includes('session_not_found')) {
        throw new HttpError(404, 'Session not found');
      }
      throw new HttpError(500, txError.message);
    }

    const outcome = result as {
      session_id: string; status: string;
      credited_stimulus: string | null; replayed: boolean;
    };

    if (outcome.replayed) {
      return json({
        session_id: outcome.session_id,
        status: outcome.status,
        replayed: true,
      }, 200, origin);
    }

    /**
     * Derived after the fact, and deliberately outside the transaction.
     *
     * Capability evidence is computed from the logs once they have landed, by
     * rules that live in TypeScript, and it is rebuilt from scratch on every
     * finish — so a failure here is a gap the next session repairs rather than a
     * lost record. It must never be able to fail a request that has already
     * completed the session and credited the week.
     */
    await writeCapabilityEvidence(db, user.id, body.session_id, today);

    return json({
      session_id: outcome.session_id,
      status: 'completed',
      local_date: today,
      credited_stimulus: outcome.credited_stimulus,
      engine_version: ENGINE_VERSION,
    }, 200, origin);
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    await captureFailure(err, status, { fn: 'complete-workout' });
    return json({ error: (err as Error).message }, status, origin);
  }
});


/**
 * What this session showed about the athlete's capabilities.
 *
 * Runs after the logs are written, because it reads them back: the evidence is
 * derived from what landed, not from what the client claimed, so a set that was
 * rejected on the way in cannot become a capability reading on the way out.
 *
 * Deleted before inserting, for the same reason the logs are. A finish is a
 * statement about the whole session, and a corrected finish that left the first
 * reading in place would let one session write evidence twice — which is
 * exactly the arithmetic `capabilityState` counts.
 *
 * Failures are logged and swallowed. An athlete who has finished their session
 * has finished it; a capability row that could not be derived is a gap in an
 * append-only log that the next session repairs, and is not a reason to fail
 * the request that credits their week.
 */
async function writeCapabilityEvidence(
  db: any, userId: string, sessionId: string, today: string,
): Promise<void> {
  try {
    const { data: sessions } = await db
      .from('workout_sessions')
      .select('id, template_id, variant_code, started_at, ended_at, session_rpe')
      .eq('user_id', userId).eq('status', 'completed')
      .order('started_at', { ascending: false }).limit(40);
    if (!sessions?.length) return;

    // Sets and cardio both, because a run-only session has no sets and is
    // still the evidence Running speed and Aerobic endurance are read from.
    const { setLogs, cardioLogs } = await loadPerformanceLogs(db, sessions.map((s: any) => s.id));
    if (!setLogs.length && !cardioLogs.length) return;

    const histories = exerciseHistory({ today, sessions, setLogs });
    const exposures = [...histories.values()].flatMap(history =>
      history.exposures.map(exposure => ({ exposure, history })));

    const { data: exercises } = await db.schema('content')
      .from('exercises').select('id, movement_families, modality');
    const ontology = new Map<string, { movement_families?: string[] | null }>(
      (exercises ?? []).map((e: any) => [e.id, { movement_families: e.movement_families }]));

    const cardio = cardioReadings({
      sessionId,
      sessions: sessions.map((s: any) => ({
        id: s.id, started_at: s.started_at, session_rpe: s.session_rpe,
        context: reducedByVariant(s),
      })),
      cardioLogs,
      modality: new Map((exercises ?? []).map((e: any) => [e.id, e.modality ?? null])),
    });

    const rows = evidenceFromSession({ sessionId, exposures, ontology, cardio });

    await db.from('athlete_capability_evidence').delete().eq('source_session_id', sessionId);
    if (!rows.length) return;

    const { error } = await db.from('athlete_capability_evidence').insert(
      rows.map(r => ({
        user_id: userId,
        capability_key: r.capability_key,
        direction: r.direction,
        magnitude_band: r.magnitude_band,
        confidence_band: r.confidence_band,
        source_session_id: r.source_session_id,
        rules_version: r.rules_version,
      })));
    if (error) {
      console.error('capability evidence insert failed', error.message);
      await captureProblem('capability evidence insert failed', error);
    }
  } catch (err) {
    console.error('capability evidence failed', (err as Error).message);
    await captureProblem('capability evidence failed', err);
  }
}
