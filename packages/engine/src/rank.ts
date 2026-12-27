/**
 * Candidate ranking (PRD §9.2). Each component returns 0..1 and is combined
 * with the PRD's example weights. Weights live in one exported object so the
 * server can version them without touching the scoring logic.
 */
import type {
  EngineInput, RecoveryState, ScoreBreakdown, StimulusRequirement,
  Variant, WorkoutTemplate,
} from './types.ts';
import { recoveryRank, variantMinutes } from './guardrails.ts';

export const WEIGHTS = {
  stimulus_urgency: 0.24,
  /**
   * Demonstrated deficit. New in 2.0.0.
   *
   * Weighted below stimulus urgency on purpose: what the week still owes is a
   * statement about the plan, and a capability reading is a statement about
   * several sessions of evidence. The plan wins where they disagree, and this
   * moves the order within what the week already permits.
   */
  capability_need: 0.13,
  recovery_fit: 0.17,
  race_specificity: 0.12,
  progression_continuity: 0.12,
  /**
   * Stated deficit — what the athlete believes needs work. New in 2.1.0.
   *
   * Deliberately its own dimension, between evidence and preference, and the
   * three are kept apart because they are three different claims:
   *
   *   capability_need     what performance has demonstrated
   *   perceived_weakness  what the athlete believes
   *   preference          what the athlete wants
   *
   * Below `capability_need` because a belief is not a measurement. Above
   * `preference` because "I am bad at this" is a different statement from "I
   * enjoy this", and the plan should answer the first more readily.
   *
   * Disagreement is information and is not reconciled here. An athlete who says
   * their running is weak while the evidence says otherwise keeps both signals:
   * this dimension still gives the belief its small influence, and Coach is
   * handed both and can say the two disagree. Suppressing the belief because
   * evidence contradicts it, or letting the belief colour the evidence, would
   * destroy the distinction the athlete model exists to draw.
   */
  perceived_weakness: 0.08,
  time_fit: 0.07,
  equipment_fit: 0.03,
  preference: 0.04,
} as const;

/**
 * How hard a session above the athlete's capacity is pushed down the ranking.
 *
 * Per level of excess, subtracted from the total. At 0.25 a session two levels
 * above an athlete loses half a point against a weighted sum whose positive
 * dimensions total 1.0 — enough that it is chosen only when the alternative is
 * nothing at all, which is exactly the intent. It is a strong preference, not a
 * rule.
 */
export const LOAD_OVERREACH_PENALTY = 0.25;

/**
 * The cost of asking an athlete to absorb more than they can.
 *
 * Zero, always, unless the template is graded *and* the athlete has answered.
 * That is what lets this ship against an ungraded library without changing a
 * single existing recommendation: every score is what it was until the content
 * team grades the template it belongs to.
 *
 * A penalty rather than a filter, and the difference is the whole reason
 * `load_demand` and `technical_demand` are separate fields. Too much load means
 * a hard session the athlete may not finish — their call to make, and one the
 * plan should discourage rather than forbid, particularly in a library thin
 * enough that forbidding would empty the week. Too much *technique* is a
 * safety question and is filtered in `checkEligibility` instead.
 *
 * Subtracted from the total rather than folded into `WEIGHTS`, which sum to
 * exactly 1.0. Adding a weighted dimension would rescale every other one and
 * silently move every recommendation the engine has ever made.
 */
export function loadFit(template: WorkoutTemplate, input: EngineInput): number {
  const demand = template.load_demand;
  const capacity = input.load_capacity;
  if (demand == null || capacity == null) return 0;
  return -Math.max(0, demand - capacity) * LOAD_OVERREACH_PENALTY;
}

/** Intensity cost of a template, 0..1, read from its authored RPE target. */
export function intensityCost(template: WorkoutTemplate): number {
  const target = template.intensity_target ?? '';
  const nums = target.match(/\d+/g)?.map(Number) ?? [];
  if (!nums.length) return 0.5;
  const peak = Math.max(...nums);
  return Math.min(1, peak / 10);
}

/**
 * How badly the week needs this template's stimulus.
 * A requirement with no exposures left contributes nothing; the most
 * under-served, highest-priority requirement dominates.
 */
