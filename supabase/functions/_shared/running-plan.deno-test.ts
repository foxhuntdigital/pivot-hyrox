/**
 * The running coach's rungs and weeks against the real library
 * (docs/running-coach.md, "Running tracks" and the plan-shape acceptance
 * tests). Eligibility is the engine's own, so a rung the athlete could not be
 * given is a rung these tests cannot pass.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { applyDose, checkEligibility, matchesStimulus, type RunDose } from '../../../packages/engine/src/index.ts';
import type { EngineInput, WorkoutTemplate } from '../../../packages/engine/src/types.ts';
import {
  planRunningWeek, rungForWeek, stationFor, TRACK_STIMULUS,
  type RunningProfile, type RunWeek, type Track, type TrackHistory, type TrackSlot,
  type TrackState, type WeekContext,
} from './running.ts';
import { planPhases, type PhaseType } from './periodization.ts';
import { planTrackWeek, replanWeekQueue, type QueueItem } from './queue.ts';

// A static import rather than a file read: the Deno suite runs without
// --allow-read.
import FIXTURE from '../../../tests/engine-fixtures/content.json' with { type: 'json' };
const fixture = FIXTURE as any;
const TEMPLATES: WorkoutTemplate[] = fixture.templates.filter((t: WorkoutTemplate) =>
  (t.workout_role ?? 'primary') === 'primary' && (t as any).status !== 'retired');
const byId = new Map(TEMPLATES.map(t => [t.id, t]));
const exerciseIndex = new Map(fixture.exercises.map((e: any) =>
  [e.id, { equipment: e.equipment, impact_level: e.impact_level }]));
const ALL_KIT: string[] = fixture.equipment.map((e: any) => e.id);

const engineInput = (over: Partial<EngineInput> = {}): EngineInput => ({
  local_date: '2027-01-04', phase_type: 'build', days_to_race: 60,
  stimulus_requirements: [], recent_sessions: [], recovery_state: 'good', energy: 'normal',
  sleep_hours: null, available_minutes: 90, available_equipment: ALL_KIT,
  low_impact_required: false, symptom_flags: [], considerations: [],
  candidates: TEMPLATES, substitutions: fixture.substitutions,
  load_capacity: 3, technical_capacity: 3, ...over,
});
const canUseFor = (input: EngineInput) => (id: string, dose?: Omit<RunDose, 'label'>) => {
  const t = byId.get(id);
  if (!t) return false;
  return checkEligibility(dose ? applyDose(t, { ...dose, label: '' }) : t,
    input, exerciseIndex as any, 'okay').eligible;
};

const athlete = (over: Partial<RunningProfile> = {}): RunningProfile => ({
  training_days_per_week: 5, doubles_per_week: 0, current_runs_per_week: 3,
  longest_recent_run_minutes: 45, hybrid_races_completed: 0, load_capacity: 3,
  running_weakness: false, aerobic_weakness: false, rebuilding: false, pain: false, ...over,
});
const NO_HISTORY: TrackHistory = { longest_30d_minutes: null, longest_block_minutes: null, last_full: {} };
const week = (over: Partial<WeekContext> = {}): WeekContext => ({
  phase: 'foundation', phaseWeek: 1, programWeek: 1, lighter: false, firstPhase: 'foundation',
  profile: athlete(), equipment: ALL_KIT, cutover: false, ...over,
});
const slot = (track: Track, over: Partial<TrackSlot> = {}): TrackSlot =>
  ({ track, role: 'key', rank: 0, ...over });
const state = (track: Track, over: Partial<TrackState> = {}): TrackState => ({
  track, phase: 'foundation', position: 0, long_minutes: null, consecutive_misses: 0,
  status: 'active', little_pain: 0, awaiting_effort: false, ...over,
});
// Eligibility is phase-aware (taper runs belong to the last two weeks), so it
// is judged against the week being planned, as the planner judges it.
const rung = (s: TrackSlot, st: TrackState | null, w: WeekContext, h: TrackHistory = NO_HISTORY) =>
  rungForWeek(s, st, w, h, { canUse: canUseFor(engineInput({ phase_type: w.phase })) })!;

describe('starting rungs', () => {
  test('the reference athlete opens on Long 45, Tempo 3x6 and Easy 30 with strides', () => {
    assert.equal(rung(slot('long'), null, week()).dose.label, 'Long run 45 min');
    assert.equal(rung(slot('quality'), null, week()).dose.label, 'Tempo 3x6 min');
    const easy = rung(slot('easy', { variant: 'strides', role: 'supporting' }), null, week());
    assert.equal(easy.dose.label, 'Easy 30 min + strides');
    assert.equal(easy.advice, 'Fits anywhere, including after strength.');
  });

  test('an experienced racer gets light Compromised in week 1, and strides on the Long run', () => {
    const racer = athlete({ hybrid_races_completed: 1 });
    const c = rung(slot('compromised', { variant: 'light' }), null, week({ profile: racer }));
    assert.equal(c.dose.label, '3 x (station + 400 m)');
    assert.equal(c.dose.rpe, '5');
    assert.equal(rung(slot('long'), null, week({ profile: racer })).dose.strides, true);
  });

  test('a new runner replaces Foundation tempo with easy running and strides', () => {
    const r = rung(slot('quality'), null, week({ profile: athlete({ current_runs_per_week: 1 }) }));
    assert.equal(r.dose.label, 'Easy 25 min + strides');
  });

  test('a "New to it" athlete who cannot run 20 minutes gets Run Walk Rebuild', () => {
    const novice = athlete({ current_runs_per_week: 0, longest_recent_run_minutes: 10, load_capacity: 1 });
    const r = rungForWeek(slot('long'), null, week({ profile: novice }), NO_HISTORY,
      { canUse: canUseFor(engineInput({ technical_capacity: 1, load_capacity: 1 })) })!;
    assert.equal(r.template_id, 'wo_run_walk_rebuild');
    assert.equal(r.reason_code, 'RUN_WALK_START');
  });

  test('the Long run of a new runner is a template they can be given', () => {
    const r = rungForWeek(slot('long'), null, week({ profile: athlete({ current_runs_per_week: 1 }) }),
      NO_HISTORY, { canUse: canUseFor(engineInput({ technical_capacity: 1 })) })!;
    assert.equal(r.template_id, 'wo_zone_2_run_30');
    assert.equal(r.dose.minutes, 45);
  });
});

describe('phase changes, lighter weeks and the calendar', () => {
  test('a phase entered on schedule starts on its first rung', () => {
    // Foundation's last rung completed: the position is one past it.
    const r = rung(slot('quality'), state('quality', { position: 3 }), week({ phase: 'build' }));
    assert.equal(r.dose.label, 'Threshold 4x6 min');
    assert.equal(r.reason_code, 'RUN_PHASE_ENTRY');
  });

  test('a phase entered behind schedule holds hard running to 25% above the last full session', () => {
    const history: TrackHistory = { ...NO_HISTORY, last_full: { quality: { hard_minutes: 18, meters: 0 } } };
    const r = rung(slot('quality'), state('quality', { position: 0 }), week({ phase: 'build' }), history);
    assert.equal(r.reason_code, 'RUN_PHASE_ENTRY_REDUCED');
    assert.equal(r.dose.label, 'Threshold 3x6 min');
    assert.equal(r.position, -1);
  });

  test('a shorter plan with no history starts at 60% of the rung', () => {
    const r = rung(slot('compromised'), null, week({ phase: 'specific', firstPhase: 'specific' }));
    assert.equal(r.dose.label, '2 x (station + 1K)');
  });

  test('a lighter week takes one rep or round off and does not move the track', () => {
    const lighter = week({ phase: 'build', lighter: true, programWeek: 4 });
    const q = rung(slot('quality'), state('quality', { phase: 'build', position: 0 }), lighter);
    assert.equal(q.dose.label, 'Threshold 3x6 min');
    assert.equal(q.reason_code, 'RUN_HOLD_LIGHTER_WEEK');
    assert.equal(q.position, 0);
    const c = rung(slot('compromised'), state('compromised', { phase: 'build', position: 0 }), lighter);
    assert.equal(c.dose.label, '2 x (station + 400 m)');
    const long = rung(slot('long'), state('long', { long_minutes: 58 }), lighter,
      { ...NO_HISTORY, longest_block_minutes: 53, longest_30d_minutes: 53 });
    assert.equal(long.dose.minutes, 42, '80% of 53, to the nearest minute');
  });

  test('past the top of a ladder, repeat once, then one more rep a week up to the cap', () => {
    const at = (position: number) =>
      rung(slot('quality'), state('quality', { phase: 'specific', position }), week({ phase: 'specific' })).dose.reps;
    assert.deepEqual([1, 2, 3, 4, 5].map(at), [5, 5, 6, 6, 6]);
  });

  test('Peak, Taper and Race week follow the calendar', () => {
    const last: TrackHistory = { ...NO_HISTORY, last_full: { quality: { hard_minutes: 20, meters: 4000 } } };
    assert.equal(rung(slot('quality'), state('quality', { phase: 'specific', position: 1 }), week({ phase: 'peak' }), last)
      .dose.label, '4x1K at race effort');
    assert.equal(rung(slot('quality'), null, week({ phase: 'taper' }), last).dose.label, '3x1K, crisp');
    const primer = rung(slot('quality'), null, week({ phase: 'race' }), last);
    assert.equal(primer.template_id, 'run_taper_sharpen_03');
    assert.equal(primer.dose.label, 'Pre-Race Primer 20');
  });

  test('the Long run is capped by phase and never runs past 110% of the last 30 days', () => {
    const level = { profile: athlete() };
    assert.equal(rung(slot('long'), state('long', { long_minutes: 68 }), week({ ...level, phase: 'build' }))
      .dose.minutes, 65, 'Build stops 5 below the 70 ceiling');
    assert.equal(rung(slot('long'), state('long', { long_minutes: 70 }), week({ ...level, phase: 'specific' }),
      { ...NO_HISTORY, longest_30d_minutes: 50 }).dose.minutes, 55);
    assert.equal(rung(slot('long'), null, week({ ...level, phase: 'peak' }),
      { ...NO_HISTORY, longest_block_minutes: 70 }).dose.minutes, 60);
    assert.equal(rung(slot('long'), null, week({ ...level, phase: 'taper' }),
      { ...NO_HISTORY, longest_block_minutes: 70 }).dose.minutes, 40);
  });
});

describe('compromised stations', () => {
  test('rotate a week at a time through what the athlete has', () => {
    const ids = [1, 2, 3, 4, 5, 6].map(programWeek =>
      stationFor(week({ phase: 'build', programWeek })).exercise_id);
    assert.equal(new Set(ids).size, 6);
  });

  test('no sleds or lunges in Foundation, lighter weeks or Taper', () => {
    for (const w of [week(), week({ phase: 'build', lighter: true }), week({ phase: 'taper' })]) {
      for (let programWeek = 1; programWeek <= 6; programWeek++) {
        const id = stationFor({ ...w, programWeek }).exercise_id;
        assert.ok(!['ex_sled_push', 'ex_sandbag_walking_lunge'].includes(id), `${w.phase} ${id}`);
      }
    }
  });

  test('with no equipment the station is 15 air squats', () => {
    const s = stationFor(week({ phase: 'build', equipment: ['outdoor'] }));
    assert.equal(s.exercise_id, 'ex_air_squat');
    assert.equal(s.quantity, 15);
  });
});

/* ------------------------------------------------- whole-plan simulations --- */

