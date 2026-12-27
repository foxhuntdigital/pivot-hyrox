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