export function stimulusUrgency(
  template: WorkoutTemplate,
  requirements: StimulusRequirement[],
): number {
  const matches = requirements.filter(r => matchesStimulus(template, r.stimulus_type));
  if (!matches.length) return 0;

  return Math.max(...matches.map(r => {
    const remaining = r.target_exposures - r.completed_exposures;
    if (remaining <= 0) return 0;
    const deficit = remaining / r.target_exposures;      // 0..1
    const priority = 1 / Math.max(1, r.priority);        // 1, 0.5, 0.33…
    return deficit * priority;
  }));
}

/**
 * A template serves a stimulus if any of its labels names it.
 *
 * Templates carry the taxonomy at two levels: `primary_goal` is the planner's
 * coarse goal, `stimulus` the authored one it rolls up to. Both are matched, so
 * widening what a phase asks for does not require re-labelling content.
 */
/**
 * The planner's five goals, said in the classification's vocabulary.
 *
 * `training_domain` and `primary_goal` are two different vocabularies, and the
 * reclassification is only safe because of this table. `aerobic` is not the
 * string `aerobic_durability`, and `hybrid` is not `race_specific`: matching
 * the domain directly would have silently emptied both goals. Measured before
 * the switch, that flip regressed 18 of 32 coverage cells and fixed none.
 *
 * `muscular_endurance` is deliberately absent: it is the one domain that does
 * not decide the goal, and defers to the template's own `primary_goal`
 * (ENGINE 2.2.0, a programming ruling). The domain says what a session is —
 * loaded work with no working sets — and that covers two different jobs. An
 * EMOM, metcon or carry held at threshold is sustained output under fatigue
 * and serves `threshold`. The station Strength-Power sessions (heavy sled
 * push and pull, heavy carries) serve `strength`. Neither is mapped by
 * relabelling the domain, so the strength domain still means working sets,
 * which is what the true-strength gate in coverage.test.ts checks.
 */
const DOMAIN_TO_GOAL: Record<string, string> = {
  strength: 'strength',
  aerobic: 'aerobic_durability',
  threshold: 'threshold',
  recovery: 'recovery',
  hybrid: 'race_specific',
};

/** Domains whose sessions serve different goals; the template's own goal decides. */
const GOAL_FROM_TEMPLATE = new Set(['muscular_endurance']);

/**
 * Whether a template serves the stimulus the week is asking for.
 *
 * ENGINE 2.0.0: this reads `training_domain` — what the session structurally
 * IS — where it used to read `primary_goal`, which is what someone called it.
 * Twenty-five templates claimed the strength goal and four were resistance
 * sessions; the planner asked for two strength exposures a week and was handed
 * *SkiErg — Strength-Power*.
 *
 * Falls back to `primary_goal` for a template the classification pass has not
 * reached, so an unclassified row degrades to the old behaviour rather than
 * matching nothing.
 *
 * The other three clauses are unchanged and still carry the authored detail:
 * a week asking for a named stimulus or a specific family still finds it.
 */
export function matchesStimulus(template: WorkoutTemplate, stimulusType: string): boolean {
  const running = RUNNING_STIMULI[stimulusType];
  if (running) return running(template);

  const domain = template.training_domain ?? null;
  const goal = !domain ? template.primary_goal
    : GOAL_FROM_TEMPLATE.has(domain) ? template.primary_goal
    : (DOMAIN_TO_GOAL[domain] ?? null);

  return goal === stimulusType
    || template.stimulus === stimulusType
    || template.secondary_goal === stimulusType
    || template.workout_family === stimulusType;
}

/* ------------------------------------------------- running coach stimuli --- */

/** Erg movements an easy low-impact session may be made of. */
const ERG_EXERCISES = new Set(['ex_skierg', 'ex_rowerg', 'ex_spin_bike']);
/** Prep a session may carry around its erg work without becoming station work. */
const PREP_EXERCISES = new Set(['ex_mobility_flow', 'ex_breathing_core_reset']);
/** Families that are tests or race rehearsals, never an easy session. */
const MAXIMAL = new Set(['benchmark', 'simulation']);
/** Families whose work is running straight out of, or into, station work. */
const COMPROMISED_FAMILIES = new Set([
  'compromised', 'station_to_run', 'run_to_station', 'hybrid_specific', 'simulation',
]);

