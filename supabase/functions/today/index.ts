/**
 * GET /v1/today — the daily decision payload (PRD §12.1).
 *
 * Runs the deterministic engine server-side and records the decision so it can
 * be reproduced later from stored inputs plus engine_version (PRD §24).
 */
import {
  recommend, recoveryFromEnergy, ENGINE_VERSION, READINESS_MODEL_VERSION,
  VARIANT_LABEL, type EngineInput,
} from '../../../packages/engine/src/index.ts';
import {
  clientFor, corsHeaders, HttpError, json, loadAthleteState, loadContent,
  localDate, requireEntitlement, requireUser,
} from '../_shared/context.ts';
import { captureFailure } from '../_shared/monitoring.ts';
import { auditInputs } from '../_shared/audit.ts';
import { loadProgressSnapshot } from '../_shared/progress.ts';
import { exerciseHistory, loadPerformanceLogs } from '../_shared/exercise-history.ts';
import { guidanceFor } from '../_shared/guidance.ts';
import { performanceTrend } from '../_shared/trends.ts';
import { daysAgo, sessionMinutes } from '../_shared/readiness-history.ts';
import {
  CLAIMABLE_STATES, dosedTemplate, ensureWeekQueue, replanWeekQueue, weekLibrary, writeWeekReplan,
  type QueueItem,
} from '../_shared/queue.ts';
import {
  eligibilityFor, loadPaceInputs, loadTrackRows, planTracksWeek, runTracksEnabled, swapTrackItemWith,
} from '../_shared/running-week.ts';
import { goalCheck, paceTargetFor } from '../_shared/running.ts';
import { pickOpportunities } from '../_shared/opportunities.ts';
import { todayCandidateTiers } from '../_shared/today-candidates.ts';
import { checkEligibility } from '../../../packages/engine/src/guardrails.ts';

