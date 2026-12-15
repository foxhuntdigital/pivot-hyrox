/**
 * The athlete's targets, and the arithmetic that keeps them honest.
 *
 * A HYROX finish is eight 1 km runs, eight stations, and the Roxzone between
 * them. A finish time and a run pace together therefore imply a station time,
 * and that is the check that matters: "1:00:00 with 5:00 run legs" leaves
 * twenty minutes for every station and every transition, which nobody who
 * runs 5:00 legs does. The split preview shows that, and it is why an
 * impossible pair cannot be saved.
 *
 * Pure, so it runs under node:test and is the one place both the settings page
 * and onboarding take their numbers from.
 */

import { paceLabel } from '../lib/speed.ts';

/** Eight runs of 1 km each. */
export const RUN_LEGS = 8;
export const STATIONS = 8;

/**
 * How much faster fresh repeats need to be than race legs.
 *
 * Every race leg starts straight off a station, so it is run tired. The same
 * figure for every athlete, on purpose (product decision, Dec 2026). The
 * settings page explains it in a note.
 */
export const TIRED_LEGS_ALLOWANCE = 15;

/** Roxzone, when the athlete has not set their own: 8% of the finish time. */
const ROXZONE_SHARE = 0.08;
/** A finish time implies roughly this share spent running, for a suggested pace. */
const RUN_SHARE = 0.53;
/** Under this per station the goal is beyond what anyone does. */
const MIN_STATION_SECONDS = 120;

/** The bounds migration 0029 enforces. Mirrored so the screen says why first. */
export const FINISH_RANGE = { min: 40 * 60, max: 4 * 3600 };
export const PACE_RANGE = { min: 150, max: 600 };
export const ROXZONE_RANGE = { min: 60, max: 1800 };

export interface Goals {
  finish_seconds: number | null;
  run_pace_seconds_per_km: number | null;
  roxzone_seconds: number | null;
}

export const NO_GOALS: Goals = {
  finish_seconds: null, run_pace_seconds_per_km: null, roxzone_seconds: null,
};

const round5 = (s: number) => Math.round(s / 5) * 5;

function digitsOnly(parts: string[]): boolean {
  return parts.every(p => /^\d+$/.test(p));
}

/**
 * A finish time as typed. "1:15:00", "1:15" and "75" all mean 75 minutes.
 *
 * Two parts are hours and minutes when the first is a plausible hour count,
 * because nobody finishes a HYROX in 1 minute 15. Otherwise minutes and
 * seconds ("75:30"). Null for anything else, including the empty string.
 */
export function parseFinish(text: string): number | null {
  const parts = text.trim().split(':');
  if (!parts[0] || !digitsOnly(parts)) return null;
  const n = parts.map(Number);
  if (n.length === 3) {
    if (n[1] > 59 || n[2] > 59) return null;
    return n[0] * 3600 + n[1] * 60 + n[2];
  }
  if (n.length === 2) {
    if (n[1] > 59) return null;
    return n[0] <= 4 ? n[0] * 3600 + n[1] * 60 : n[0] * 60 + n[1];
  }
  if (n.length === 1) return n[0] * 60;
  return null;
}

/**
 * A pace per km as typed. "5:00", "5" and "500" all mean five minutes.
 *
 * Three or more bare digits read as minutes then seconds, because that is
 * what a number pad without a colon key produces.
 */
export function parsePace(text: string): number | null {
  const parts = text.trim().split(':');
  if (!parts[0] || !digitsOnly(parts)) return null;
  if (parts.length === 2) {
    const [m, s] = parts.map(Number);
    return s > 59 ? null : m * 60 + s;
  }
  if (parts.length === 1) {
    const raw = parts[0];
    if (raw.length >= 3) {
      const s = Number(raw.slice(-2));
      return s > 59 ? null : Number(raw.slice(0, -2)) * 60 + s;
    }
    return Number(raw) * 60;
  }
  return null;
}

