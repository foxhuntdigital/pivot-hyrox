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
import type { RunDose } from '../../../packages/engine/src/dose.ts';
import { trackWeekStimuli, type PhaseType, type StimulusTarget } from './periodization.ts';
import {
  EASY_START_POSITION, ERG_ADDON_AT, EXTENSION_CAPS, LIGHTER_EVERY_WEEKS, LIGHTER_LONG_FRACTION,
  LONG_BUILD_BELOW_CEILING, LONG_CEILING_MINUTES, LONG_MIN_MINUTES, LONG_PEAK_FRACTION,
  LONG_TAPER_FRACTION, MAX_SESSIONS_PER_WEEK, MINUTES_PER_KM_ESTIMATE, NO_EQUIPMENT_STATION,
  NO_HISTORY_FRACTION, OPTIONAL_RUN_AT, OPTIONAL_RUN_CLEAN_WEEKS, PHASE_CHANGE_LIMIT,
  RAMP_CLEAN_WEEKS, RAMP_MIN_WEEKS_BETWEEN, RUNNER_LEVEL_AT, RUNNING_INPUT_DEFAULTS,
  SESSION_TABLE, SPACING_ADVICE, STATIONS, STRENGTH_CAP_BY_PHASE, TAPER_MAX_RUNS,
  ERG_ADDON_MINUTES, RACE_WEEK_EASY_MINUTES, type StationOption,
} from './running-config.ts';
import LADDERS from '../../../data/running-ladders.json' with { type: 'json' };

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

/** Whether a requirement is one only the running coach writes. */
export function isRunningStimulus(stimulus: string): boolean {
  return stimulus.startsWith('track_') || stimulus === LOW_IMPACT_AEROBIC
    || stimulus === EASY_AEROBIC || stimulus === 'optional_run';
}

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

/* ------------------------------------------------------------- rungs --- */

/** Where a track stands between sessions (`run_track_state`, one row per track). */
export interface TrackState {
  track: Track;
  /** The phase `position` is a position in. Null before the first session. */
  phase: PhaseType | null;
  /**
   * Index into that phase's ladder. -1 is the reduced entry rung of a phase
   * entered behind schedule; past the last index is the longer-plan extension.
   * Unused by Long, which moves in minutes.
   */
  position: number;
  /** Long only: the next Long run in minutes, before the phase caps it. */
  long_minutes: number | null;
  consecutive_misses: number;
  status: 'active' | 'paused';
}

/** What the athlete has actually run, for the caps that read it. */
export interface TrackHistory {
  /** The longest completed run in the last 30 days, in minutes. */
  longest_30d_minutes: number | null;
  /** The longest completed run in this program, in minutes. */
  longest_block_minutes: number | null;
  /**
   * The last full (not lighter, not reduced) completed session on each hard
   * track: its hard running in minutes, and in metres where it was measured
   * in distance.
   */
  last_full: Partial<Record<Track, { hard_minutes: number; meters: number }>>;
}

export interface WeekContext {
  phase: PhaseType;
  /** This week's position in its phase, 1-based. */
  phaseWeek: number;
  /** This week's position in the program, 1-based. Rotates stations. */
  programWeek: number;
  lighter: boolean;
  /** The program's first phase. A plan that starts later is a shorter plan. */
  firstPhase: PhaseType;
  profile: RunningProfile;
  /** The athlete's equipment, for the compromised station. */
  equipment: string[];
  /**
   * The program was planned before the running tracks and no track has a
   * state yet: its tracks start from the last 30 days of completed runs.
   */
  cutover: boolean;
}

/**
 * The engine's eligibility for this athlete, for a template at a dose: the
 * dose is part of the question, because it sets the session's intensity and
 * marks it as a running coach rung.
 */
export type CanUse = (templateId: string, dose?: Omit<RunDose, 'label'>) => boolean;

/** Why the week's rung is the one it is. */
export type RungReason =
  | 'RUN_START'
  | 'RUN_CURRENT'
  | 'RUN_PHASE_ENTRY'
  | 'RUN_PHASE_ENTRY_REDUCED'
  | 'RUN_EXTENDED'
  | 'RUN_HOLD_LIGHTER_WEEK'
  | 'RUN_CALENDAR'
  | 'RUN_WALK_START';