const peakRpe = (t: WorkoutTemplate): number => {
  const nums = (t.intensity_target ?? '').match(/\d+/g)?.map(Number) ?? [];
  return nums.length ? Math.max(...nums) : 10;
};
const exercisesOf = (t: WorkoutTemplate): string[] =>
  t.blocks.flatMap(b => b.exercises.map(e => e.exercise_id));
const runs = (t: WorkoutTemplate) => t.requires_running || exercisesOf(t).includes('ex_run');
/** Movements a pure running session is made of. */
const RUN_EXERCISES = new Set(['ex_run', 'ex_incline_walk', 'ex_running_drills']);
/** A running session with no station work in it: every movement a run, a walk or drills. */
const runOnly = (t: WorkoutTemplate) => {
  const work = exercisesOf(t).filter(id => !PREP_EXERCISES.has(id));
  return work.includes('ex_run') && work.every(id => RUN_EXERCISES.has(id))
    && !COMPROMISED_FAMILIES.has(t.workout_family);
};
const aerobicGoal = (t: WorkoutTemplate) =>
  (t.training_domain ?? null) === 'aerobic' || t.primary_goal === 'aerobic_durability';

/**
 * Easy ski, row or bike work, and nothing else: every movement an erg (or
 * mobility prep), peak effort RPE 5 or below. Station technique sessions are
 * excluded even when they are an erg, because a SkiErg technique drill is
 * practice for the station, not the aerobic minutes a run slot was owed.
 */
export function isLowImpactAerobic(t: WorkoutTemplate): boolean {
  if (runs(t) || MAXIMAL.has(t.workout_family) || t.workout_family.startsWith('station_')) return false;
  const work = exercisesOf(t).filter(id => !PREP_EXERCISES.has(id));
  return work.length > 0 && work.every(id => ERG_EXERCISES.has(id)) && peakRpe(t) <= 5;
}

/**
 * The running coach's stimuli (docs/running-coach.md). The week's run slots are
 * filled from the athlete's rung on each track, not from a pool, so these
 * answer a narrower question: which sessions count as that track's work when
 * the day's decision scores the week, and which may stand in for it.
 *
 * A run slot is only ever filled by a run. Ergs, sleds and stations do not
 * match a track stimulus, so they can reach a run slot only through an
 * explicit, logged substitution.
 */
const RUNNING_STIMULI: Record<string, (t: WorkoutTemplate) => boolean> = {
  track_long: t => runOnly(t) && aerobicGoal(t) && peakRpe(t) <= 5,
  track_easy: t => runOnly(t) && aerobicGoal(t) && peakRpe(t) <= 6,
  track_quality: t => runOnly(t) && !aerobicGoal(t) && peakRpe(t) >= 6
    && !MAXIMAL.has(t.workout_family) && t.training_domain !== 'recovery',
  track_compromised: t => runs(t) && (COMPROMISED_FAMILIES.has(t.workout_family)
    || t.stimulus === 'compromised_running' || t.stimulus === 'transition_running'),
  low_impact_aerobic: isLowImpactAerobic,
  easy_aerobic: t => isLowImpactAerobic(t) || (runOnly(t) && aerobicGoal(t) && peakRpe(t) <= 5),
};

/**
 * Compatibility between the session's intensity and the athlete's state.
 * Good recovery tolerates anything; poor recovery scores easy work highest.
 */
export function recoveryFit(template: WorkoutTemplate, recovery: RecoveryState): number {
  const cost = intensityCost(template);
  const capacity = (recoveryRank(recovery) + 1) / 3;   // poor .33, okay .67, good 1
  if (cost <= capacity) return 1 - (capacity - cost) * 0.3;  // mild penalty for being too easy
  return Math.max(0, 1 - (cost - capacity) * 2);              // steep penalty for too hard
}

