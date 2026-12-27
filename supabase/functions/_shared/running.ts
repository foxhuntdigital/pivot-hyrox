/**
 * The running coach (docs/running-coach.md).
 *
 * Each athlete has up to four running tracks — Long, Quality, Compromised and
 * Easy — and a week's runs are the athlete's current rung on each, not picks
 * from a shared pool. This module decides how many runs a week holds, which
 * tracks they are, and (in later rules) which rung each one is on.
 *
 * Pure, with no Supabase or Deno imports, so Node tests can run it and the
 * same inputs always produce the same week. Every tunable number is in
 * `running-config.ts`.
 *
 * The week is a list, never a schedule: nothing here names a day.
 */
import type { PhaseType } from './periodization.ts';
import {
  ERG_ADDON_AT, LIGHTER_EVERY_WEEKS, MAX_SESSIONS_PER_WEEK, OPTIONAL_RUN_AT,
  OPTIONAL_RUN_CLEAN_WEEKS, RAMP_CLEAN_WEEKS, RAMP_MIN_WEEKS_BETWEEN, RUNNING_INPUT_DEFAULTS,
  SESSION_TABLE, STRENGTH_CAP_BY_PHASE, TAPER_MAX_RUNS,
} from './running-config.ts';

/**
 * Bumped whenever a rule here changes what a week or a rung would be, and
 * stored with every track decision, so a past decision can be read against the
 * rules that made it.
 */
export const RUNNING_RULES_VERSION = '1.0.0';

export type Track = 'long' | 'quality' | 'compromised' | 'easy';

/** The planner stimuli a track fills (`periodization.ts`). */
export const TRACK_STIMULUS: Record<Track, string> = {
  long: 'track_long',
  quality: 'track_quality',
  compromised: 'track_compromised',
  easy: 'track_easy',
};

/** Easy ski, row or bike work: the open run slot while ramping, and erg add-ons. */
export const LOW_IMPACT_AEROBIC = 'low_impact_aerobic';
/**
 * Easy aerobic work on a run or an erg, the athlete's choice. What the first
 * optional session becomes for an athlete who marked Aerobic endurance.
 */
export const EASY_AEROBIC = 'easy_aerobic';

/** Capability keys from `athlete_perceived_weaknesses`. */
export const RUNNING_WEAKNESS = 'running_threshold';
export const AEROBIC_WEAKNESS = 'aerobic_durability';

/** What the running coach reads about an athlete. */
export interface RunningProfile {
  training_days_per_week: number | null;
  doubles_per_week: number | null;
  current_runs_per_week: number | null;
  longest_recent_run_minutes: number | null;
  hybrid_races_completed: number | null;
  load_capacity: number | null;
  /** Running speed is among the athlete's perceived weaknesses. */
  running_weakness: boolean;
  /** Aerobic endurance is among the athlete's perceived weaknesses. */
  aerobic_weakness: boolean;
  /** A return-to-training rebuild is open (`rebuilding_load_ceiling`). */
  rebuilding: boolean;
  /** A run track is paused for pain. */
  pain: boolean;
}

/** The profile fields with the planner's defaults applied. */
export function resolvedInputs(profile: RunningProfile) {
  return {
    training_days_per_week: profile.training_days_per_week
      ?? RUNNING_INPUT_DEFAULTS.training_days_per_week,
    // Not asked at load capacity 1, and never used there whatever is stored.
    doubles_per_week: profile.load_capacity === 1
      ? 0 : profile.doubles_per_week ?? RUNNING_INPUT_DEFAULTS.doubles_per_week,
    current_runs_per_week: profile.current_runs_per_week
      ?? RUNNING_INPUT_DEFAULTS.current_runs_per_week,
  };
}

/**
 * Experienced racer: a race finished, running at least three times a week now,
 * and nothing that says hold back. The fitness label alone never qualifies.
 */
export function isExperiencedRacer(profile: RunningProfile): boolean {
  return (profile.hybrid_races_completed ?? 0) >= 1
    && (profile.current_runs_per_week ?? 0) >= 3
    && !profile.pain && !profile.rebuilding;
}

/* ------------------------------------------------------ weekly budget --- */

export interface SessionBudget {
  /** Training days plus doubles, capped at 7. */
  sessions: number;
  /** Runs the week is ramping toward (the table's ceiling, after the phase). */
  target_runs: number;
  strength: number;
  easy_erg: number;
  /**
   * The week may list an Optional easy run on top of its planned sessions,
   * once the athlete qualifies (`runCountThisWeek`). Structural only.
   */
  optional_run: boolean;
  /** The week may offer a 15-20 minute easy erg after strength. */
  erg_addon: boolean;
  /** Race week's optional easy session, run or erg. */
  race_week_easy: boolean;
  /**
   * The first optional session is easy aerobic work on a run or an erg rather
   * than an erg only. From the Aerobic endurance weakness.
   */
  easy_aerobic_first: boolean;
}