export interface TrackRung {
  track: Track;
  role: TrackRole;
  rank: number;
  rung_id: string;
  template_id: string;
  dose: RunDose;
  reason_code: RungReason;
  /** One line of spacing advice. Never a day. */
  advice: string;
  /** The ladder position this rung is on: what `advanceTrack` moves from. */
  phase: PhaseType;
  position: number;
}

interface LadderRung {
  id: string;
  templates: string[];
  kind: string;
  dose: Omit<RunDose, 'label'> & { minutes?: number; strides?: boolean };
}

const CALENDAR_PHASES: PhaseType[] = ['peak', 'taper', 'race'];

export type RunnerLevel = 'new' | 'regular' | 'high';

export function runnerLevel(profile: RunningProfile): RunnerLevel {
  const runs = resolvedInputs(profile).current_runs_per_week;
  return runs >= RUNNER_LEVEL_AT.high ? 'high' : runs >= RUNNER_LEVEL_AT.regular ? 'regular' : 'new';
}

/** The ladder a hard track climbs in a phase, or null where it does not run. */
export function ladderFor(
  track: 'quality' | 'compromised',
  phase: PhaseType,
  profile: RunningProfile,
): LadderRung[] | null {
  const level = runnerLevel(profile);
  const experienced = isExperiencedRacer(profile);
  const q = LADDERS.quality as Record<string, LadderRung[]>;
  const c = LADDERS.compromised as Record<string, LadderRung[]>;
  if (track === 'quality') {
    if (phase === 'foundation' && level === 'new') return q.foundation_new_runner;
    if (phase === 'build' && level === 'new') return q.build_new_runner;
    return q[phase] ?? null;
  }
  if (phase === 'foundation') return c.foundation_light;
  if ((phase === 'build' || phase === 'specific') && experienced) return c[`${phase}_experienced`];
  return c[phase] ?? null;
}

const perRepMinutes = (d: { rep_minutes?: number; rep_meters?: number }) =>
  d.rep_minutes ?? ((d.rep_meters ?? 0) / 1000) * MINUTES_PER_KM_ESTIMATE;

/** The hard running in a dose, in minutes and in metres. */
export function hardRunning(dose: Pick<RunDose, 'reps' | 'rep_minutes' | 'rep_meters'>) {
  const reps = dose.reps ?? 0;
  return { hard_minutes: reps * perRepMinutes(dose), meters: reps * (dose.rep_meters ?? 0) };
}

/**
 * Reps held to 25% above the athlete's last full session on the track, or to
 * 60% of the rung with nothing to go on. Never more than the rung asks for.
 */
function limitedReps(
  track: 'quality' | 'compromised', dose: LadderRung['dose'],
  last: { hard_minutes: number; meters: number } | undefined,
): number {
  const reps = dose.reps ?? 1;
  if (!last) return Math.max(1, Math.round(reps * NO_HISTORY_FRACTION));
  const per = track === 'compromised' ? (dose.rep_meters ?? 0) : perRepMinutes(dose);
  const had = track === 'compromised' ? last.meters : last.hard_minutes;
  if (!per || !had) return Math.max(1, Math.round(reps * NO_HISTORY_FRACTION));
  return Math.max(1, Math.min(reps, Math.floor((had * PHASE_CHANGE_LIMIT) / per)));
}

/** One more repetition a week past the top of a ladder, up to the caps. */
function extendedReps(track: 'quality' | 'compromised', rung: LadderRung, extra: number): number {
  const reps = (rung.dose.reps ?? 1) + Math.max(0, extra - 1);
  if (track === 'compromised') return Math.min(reps, EXTENSION_CAPS.compromised_rounds);
  if (rung.kind.startsWith('one_k')) return Math.min(reps, EXTENSION_CAPS.one_k_reps);
  const per = perRepMinutes(rung.dose);
  const cap = per ? Math.floor(EXTENSION_CAPS.threshold_minutes / per) : reps;
  return Math.max(rung.dose.reps ?? 1, Math.min(reps, cap));
}

