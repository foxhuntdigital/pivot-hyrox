/**
 * POST /v1/onboarding/plan — create the athlete baseline and initial program
 * (PRD §12, §6.1 steps 3-9).
 *
 * This is the only writer of `races`, `programs`, `program_phases`,
 * `weekly_cycles` and `stimulus_requirements`. Onboarding calls it once; a
 * later change to race date or division calls it again, and the existing
 * program is superseded rather than mutated — `programs.version` exists for
 * exactly that (PRD §20). Completed sessions keep pointing at the version they
 * were performed under, so history survives a replan.
 *
 * Session queue items are deliberately not written here: the engine chooses
 * what to do each day from the stimulus requirements, and a pre-baked queue
 * would be stale by the second day.
 */
import { recoveryFromEnergy, type EngineInput } from '../../../packages/engine/src/index.ts';
import {
  clientFor, corsHeaders, HttpError, json, loadAthleteState, loadContent, requireUser, localDate,
} from '../_shared/context.ts';
import { planTracksWeek, runTracksEnabled } from '../_shared/running-week.ts';
import { captureFailure, captureProblem } from '../_shared/monitoring.ts';
import { ensureWeekQueue } from '../_shared/queue.ts';
import {
  blockEndDate, clampBlockWeeks, MAX_BLOCK_WEEKS, MIN_BLOCK_WEEKS, planBlockPhases,
  planPhases, stimuliFor, weeksUntil, type PhaseType,
} from '../_shared/periodization.ts';
import { effectiveLoadCapacity, startingCeiling } from '../_shared/rebuilding.ts';

interface PlanRequest {
  /** A plan counted back from an event. Mutually exclusive with `block`. */
  race?: {
    event_name: string;
    event_date: string;
    division?: string | null;
    goal_type?: 'finish_healthy' | 'performance' | 'custom';
    goal_value?: string | null;
  } | null;
  /**
   * A plan for an athlete with nothing entered: a fixed number of weeks instead
   * of a date to count back from. Deliberately not open-ended — every phase
   * length in this program is a proportion of the runway, so a plan with no end
   * has no phases to speak of.
   */
  block?: { weeks: number } | null;
  equipment?: string[];
  profile?: {
    typical_session_minutes?: number;
    schedule_predictability?: number;
    /**
     * The athlete's own estimate of what they can absorb and how technical a
     * session they can perform well, 1-4 each (migration 0023).
     *
     * Replaces `experience_level` and `training_age_years` as the programming
     * signal. Those measured race history, which is a poor proxy for either —
     * eight years under a barbell and no race entries is high load capacity and
     * low race skill, and one "beginner" label cannot say that.
     */
    load_capacity?: number;
    technical_capacity?: number;
    /**
     * The athlete reports the return from injury currently requires reduced
     * training. Distinct from the `considerations` entry: reporting the history
     * imposes nothing, and only this creates a rebuilding ceiling.
     */
    rebuilding?: boolean;
    impact_tolerance?: 'low' | 'normal' | 'high';
    considerations?: string[];
    /**
     * The running coach inputs (migration 0031): what the week's run count and
     * the first rungs are sized from. Each is optional; one left out stays
     * unanswered and the planner reads its conservative default.
     */
    training_days_per_week?: number;
    doubles_per_week?: number;
    current_runs_per_week?: number;
    longest_recent_run_minutes?: number;
    hybrid_races_completed?: number;
  };
}

/** The running inputs and the whole-number range each one accepts. */
const RUNNING_INPUT_RANGES = {
  training_days_per_week: [3, 6],
  doubles_per_week: [0, 3],
  current_runs_per_week: [0, 7],
  longest_recent_run_minutes: [0, 180],
  hybrid_races_completed: [0, 2],
} as const;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The capacity the first plan is sized by.
 *
 * The stated capacity, capped by a rebuilding ceiling when the athlete has said
 * the return currently requires reduced training. Never the raw answer: an
 * athlete rebuilding at onboarding should get the reduced week from their very
 * first plan rather than from whenever they next touch their profile.
 */
