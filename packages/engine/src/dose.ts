/**
 * A running track's dose override (docs/running-coach.md, "Rungs are data").
 *
 * A rung names an existing template and says how much of it: the minutes of a
 * long run, the reps and rep length of an interval session, the rounds, run
 * distance and station of a compromised one. Applying the dose here, to the
 * template itself, is what lets one template serve every rung that shares its
 * shape — a long run at 49 minutes and at 63 is the same session, not two
 * authored ones.
 *
 * Shared by the server, which applies it before `recommend` and before writing
 * `snapshot_json`, and by the app, whose player builds its steps from the same
 * dosed template. One implementation, so the session started and the session
 * shown cannot disagree.
 */
import type { BlockExercise, WorkoutBlock, WorkoutTemplate } from './types.ts';

/** The station a compromised round opens with. */
export interface DoseStation {
  exercise_id: string;
  prescription_type: 'distance' | 'reps' | 'duration' | 'calories';
  quantity: number;
  quantity_unit: string;
  /** Shown in the step: "light", "race weight". */
  intensity_note?: string;
}

export interface RunDose {
  /** The main continuous run, in minutes (Long and Easy). */
  minutes?: number;
  /** Rounds of the main interval block. */
  reps?: number;
  /** Each rep's length, in minutes. */
  rep_minutes?: number;
  /** Each rep's length, in metres. */
  rep_meters?: number;
  /** Rest between reps or rounds. */
  rest_seconds?: number;
  /** Target RPE for the main work, as the template writes it ("6-7"). */
  rpe?: string;
  /** End the session with six 20-second strides. */
  strides?: boolean;
  /** The compromised round's station, replacing the template's own. */
  station?: DoseStation;
  /** How the week lists it: "Threshold 4x6 min", "3 x (station + 400 m)". */
  label: string;
  /**
   * The run is done on an erg instead: `low_impact` where impact is off or
   * there is nowhere to run (same minutes, same effort), `pain` while a track
   * is paused (same minutes, easy). The week is credited; the rung holds.
   */
  substitute?: 'low_impact' | 'pain';
  /**
   * Where on its track this rung sits, for the progression rules when the
   * session is completed. Not part of the prescription; `applyDose` ignores it.
   */
  rung?: { phase: string; position: number; lighter: boolean; kind?: string; reason?: string };
}

/** An unknown pace is planned at 5:00 per km, for estimates only. */
const MINUTES_PER_KM_ESTIMATE = 5;
/** What one compromised station is planned to take, for estimates only. */
const STATION_MINUTES_ESTIMATE = 2;
const STRIDE_REPS = 6;

const isRun = (be: BlockExercise) => be.exercise_id === 'ex_run';
/** Continuous cardio a `minutes` dose may set: a run, or an easy erg session. */
const CARDIO = new Set(['ex_run', 'ex_skierg', 'ex_rowerg', 'ex_spin_bike']);
const isCardio = (be: BlockExercise) => CARDIO.has(be.exercise_id);
const isPrep = (b: WorkoutBlock) => /warm|cool/i.test(b.title ?? '');

function itemMinutes(be: BlockExercise): number {
  const unit = (be.quantity_unit ?? '').toLowerCase();
  if (be.prescription_type === 'duration') {
    if (unit === 's' || unit.startsWith('sec')) return be.quantity / 60;
    return be.quantity;
  }
  if (be.prescription_type === 'distance' && isRun(be)) {
    const km = unit === 'km' ? be.quantity : unit === 'mi' ? be.quantity * 1.609 : be.quantity / 1000;
    return km * MINUTES_PER_KM_ESTIMATE;
  }
  return STATION_MINUTES_ESTIMATE;
}

function blockMinutes(b: WorkoutBlock): number {
  const rounds = b.rounds ?? 1;
  const work = b.exercises.reduce((n, be) => n + itemMinutes(be), 0);
  return rounds * work + Math.max(0, rounds - 1) * (b.rest_seconds ?? 0) / 60;
}

/** Strides are 20-second runs, the one block of seconds-long efforts in a run. */
const isStrides = (b: WorkoutBlock) => b.exercises.some(be =>
  isRun(be) && be.prescription_type === 'duration' && /^s/i.test(be.quantity_unit ?? ''));

/**
 * The block a dose changes. For reps or a station, the interval block: the
 * rounds block of real runs (not strides, not prep) with the most work in it.
 * For minutes, the longest continuous run.
 */
