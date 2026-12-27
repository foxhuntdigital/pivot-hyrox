/**
 * The adaptive training engine (PRD §9).
 *
 * A pure function: same input, same decision. It ranks curated templates and
 * applies validated transformations — it never invents a workout, and the AI
 * coach can only call it, not bypass it (PRD §13).
 */
import type {
  EngineDecision, EngineInput, Exercise, NoSessionResult, ReasonCode,
  Recommendation, Variant, WorkoutTemplate,
} from './types.ts';
import {
  checkEligibility, effectiveRecovery, eligibleVariants, hasSevereSymptom,
  variantMinutes,
} from './guardrails.ts';
import { score } from './rank.ts';
import { transformBlocks, preservesPrimaryStimulus } from './transform.ts';

/**
 * 2.4.0: the running coach's stimuli (`track_long`, `track_quality`,
 * `track_compromised`, `track_easy`, `low_impact_aerobic`, `easy_aerobic`) are
 * matched by what a session is: a run on the right track, or easy erg work
 * with no running or station work in it. A week asking for one could not be
 * served by any template under 2.3.0. A dosed rung (`applyDose`) passes the
 * taper family rule: its dose is the taper.
 *
 * 2.3.0: phase family rules (`phaseAllowsFamily`). Taper admits the `taper`
 * family it had been missing, race week admits it and refuses simulations and
 * benchmarks, and every other phase refuses it. A taper or race-week decision
 * can now pick a session 2.2.0 never offered, and a build-week one cannot pick
 * the Pre-Race Primer it sometimes did.
 *
 * 2.2.0: the muscular_endurance training domain serves its template's own
 * `primary_goal` in `matchesStimulus` (threshold for EMOMs and metcons,
 * strength for the station Strength-Power sessions), where 2.1.0 served no goal
 * at all. A template can now fill an exposure 2.1.0 would never have offered.
 *
 * 2.1.0: `perceived_weakness` joins as a ninth dimension and every weight moves
 * again, so a 2.1.0 score is not numerically comparable with a 2.0.0 one — and
 * replay stays version-aware rather than pretending otherwise. The alternative
 * was hiding a new concept inside `capability_need`, which would have preserved
 * comparability by making the number mean something different without saying
 * so. The version tells the truth instead.
 *
 * 2.0.0: `capability_need` joined the scoring dimensions and `matchesStimulus`
 * moved onto `training_domain`.
 */
export const ENGINE_VERSION = '2.4.0';

export * from './types.ts';
export * from './guardrails.ts';
export * from './rank.ts';
export * from './transform.ts';
export * from './readiness.ts';
export * from './supplemental.ts';
export * from './dose.ts';

/** Days without training that trigger re-entry rather than backlog (PRD §20). */
const REENTRY_GAP_DAYS = 7;

export function recommend(
  input: EngineInput,
  exercises: Exercise[],
): EngineDecision {
  // Concerning symptoms stop the hard-training flow before anything else is
  // considered. The engine does not diagnose and does not negotiate here.
  if (hasSevereSymptom(input.symptom_flags)) {
    return {
      kind: 'no_session',
      reason_codes: ['NO_VALID_HARD_SESSION'],
      rationale: 'You reported a symptom that training through would not be reasonable.',
      guidance:
        "No session today. Rest, and if this persists or worsens, please get it "
        + "looked at by a qualified professional. I'm not able to assess symptoms, "
        + "and your week stays intact without today's training.",
    };
  }

  const recovery = effectiveRecovery(input);
  const exerciseIndex = new Map(
    exercises.map(e => [e.id, { equipment: e.equipment, impact_level: e.impact_level }]));
  // Separate from the eligibility index above: that one answers "can this be
  // performed", this one answers "is this the point of the session".
  const roleIndex = new Map(
    exercises.map(e => [e.id, { exercise_role_eligibility: e.exercise_role_eligibility }]));

  type Candidate = {
    template: WorkoutTemplate;
    variant: Variant;
    swaps: { from: string; to: string; reason: string }[];
    codes: ReasonCode[];
    breakdown: ReturnType<typeof score>;
  };

  const candidates: Candidate[] = [];

  for (const template of input.candidates) {
    const eligibility = checkEligibility(template, input, exerciseIndex, recovery);
    if (!eligibility.eligible) continue;

    for (const variant of eligibleVariants(template, input, recovery)) {
      // A transformation that loses the primary stimulus is not a valid
      // adaptation, however well it scores (PRD §19.2).
      const blocks = transformBlocks(template, variant, eligibility.swaps, recovery, roleIndex);
      if (!preservesPrimaryStimulus(template, blocks)) continue;

      candidates.push({
        template,
        variant,
        swaps: eligibility.swaps,
        codes: eligibility.codes,
        breakdown: score(template, variant, input, recovery, eligibility.swaps.length),
      });
    }
  }

  if (!candidates.length) {
    return noValidSession(input, recovery);
  }

  // Deterministic ordering: score, then a stable key so equal scores never
  // depend on input array order.
  candidates.sort((a, b) =>
    b.breakdown.total - a.breakdown.total
    || a.template.id.localeCompare(b.template.id)
    || a.variant.variant_code.localeCompare(b.variant.variant_code));

  const best = candidates[0];
  const blocks = transformBlocks(
    best.template, best.variant, best.swaps, recovery, roleIndex);
  const codes = buildReasonCodes(best, input, recovery);

  return {
    kind: 'session',
    template: best.template,
    variant: best.variant,
    blocks,
    estimated_minutes: variantMinutes(best.template, best.variant),
    primary_stimulus: stimulusOf(best.template),
    score: best.breakdown,
    reason_codes: codes,
    rationale: buildRationale(best, input, recovery, codes),
    substitutions_applied: best.swaps,
  };
}