/** Seconds → "1:15:00". */
export function formatFinish(seconds: number): string {
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${h}:${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

/** Seconds → "40:00" or "1:02:30" when over an hour. */
export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s >= 3600) return formatFinish(s);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** The Roxzone estimate for a finish time, to the nearest 5 seconds. */
export function roxzoneEstimate(finishSeconds: number): number {
  return round5(finishSeconds * ROXZONE_SHARE);
}

/** The run pace a finish time suggests, for when the athlete leaves it blank. */
export function suggestedPace(finishSeconds: number): number {
  return round5((finishSeconds * RUN_SHARE) / RUN_LEGS);
}

/** The fresh repeat pace a race-leg goal needs. 5:00 → 4:45. */
export function repeatPace(racePace: number): number {
  return racePace - TIRED_LEGS_ALLOWANCE;
}

export interface Split {
  runs: number;
  roxzone: number;
  /** Whether `roxzone` is the athlete's own figure or the estimate. */
  roxzone_estimated: boolean;
  stations: number;
  per_station: number;
}

/** How a finish time divides, given a run pace. Null without both. */
export function splitOf(goals: Goals): Split | null {
  const { finish_seconds: finish, run_pace_seconds_per_km: pace } = goals;
  if (finish == null || pace == null) return null;
  const runs = pace * RUN_LEGS;
  const roxzone = goals.roxzone_seconds ?? roxzoneEstimate(finish);
  const stations = finish - runs - roxzone;
  return {
    runs,
    roxzone,
    roxzone_estimated: goals.roxzone_seconds == null,
    stations,
    per_station: stations / STATIONS,
  };
}

/** What is wrong with a set of targets, in the athlete's terms, or null. */
export function goalProblem(goals: Goals): string | null {
  const { finish_seconds: finish, run_pace_seconds_per_km: pace, roxzone_seconds: rox } = goals;
  if (finish != null && (finish < FINISH_RANGE.min || finish > FINISH_RANGE.max)) {
    return 'Finish time should be between 40:00 and 4:00:00.';
  }
  if (pace != null && (pace < PACE_RANGE.min || pace > PACE_RANGE.max)) {
    return 'Run pace should be between 2:30 and 10:00 per km.';
  }
  if (rox != null && (rox < ROXZONE_RANGE.min || rox > ROXZONE_RANGE.max)) {
    return 'Roxzone time should be between 1:00 and 30:00.';
  }
  const split = splitOf(goals);
  if (split && split.per_station < MIN_STATION_SECONDS) {
    return split.stations <= 0
      ? 'At that pace the runs alone take longer than your finish time.'
      : `That leaves ${formatDuration(split.stations)} for all eight stations. `
        + 'Try a slower run pace or a longer finish time.';
  }
  return null;
}

/** Whether two sets of targets say the same thing. */
export function sameGoals(a: Goals, b: Goals): boolean {
  return a.finish_seconds === b.finish_seconds
    && a.run_pace_seconds_per_km === b.run_pace_seconds_per_km
    && a.roxzone_seconds === b.roxzone_seconds;
}

/* ── the form, as typed ─────────────────────────────────────────────── */

/** What is in the three fields, as typed. */
export interface TargetsText {
  finish: string;
  pace: string;
  roxzone: string;
}

export const EMPTY_TARGETS_TEXT: TargetsText = { finish: '', pace: '', roxzone: '' };

/** The fields for a stored set of targets. */
export function targetsText(goals: Goals): TargetsText {
  return {
    finish: goals.finish_seconds != null ? formatFinishText(goals.finish_seconds) : '',
    pace: goals.run_pace_seconds_per_km != null ? paceLabel(goals.run_pace_seconds_per_km) : '',
    roxzone: goals.roxzone_seconds != null ? formatDuration(goals.roxzone_seconds) : '',
  };
}

function formatFinishText(s: number): string {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

/** Roxzone is typed as m:ss, the same shape as a pace. */
const parseRoxzone = (s: string) => parsePace(s);

/**
 * What the fields say, and whether they can be saved.
 *
 * `unreadable` is set when a field has text that is not a time. That is a
 * different thing from blank, which is a choice. With `withFinish` false (no
 * race), the finish time and Roxzone are passed through as `kept`, because a
 * block has no race to finish, and the athlete's target for the next race
 * should not be thrown away by a screen that does not show it.
 */
export function draftGoals(text: TargetsText, withFinish: boolean, kept: Goals): {
  goals: Goals;
  problem: string | null;
} {
  const read = (raw: string, parse: (s: string) => number | null) => {
    if (!raw.trim()) return { value: null, bad: false };
    const value = parse(raw);
    return { value, bad: value === null };
  };
  const finish = withFinish ? read(text.finish, parseFinish) : { value: kept.finish_seconds, bad: false };
  const pace = read(text.pace, parsePace);
  const rox = withFinish ? read(text.roxzone, parseRoxzone) : { value: kept.roxzone_seconds, bad: false };
  const goals: Goals = {
    finish_seconds: finish.value,
    run_pace_seconds_per_km: pace.value,
    roxzone_seconds: rox.value,
  };
  if (finish.bad) return { goals, problem: 'Enter the finish time like 1:15:00.' };
  if (pace.bad) return { goals, problem: 'Enter the run pace like 5:00.' };
  if (rox.bad) return { goals, problem: 'Enter the Roxzone time like 6:00.' };
  // A block shows only the pace, so it is judged on the pace alone.
  return {
    goals,
    problem: goalProblem(withFinish ? goals : { ...goals, finish_seconds: null }),
  };
}
