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

/* ------------------------------------------------------------- tracks --- */

/**
 * Runner level, by runs a week now: 0-1 new, 2-3 regular, 4 or more high
 * volume. Sets the Long run's ceiling and where Easy starts.
 */
export const RUNNER_LEVEL_AT = { regular: 2, high: 4 } as const;

/** The Long run's ceiling by level, in minutes. Build stops short of it. */
export const LONG_CEILING_MINUTES = { new: 45, regular: 70, high: 85 } as const;
export const LONG_BUILD_BELOW_CEILING = 5;
/** The Long run never starts below this, and a new runner below it runs-walks. */
export const LONG_MIN_MINUTES = 20;
/** Each step: the smaller of 5 minutes or 10% over the longest recent run. */
export const LONG_STEP_MAX_MINUTES = 5;
export const LONG_STEP_FRACTION = 0.1;
/** Peak and Taper Long runs, as a share of the longest completed run in the block. */
export const LONG_PEAK_FRACTION = 0.85;
export const LONG_TAPER_FRACTION = 0.57;

/** Easy minutes ladder, and where each level starts on it. */
export const EASY_START_POSITION = { new: 0, regular: 1, high: 3 } as const;

/**
 * At a phase change behind schedule, or the first rung of a shorter plan, the
 * hard running is held to 25% above the last completed session on the track,
 * or to 60% of the rung with no history.
 */
export const PHASE_CHANGE_LIMIT = 1.25;
export const NO_HISTORY_FRACTION = 0.6;

/** A track past the top of its ladder adds one repetition a week, up to these. */
export const EXTENSION_CAPS = {
  threshold_minutes: 30,
  one_k_reps: 6,
  compromised_rounds: 6,
} as const;

/** Volume estimates where pace is not known yet. Never shown as a target. */
export const MINUTES_PER_KM_ESTIMATE = 5;

/**
 * Compromised stations, rotated a week at a time. Early stations are for
 * Foundation and lighter weeks; Build onward adds sleds and lunges; Taper
 * keeps to the early ones. Each needs one of `equipment`; with none
 * available the station is 15 air squats.
 */
export interface StationOption {
  exercise_id: string;
  equipment: string[];
  prescription_type: 'distance' | 'reps';
  quantity: number;
  quantity_unit: string;
  intensity_note: string;
  /** Not before Build, and not in Taper. */
  heavy?: boolean;
}

export const STATIONS: StationOption[] = [
  { exercise_id: 'ex_skierg', equipment: ['ski'], prescription_type: 'distance', quantity: 250, quantity_unit: 'm', intensity_note: 'steady' },
  { exercise_id: 'ex_rowerg', equipment: ['row_erg'], prescription_type: 'distance', quantity: 250, quantity_unit: 'm', intensity_note: 'steady' },
  { exercise_id: 'ex_farmer_carry', equipment: ['db', 'kb'], prescription_type: 'distance', quantity: 50, quantity_unit: 'm', intensity_note: 'light' },
  { exercise_id: 'ex_wall_ball', equipment: ['wall_ball'], prescription_type: 'reps', quantity: 15, quantity_unit: 'reps', intensity_note: 'light' },
  { exercise_id: 'ex_sled_push', equipment: ['sled'], prescription_type: 'distance', quantity: 15, quantity_unit: 'm', intensity_note: 'race weight', heavy: true },
  { exercise_id: 'ex_sandbag_walking_lunge', equipment: ['sandbag'], prescription_type: 'distance', quantity: 20, quantity_unit: 'm', intensity_note: 'steady', heavy: true },
];

export const NO_EQUIPMENT_STATION: StationOption = {
  exercise_id: 'ex_air_squat', equipment: [], prescription_type: 'reps', quantity: 15,
  quantity_unit: 'reps', intensity_note: 'station, steady',
};

/** One line of spacing advice per run, never a day. */
export const SPACING_ADVICE = {
  hard: 'Leave a day between this and your other hard run or heavy legs.',
  long: 'Best on fresh legs. Keep the next day easy.',
  easy: 'Fits anywhere, including after strength.',
  doubles: 'Pairs well with upper body or an easy erg. Aim for 6 hours apart.',
} as const;

/* -------------------------------------------------------------- paces --- */

/** Comparable sessions are looked for this far back, and this many unlock a range. */
export const PACE_WINDOW_DAYS = 28;
export const PACE_MIN_SESSIONS = 3;
/** The range is the median, plus or minus this, rounded to `PACE_ROUND_SECONDS`. */
export const PACE_BAND_SECONDS = 5;
export const PACE_ROUND_SECONDS = 5;
/** A range moves when the latest median changes this much, at most once a week. */
export const PACE_EARNED_CHANGE = 0.01;
export const PACE_MIN_DAYS_BETWEEN_CHANGES = 7;
/** Sessions in a comparison set have an RPE within this of the set's median. */
export const PACE_RPE_TOLERANCE = 1;
/** A session counts only with at least this many full reps. */
export const PACE_MIN_FULL_REPS = 2;
/** A rep is "full" when its length is within this of the prescription. */
export const PACE_REP_TOLERANCE = 0.15;

/**
 * Provisional ranges from a 5K benchmark, in seconds per km slower than its
 * pace. Replaced by three comparable sessions.
 */
export const BENCHMARK_OFFSETS = {
  one_k: { min: 5, max: 15 },
  threshold: { min: 15, max: 25 },
} as const;

/**
 * Seconds per km between fresh 1K repeats and race-leg pace, when race legs
 * are estimated from repeats. The app's copy (apps/mobile/src/data/goals.ts,
 * TIRED_LEGS_ALLOWANCE) is tested equal to this.
 */
export const RACE_LEG_ALLOWANCE_SECONDS = 15;

/** The one-line effort cues shown before (and alongside) any pace. */
export const EFFORT_CUES = {
  easy: 'You can hold a conversation.',
  threshold: 'You could speak in short sentences.',
  one_k: 'Hard but repeatable. The last rep matches the first.',
  compromised: 'Settle into race effort within the first 200 m. Do not sprint out of the station.',
} as const;