function mainBlockIndex(blocks: WorkoutBlock[], dose: RunDose): number {
  const candidates = blocks
    .map((b, i) => ({ b, i }))
    .filter(({ b }) => !isPrep(b) && !isStrides(b)
      && b.exercises.some(dose.minutes != null && dose.reps == null ? isCardio : isRun));
  const intervals = candidates.filter(({ b }) => (b.rounds ?? 1) > 1);
  const pool = (dose.reps != null || dose.rep_minutes != null || dose.rep_meters != null
    || dose.station) && intervals.length ? intervals : candidates;
  if (!pool.length) return -1;
  return pool.reduce((best, c) => (blockMinutes(c.b) > blockMinutes(best.b) ? c : best)).i;
}

function withRpe(be: BlockExercise, rpe: string | undefined): BlockExercise {
  if (!rpe) return be;
  const top = Math.max(...(rpe.match(/\d+/g) ?? []).map(Number));
  return { ...be, intensity_note: `RPE ${rpe}`, target_rpe: Number.isFinite(top) ? top : be.target_rpe };
}

/**
 * The template with the dose applied. Returns a new template; the library's
 * copy is never changed. A dose naming nothing the template has leaves it as
 * it is, apart from the label carried on `dose`.
 */
export function applyDose(template: WorkoutTemplate, dose: RunDose): WorkoutTemplate {
  const blocks = template.blocks.map(b => ({ ...b, exercises: b.exercises.map(be => ({ ...be })) }));
  const at = mainBlockIndex(blocks, dose);
  let delta = 0;

  if (at >= 0) {
    const before = blockMinutes(blocks[at]);
    const main = blocks[at];
    if (dose.reps != null && main.rounds != null) main.rounds = Math.max(1, Math.round(dose.reps));
    if (dose.rest_seconds != null) main.rest_seconds = dose.rest_seconds;
    main.exercises = main.exercises.map(be => {
      if (dose.minutes != null && !isRun(be) && isCardio(be) && be.prescription_type === 'duration') {
        return withRpe({ ...be, quantity: dose.minutes, quantity_unit: 'min' }, dose.rpe);
      }
      if (isRun(be)) {
        let next = be;
        if (dose.minutes != null && be.prescription_type === 'duration') {
          next = { ...next, quantity: dose.minutes, quantity_unit: 'min' };
        }
        if (dose.rep_minutes != null) {
          next = { ...next, prescription_type: 'duration', quantity: dose.rep_minutes, quantity_unit: 'min' };
        }
        if (dose.rep_meters != null) {
          next = { ...next, prescription_type: 'distance', quantity: dose.rep_meters, quantity_unit: 'm' };
        }
        return withRpe(next, dose.rpe);
      }
      if (dose.station) {
        return {
          ...be,
          exercise_id: dose.station.exercise_id,
          prescription_type: dose.station.prescription_type,
          quantity: dose.station.quantity,
          quantity_unit: dose.station.quantity_unit,
          intensity_note: dose.station.intensity_note ?? be.intensity_note,
        };
      }
      return be;
    });
    // A continuous block's own length is the run's length.
    if (dose.minutes != null && main.duration_minutes != null) main.duration_minutes = dose.minutes;
    delta += blockMinutes(main) - before;
  }

  if (dose.strides && !blocks.some(isStrides)) {
    const strides: WorkoutBlock = {
      id: `${template.id}_strides`,
      block_order: blocks.length + 1,
      block_type: 'rounds',
      title: 'Strides',
      instructions: 'Six relaxed 20-second strides, quick and tall, walking back between them.',
      rounds: STRIDE_REPS,
      duration_minutes: null,
      rest_seconds: 60,
      exercises: [{
        exercise_id: 'ex_run', sequence_order: 1, prescription_type: 'duration',
        quantity: 20, quantity_unit: 's', intensity_note: 'relaxed stride',
      }],
    };
    // Before the cool-down where there is one, so the session still ends easy.
    const cool = blocks.findIndex(b => /cool/i.test(b.title ?? ''));
    blocks.splice(cool >= 0 ? cool : blocks.length, 0, strides);
    blocks.forEach((b, i) => { b.block_order = i + 1; });
    delta += blockMinutes(strides);
  }

  return {
    ...template,
    // Listed and recorded as the rung it is ("Long run 58 min"), not as the
    // template it runs on.
    name: dose.label || template.name,
    blocks,
    intensity_target: dose.rpe ? `RPE ${dose.rpe}` : template.intensity_target,
    estimated_minutes: Math.max(5, Math.round(template.estimated_minutes + delta)),
    dose,
  };
}
