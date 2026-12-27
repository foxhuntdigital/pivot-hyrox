/**
 * The five running coach answers (migration 0031): how the week's run count is
 * budgeted and where the running tracks start.
 *
 * Shared by onboarding, Profile and the one-time confirm prompt, so a label an
 * athlete picked is the label they see everywhere. Unanswered is null, never a
 * middle value: the planner applies its own defaults, and the confirm prompt
 * has to be able to tell "never asked" from "said 5".
 */

export interface RunningInputs {
  training_days_per_week: number | null;
  doubles_per_week: number | null;
  current_runs_per_week: number | null;
  longest_recent_run_minutes: number | null;
  hybrid_races_completed: number | null;
}

export const NO_RUNNING_INPUTS: RunningInputs = {
  training_days_per_week: null,
  doubles_per_week: null,
  current_runs_per_week: null,
  longest_recent_run_minutes: null,
  hybrid_races_completed: null,
};

/** The five inputs out of a wider record, such as the profile. */
export function pickRunningInputs(from: RunningInputs): RunningInputs {
  return {
    training_days_per_week: from.training_days_per_week,
    doubles_per_week: from.doubles_per_week,
    current_runs_per_week: from.current_runs_per_week,
    longest_recent_run_minutes: from.longest_recent_run_minutes,
    hybrid_races_completed: from.hybrid_races_completed,
  };
}

/**
 * What the planner assumes for an athlete who has not answered, and what the
 * confirm prompt offers them to accept. The same numbers as the planner's
 * (supabase/functions/_shared/running-config.ts); a test holds the two equal.
 */
export const RUNNING_INPUT_DEFAULTS = {
  training_days_per_week: 5,
  doubles_per_week: 0,
  current_runs_per_week: 2,
} as const;

export const TRAINING_DAY_CHOICES = [3, 4, 5, 6].map(v => ({ value: v, label: `${v} days` }));

export const DOUBLES_LABEL = '2 a day';
export const DOUBLES_HINT = "We'll use these only if your week needs them.";
export const DOUBLES_CHOICES = [
  { value: 0, label: 'None' },
  { value: 1, label: '1 day' },
  { value: 2, label: '2 days' },
  { value: 3, label: '3 days' },
];

export const CURRENT_RUNS_CHOICES = [0, 1, 2, 3, 4, 5, 6, 7].map(v => ({
  value: v, label: v === 0 ? 'None' : String(v),
}));

/**
 * The longest run, in minutes. Buckets rather than a free number: an athlete
 * remembers "about 45 minutes", and the Long track rounds its step anyway.
 */
export const LONGEST_RUN_CHOICES = [0, 15, 20, 30, 45, 60, 75, 90, 120, 150, 180].map(v => ({
  value: v, label: longestRunLabel(v),
}));

export const RACES_CHOICES = [
  { value: 0, label: 'None yet' },
  { value: 1, label: '1' },
  { value: 2, label: '2 or more' },
];

export function longestRunLabel(minutes: number): string {
  if (minutes === 0) return "I haven't run";
  if (minutes < 60 || minutes % 60) return `${minutes} min`;
  return minutes === 60 ? '1 hour' : `${minutes / 60} hours`;
}

/**
 * Whether to ask about doubles at all. An athlete building or rebuilding a base
 * (load capacity 1) is not offered a second session in a day, and the answer is
 * stored as 0 rather than left blank so the planner never reads an allowance
 * into silence.
 */
export function asksDoubles(loadCapacity: number | null): boolean {
  return loadCapacity !== 1;
}

/** The inputs as they should be saved, with doubles cleared when not asked. */
export function runningInputsToSave(inputs: RunningInputs, loadCapacity: number | null): RunningInputs {
  return asksDoubles(loadCapacity) ? inputs : { ...inputs, doubles_per_week: 0 };
}

/**
 * Whether an existing athlete should see the one-time prompt: they have a plan,
 * and have never answered or confirmed these. Answering any of them in Profile
 * counts, because the save stamps `running_inputs_confirmed_at`.
 */
export function needsRunningConfirm(args: {
  confirmedAt: string | null;
  hasPlan: boolean;
}): boolean {
  return args.hasPlan && args.confirmedAt == null;
}

/**
 * The confirm prompt's "Looks right" patch: every unanswered input takes its
 * default, answered ones are kept, and the confirmation is stamped. The two
 * inputs without a default (longest run, races) stay null — the planner reads
 * them from completed runs and as "no races", and the prompt says so.
 */
export function confirmPatch(inputs: RunningInputs, loadCapacity: number | null, now: Date) {
  const filled: RunningInputs = {
    ...inputs,
    training_days_per_week: inputs.training_days_per_week ?? RUNNING_INPUT_DEFAULTS.training_days_per_week,
    doubles_per_week: inputs.doubles_per_week ?? RUNNING_INPUT_DEFAULTS.doubles_per_week,
    current_runs_per_week: inputs.current_runs_per_week ?? RUNNING_INPUT_DEFAULTS.current_runs_per_week,
  };
  return { ...runningInputsToSave(filled, loadCapacity), running_inputs_confirmed_at: now.toISOString() };
}

/** One line for the Profile row: "5 days · 3 runs a week". */
export function runningInputsSummary(inputs: RunningInputs): string {
  const days = inputs.training_days_per_week ?? RUNNING_INPUT_DEFAULTS.training_days_per_week;
  const runs = inputs.current_runs_per_week ?? RUNNING_INPUT_DEFAULTS.current_runs_per_week;
  const doubles = inputs.doubles_per_week ? ` + ${inputs.doubles_per_week} doubles` : '';
  return `${days} days${doubles} · ${runs === 0 ? 'not running yet' : `${runs} run${runs === 1 ? '' : 's'} a week`}`;
}