Deno.serve(async (req) => {
  const origin = req.headers.get('Origin');
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders(origin) });

  try {
    const db = clientFor(req);
    const user = await requireUser(db);
    await requireEntitlement(db, user.id);
    const today = localDate(user.timezone);

    const [content, state] = await Promise.all([
      loadContent(db),
      loadAthleteState(db, user.id, today),
    ]);

    const templateIndex = new Map(content.templates.map(t => [t.id, t]));

    // Recent sessions arrive without their family/goal; fill from content so
    // the spacing and continuity rules have what they need.
    const recent_sessions = state.recent_sessions.map(s => {
      const tpl = templateIndex.get(s.template_id);
      return {
        ...s,
        workout_family: tpl?.workout_family ?? '',
        primary_goal: tpl?.primary_goal ?? '',
        impact_level: tpl?.impact_level ?? 'medium',
      };
    });

    const checkin = state.checkin;
    const input: EngineInput = {
      local_date: today,
      phase_type: state.currentPhase?.phase_type ?? 'build',
      days_to_race: state.daysToRace,
      stimulus_requirements: state.stimulus_requirements,
      recent_sessions,
      recovery_state: recoveryFromEnergy(checkin?.energy),
      energy: checkin?.energy ?? 'normal',
      sleep_hours: checkin?.sleep_hours ?? null,
      available_minutes: state.profile?.typical_session_minutes ?? 45,
      available_equipment: state.available_equipment,
      low_impact_required: state.profile?.impact_tolerance === 'low',
      // Capacity describes the athlete; a template's `load_demand` and
      // `technical_demand` describe the workout. Null on either side constrains
      // nothing (migration 0023).
      load_capacity: state.effective_load_capacity,
      technical_capacity: state.profile?.technical_capacity ?? null,
      symptom_flags: Object.keys(checkin?.symptom_json ?? {}),
      considerations: state.profile?.considerations ?? [],
      candidates: content.candidates,
      substitutions: content.substitutions,
      // Stated preference and demonstrated deficit. Both are scoring inputs and
      // neither is a filter: every hard constraint has already run by the time
      // anything here is read (rank.ts).
      preferred_families: state.preferred_families,
      avoided_families: state.avoided_families,
      capability_needs: state.capability_needs,
      perceived_weaknesses: state.perceived_weaknesses,
    };

    /**
     * The week's queue, filled on first sight.
     *
     * Programs generated before there was a planner have phases, cycles and
     * stimulus requirements but no sessions naming them — which left Plan empty
     * and every finished session crediting nothing. Filling it here covers both
     * those athletes and each new week as it becomes active, without the client
     * having to ask for it.
     */
    let queueItems = (state.currentCycle?.session_queue_items ?? []) as any[];
    const tracks = runTracksEnabled();
    if (state.currentCycle?.id && !queueItems.length) {
      const rotation = (state.programWeek ?? 1) - 1;
      const planned = await ensureWeekQueue({
        db,
        cycleId: state.currentCycle.id,
        requirements: state.stimulus_requirements,
        templates: content.templates,
        exercises: content.exercises,
        input,
        // Which week of the block, so consecutive weeks open on different
        // families of session.
        rotation,
        /**
         * With running tracks on, the week's runs are the athlete's rungs and
         * its requirements are rewritten to match (docs/running-coach.md).
         * Planned against the candidate pool, as the ordinary planner is.
         */
        planner: tracks
          ? async () => (await planTracksWeek({
              db, userId: user.id, today, state,
              templates: content.candidates, exercises: content.exercises, input, rotation,
            })).items
          : undefined,
      });
      if (planned.length) {
        // Re-read so the payload carries the rows' real ids: the client sends
        // them back to `reshape-week`, which resolves them against the table.
        const [{ data }, { data: reqs }] = await Promise.all([
          db.from('session_queue_items')
            .select('*').eq('weekly_cycle_id', state.currentCycle.id).order('rank'),
          db.from('stimulus_requirements')
            .select('stimulus_type, target_exposures, completed_exposures, priority')
            .eq('weekly_cycle_id', state.currentCycle.id),
        ]);
        queueItems = data ?? [];
        // The tracks planner rewrote what the week owes; today's decision has
        // to rank against that, not against the rows read before it ran.
        if (tracks && reqs) {
          state.stimulus_requirements = reqs as any;
          input.stimulus_requirements = reqs as any;
        }
      }
    }

    /**
     * The open week, brought in line with who the athlete is now.
     *
     * A week is planned once, against the profile saved at that moment, and
     * nothing re-checked it afterwards except an equipment or impact change.
     * Turning on Postpartum, or lowering the experience answer, left Plan
     * listing sessions the engine then refused to build: "Not available for you
     * yet" on three of a week's seven. Re-checking here repairs every week that
     * went stale, whatever changed and on whichever device, without the client
     * having to know which answers matter to eligibility.
     *
     * Only acted on when something open is actually ineligible, so an ordinary
     * open of Today writes nothing. Planned on a neutral day, as the week is:
     * a symptom reported this morning is today's decision to make, not a
     * reason to rewrite the rest of the week.
     */
    if (state.currentCycle?.id && queueItems.some(q => CLAIMABLE_STATES.includes(q.state))) {
      try {
        const repairInput = { ...input, symptom_flags: [] };
        const replan = replanWeekQueue({
          items: queueItems as QueueItem[],
          requirements: state.stimulus_requirements,
          templates: content.templates,
          exercises: content.exercises,
          input: repairInput,
          rotation: (state.programWeek ?? 1) - 1,
          // A run that can no longer be done keeps its rung and dose.
          swapTrackItem: swapTrackItemWith(
            eligibilityFor(content.candidates, content.exercises, repairInput),
            queueItems as QueueItem[]),
        });
        if (replan.expire.length) {
          await writeWeekReplan({ db, cycleId: state.currentCycle.id, replan });
          const { data } = await db.from('session_queue_items')
            .select('*').eq('weekly_cycle_id', state.currentCycle.id).order('rank');
          queueItems = data ?? queueItems;
        }
      } catch (err) {
        // Today still answers with the week as stored: the daily decision
        // already reads the current profile, so nothing unsafe is offered.
        console.error('week repair failed', (err as Error).message);
        await captureFailure(err, 500, { fn: 'today:week-repair' });
      }
    }

    /**
     * Today's session, from the week first (`today-candidates.ts`).
     *
     * Decided after the queue is filled and repaired rather than before, so it
     * chooses from the week as it now stands. The first tier that yields a
     * session wins; if none does, the last tier's answer stands, since it
     * looked at the most and its rationale says so.
     */
    /**
     * The library as this week holds it: a template a track rung queued is
     * offered at its rung's dose, so the decision, the snapshot and the player
     * all run the 58-minute Long run, not the template's own 60.
     */
    const library = weekLibrary(content.candidates, queueItems as QueueItem[]);
    const tiers = todayCandidateTiers({
      library,
      queue: queueItems as QueueItem[],
      completedTemplateIds: new Set(
        state.completed_this_week.map((s: any) => s.template_id)),
    });
    let decisionInput: EngineInput = input;
    let decision: ReturnType<typeof recommend> | null = null;
    for (const candidates of tiers) {
      decisionInput = { ...input, candidates };
      decision = recommend(decisionInput, content.exercises);
      if (decision.kind === 'session') break;
    }
    // An empty library leaves no tiers; the engine still answers, with no_session.
    if (!decision) decision = recommend(input, content.exercises);

    // Readiness and the stats behind it, computed from stored history by the
    // same helper Coach narrates from — so the sentence and the number cannot
    // drift apart (PRD §9.5).
    const { readiness, metric_detail, comparable } = await loadProgressSnapshot({
      db, userId: user.id, today, content, state,
    });

    /**
     * Last exposure and suggested load for today's movements.
     *
     * Loaded separately from the readiness history rather than sharing it: that
     * loader selects a shorter window and omits `source`, and without `source`
     * every row reads as an unverified Complete tap and is correctly excluded
     * as evidence — which would silently produce guidance for nobody.
     *
     * Skipped entirely on a no_session day. There is no session to guide, and
     * the queries are not worth making to answer that.
     */
    const [{ setLogs }, rulesRes] = await Promise.all([
      loadPerformanceLogs(db, state.sessionRows.map((s: any) => s.id)),
      db.schema('content').from('progression_rules').select('*'),
    ]);
    const strengthHistories = exerciseHistory({
      today, sessions: state.sessionRows, setLogs,
    });

    let exercise_guidance: Record<string, unknown> = {};
    if (decision.kind === 'session') {
      exercise_guidance = guidanceFor({
        today,
        template: decision.template as any,
        histories: strengthHistories,
        rules: rulesRes.data ?? [],
        exercises: new Map(content.exercises.map((e: any) => [e.id, e])),
      });
    }

    /**
     * The one trend Progress may state, chosen from whichever evidence is
     * strongest. Null when nothing qualifies, which the screen renders as
     * "not enough comparable sessions yet" rather than hiding — an athlete
     * with no history is the common case for months, and an empty card that
     * explains itself is better than a card that vanishes.
     */
    const exerciseNames = new Map(content.exercises.map((e: any) => [e.id, e.name]));
    const performance_trend = performanceTrend({
      runs: comparable,
      strength: strengthHistories,
      nameFor: (id: string) => exerciseNames.get(id) ?? id,
    });

    /**
     * The week's queue, in the order the engine holds it. Names and durations
     * come from the content index rather than the queue row, which stores only
     * the template id — one source for what a session is called.
     */
    const queueRows = (queueItems as any[])
      .slice()
      .sort((a, b) => a.rank - b.rank)
      .filter(q => q.state !== 'expired')
      .map(q => {
        const base = templateIndex.get(q.workout_template_id);
        const tpl = base && q.dose_json ? dosedTemplate(base, q) : base;
        return {
          id: q.id,
          template_id: q.workout_template_id,
          // A track rung is listed by what it is this week ("Threshold 4x6
          // min"), not by the template it runs on.
          name: q.dose_json?.label ?? tpl?.name ?? q.workout_template_id,
          stimulus_type: q.stimulus_type,
          rank: q.rank,
          state: q.state,
          estimated_minutes: tpl?.estimated_minutes ?? null,
          track: q.track ?? null,
          rung_id: q.rung_id ?? null,
          /** key, supporting or optional. An optional session is never owed. */
          label: q.label ?? null,
          /** One line of spacing advice. Never a day. */
          advice: q.advice ?? null,
          dose: q.dose_json ?? null,
        };
      });

    /**
     * What the athlete completed this week. `snapshot_json` is the prescription
     * as it stood when the session started, so the minutes and stimulus here
     * are the ones actually performed rather than today's template values.
     */
    const completedRows = state.completed_this_week.map((s: any) => {
      const snapshot = (s.snapshot_json ?? {}) as Record<string, unknown>;
      const tpl = templateIndex.get(s.template_id);
      return {
        session_id: s.id,
        /**
         * The id the device that performed this session gave it.
         *
         * Sent so a client can recognise its own finished session in the week
         * without having had to hear back from Start — which is exactly the
         * case an offline session is in, and exactly why the optimistic
         * "completed today" counter could never retire itself there.
         */
        client_session_id: s.client_session_id ?? null,
        template_id: s.template_id,
        name: (snapshot.name as string) ?? tpl?.name ?? s.template_id,
        stimulus: (snapshot.primary_stimulus as string) ?? null,
        estimated_minutes: (snapshot.estimated_minutes as number)
          ?? tpl?.estimated_minutes ?? null,
        variant: s.variant_code,
        session_rpe: s.session_rpe,
        ended_early: s.ended_early,
        completed_on: (s.ended_at ?? s.started_at ?? '').slice(0, 10),
        /** When it finished, so Today can list the day's sessions in order with their times. */
        finished_at: s.ended_at ?? null,
      };
    });

    /**
     * Bonus workouts, from the same library, chosen for what the athlete likes.
     *
     * Eligibility first and always: the per-day and per-minute limits were
     * dropped deliberately — an athlete who wants three full sessions in a day
     * may have them — but equipment they do not own, impact they cannot take
     * and technical demand above their capacity are not limits of that kind.
     * Offering past them would be the SkiErg bug with a friendlier label.
     *
     * Planned against a neutral recovery for the same reason the week is: this
     * is a standing menu for the week, not a judgement about this morning, and
     * a list that emptied itself after one bad night would read as broken.
     */
    const exerciseIndex = new Map(content.exercises.map(e =>
      [e.id, { equipment: e.equipment, impact_level: e.impact_level }]));
    const offerable = content.candidates.filter(t =>
      checkEligibility(t, { ...input, recent_sessions: [] }, exerciseIndex, 'okay').eligible);

    const opportunities = pickOpportunities({
      templates: offerable,
      queuedTemplateIds: new Set(queueItems.map((q: any) => q.workout_template_id)),
      completedTemplateIds: new Set(
        state.completed_this_week.map((sess: any) => sess.template_id)),
      preferred: state.preferred_families,
      avoided: state.avoided_families,
    });

    /**
     * The last seven days of training, as volume rather than as a load score.
     *
     * Deliberately not an intensity-weighted figure: the app has no defended
     * load model, and a number an athlete would train against has to mean
     * something. Sessions and minutes are both measured, so both are honest.
     *
     * Minutes come from `sessionMinutes`, the same helper readiness uses — one
     * definition of how long a session took, including its guard against a
     * timer left running overnight.
     */
    const sevenDay = (state.sessionRows as any[])
      .filter(s => daysAgo(today, s.started_at) < 7);
    const training_7d = {
      sessions: sevenDay.length,
      minutes: Math.round(sevenDay.reduce((total, s) => {
        const snapshot = (s.snapshot_json ?? {}) as Record<string, unknown>;
        return total + sessionMinutes(s, {
          primary_goal: '',
          requires_running: false,
          estimated_minutes: (snapshot.estimated_minutes as number)
            ?? templateIndex.get(s.template_id)?.estimated_minutes ?? 0,
        });
      }, 0)),
    };

    /**
     * Where the running tracks stand, for the one thing Today has to ask about
     * them: whether running is paused for pain, and so whether to offer "I'm
     * pain-free". Null with the tracks off, or before the program has any.
     */
    const trackRows = tracks && state.programId ? await loadTrackRows(db, state.programId) : {};
    const run_tracks = Object.keys(trackRows).length
      ? {
          paused: Object.values(trackRows).some(r => r?.status === 'paused'),
          tracks: Object.values(trackRows).map(r => ({
            track: r.track, status: r.status, last_reason_code: r.last_reason_code ?? null,
          })),
        }
      : null;

    /**
     * Today's run target, when today's session is a running rung: effort, a
     * pace range once results support one, or a recent pace for an easy run
     * (docs/running-coach.md, "Pace targets"). And the goal beside current
     * fitness, which never moves a target.
     */
    let run_target = null;
    let run_goal_check = null;
    const todayItem = decision.kind === 'session'
      ? (queueItems as QueueItem[])
        .filter(q => q.workout_template_id === decision.template.id && q.track && q.dose_json
          && CLAIMABLE_STATES.concat('in_progress').includes(q.state))
        .sort((a, b) => a.rank - b.rank)[0]
      : undefined;
    if (tracks && todayItem?.dose_json) {
      const pace = await loadPaceInputs(db, user.id, today);
      run_target = paceTargetFor(
        { kind: todayItem.dose_json.rung?.kind, dose: todayItem.dose_json },
        pace.sessions, pace.benchmark,
        { today, surface: state.profile?.run_surface ?? null, speedUnit: state.profile?.speed_unit ?? 'mph' });
      run_goal_check = goalCheck(pace.goalPace, pace.sessions, today);
    }

    // Audit row. Written on every decision, not only on adaptations.
    await db.from('adaptation_events').insert({
      user_id: user.id,
      selected_template_id: decision.kind === 'session' ? decision.template.id : null,
      selected_variant: decision.kind === 'session' ? decision.variant.variant_code : null,
      inputs_json: auditInputs(decisionInput),
      reason_codes: decision.reason_codes,
      rationale: decision.rationale,
      engine_version: ENGINE_VERSION,
    });

    return json({
      date_local: today,
      active_race: state.race && {
        id: state.race.id,
        name: state.race.event_name,
        // Date and division travel with the race. Today prints all three, and
        // was reading the last two from a fixture.
        event_date: state.race.event_date,
        division: state.race.division ?? null,
        goal_type: state.race.goal_type ?? null,
        days_remaining: state.daysToRace,
      },
      phase: state.currentPhase && {
        type: state.currentPhase.phase_type,
        order: state.currentPhase.phase_order,
        /** Week within this phase. */
        week: state.weekInPhase,
        weeks: state.phaseSequence
          .find(p => p.order === state.currentPhase.phase_order)?.weeks ?? 0,
        /** Week within the whole program — the "7 of 16" the roadmap draws. */
        program_week: state.programWeek,
        program_total_weeks: state.programTotalWeeks,
        /** Every phase in order, so the ribbon is the athlete's own plan. */
        sequence: state.phaseSequence,
        start_date: state.currentPhase.start_date,
        end_date: state.currentPhase.end_date,
      },
      /**
       * The current week as the Plan tab renders it: what is queued, and what
       * has already been done. Both were authored arrays in the client.
       */
      week: {
        start_date: state.weekStart,
        end_date: state.weekEnd,
        queue: queueRows,
        completed: completedRows,
        /** Bonus sessions on offer. Opportunities, never obligations. */
        opportunities,
      },
      /** Seven-day volume. See the note where it is computed. */
      training_7d,
      run_tracks,
      run_target,
      run_goal_check,
      /**
       * The comparable running sessions behind a pace claim, or null when the
       * window holds nothing that qualifies. Coach says so rather than
       * comparing sessions that were not alike.
       */
      comparable_runs: comparable,
      /**
       * Last exposure and the suggested load, per movement in today's session.
       *
       * Sent with the recommendation because the player cannot compute it: the
       * input is the athlete's whole logged history. Empty when today is a
       * no_session, or when nothing prescribes working sets — a distance carry
       * has no load to progress, and an empty entry would invite the screen to
       * render a blank where a number should be.
       */
      exercise_guidance,
      performance_trend,
      /**
       * What performance has demonstrated, as PIVOT determined it — direction,
       * confidence and the sample behind each. Bands, never numbers: the
       * schema stores them that way so nobody renders "82% confident", and the
       * screen has to honour that or the safeguard was pointless.
       */
      capability_state: state.capability_state,
      /** What the athlete says needs work. A different claim, kept separate. */
      perceived_weaknesses: state.perceived_weaknesses,
      // Self-reported recovery, carried with its source and the day it was
      // logged (PRD §11.1 — health-derived values never arrive anonymous).
      // `source` is always self_reported until HealthKit ingestion lands.
      recovery: checkin ? {
        sleep_hours: checkin.sleep_hours ?? null,
        energy: checkin.energy ?? null,
        source: 'self_reported' as const,
        observed_on: checkin.local_date,
      } : null,
      readiness: {
        overall: readiness.overall,
        confidence: readiness.confidence,
        components: readiness.components,
        observed: readiness.observed,
        model_version: READINESS_MODEL_VERSION,
        metric_detail,
      },
      // The decision is returned as the engine produced it rather than
      // flattened for the wire. The client renders `Recommendation` already, so
      // reshaping here would force it to rebuild what it was just sent — and
      // `template` carries fields (intensity_target) the steps list needs.
      recommendation: decision.kind === 'session' ? {
        ...decision,
        variant_label: VARIANT_LABEL[decision.variant.variant_code],
      } : null,
      no_session: decision.kind === 'no_session' ? {
        reason_codes: decision.reason_codes,
        rationale: decision.rationale,
        guidance: decision.guidance,
      } : null,
      // Engine inputs the client also renders (Plan's weekly stimuli, Progress's
      // history). Sent alongside the decision so one round trip fills Today,
      // Plan and Progress rather than three.
      stimulus_requirements: state.stimulus_requirements,
      recent_sessions,
      engine_version: ENGINE_VERSION,
    }, 200, origin);
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    await captureFailure(err, status, { fn: 'today' });
    return json({ error: (err as Error).message }, status, origin);
  }
});