const PROFILES: Record<string, string[]> = {
  'full gym': ALL_KIT,
  'treadmill and dumbbells': ['treadmill', 'db', 'bench'],
  'outdoor, bodyweight': ['outdoor'],
  'outdoor and a rower': ['outdoor', 'row_erg'],
};

function simulate(profile: RunningProfile, equipment: string[], weeks = 12) {
  const phases = planPhases('2027-01-04', '2027-03-27');
  const phaseByWeek: PhaseType[] = phases.flatMap(p => Array(p.weeks).fill(p.phase_type)).slice(0, weeks);
  const out: ReturnType<typeof planRunningWeek>[] = [];
  const runWeeks: RunWeek[] = [];
  phaseByWeek.forEach((phase, i) => {
    const programWeek = i + 1;
    const phaseWeek = phaseByWeek.slice(0, programWeek).filter(p => p === phase).length;
    const lighter = programWeek % 4 === 0 && !['peak', 'taper', 'race'].includes(phase)
      && phaseByWeek[programWeek] !== 'taper';
    const canUse = canUseFor(engineInput({ available_equipment: equipment, phase_type: phase }));
    const plan = planRunningWeek({
      profile,
      week: { phase, phaseWeek, programWeek, lighter, firstPhase: phaseByWeek[0], profile, equipment, cutover: false },
      history: NO_HISTORY, runWeeks, states: {}, canUse,
      ergTemplates: TEMPLATES.filter(t => matchesStimulus(t, 'low_impact_aerobic') && canUse(t.id)).map(t => t.id),
      canRun: true,
    });
    out.push(plan);
    runWeeks.push({ phase, lighter, planned_runs: plan.count.runs, full: plan.count.runs, reduced: 0, pain: false });
  });
  return { plans: out, phaseByWeek };
}