/** Specificity matters more as the race approaches. */
export function raceSpecificity(template: WorkoutTemplate, daysToRace: number | null): number {
  if (daysToRace === null) return template.hyrox_specificity * 0.5;
  // Ramps from 0.3 at ~6 months out to 1.0 inside three weeks.
  const proximity = Math.min(1, Math.max(0.3, 1 - daysToRace / 180));
  return template.hyrox_specificity * proximity;
}

/**
 * Rewards continuing a family the athlete has an established thread in, so
 * progression has something to build on — but only once the spacing guardrail
 * has already cleared the template.
 */
export function progressionContinuity(template: WorkoutTemplate, input: EngineInput): number {
  const inFamily = input.recent_sessions.filter(s => s.workout_family === template.workout_family);
  if (!inFamily.length) return 0.3;                 // new thread: neutral-low

  const mostRecent = Math.min(...inFamily.map(s => s.days_ago));
  if (mostRecent <= 2) return 0.5;                  // very fresh; spacing already checked
  if (mostRecent <= 10) return 1;                   // the sweet spot for the next exposure
  return 0.6;                                        // stale thread, worth restarting
}

/**
 * Rewards using the available time well. A session that fills most of the
 * window scores highest; one that barely uses it is a wasted opportunity, and
 * one that overruns was already filtered out.
 */
export function timeFit(
  template: WorkoutTemplate, variant: Variant, availableMinutes: number,
): number {
  const minutes = variantMinutes(template, variant);
  if (minutes > availableMinutes) return 0;
  return Math.max(0.2, minutes / availableMinutes);
}

/**
 * Which work addresses which capability.
 *
 * Families rather than exercises, because the planner selects sessions and a
 * session is the unit an athlete trains. Prefixes rather than an exhaustive
 * list, so a family added by a future content pack is covered by the naming
 * convention it already follows instead of silently scoring zero.
 *
 * The training domain is the fallback: it is broader — every strength session
 * trains strength — and the family is what distinguishes an upper-body deficit
 * from a lower-body one, which is the distinction this dimension exists to act
 * on. A domain match therefore scores less than a family match rather than the
 * same.
 */
const CAPABILITY_TARGETS: Record<string, { families: RegExp[]; domains: string[] }> = {
  lower_body_strength: {
    families: [/^strength_(legs|total|maintenance_lower)/], domains: ['strength'],
  },
  upper_body_strength: {
    families: [/^strength_(push|pull|total|maintenance_upper)/], domains: ['strength'],
  },
  running_threshold: {
    families: [/^(threshold|tempo|one_k|short_intervals|run_quality|hills|race_pace)/],
    domains: ['threshold'],
  },
  aerobic_durability: {
    families: [/^(run_base|long_run|easy_base|long_engine|low_impact|progression|row_base|ski_base|erg_engine|treadmill)/],
    domains: ['aerobic'],
  },
  muscular_endurance: {
    families: [/^(density|micro|compromised|muscular_endurance)/], domains: ['muscular_endurance'],
  },
  loaded_movement: {
    families: [/^station_(farmer_carry|sled_push|sled_pull|sandbag_lunge)/],
    domains: ['muscular_endurance', 'strength'],
  },
  station_proficiency: {
    families: [/^(station_|hybrid|run_to_station|station_to_run)/], domains: ['hybrid'],
  },
};

/**
 * How much this session addresses a deficit the evidence has demonstrated.
 *
 * Additive demand, never authority. Every hard constraint — safety, the
 * recovery intensity ceiling, equipment, impact, postpartum, spacing — has
 * already run in `checkEligibility` before anything is scored, so a capability
 * need can only reorder candidates that were all independently allowed. An
 * athlete with a large strength deficit and poor recovery still gets no
 * strength session above their intensity ceiling; they get the best of what
 * remains, ordered by what they most need.
 *
 * The strongest single need wins rather than the sum: a session that happens
 * to touch three mild deficits is not more urgent than one squarely addressing
 * a large one, and summing would make breadth beat depth.
 */
