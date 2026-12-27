/**
 * The running coach's tunable values, in one place (docs/running-coach.md,
 * "Settings that need coaching sign-off").
 *
 * These are starting values from coaching judgement, not measured ones. They
 * live here so a coach's ruling changes one file and no planner logic.
 *
 * Kept free of Supabase and Deno so Node tests and the app can read it.
 */

/**
 * What the planner assumes for an athlete who has not answered the running
 * inputs (migration 0031). Conservative on purpose: five days and two runs is
 * a week most athletes can hold, and no doubles means nothing is planned into
 * a day the athlete never offered. The app's confirm prompt offers the same
 * numbers (apps/mobile/src/data/runningInputs.ts).
 */
export const RUNNING_INPUT_DEFAULTS = {
  training_days_per_week: 5,
  doubles_per_week: 0,
  current_runs_per_week: 2,
} as const;

/** Training days plus doubles never budget more than this many sessions. */
export const MAX_SESSIONS_PER_WEEK = 7;

/**
 * Runs, strength and easy erg sessions by sessions available, as ceilings.
 * `weakness` is the row for an athlete who marked Running speed as needing
 * work; where it is absent the plain row applies.
 *
 * At 4 and 5 sessions a running weakness does not add a planned run. It adds
 * an Optional one (`OPTIONAL_RUN_AT`), because a run never replaces a strength
 * session.
 */
export const SESSION_TABLE: Record<number, {
  runs: number; strength: number; easy_erg: number;
  weakness?: { runs: number; strength: number; easy_erg: number };
}> = {
  3: { runs: 2, strength: 1, easy_erg: 0 },
  4: { runs: 3, strength: 1, easy_erg: 0 },
  5: { runs: 3, strength: 2, easy_erg: 0 },
  6: { runs: 3, strength: 2, easy_erg: 1, weakness: { runs: 4, strength: 2, easy_erg: 0 } },
  7: { runs: 3, strength: 2, easy_erg: 2, weakness: { runs: 4, strength: 2, easy_erg: 1 } },
};

/** Sessions available at which a running weakness adds an Optional easy run. */
export const OPTIONAL_RUN_AT = [4, 5];
/** Sessions available at which, without a weakness, an easy erg add-on is offered. */
export const ERG_ADDON_AT = [5];

/** The Optional fourth run: Easy track, this many minutes. */
export const OPTIONAL_RUN_MINUTES = { min: 25, max: 40 } as const;
/** The easy erg add-on after strength. */
export const ERG_ADDON_MINUTES = { min: 15, max: 20 } as const;
/** Race week's optional easy session, run or erg. */
export const RACE_WEEK_EASY_MINUTES = { min: 15, max: 20 } as const;

/**
 * Strength sessions a phase allows at most. The freed slot is not filled:
 * a taper is lighter because it is shorter, not because the slot became a run.
 */
export const STRENGTH_CAP_BY_PHASE: Partial<Record<string, number>> = {
  peak: 1, taper: 1, race: 0,
};

/** A taper holds at most this many runs; the fourth is dropped, never moved. */
export const TAPER_MAX_RUNS = 3;

/** The ramp: clean weeks in a row before a run is added, and weeks between adds. */
export const RAMP_CLEAN_WEEKS = 2;
export const RAMP_MIN_WEEKS_BETWEEN = 2;
/** Clean weeks at 3 runs before the Optional fourth run is offered. */
export const OPTIONAL_RUN_CLEAN_WEEKS = 2;

/** Every this-many program weeks is lighter (Peak, Taper and Race week excepted). */
export const LIGHTER_EVERY_WEEKS = 4;
/** How much a lighter week takes off the Long run. */
export const LIGHTER_LONG_FRACTION = 0.8;

/** Days without a completed run before every track steps back one, then two. */
export const LAYOFF_STEP_BACK_DAYS = [14, 28] as const;

/** "A little" pain reports in a row that count as Yes (product decision, 27 Dec 2026). */
export const LITTLE_PAIN_PAUSE_AFTER = 5;