describe('whole plans', () => {
  test('every non-race week holds the calculated number of runs, for every profile that can run', () => {
    for (const [name, kit] of Object.entries(PROFILES)) {
      for (const days of [3, 4, 5, 6]) {
        const { plans, phaseByWeek } = simulate(athlete({ training_days_per_week: days }), kit);
        plans.forEach((p, i) => {
          if (phaseByWeek[i] === 'race') return;
          const runs = p.sessions.filter(s => s.track && s.role !== 'optional').length;
          assert.equal(runs, p.count.runs, `${name}, ${days} days, week ${i + 1}`);
          assert.deepEqual(p.unfilled, [], `${name}, ${days} days, week ${i + 1}`);
        });
      }
    }
  });

  test('Pre-Race Primer appears only in Race week', () => {
    const { plans, phaseByWeek } = simulate(athlete(), ALL_KIT);
    plans.forEach((p, i) => {
      const has = p.sessions.some(s => s.template_id === 'run_taper_sharpen_03');
      assert.equal(has, phaseByWeek[i] === 'race', `week ${i + 1}`);
    });
  });

  test('no run slot is filled by an erg, sled, carry or station session', () => {
    const { plans } = simulate(athlete({ training_days_per_week: 6, doubles_per_week: 1 }), ALL_KIT);
    for (const p of plans) {
      for (const s of p.sessions.filter(s => s.track)) {
        const t = byId.get(s.template_id)!;
        assert.ok(matchesStimulus(t, TRACK_STIMULUS[s.track!]) || s.track === 'compromised' || s.role === 'optional',
          `${t.name} on the ${s.track} track`);
        assert.ok(t.blocks.some(b => b.exercises.some(e => e.exercise_id === 'ex_run')), `${t.name} has no running`);
      }
    }
  });

  test('no week names a day or a date', () => {
    const { plans } = simulate(athlete({ doubles_per_week: 2 }), ALL_KIT);
    const text = JSON.stringify(plans.map(p => p.sessions));
    assert.ok(!/\d{4}-\d{2}-\d{2}/.test(text), 'a date');
    assert.ok(!/monday|tuesday|wednesday|thursday|friday|saturday|sunday/i.test(text), 'a day');
  });

  test('the same inputs always produce the same week', () => {
    assert.deepEqual(simulate(athlete(), ALL_KIT), simulate(athlete(), ALL_KIT));
  });

  test('an "Advanced" athlete with no races gets Easy with strides in week 1, not Compromised', () => {
    const { plans } = simulate(athlete({ load_capacity: 3, hybrid_races_completed: 0 }), ALL_KIT, 1);
    assert.deepEqual(plans[0].sessions.filter(s => s.track).map(s => s.track), ['long', 'quality', 'easy']);
  });
});