function buildReasonCodes(
  best: { template: WorkoutTemplate; variant: Variant; codes: ReasonCode[]; breakdown: { stimulus_urgency: number; progression_continuity: number } },
  input: EngineInput,
  recovery: 'good' | 'okay' | 'poor',
): ReasonCode[] {
  const codes = new Set<ReasonCode>(best.codes);

  if (best.breakdown.stimulus_urgency > 0) codes.add('STIMULUS_DUE');

  codes.add(recovery === 'good' ? 'RECOVERY_HIGH'
    : recovery === 'okay' ? 'RECOVERY_NORMAL' : 'RECOVERY_LOW');

  if (best.variant.variant_code !== 'green') codes.add('TIME_LIMIT');
  if (best.breakdown.progression_continuity >= 1) codes.add('PROGRESSION_CONTINUITY');
  if (input.days_to_race !== null && input.days_to_race <= 60) codes.add('RACE_SPECIFICITY');
  if (input.phase_type === 'taper') codes.add('TAPER_OVERRIDE');

  // Recorded so a session done against the engine's advice is replayable as
  // exactly that. Without it, an overridden decision would read back as one the
  // engine had made on its own.
  if (input.athlete_override) codes.add('ATHLETE_OVERRIDE');

  const gap = input.recent_sessions.length
    ? Math.min(...input.recent_sessions.map(s => s.days_ago))
    : Infinity;
  if (gap >= REENTRY_GAP_DAYS) codes.add('REENTRY_AFTER_GAP');

  const heavyLowerRecently = input.recent_sessions.some(
    s => s.workout_family === 'strength_legs' && s.days_ago <= 2);
  if (heavyLowerRecently) codes.add('RECENT_LOWER_LOAD');

  return [...codes];
}

/**
 * The stimulus this session is about, as a name that can always be rendered.
 *
 * `primary_goal` is null on every supplemental template — a supplemental is
 * chosen to sit beside the day's stimulus, not to carry one — so the authored
 * `stimulus` ('jab_footwork') is the next most specific thing, then the
 * supplemental type ('boxing'), then the family. Never null, because both the
 * rationale and the Adapt sheet render this string directly.
 */
function stimulusOf(template: WorkoutTemplate): string {
  return template.primary_goal
    ?? template.stimulus
    ?? template.supplemental_type
    ?? template.workout_family;
}

/**
 * The human-readable "why". PRD §2 requires every adaptation to expose a short
 * rationale naming the stimulus being preserved.
 */
function buildRationale(
  best: { template: WorkoutTemplate; variant: Variant },
  input: EngineInput,
  recovery: 'good' | 'okay' | 'poor',
  codes: ReasonCode[],
): string {
  const stimulus = stimulusOf(best.template).replace(/_/g, ' ');
  const parts: string[] = [];

  if (codes.includes('REENTRY_AFTER_GAP')) {
    parts.push(`You've had a gap, so this rebuilds ${stimulus} rather than picking up where the plan left off`);
  } else if (codes.includes('STIMULUS_DUE')) {
    parts.push(`${capitalise(stimulus)} is the highest-priority stimulus still open this week`);
  } else {
    parts.push(`This keeps ${stimulus} moving`);
  }

  if (best.variant.variant_code === 'yellow') {
    parts.push('trimmed to fit the time you have while keeping the key work intact');
  } else if (best.variant.variant_code === 'red') {
    parts.push('cut to a minimum effective dose that still counts toward the week');
  }

  if (recovery === 'poor') parts.push('and held well below your usual load given how you\'re recovering');
  else if (recovery === 'okay') parts.push('at a controlled intensity given your recovery');

  if (codes.includes('IMPACT_REDUCTION')) parts.push('with high-impact movements swapped out');
  else if (codes.includes('EQUIPMENT_SUBSTITUTION')) parts.push('with substitutions for the kit you don\'t have');

  /**
   * Joined with commas, except before a clause that supplies its own
   * conjunction — "A, and B" is the one place the comma is wrong.
   *
   * This used to strip the last comma unconditionally, which is correct only
   * when the final clause opens with "and". Every other shape lost a comma it
   * needed and ran two clauses together: "rather than picking up where the plan
   * left off trimmed to fit the time you have" reads as a dropped word, not a
   * dropped comma.
   */
  return parts.reduce((sentence, part) => (
    part.startsWith('and ') ? `${sentence} ${part}` : `${sentence}, ${part}`
  )) + '.';
}

/**
 * Returned when nothing valid exists. PRD §9.4: return recovery/no-session
 * rather than forcing a recommendation.
 */
function noValidSession(input: EngineInput, recovery: 'good' | 'okay' | 'poor'): NoSessionResult {
  const codes: ReasonCode[] = ['NO_VALID_HARD_SESSION'];
  if (recovery === 'poor') codes.push('RECOVERY_LOW');
  if (input.available_minutes < 15) codes.push('TIME_LIMIT');

  const why = input.available_minutes < 15
    ? `${input.available_minutes} minutes isn't enough to deliver a real stimulus`
    : recovery === 'poor'
      ? 'nothing in the library is a good idea at your current recovery'
      : 'no session in the library fits today\'s constraints';

  return {
    kind: 'no_session',
    reason_codes: codes,
    rationale: `No session today — ${why}.`,
    guidance:
      'Take the rest or do something easy and unstructured. Your week is measured '
      + 'in stimuli, not days, so nothing is marked missed and tomorrow picks up normally.',
  };
}

function capitalise(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