function sizingCapacity(body: PlanRequest | null): number | null {
  const stated = body?.profile?.load_capacity ?? null;
  if (stated == null) return null;
  return body?.profile?.rebuilding
    ? effectiveLoadCapacity(stated, startingCeiling(stated))
    : stated;
}

Deno.serve(async (req) => {
  const origin = req.headers.get('Origin');
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders(origin) });

  try {
    if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed');

    const db = clientFor(req);
    const user = await requireUser(db);
    // No entitlement check here, on purpose. The paywall comes after the plan
    // is built and shown ("Your plan is ready" → trial), so building it must
    // be open to an athlete who has not subscribed yet. Using the plan is
    // still paid: today, start-workout, complete-workout, coach and the rest
    // all call requireEntitlement.

    const today = localDate(user.timezone);

    const body = await req.json().catch(() => null) as PlanRequest | null;

    /**
     * What the athlete says they can absorb, sizing the very first week.
     *
     * This is the one lever that does not wait on the content library. Choosing
     * *which* template fills an exposure needs `load_demand` on the templates
     * and grading is still under way — but how many exposures a week is due
     * does not, so a rebuilding athlete gets a shorter week from their first
     * plan rather than from whenever grading finishes.
     *
     * Null for a client that does not send it, and null is the base week, which
     * is exactly what every athlete gets today.
     */
    const loadCapacity = sizingCapacity(body);
    const race = body?.race ?? null;
    const block = body?.block ?? null;

    // Exactly one. Both would leave the program's end date ambiguous, and the
    // caller has certainly not decided which it meant.
    if (!race && !block) throw new HttpError(400, 'Either race or block is required');
    if (race && block) throw new HttpError(400, 'Send race or block, not both');

    if (race) {
      if (!race.event_name?.trim()) throw new HttpError(400, 'race.event_name is required');
      if (!race.event_date || !ISO_DATE.test(race.event_date)) {
        throw new HttpError(400, 'race.event_date must be an ISO date (YYYY-MM-DD)');
      }
      if (race.event_date < today) {
        throw new HttpError(400, 'race.event_date is in the past');
      }
    }

    // Rejected rather than clamped: the client offers a fixed set of lengths,
    // so a value outside the range is a bug worth surfacing, not a preference
    // worth quietly rewriting.
    if (block) {
      if (typeof block.weeks !== 'number' || !Number.isFinite(block.weeks)) {
        throw new HttpError(400, 'block.weeks must be a number');
      }
      if (block.weeks < MIN_BLOCK_WEEKS || block.weeks > MAX_BLOCK_WEEKS) {
        throw new HttpError(400,
          `block.weeks must be between ${MIN_BLOCK_WEEKS} and ${MAX_BLOCK_WEEKS}`);
      }
    }

    // Profile fields that shape the plan are saved before generating from them,
    // so a retry after a failure generates from the same inputs.
    if (body?.profile) {
      const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
      if (body.profile.typical_session_minutes != null) {
        patch.typical_session_minutes = body.profile.typical_session_minutes;
      }
      if (body.profile.schedule_predictability != null) {
        const p = body.profile.schedule_predictability;
        // The column has a 0–1 check constraint; rejecting here names the field
        // instead of surfacing a constraint violation as "could not save".
        if (typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 1) {
          throw new HttpError(400, 'profile.schedule_predictability must be between 0 and 1');
        }
        patch.schedule_predictability = p;
      }
      if (body.profile.impact_tolerance) patch.impact_tolerance = body.profile.impact_tolerance;
      for (const key of ['load_capacity', 'technical_capacity'] as const) {
        const v = body.profile[key];
        if (v == null) continue;
        if (!Number.isInteger(v) || v < 1 || v > 4) {
          throw new HttpError(400, `profile.${key} must be an integer 1-4`);
        }
        patch[key] = v;
      }
      // Written from a questionnaire, so it is a stated value until something
      // observes otherwise.
      if (body.profile.load_capacity != null || body.profile.technical_capacity != null) {
        patch.capacity_source = 'stated';
      }

      /**
       * A rebuild opens only when the athlete says the return currently
       * requires reduced training.
       *
       * Reporting the injury alone imposes nothing: someone who has fully
       * rebuilt and is simply describing their history should not be handed a
       * smaller week for it (product signoff, 28 Sep 2026).
       */
      if (body.profile.rebuilding && body.profile.load_capacity != null) {
        patch.rebuilding_load_ceiling = startingCeiling(body.profile.load_capacity);
        patch.rebuilding_ceiling_set_at = new Date().toISOString();
      }
      if (body.profile.considerations) patch.considerations = body.profile.considerations;

      let answeredRunning = false;
      for (const [key, [min, max]] of Object.entries(RUNNING_INPUT_RANGES)) {
        const v = (body.profile as Record<string, unknown>)[key];
        if (v == null) continue;
        if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
          throw new HttpError(400, `profile.${key} must be an integer ${min}-${max}`);
        }
        patch[key] = v;
        answeredRunning = true;
      }
      // Doubles are not asked of an athlete rebuilding capacity, and an answer
      // sent anyway is not one the plan may use.
      if (body.profile.load_capacity === 1) patch.doubles_per_week = 0;
      if (answeredRunning) patch.running_inputs_confirmed_at = new Date().toISOString();

      const { error } = await db.from('athlete_profiles')
        .update(patch).eq('user_id', user.id);
      if (error) throw new HttpError(500, `Could not save profile: ${error.message}`);
    }

    // One active race at a time. An earlier one is archived rather than deleted
    // so its completed sessions keep a race to belong to.
    const { data: existingRace } = await db.from('races')
      .select('id').eq('user_id', user.id).eq('status', 'active').maybeSingle();

    let raceId: string | null = null;
    if (!race) {
      // Switching to a block retires the race rather than leaving it active.
      // Today reads the active race for its countdown independently of the
      // program, so a race left behind here would head a plan that was not
      // built for it — a date counting down to nothing.
      if (existingRace) {
        const { error } = await db.from('races')
          .update({ status: 'archived' }).eq('id', existingRace.id);
        if (error) throw new HttpError(500, `Could not archive race: ${error.message}`);
      }
    } else if (existingRace) {
      const { error } = await db.from('races').update({
        event_name: race.event_name.trim(),
        event_date: race.event_date,
        division: race.division ?? null,
        goal_type: race.goal_type ?? 'performance',
        goal_value: race.goal_value ?? null,
      }).eq('id', existingRace.id);
      if (error) throw new HttpError(500, `Could not update race: ${error.message}`);
      raceId = existingRace.id;
    } else if (race) {
      const { data, error } = await db.from('races').insert({
        user_id: user.id,
        event_name: race.event_name.trim(),
        event_date: race.event_date,
        division: race.division ?? null,
        goal_type: race.goal_type ?? 'performance',
        goal_value: race.goal_value ?? null,
        status: 'active',
      }).select('id').single();
      if (error || !data) throw new HttpError(500, `Could not create race: ${error?.message}`);
      raceId = data.id;
    }

    if (body?.equipment) await saveEquipment(db, user.id, body.equipment);

    // Supersede whatever the athlete was on and take the next version, so the
    // new plan is additive and the old one stays readable.
    //
    // Both the version sequence and the supersede are scoped to the athlete
    // rather than to the race. Scoped to the race, a block (race_id null) would
    // start its own sequence at version 1 and leave the race program active
    // beside it — two active plans, and no rule for which one Today follows.
    const { data: priorPrograms } = await db.from('programs')
      .select('id, version').eq('user_id', user.id)
      .order('version', { ascending: false });

    const nextVersion = (priorPrograms?.[0]?.version ?? 0) + 1;
    if (priorPrograms?.length) {
      const { error } = await db.from('programs')
        .update({ status: 'superseded' })
        .eq('user_id', user.id).eq('status', 'active');
      if (error) throw new HttpError(500, `Could not supersede program: ${error.message}`);
    }

    const totalWeeks = race
      ? weeksUntil(today, race.event_date)
      : clampBlockWeeks(block!.weeks);
    const endDate = race ? race.event_date : blockEndDate(today, block!.weeks);
    const phases = race
      ? planPhases(today, race.event_date)
      : planBlockPhases(today, block!.weeks);

    const { data: program, error: programError } = await db.from('programs').insert({
      user_id: user.id,
      race_id: raceId,
      version: nextVersion,
      start_date: today,
      end_date: endDate,
      status: 'active',
    }).select('id').single();
    if (programError || !program) {
      throw new HttpError(500, `Could not create program: ${programError?.message}`);
    }

    // Phases, then their weeks, then each week's stimulus targets. Written in
    // that order because each level references the one above it.
    const { data: phaseRows, error: phaseError } = await db.from('program_phases').insert(
      phases.map(p => ({
        program_id: program.id,
        phase_type: p.phase_type,
        phase_order: p.phase_order,
        start_date: p.start_date,
        end_date: p.end_date,
      })),
    ).select('id, phase_type, phase_order');
    if (phaseError || !phaseRows) {
      throw new HttpError(500, `Could not create phases: ${phaseError?.message}`);
    }

    // `week_index` is the week's position **within its phase**, restarting at 1
    // for each one. That is what `_shared/context.ts` reads it as — it offsets
    // the phase's own start date by it to find the current week's window — and
    // a program-wide counter here put that window weeks into the future and
    // double-counted the program week on top of it.
    const byOrder = new Map(phaseRows.map(r => [r.phase_order, r]));
    const cycleRows: { phase_id: string; week_index: number; status: string }[] = [];
    let programWeek = 1;
    for (const phase of phases) {
      const row = byOrder.get(phase.phase_order)!;
      for (let w = 0; w < phase.weeks; w++) {
        cycleRows.push({
          phase_id: row.id,
          week_index: w + 1,
          // The first week of the program is live immediately; the rest wait
          // their turn. Nothing advances this later — the current week is
          // derived from the calendar — so it is a starting state, not a
          // cursor.
          status: programWeek === 1 ? 'active' : 'pending',
        });
        programWeek++;
      }
    }

    const { data: cycles, error: cycleError } = await db.from('weekly_cycles')
      .insert(cycleRows).select('id, phase_id, week_index');
    if (cycleError || !cycles) {
      throw new HttpError(500, `Could not create weekly cycles: ${cycleError?.message}`);
    }

    const phaseTypeById = new Map(phaseRows.map(r => [r.id, r.phase_type]));
    const requirements = cycles.flatMap(cycle =>
      stimuliFor(phaseTypeById.get(cycle.phase_id) as PhaseType, loadCapacity).map(s => ({
        weekly_cycle_id: cycle.id,
        stimulus_type: s.stimulus_type,
        target_exposures: s.target_exposures,
        priority: s.priority,
      })),
    );

    const { error: reqError } = await db.from('stimulus_requirements').insert(requirements);
    if (reqError) {
      throw new HttpError(500, `Could not create stimulus requirements: ${reqError.message}`);
    }

    // Week 1 of the *first phase*. Now that week_index restarts per phase, a
    // bare `week_index === 1` matches once per phase, and which of those a
    // `.find` returns is an accident of insertion order.
    const firstPhase = phases[0];
    const firstPhaseId = byOrder.get(firstPhase.phase_order)?.id;
    const firstWeek = cycles.find(c => c.phase_id === firstPhaseId && c.week_index === 1);

    // The first week gets its sessions now, so the summary the athlete sees and
    // the Plan tab they open next both have a week in them rather than a set of
    // targets with nothing against them.
    await planFirstWeek(db, user.id, firstWeek, firstPhase, body, today);
    // The running coach rewrites the first week's requirements as it plans it.
    const firstWeekStimuli = firstWeek && runTracksEnabled()
      ? ((await db.from('stimulus_requirements')
        .select('stimulus_type, target_exposures, priority')
        .eq('weekly_cycle_id', firstWeek.id)).data ?? null)
      : null;
    return json({
      program_id: program.id,
      version: nextVersion,
      race: race && raceId
        ? { id: raceId, event_name: race.event_name.trim(), event_date: race.event_date }
        : null,
      // Present for both kinds of plan, so a caller that only wants to say how
      // long the program is does not have to know which kind it got.
      block: race ? null : { weeks: totalWeeks, end_date: endDate },
      total_weeks: totalWeeks,
      phases: phases.map(p => ({
        phase_type: p.phase_type,
        phase_order: p.phase_order,
        start_date: p.start_date,
        end_date: p.end_date,
        weeks: p.weeks,
      })),
      current_phase: firstPhase && {
        phase_type: firstPhase.phase_type,
        week: 1,
        total_weeks: firstPhase.weeks,
      },
      first_week_stimuli: firstWeekStimuli ?? (firstWeek
        ? requirements
            .filter(r => r.weekly_cycle_id === firstWeek.id)
            .map(({ stimulus_type, target_exposures, priority }) =>
              ({ stimulus_type, target_exposures, priority }))
        : []),
    }, 200, origin);
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    await captureFailure(err, status, { fn: 'onboarding-plan' });
    return json({ error: (err as Error).message }, status, origin);
  }
});

