/**
 * Pace targets for running track sessions (docs/running-coach.md, "Pace
 * targets"). Replaces section 3 of docs/goals-and-pace-targets.md.
 *
 * Effort comes first. A pace is shown only once results support one, and it
 * follows results rather than a goal:
 *
 *   1. Effort only. RPE and a one-line cue.
 *   2. A range, once 3 comparable sessions fall in 28 days: their median,
 *      plus or minus 5 s/km, rounded to 5 s. A 5K benchmark unlocks a
 *      provisional range for threshold and 1K repeats before that.
 *   3. Earned updates. The range moves when the median of the latest 3
 *      changes by at least 1% at the same or lower RPE, at most once a week.
 *
 * Comparable is decided here, not by `comparable.ts`, whose distance bands
 * miss most threshold reps (a 6-minute rep at 5:00/km is 1,200 m) and return
 * one series where paces need one per type. Sessions compare when they are
 * the same type (tempo, threshold, 1K repeats, or compromised at one
 * distance), both fresh or both compromised, on the same surface, with an RPE
 * logged within 1 of the set's median and at least 2 full reps. Each session
 * counts once, at its median rep pace. Lighter weeks count.
 *
 * A goal never moves a target: nothing here reads one, except `goalCheck`,
 * which only puts the goal beside current fitness.
 *
 * Pure, with no Supabase or Deno imports.
 */
import type { RunDose } from '../../../packages/engine/src/dose.ts';
import {
  BENCHMARK_OFFSETS, EFFORT_CUES, PACE_BAND_SECONDS, PACE_EARNED_CHANGE, PACE_MIN_DAYS_BETWEEN_CHANGES,
  PACE_MIN_FULL_REPS, PACE_MIN_SESSIONS, PACE_REP_TOLERANCE, PACE_ROUND_SECONDS, PACE_RPE_TOLERANCE,
  PACE_WINDOW_DAYS, RACE_LEG_ALLOWANCE_SECONDS,
} from './running-config.ts';

/** What a session's running is compared as. */
export type PaceType = 'tempo' | 'threshold' | 'one_k' | `compromised_${number}` | 'easy';
export type Surface = 'treadmill' | 'outdoor';

/** One completed session's running, as the pace rules read it. */
export interface PaceSession {
  session_id: string;
  /** The athlete's local date it was done on. */
  date: string;
  type: PaceType;
  context: 'fresh' | 'compromised';
  /** Null when not logged; such a session never counts. */
  surface: Surface | null;
  rpe: number | null;
  /** The work reps, as logged: distance and time. */
  reps: { meters: number; seconds: number }[];
  /** The rep length prescribed, for which logged reps were full. */
  rep_meters?: number | null;
  rep_minutes?: number | null;
}

/** A comparison set, oldest first, each session at its median rep pace. */
export interface PaceSeries {
  type: PaceType;
  context: 'fresh' | 'compromised';
  surface: Surface;
  sessions: { session_id: string; date: string; pace: number; rpe: number }[];
}

export interface PaceTarget {
  /** `info` is a recent pace shown for information, never as a target. */
  stage: 'effort' | 'range' | 'info';
  rpe: string | null;
  cue: string;
  /** Seconds per km; `fast` is the lower number. */
  range?: { fast: number; slow: number };
  /** The same range as treadmill speed, slow to fast, in the athlete's unit. */
  speed?: { slow: number; fast: number; unit: 'mph' | 'kmh' };
  source?: 'comparable' | 'benchmark';
  /** "Estimated from your 5K", for a provisional range. */
  label?: string;
  /** Easy and Long: the most recent comparable pace, information only. */
  recent_pace?: number;
  /** Comparable sessions behind the range, in the window. */
  sessions?: number;
  /** Always said with a range: effort decides. */
  note?: string;
}

const RPE_WINS = 'If pace and effort disagree, effort wins: slow down.';

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const round5 = (n: number) => Math.round(n / PACE_ROUND_SECONDS) * PACE_ROUND_SECONDS;
const days = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/** The type a rung's session is compared as, from its kind and dose. */
export function sessionTypeOf(kind: string | undefined, dose: Pick<RunDose, 'rep_meters'>): PaceType | null {
  switch (kind) {
    case 'tempo': return 'tempo';
    case 'threshold': case 'threshold_mile': return 'threshold';
    case 'one_k': case 'one_k_race': case 'one_k_crisp': return 'one_k';
    case 'compromised': return `compromised_${dose.rep_meters ?? 0}`;
    case 'half_simulation': return 'compromised_1000';
    case 'easy': case 'easy_strides': case 'long': case 'run_walk': return 'easy';
    default: return null;
  }
}