const distanceLabel = (m: number) => (m === 1000 ? '1K' : m === 1609 ? '1 mile' : `${m} m`);

function labelFor(kind: string, d: Partial<RunDose>): string {
  const reps = d.reps ?? 0;
  switch (kind) {
    case 'tempo': return `Tempo ${reps}x${d.rep_minutes} min`;
    case 'threshold': return `Threshold ${reps}x${d.rep_minutes} min`;
    case 'threshold_mile': return `Threshold ${reps}x1 mile`;
    case 'one_k': return `${reps}x1K`;
    case 'one_k_race': return `${reps}x1K at race effort`;
    case 'one_k_crisp': return `${reps}x1K, crisp`;
    case 'compromised': return `${reps} x (station + ${distanceLabel(d.rep_meters ?? 0)})`;
    case 'half_simulation': return 'Half simulation: 4 x (1K + station)';
    case 'primer': return 'Pre-Race Primer 20';
    case 'easy_strides': return `Easy ${d.minutes} min + strides`;
    case 'run_walk': return 'Run-walk 10 x (2 min run, 1 min walk)';
    case 'long': return `Long run ${d.minutes} min`;
    default: return `Easy ${d.minutes} min`;
  }
}

/**
 * The station this week's compromised rounds open with: rotated a week at a
 * time through what the athlete has, early stations only in Foundation,
 * lighter weeks and Taper, and 15 air squats when nothing else is available.
 */
export function stationFor(week: WeekContext): StationOption {
  const early = week.phase === 'foundation' || week.phase === 'taper' || week.lighter;
  const kit = new Set(week.equipment);
  const options = STATIONS.filter(s => (!s.heavy || !early) && s.equipment.some(e => kit.has(e)));
  if (!options.length) return NO_EQUIPMENT_STATION;
  return options[(week.programWeek - 1) % options.length];
}

function adviceFor(track: Track, kind: string, profile: RunningProfile): string {
  const easy = track === 'easy' || kind === 'easy_strides';
  if (easy) {
    return (profile.doubles_per_week ?? 0) > 0 && profile.load_capacity !== 1
      ? `${SPACING_ADVICE.easy} ${SPACING_ADVICE.doubles}`
      : SPACING_ADVICE.easy;
  }
  return track === 'long' ? SPACING_ADVICE.long : SPACING_ADVICE.hard;
}

/**
 * The week's rung on one track: the template, its dose and why.
 *
 * Positions are per phase. A phase change enters the new phase's first rung,
 * reduced by the 25% rule when the athlete did not reach the last rung of the
 * phase before, or when the plan starts after Foundation with nothing to go
 * on. A lighter week takes one repetition or round off (Long, 80% of the
 * block's longest) and does not move the track. Peak, Taper and Race week
 * follow the calendar and never step up to catch up.
 *
 * `canUse` is the engine's eligibility for this athlete; the first eligible
 * template the week has not already used is taken, so two runs in one week
 * never share a template. Null when no template on the rung is possible.
 */