/**
 * How the week's sessions split between running, strength and easy erg work,
 * before the ramp. Ceilings: a phase may lower them and never fills the slot
 * it frees.
 */
export function weeklySessionBudget(profile: RunningProfile, phase: PhaseType): SessionBudget {
  const inputs = resolvedInputs(profile);
  const sessions = Math.min(MAX_SESSIONS_PER_WEEK,
    Math.max(3, inputs.training_days_per_week + inputs.doubles_per_week));
  const row = SESSION_TABLE[sessions];
  const chosen = profile.running_weakness && row.weakness ? row.weakness : row;

  let { runs, strength, easy_erg } = chosen;
  const strengthCap = STRENGTH_CAP_BY_PHASE[phase];
  if (strengthCap != null) strength = Math.min(strength, strengthCap);
  if (phase === 'taper') runs = Math.min(runs, TAPER_MAX_RUNS);
  // Race week is the Pre-Race Primer and the race. Nothing else is owed.
  if (phase === 'race') { runs = 1; easy_erg = 0; }

  const harder = phase === 'peak' || phase === 'taper' || phase === 'race';
  const optional_run = !harder && profile.running_weakness && OPTIONAL_RUN_AT.includes(sessions);
  return {
    sessions,
    target_runs: runs,
    strength,
    easy_erg,
    optional_run,
    erg_addon: !harder && !profile.running_weakness && ERG_ADDON_AT.includes(sessions),
    race_week_easy: phase === 'race',
    easy_aerobic_first: profile.aerobic_weakness,
  };
}

/* ---------------------------------------------------------- the week --- */

/**
 * Whether a program week is a lighter one: every fourth week, never Peak,
 * Taper or Race week, and not the week directly before a Taper.
 *
 * `phaseOfWeek` gives the phase of any program week (1-based), or null past
 * the end of the program.
 */
export function isLighterWeek(
  programWeek: number,
  phaseOfWeek: (week: number) => PhaseType | null,
): boolean {
  if (programWeek % LIGHTER_EVERY_WEEKS !== 0) return false;
  const phase = phaseOfWeek(programWeek);
  if (!phase || phase === 'peak' || phase === 'taper' || phase === 'race') return false;
  return phaseOfWeek(programWeek + 1) !== 'taper';
}

/** No week can add a run that is lighter, or in Peak, Taper or Race week. */
export function canAddRun(week: { phase: PhaseType; lighter: boolean }): boolean {
  return !week.lighter && !['peak', 'taper', 'race'].includes(week.phase);
}

/**
 * How a finished week moves the clean-week counter (docs/running-coach.md).
 *
 *   clean    every planned run done in full, no pain             +1
 *   paused   a lighter week, or a run done as Express/erg swap    unchanged
 *   reset    a planned run missed or skipped, or any pain        back to 0
 *   layoff   the week after 28 days with no completed run        back to the start
 */
export type WeekOutcome = 'clean' | 'paused' | 'reset' | 'layoff';

export interface RunWeek {
  phase: PhaseType;
  lighter: boolean;
  planned_runs: number;
  /** Planned runs done as prescribed, at Full. */
  full: number;
  /** Planned runs done as Express, Micro or an erg in the run's place. */
  reduced: number;
  /** Any pain reported on a run this week, "A little" included. */
  pain: boolean;
}

/** The counter's verdict on one finished week. Optional runs never count. */
export function weekOutcome(week: RunWeek): WeekOutcome {
  if (week.pain) return 'reset';
  if (week.full + week.reduced < week.planned_runs) return 'reset';
  if (week.lighter || week.reduced > 0) return 'paused';
  return 'clean';
}

export interface RunCount {
  /** Planned runs this week. */
  runs: number;
  /** The budget's ceiling. */
  target: number;
  /** Where the ramp started. */
  start: number;
  /** Clean weeks in a row at the start of this week. */
  clean_weeks: number;
  /** Whether the week lists the Optional fourth run. */
  optional_run: boolean;
  /** Easy erg sessions: the budget's, plus one for each run still to ramp. */
  easy_erg: number;
}

/**
 * The week's run count after the ramp.
 *
 * Folded over the program's finished weeks rather than stored, so the count is
 * a function of what happened and replays the same way every time. Starts at
 * `min(target, max(2, current runs + 1))`, adds one run after two clean weeks
 * in a row, waits at least two weeks between adds, and never adds into a week
 * that is lighter or in Peak, Taper or Race week. While below target, the
 * open slot is easy erg work.
 */