/** Whether a logged rep is the length prescribed, within 15%. */
function isFullRep(rep: { meters: number; seconds: number }, s: PaceSession): boolean {
  if (rep.meters <= 0 || rep.seconds <= 0) return false;
  const near = (got: number, want: number) => Math.abs(got - want) <= want * PACE_REP_TOLERANCE;
  if (s.rep_meters) return near(rep.meters, s.rep_meters);
  if (s.rep_minutes) return near(rep.seconds, s.rep_minutes * 60);
  return true;
}

/** A session's median rep pace, in seconds per km, or null if it has too few full reps. */
function sessionPace(s: PaceSession): number | null {
  const full = s.reps.filter(r => isFullRep(r, s));
  if (full.length < PACE_MIN_FULL_REPS) return null;
  return median(full.map(r => r.seconds / (r.meters / 1000)));
}

/**
 * The comparison set for one type, context and surface: sessions with a
 * surface, an RPE and at least 2 full reps, whose RPE is within 1 of the
 * set's median. Fresh and compromised never mix, nor do treadmill and outdoor.
 */
export function comparablePaceSeries(
  sessions: PaceSession[],
  key: { type: PaceType; context: 'fresh' | 'compromised'; surface: Surface },
): PaceSeries {
  const candidates = sessions
    .filter(s => s.type === key.type && s.context === key.context && s.surface === key.surface
      && s.rpe != null)
    .map(s => ({ s, pace: sessionPace(s) }))
    .filter((c): c is { s: PaceSession; pace: number } => c.pace != null);
  const mid = candidates.length ? median(candidates.map(c => c.s.rpe!)) : 0;
  return {
    ...key,
    sessions: candidates
      .filter(c => Math.abs(c.s.rpe! - mid) <= PACE_RPE_TOLERANCE)
      .sort((a, b) => a.s.date.localeCompare(b.s.date) || a.s.session_id.localeCompare(b.s.session_id))
      .map(c => ({ session_id: c.s.session_id, date: c.s.date, pace: c.pace, rpe: c.s.rpe! })),
  };
}

/**
 * The range's centre as of `today`, folded over the series so it replays the
 * same way: set when 3 comparable sessions first fall in 28 days, moved when
 * the latest 3's median changes by 1% or more at the same or lower RPE, and
 * at most once a week. Null when the window holds fewer than 3.
 */
function earnedCentre(series: PaceSeries, today: string): { centre: number; count: number } | null {
  let centre: number | null = null;
  let setRpe = Infinity;
  let changed = '';
  const done = series.sessions.filter(s => s.date <= today);
  for (let i = 0; i < done.length; i++) {
    const inWindow = done.slice(0, i + 1).filter(s => days(s.date, done[i].date) < PACE_WINDOW_DAYS);
    if (inWindow.length < PACE_MIN_SESSIONS) continue;
    const latest = inWindow.slice(-PACE_MIN_SESSIONS);
    const med = median(latest.map(s => s.pace));
    const rpe = median(latest.map(s => s.rpe));
    if (centre == null) { centre = med; setRpe = rpe; changed = done[i].date; continue; }
    const moved = Math.abs(med - centre) / centre >= PACE_EARNED_CHANGE;
    if (moved && rpe <= setRpe && days(changed, done[i].date) >= PACE_MIN_DAYS_BETWEEN_CHANGES) {
      centre = med; setRpe = rpe; changed = done[i].date;
    }
  }
  const current = done.filter(s => days(s.date, today) < PACE_WINDOW_DAYS);
  if (centre == null || current.length < PACE_MIN_SESSIONS) return null;
  return { centre, count: current.length };
}

const KM_PER_MILE = 1.609344;
function speedOf(pace: number, unit: 'mph' | 'kmh'): number {
  const kmh = 3600 / pace;
  return Math.round((unit === 'mph' ? kmh / KM_PER_MILE : kmh) * 10) / 10;
}

function withSpeed(t: PaceTarget, surface: Surface, unit: 'mph' | 'kmh'): PaceTarget {
  if (!t.range || surface !== 'treadmill') return t;
  return { ...t, speed: { slow: speedOf(t.range.slow, unit), fast: speedOf(t.range.fast, unit), unit } };
}

const cueFor = (type: PaceType | null) =>
  type === 'one_k' ? EFFORT_CUES.one_k
  : type === 'tempo' || type === 'threshold' ? EFFORT_CUES.threshold
  : type?.startsWith('compromised_') ? EFFORT_CUES.compromised
  : EFFORT_CUES.easy;

/**
 * What a rung's session shows as its target: effort, a pace range, or (for
 * Easy and Long) a recent pace as information.
 *
 * `sessions` is the athlete's completed running, every type; `benchmark` the
 * latest 5K benchmark's pace. `surface` is the surface the athlete runs on
 * (their last choice); with none, the surface with more comparable sessions.
 */