export function rungForWeek(
  slot: TrackSlot,
  state: TrackState | null,
  week: WeekContext,
  history: TrackHistory,
  opts: { canUse: CanUse; used?: Set<string> },
): TrackRung | null {
  const pick = (ids: string[], dose?: Omit<RunDose, 'label'>) =>
    ids.find(id => opts.canUse(id, dose) && !opts.used?.has(id)) ?? null;
  const done = (rung: { id: string; kind: string }, template_id: string | null,
    dose: Omit<RunDose, 'label'>, reason: RungReason, position: number): TrackRung | null => {
    if (!template_id) return null;
    return {
      track: slot.track, role: slot.role, rank: slot.rank,
      rung_id: rung.id, template_id,
      dose: { ...dose, label: labelFor(rung.kind, dose) },
      reason_code: reason,
      advice: adviceFor(slot.track, rung.kind, week.profile),
      phase: week.phase, position,
    };
  };
  const { profile } = week;
  const level = runnerLevel(profile);

  if (slot.track === 'long') return longRung(slot, state, week, history, pick, done, level);
  if (slot.track === 'easy') {
    const ladder = LADDERS.easy;
    const start = EASY_START_POSITION[level];
    const position = Math.min(ladder.minutes.length - 1, Math.max(0, state?.position ?? start));
    const minutes = ladder.minutes[position];
    const strides = slot.variant === 'strides';
    const ids = strides ? ladder.strides_templates
      : slot.role === 'optional' ? ladder.optional_templates : ladder.templates;
    const dose = { minutes, rpe: '3-4', ...(strides ? { strides: true } : {}) };
    return done({ id: `easy.${minutes}${strides ? '.strides' : ''}`, kind: strides ? 'easy_strides' : 'easy' },
      pick(ids, dose), dose, state ? 'RUN_CURRENT' : 'RUN_START', position);
  }

  const track = slot.track;
  const ladder = ladderFor(track, week.phase, profile);
  if (!ladder?.length) return null;

  // Where on this phase's ladder, and why.
  let position: number;
  let reason: RungReason;
  if (CALENDAR_PHASES.includes(week.phase)) {
    position = 0;
    reason = 'RUN_CALENDAR';
  } else if (state && state.phase === week.phase) {
    position = state.position;
    reason = position >= ladder.length ? 'RUN_EXTENDED' : 'RUN_CURRENT';
  } else if (state?.phase) {
    const before = ladderFor(track, state.phase, profile);
    const behind = !!before?.length && state.position < before.length - 1;
    position = behind ? -1 : 0;
    reason = behind ? 'RUN_PHASE_ENTRY_REDUCED' : 'RUN_PHASE_ENTRY';
  } else {
    // No state: the track's first week. Where its ladder starts, unless the
    // plan began after Foundation (a shorter plan) or predates the tracks;
    // both start reduced, from the athlete's recent runs or at 60%.
    const reduced = week.firstPhase !== 'foundation' || week.cutover;
    position = reduced ? -1 : 0;
    reason = reduced ? 'RUN_PHASE_ENTRY_REDUCED' : 'RUN_START';
  }

  const rung = ladder[Math.max(0, Math.min(position, ladder.length - 1))];
  const dose: LadderRung['dose'] = { ...rung.dose };
  if (position === -1) dose.reps = limitedReps(track, rung.dose, history.last_full[track]);
  if (position >= ladder.length) dose.reps = extendedReps(track, rung, position - (ladder.length - 1));
  if (reason === 'RUN_CALENDAR' && dose.reps != null && history.last_full[track]) {
    // Scaled to the last completed work: a calendar rung never steps up more
    // than the 25% rule allows from it.
    dose.reps = limitedReps(track, rung.dose, history.last_full[track]);
  }
  if (week.lighter && dose.reps != null) {
    dose.reps = Math.max(1, dose.reps - 1);
    reason = 'RUN_HOLD_LIGHTER_WEEK';
  }

  if (track === 'compromised') dose.station = toStation(stationFor(week));
  let template_id: string | null;
  if (rung.kind === 'half_simulation') {
    // The simulation is its own stations; only its effort is set. Its fallback
    // is a station-and-1K session, which takes the week's station.
    const simDose = { rpe: dose.rpe };
    template_id = pick(rung.templates.slice(0, 1), simDose);
    if (template_id) return done(rung, template_id, simDose, reason, position);
    template_id = pick(rung.templates.slice(1), dose);
  } else {
    template_id = pick(rung.templates, dose);
  }
  return done(rung, template_id, dose, reason, position);
}

const toStation = (s: StationOption) => ({
  exercise_id: s.exercise_id, prescription_type: s.prescription_type,
  quantity: s.quantity, quantity_unit: s.quantity_unit, intensity_note: s.intensity_note,
});