/**
 * Replaces the default equipment profile's items. Equipment changes what the
 * engine may select, so it is stored as a profile rather than free text.
 */
async function saveEquipment(
  db: ReturnType<typeof clientFor>, userId: string, equipment: string[],
) {
  const { data: existing } = await db.from('equipment_profiles')
    .select('id').eq('user_id', userId).eq('is_default', true).maybeSingle();

  let profileId = existing?.id;
  if (!profileId) {
    const { data, error } = await db.from('equipment_profiles')
      .insert({ user_id: userId, name: 'Default', is_default: true })
      .select('id').single();
    if (error || !data) throw new HttpError(500, `Could not create equipment profile: ${error?.message}`);
    profileId = data.id;
  } else {
    // Checked, because a failed clear followed by the insert below would leave
    // the old selection mixed into the new one.
    const { error } = await db.from('equipment_profile_items').delete().eq('profile_id', profileId);
    if (error) throw new HttpError(500, `Could not clear equipment: ${error.message}`);
  }

  if (equipment.length === 0) return;
  const { error } = await db.from('equipment_profile_items').insert(
    equipment.map(equipment_id => ({ profile_id: profileId, equipment_id })),
  );
  if (error) throw new HttpError(500, `Could not save equipment: ${error.message}`);
}


/**
 * Fills the first week's queue.
 *
 * Best-effort by design: a program with a plan but no queue is usable — the
 * engine still picks a session each day — and failing plan creation over the
 * list would cost the athlete their whole onboarding.
 */