export function paceTargetFor(
  rung: { kind?: string; dose: RunDose },
  sessions: PaceSession[],
  benchmark: { pace_seconds_per_km: number; date: string } | null,
  opts: { today: string; surface?: Surface | null; speedUnit?: 'mph' | 'kmh' },
): PaceTarget {
  const type = sessionTypeOf(rung.kind, rung.dose);
  const base: PaceTarget = { stage: 'effort', rpe: rung.dose.rpe ?? null, cue: cueFor(type) };
  const unit = opts.speedUnit ?? 'mph';
  if (!type || rung.dose.substitute) return base;

  const context = type.startsWith('compromised_') ? 'compromised' : 'fresh';
  const seriesOn = (surface: Surface) => comparablePaceSeries(sessions, { type, context, surface });
  const surface: Surface = opts.surface
    ?? (seriesOn('treadmill').sessions.length > seriesOn('outdoor').sessions.length ? 'treadmill' : 'outdoor');
  const series = seriesOn(surface);

  if (type === 'easy') {
    const last = series.sessions.at(-1);
    return last ? { ...base, stage: 'info', recent_pace: Math.round(last.pace) } : base;
  }
  // Compromised shows effort only until 3 comparable compromised sessions, and
  // only 1K runs unlock a pace.
  if (context === 'compromised' && type !== 'compromised_1000') return base;

  const earned = earnedCentre(series, opts.today);
  if (earned) {
    return withSpeed({
      ...base, stage: 'range', source: 'comparable', sessions: earned.count, note: RPE_WINS,
      range: { fast: round5(earned.centre - PACE_BAND_SECONDS), slow: round5(earned.centre + PACE_BAND_SECONDS) },
    }, surface, unit);
  }

  const offsets = type === 'one_k' ? BENCHMARK_OFFSETS.one_k
    : type === 'threshold' ? BENCHMARK_OFFSETS.threshold : null;
  if (benchmark && offsets) {
    return withSpeed({
      ...base, stage: 'range', source: 'benchmark', label: 'Estimated from your 5K', note: RPE_WINS,
      range: {
        fast: round5(benchmark.pace_seconds_per_km + offsets.min),
        slow: round5(benchmark.pace_seconds_per_km + offsets.max),
      },
    }, surface, unit);
  }
  return base;
}

/**
 * Race-leg pace as current fitness says it: the median of the latest 3
 * comparable compromised 1K runs when there are 3, otherwise the 1K repeat
 * median plus 15 s/km, marked as an estimate. Null with neither.
 *
 * Shared with the Progress card's projected finish, so the goal check and the
 * projection never disagree about the athlete's race legs.
 */
export function raceLegEstimate(sessions: PaceSession[], today: string):
  { pace: number; from: 'compromised' | 'repeats' } | null {
  const latest = (type: PaceType, context: 'fresh' | 'compromised') => {
    const best = (['outdoor', 'treadmill'] as Surface[])
      .map(surface => comparablePaceSeries(sessions, { type, context, surface }).sessions
        .filter(s => days(s.date, today) < PACE_WINDOW_DAYS && s.date <= today))
      .sort((a, b) => b.length - a.length)[0];
    return best.length >= PACE_MIN_SESSIONS ? median(best.slice(-PACE_MIN_SESSIONS).map(s => s.pace)) : null;
  };
  const compromised = latest('compromised_1000', 'compromised');
  if (compromised != null) return { pace: Math.round(compromised), from: 'compromised' };
  const repeats = latest('one_k', 'fresh');
  if (repeats != null) return { pace: Math.round(repeats + RACE_LEG_ALLOWANCE_SECONDS), from: 'repeats' };
  return null;
}

const clock = (secs: number) => `${Math.floor(secs / 60)}:${String(Math.round(secs % 60)).padStart(2, '0')}`;

/**
 * The goal beside current fitness: "Your fitness points to about 5:25 race
 * legs. Your goal is 5:00." Information only — a goal never changes a target.
 */
export function goalCheck(goalPace: number | null, sessions: PaceSession[], today: string):
  { estimate: number; goal: number; from: 'compromised' | 'repeats'; text: string } | null {
  if (!goalPace) return null;
  const leg = raceLegEstimate(sessions, today);
  if (!leg) return null;
  const how = leg.from === 'repeats' ? ' (estimated from your 1K repeats)' : '';
  return {
    estimate: leg.pace, goal: goalPace, from: leg.from,
    text: `Your fitness points to about ${clock(leg.pace)} race legs${how}. Your goal is ${clock(goalPace)}.`,
  };
}