describe('the queue', () => {
  const input = engineInput();
  const plan = simulate(athlete({ training_days_per_week: 6, running_weakness: false }), ALL_KIT, 6).plans[5];

  test('Key runs, then strength, then Supporting runs, then erg work, then anything Optional', () => {
    const items = planTrackWeek({
      sessions: plan.sessions, requirements: plan.requirements,
      templates: TEMPLATES, exercises: fixture.exercises, input,
    });
    const order = items.map(i => i.label ?? i.stimulus_type);
    const firstStrength = order.indexOf('strength');
    assert.deepEqual(order.slice(0, 2), ['key', 'key']);
    assert.ok(firstStrength === 2, order.join(','));
    assert.ok(order.indexOf('supporting') > firstStrength);
    assert.ok(order.lastIndexOf('low_impact_aerobic') > order.indexOf('supporting'));
    assert.deepEqual(items.map(i => i.rank), items.map((_, i) => i));
    assert.ok(items.filter(i => i.stimulus_type.startsWith('track_')).every(i => i.track && i.dose_json),
      'a run slot is only ever a dosed rung');
  });

  test('a replan keeps the rung and the dose when a run is swapped', () => {
    const items: QueueItem[] = planTrackWeek({
      sessions: plan.sessions, requirements: plan.requirements,
      templates: TEMPLATES, exercises: fixture.exercises, input,
    }).map((i, n) => ({ ...i, id: `q${n}`, state: 'queued' }));
    const long = items.find(i => i.track === 'long')!;
    const replan = replanWeekQueue({
      items, requirements: plan.requirements.map(r => ({ ...r, completed_exposures: 0 })),
      // The Long run's template is gone from what the athlete can do.
      templates: TEMPLATES.filter(t => t.id !== long.workout_template_id),
      exercises: fixture.exercises, input,
      swapTrackItem: q => ({ ...q, workout_template_id: 'wo_zone_2_run_45' }),
    });
    assert.deepEqual(replan.expire, [long.id]);
    const swapped = replan.add.find(a => a.track === 'long')!;
    assert.equal(swapped.rank, long.rank);
    assert.equal(swapped.rung_id, long.rung_id);
    assert.deepEqual(swapped.dose_json, long.dose_json);
    assert.ok(!replan.add.some(a => a.stimulus_type.startsWith('track_') && !a.track),
      'the pool never fills a run slot');
  });
});