async function planFirstWeek(
  db: ReturnType<typeof clientFor>,
  userId: string,
  first: { id: string } | undefined,
  firstPhase: { phase_type: PhaseType },
  body: PlanRequest | null,
  today: string,
) {
  if (!first) return;

  // Same value the cycles above were sized with; read from the body again
  // rather than threaded through, so the two cannot drift apart.
  const loadCapacity = sizingCapacity(body);

  try {
    /**
     * What the athlete answered a moment ago, read back from their own rows.
     *
     * The onboarding step writes each answer as it is tapped, so by the time
     * the plan is generated the rows exist. Read here rather than accepted in
     * the body, so the plan ranks on what was actually stored — a client that
     * dropped one write cannot rank on an answer the athlete will not find when
     * they open Profile.
     */
    const [content, prefRes, weaknessRes] = await Promise.all([
      loadContent(db),
      db.from('athlete_preferences')
        .select('modality_or_domain, rating').eq('user_id', userId),
      db.from('athlete_perceived_weaknesses')
        .select('capability_key').eq('user_id', userId),
    ]);
    const prefs = (prefRes.data ?? []) as { modality_or_domain: string; rating: string }[];
    const preferred_families = prefs
      .filter(p => p.rating === 'love' || p.rating === 'like')
      .map(p => p.modality_or_domain);
    const avoided_families = prefs
      .filter(p => p.rating === 'rather_not')
      .map(p => p.modality_or_domain);
    const perceived_weaknesses = ((weaknessRes.data ?? []) as { capability_key: string }[])
      .map(w => w.capability_key);
    const input: EngineInput = {
      local_date: today,
      phase_type: firstPhase.phase_type,
      days_to_race: null,
      stimulus_requirements: [],
      recent_sessions: [],
      // A first plan is built for an athlete who has reported nothing yet,
      // which is the case `recoveryFromEnergy` answers `good` to: build the
      // week they were sold, and let the daily check-in reduce it.
      recovery_state: recoveryFromEnergy(undefined),
      energy: 'normal',
      sleep_hours: null,
      available_minutes: body?.profile?.typical_session_minutes ?? 45,
      available_equipment: body?.equipment?.length ? body.equipment : ['bodyweight'],
      low_impact_required: body?.profile?.impact_tolerance === 'low',
      symptom_flags: [],
      considerations: body?.profile?.considerations ?? [],
      candidates: content.candidates,
      substitutions: content.substitutions,
      /**
       * The experience answers, which every later week's planning and every
       * day's decision read from the profile. The first week was planned
       * without them, so it could queue a session the technical gate then
       * refuses to build (a dumbbell athlete at experience 2 was given
       * Burpee Broad Jump · Durability, technical demand 3, and could only
       * read "Not one you can do today" about it). Load is the sized value,
       * the same one the week's targets use.
       */
      load_capacity: loadCapacity,
      technical_capacity: body?.profile?.technical_capacity ?? null,
      /**
       * The two things the athlete just told us, at exactly the authority
       * they were given.
       *
       * Onboarding asks what they enjoy and what they think needs work, and a
       * first plan built as though those answers never happened would make
       * the questions cosmetic. Read from their tables rather than resent in
       * the body, so what ranks the plan is what was actually stored.
       *
       * `capability_needs` stays absent, and that absence is correct rather
       * than pending: a first plan is built for an athlete with no completed
       * sessions, so there is no evidence a deficit could be read from.
       * Perceived weakness is NOT promoted to fill the gap — it keeps the
       * 0.08 it is worth beside evidence, because "nothing has been measured
       * yet" is not a reason to treat a belief as a measurement.
       */
      preferred_families,
      avoided_families,
      perceived_weaknesses,
    };
    await ensureWeekQueue({
      db,
      cycleId: first.id,
      requirements: stimuliFor(firstPhase.phase_type, loadCapacity).map(s => ({
        stimulus_type: s.stimulus_type,
        target_exposures: s.target_exposures,
        priority: s.priority,
      })),
      templates: content.templates,
      exercises: content.exercises,
      input,
      /**
       * With running tracks on, the first week's runs are the athlete's first
       * rungs and its requirements are rewritten to match. Read back through
       * the same state loader `today` uses, so both plan a week the same way.
       */
      planner: runTracksEnabled()
        ? async () => {
            const state = await loadAthleteState(db, userId, today);
            if (!state.currentCycle?.id) return [];
            return (await planTracksWeek({
              db, userId, today, state,
              templates: content.candidates, exercises: content.exercises, input, rotation: 0,
            })).items;
          }
        : undefined,
    });
  } catch (e) {
    console.error('first week queue not planned', (e as Error).message);
    await captureProblem('first week queue not planned', e);
  }
}