/** The templates a rung may be run on, in preference order. */
export function rungTemplates(track: Track, rungId: string, optional = false): string[] {
  if (track === 'long') {
    return rungId === LADDERS.long.run_walk.id ? LADDERS.long.run_walk.templates : LADDERS.long.templates;
  }
  if (track === 'easy') {
    if (rungId.endsWith('.strides')) return LADDERS.easy.strides_templates;
    return optional ? LADDERS.easy.optional_templates : LADDERS.easy.templates;
  }
  const ladders = (LADDERS as Record<string, any>)[track] as Record<string, LadderRung[]>;
  for (const ladder of Object.values(ladders)) {
    const rung = ladder.find(r => r.id === rungId);
    if (rung) return rung.templates;
  }
  return [];
}

/** The Long run's minutes for the week. */
export function longMinutes(
  state: TrackState | null, week: WeekContext, history: TrackHistory, level: RunnerLevel,
): number {
  const ceiling = LONG_CEILING_MINUTES[level];
  const phaseCap = week.phase === 'build' ? ceiling - LONG_BUILD_BELOW_CEILING : ceiling;
  const initial = Math.min(ceiling,
    Math.max(LONG_MIN_MINUTES, week.profile.longest_recent_run_minutes ?? LONG_MIN_MINUTES));
  const current = state?.long_minutes ?? initial;
  const blockMax = history.longest_block_minutes ?? current;

  if (week.phase === 'peak') return Math.round(blockMax * LONG_PEAK_FRACTION);
  if (week.phase === 'taper') return Math.round(blockMax * LONG_TAPER_FRACTION);
  if (week.lighter) return Math.round(blockMax * LIGHTER_LONG_FRACTION);

  let minutes = Math.min(phaseCap, current);
  // Never more than 10% past the longest run of the last 30 days.
  if (history.longest_30d_minutes != null) {
    minutes = Math.min(minutes, Math.max(LONG_MIN_MINUTES, Math.floor(history.longest_30d_minutes * 1.1)));
  }
  return minutes;
}

/** The next Long run after one is completed: the smaller of 5 minutes or 10% more. */
export function nextLongMinutes(longest30d: number): number {
  return longest30d + Math.min(5, Math.floor(longest30d * 0.1));
}

function longRung(
  slot: TrackSlot, state: TrackState | null, week: WeekContext, history: TrackHistory,
  pick: (ids: string[], dose?: Omit<RunDose, 'label'>) => string | null,
  done: (rung: { id: string; kind: string }, t: string | null, d: Omit<RunDose, 'label'>,
    r: RungReason, p: number) => TrackRung | null,
  level: RunnerLevel,
): TrackRung | null {
  const recent = Math.max(week.profile.longest_recent_run_minutes ?? 0, history.longest_30d_minutes ?? 0);
  // A new runner who cannot yet run 20 minutes starts on run-walk.
  if (level === 'new' && state?.long_minutes == null && recent < LONG_MIN_MINUTES) {
    const rw = LADDERS.long.run_walk;
    return done(rw, pick(rw.templates, {}), {}, 'RUN_WALK_START', 0);
  }
  const minutes = longMinutes(state, week, history, level);
  const reason: RungReason = CALENDAR_PHASES.includes(week.phase) ? 'RUN_CALENDAR'
    : week.lighter ? 'RUN_HOLD_LIGHTER_WEEK' : state ? 'RUN_CURRENT' : 'RUN_START';
  // An experienced racer's Foundation strides ride on the end of the Long run.
  const strides = week.phase === 'foundation' && isExperiencedRacer(week.profile);
  const dose = { minutes, rpe: '3-4', ...(strides ? { strides: true } : {}) };
  return done({ id: `long.${minutes}`, kind: 'long' }, pick(LADDERS.long.templates, dose),
    dose, reason, minutes);
}

/* ----------------------------------------------------------- the plan --- */

/** The stimulus an optional session is queued under: it matches no requirement. */
export const OPTIONAL_STIMULUS = 'optional_run';

/**
 * A session the running coach decided on, ready to queue: a track rung, or an
 * optional extra (the erg add-on, race week's easy session).
 */
export interface PlannedTrackSession {
  template_id: string;
  /** The stimulus it fills, or `OPTIONAL_STIMULUS` for an optional one. */
  stimulus_type: string;
  track: Track | null;
  rung_id: string | null;
  dose: RunDose;
  role: TrackRole;
  advice: string;
  reason_code: RungReason | null;
}