export function runCountThisWeek(
  profile: RunningProfile,
  history: {
    /** The program's finished weeks, oldest first, with their outcome. */
    weeks: (RunWeek & { outcome?: WeekOutcome })[];
    /** This week, for whether a run may be added into it. */
    week: { phase: PhaseType; lighter: boolean };
    budget: SessionBudget;
  },
): RunCount {
  const { budget, week } = history;
  const target = budget.target_runs;
  const start = Math.min(target, Math.max(2, resolvedInputs(profile).current_runs_per_week + 1));

  let runs = start;
  let clean = 0;
  let sinceAdd = Infinity;
  const weeks = [...history.weeks, null];
  for (let i = 0; i < weeks.length; i++) {
    const w = weeks[i];
    // The decision to add a run is made at the start of a week, from the weeks
    // before it, and only into a week that may take one.
    const into = w ?? week;
    if (i > 0 && clean >= RAMP_CLEAN_WEEKS && sinceAdd >= RAMP_MIN_WEEKS_BETWEEN
        && runs < target && canAddRun(into)) {
      runs += 1;
      clean = 0;
      sinceAdd = 0;
    }
    if (!w) break;
    const outcome = w.outcome ?? weekOutcome(w);
    if (outcome === 'layoff') { runs = start; clean = 0; sinceAdd = Infinity; continue; }
    clean = outcome === 'clean' ? clean + 1 : outcome === 'reset' ? 0 : clean;
    sinceAdd += 1;
  }
  runs = Math.min(runs, target);

  const optional_run = budget.optional_run && runs >= 3
    && clean >= OPTIONAL_RUN_CLEAN_WEEKS && canAddRun(week);

  return {
    runs, target, start, clean_weeks: clean, optional_run,
    easy_erg: budget.easy_erg + (target - runs),
  };
}

/* ---------------------------------------------------- which tracks run --- */

export type TrackRole = 'key' | 'supporting' | 'optional';

export interface TrackSlot {
  track: Track;
  role: TrackRole;
  /** Position in the week. Lower is protected first when the week compresses. */
  rank: number;
  /**
   * How the slot runs this week, where it is not the track's own rung:
   * `strides` for Foundation's Easy run with strides, `light` for an
   * experienced racer's light Compromised in Foundation.
   */
  variant?: 'strides' | 'light';
}

/** What each phase protects first. The first two present are Key. */
const PROTECT_ORDER: Record<PhaseType, Track[]> = {
  foundation: ['long', 'quality', 'easy', 'compromised'],
  build: ['quality', 'long', 'compromised', 'easy'],
  specific: ['compromised', 'quality', 'long', 'easy'],
  peak: ['compromised', 'quality', 'long', 'easy'],
  taper: ['quality', 'compromised', 'long', 'easy'],
  race: ['quality', 'compromised', 'long', 'easy'],
};

/**
 * Which tracks run this week, in protected order, each Key, Supporting or
 * Optional.
 *
 * `phaseWeek` is the week's position in its phase (1-based). It decides the
 * 2-run Build alternation: Quality in the first Build week, then Compromised,
 * then Quality. Counted from the phase rather than the program, so the first
 * hard run of Build never depends on how long Foundation happened to be.
 */
export function tracksForWeek(
  count: number,
  phase: PhaseType,
  experienced: boolean,
  opts: { phaseWeek?: number; optionalRun?: boolean } = {},
): TrackSlot[] {
  const tracks: { track: Track; variant?: 'strides' | 'light' }[] = [];
  const phaseWeek = Math.max(1, opts.phaseWeek ?? 1);

  if (phase === 'race') {
    // The Pre-Race Primer, and the race.
    tracks.push({ track: 'quality' });
  } else if (count <= 2) {
    if (phase === 'foundation') tracks.push({ track: 'long' }, { track: 'easy', variant: 'strides' });
    else if (phase === 'build') {
      tracks.push({ track: 'long' }, { track: phaseWeek % 2 === 1 ? 'quality' : 'compromised' });
    } else if (phase === 'taper') tracks.push({ track: 'quality' }, { track: 'compromised' });
    else tracks.push({ track: 'long' }, { track: 'compromised' });
  } else {
    tracks.push({ track: 'long' }, { track: 'quality' });
    if (phase === 'foundation') {
      tracks.push(experienced
        ? { track: 'compromised', variant: 'light' }
        : { track: 'easy', variant: 'strides' });
    } else {
      tracks.push({ track: 'compromised' });
    }
    if (count >= 4 && phase !== 'taper') tracks.push({ track: 'easy' });
  }

  const order = PROTECT_ORDER[phase];
  const slots: TrackSlot[] = tracks
    .slice()
    .sort((a, b) => order.indexOf(a.track) - order.indexOf(b.track))
    .map((t, i) => ({
      track: t.track,
      role: i < 2 ? 'key' as const : 'supporting' as const,
      rank: i,
      ...(t.variant ? { variant: t.variant } : {}),
    }));

  if (opts.optionalRun && phase !== 'race') {
    slots.push({ track: 'easy', role: 'optional', rank: slots.length });
  }
  return slots;
}