export function capabilityNeed(template: WorkoutTemplate, input: EngineInput): number {
  const needs = input.capability_needs;
  if (!needs) return 0;

  const domain = template.training_domain ?? template.primary_goal ?? '';
  let best = 0;
  for (const [key, need] of Object.entries(needs)) {
    if (!(need > 0)) continue;
    const target = CAPABILITY_TARGETS[key];
    if (!target) continue;
    const match = target.families.some(re => re.test(template.workout_family)) ? 1
      : target.domains.includes(domain) ? 0.6
      : 0;
    best = Math.max(best, match * Math.min(1, need));
  }
  return best;
}

/**
 * How much this session addresses a deficit the athlete has TOLD us about.
 *
 * The same target map as `capabilityNeed`, and deliberately not the same input.
 * Migration 0013 states the reason on the table itself: a belief has no
 * confidence band — the athlete either said it or did not — so there is no
 * magnitude to scale by and every stated weakness counts the same.
 *
 * It reads `perceived_weaknesses` and never `capability_needs`. Nothing here
 * consults the evidence, in either direction: a belief the evidence contradicts
 * is still the athlete's belief and still ranks, and no belief ever becomes
 * evidence, alters a capability band or moves a confidence band.
 */
export function perceivedWeakness(template: WorkoutTemplate, input: EngineInput): number {
  const stated = input.perceived_weaknesses;
  if (!stated?.length) return 0;

  const domain = template.training_domain ?? template.primary_goal ?? '';
  let best = 0;
  for (const key of stated) {
    const target = CAPABILITY_TARGETS[key];
    if (!target) continue;
    const match = target.families.some(re => re.test(template.workout_family)) ? 1
      : target.domains.includes(domain) ? 0.6
      : 0;
    best = Math.max(best, match);
  }
  return best;
}

/** Full marks for a direct match; substitutions cost a little confidence. */
export function equipmentFit(swapCount: number): number {
  return Math.max(0, 1 - swapCount * 0.25);
}

/** Modality preference and variation. Never overrides safety (PRD §9.2). */
export function preference(template: WorkoutTemplate, input: EngineInput): number {
  let score = 0.5;

  /**
   * An athlete states a preference in whichever vocabulary they think in, so a
   * stated key is compared against the family, the domain and the planner goal
   * alike. "I like strength" and "I like leg day" are both answerable.
   */
  const describes = [
    template.workout_family,
    template.training_domain ?? '',
    template.primary_goal,
  ].filter(Boolean);
  const stated = (list?: string[]) => list?.some(k => describes.includes(k)) ?? false;

  if (stated(input.preferred_families)) score += 0.3;
  // Soft, and deliberately smaller than the reward. A dislike is a reason to
  // offer something else where something else exists, not a reason to leave a
  // requirement unmet — the athlete who would rather not run still has to.
  if (stated(input.avoided_families)) score -= 0.2;

  // Variation: penalise repeating the exact template the athlete just did.
  const repeated = input.recent_sessions.some(
    s => s.template_id === template.id && s.days_ago <= 7);
  if (repeated) score -= 0.3 * (input.variation_tolerance ?? 1);

  return Math.min(1, Math.max(0, score));
}

export function score(
  template: WorkoutTemplate,
  variant: Variant,
  input: EngineInput,
  recovery: RecoveryState,
  swapCount: number,
): ScoreBreakdown {
  const parts = {
    stimulus_urgency: stimulusUrgency(template, input.stimulus_requirements),
    capability_need: capabilityNeed(template, input),
    perceived_weakness: perceivedWeakness(template, input),
    recovery_fit: recoveryFit(template, recovery),
    race_specificity: raceSpecificity(template, input.days_to_race),
    progression_continuity: progressionContinuity(template, input),
    time_fit: timeFit(template, variant, input.available_minutes),
    equipment_fit: equipmentFit(swapCount),
    preference: preference(template, input),
  };

  // Zero or negative, and outside the weighted sum on purpose — see `loadFit`.
  const load_fit = loadFit(template, input);

  const total = (Object.keys(WEIGHTS) as (keyof typeof WEIGHTS)[])
    .reduce((sum, k) => sum + parts[k] * WEIGHTS[k], 0) + load_fit;

  return { ...parts, load_fit, total };
}