export interface RunningWeekPlan {
  budget: SessionBudget;
  count: RunCount;
  slots: TrackSlot[];
  rungs: TrackRung[];
  /** Track and optional sessions to queue, in protected order. */
  sessions: PlannedTrackSession[];
  /** The week's stimulus requirements (`trackWeekStimuli`). */
  requirements: StimulusTarget[];
  /** Tracks the week owes but no template could serve. */
  unfilled: Track[];
}

/**
 * The running coach's whole decision for one week: how many runs, which
 * tracks, the rung on each, and what the week owes. Pure, so the same inputs
 * always plan the same week.
 */
export function planRunningWeek(args: {
  profile: RunningProfile;
  week: WeekContext;
  history: TrackHistory;
  /** The program's finished weeks under the tracks, oldest first. */
  runWeeks: (RunWeek & { outcome?: WeekOutcome })[];
  states: Partial<Record<Track, TrackState>>;
  /** The engine's eligibility for this athlete, by template id and dose. */
  canUse: CanUse;
  /** Easy erg templates the athlete can do, in preference order, for the add-on. */
  ergTemplates: string[];
}): RunningWeekPlan {
  const { profile, week, history, states } = args;
  const budget = weeklySessionBudget(profile, week.phase);
  const count = runCountThisWeek(profile, {
    weeks: args.runWeeks, week: { phase: week.phase, lighter: week.lighter }, budget,
  });
  const slots = tracksForWeek(count.runs, week.phase, isExperiencedRacer(profile), {
    phaseWeek: week.phaseWeek, optionalRun: count.optional_run,
  });

  const used = new Set<string>();
  const rungs: TrackRung[] = [];
  const unfilled: Track[] = [];
  for (const slot of slots) {
    const rung = rungForWeek(slot, states[slot.track] ?? null, week, history,
      { canUse: args.canUse, used });
    if (!rung) { if (slot.role !== 'optional') unfilled.push(slot.track); continue; }
    used.add(rung.template_id);
    rungs.push(rung);
  }

  const sessions: PlannedTrackSession[] = rungs.map(r => ({
    template_id: r.template_id,
    stimulus_type: r.role === 'optional' ? OPTIONAL_STIMULUS : TRACK_STIMULUS[r.track],
    track: r.track, rung_id: r.rung_id, dose: r.dose, role: r.role,
    advice: r.advice, reason_code: r.reason_code,
  }));

  // Optional extras: never owed, ranked last, and skipping one changes nothing.
  if (budget.erg_addon) {
    const id = args.ergTemplates.find(t => !used.has(t));
    if (id) {
      used.add(id);
      sessions.push({
        template_id: id, stimulus_type: OPTIONAL_STIMULUS, track: null, rung_id: null,
        dose: { minutes: ERG_ADDON_MINUTES.max, rpe: '3-4', label: `Easy erg ${ERG_ADDON_MINUTES.max} min, after strength` },
        role: 'optional', advice: SPACING_ADVICE.easy, reason_code: null,
      });
    }
  }
  if (budget.race_week_easy) {
    const id = LADDERS.easy.optional_templates.find(t => args.canUse(t, { minutes: 20 }) && !used.has(t))
      ?? args.ergTemplates.find(t => !used.has(t));
    if (id) {
      sessions.push({
        template_id: id, stimulus_type: OPTIONAL_STIMULUS, track: null, rung_id: null,
        dose: { minutes: RACE_WEEK_EASY_MINUTES.max, rpe: '3', label: `Easy ${RACE_WEEK_EASY_MINUTES.max} min, run or erg` },
        role: 'optional', advice: SPACING_ADVICE.easy, reason_code: null,
      });
    }
  }

  const requirements = trackWeekStimuli({
    slots: slots.filter(s => s.role !== 'optional'),
    stimulusFor: t => TRACK_STIMULUS[t as Track],
    strength: budget.strength,
    easyErg: count.easy_erg,
    easyAerobicFirst: budget.easy_aerobic_first,
  });

  return { budget, count, slots, rungs, sessions, requirements, unfilled };
}
