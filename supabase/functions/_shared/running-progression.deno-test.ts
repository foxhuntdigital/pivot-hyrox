/**
 * Running track progression (docs/running-coach.md, "Progression rules" and
 * "Pain and substitutions"), and the 12-week reference plan it produces.
 *
 * The reference plan is a full simulation — every week planned, every run
 * completed and fed back through `advanceTrack` — not a table of single weeks,
 * so a rule that is right in isolation and wrong in sequence fails here.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { applyDose, checkEligibility, matchesStimulus, type RunDose } from '../../../packages/engine/src/index.ts';
import type { EngineInput, WorkoutTemplate } from '../../../packages/engine/src/types.ts';
import {
  advanceTrack, baseStateForFinish, hardRunning, isLighterWeek, layoffStepBack, measuredHardRunning,
  newTrackState,
  planRunningWeek, resumeTrack, rpeCeiling,
  type RunResult, type RunningProfile, type RunWeek, type Track, type TrackHistory, type TrackState,
} from './running.ts';
import { planPhases, type PhaseType } from './periodization.ts';
// A static import rather than a file read: the Deno suite runs without --allow-read.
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
const ergsFor = (canUse: ReturnType<typeof canUseFor>) => TEMPLATES
  .filter(t => matchesStimulus(t, 'low_impact_aerobic') && canUse(t.id)
    && t.blocks.some(b => (b.rounds ?? 1) <= 1 && b.exercises.some(e =>
      ['ex_skierg', 'ex_rowerg', 'ex_spin_bike'].includes(e.exercise_id) && e.prescription_type === 'duration')))
  .sort((a, b) => a.estimated_minutes - b.estimated_minutes || a.id.localeCompare(b.id))
  .map(t => t.id);

const athlete = (over: Partial<RunningProfile> = {}): RunningProfile => ({
  training_days_per_week: 5, doubles_per_week: 0, current_runs_per_week: 3,
  longest_recent_run_minutes: 45, hybrid_races_completed: 0, load_capacity: 3,
  running_weakness: false, aerobic_weakness: false, rebuilding: false, pain: false, ...over,
});

type Outcome = Partial<Pick<RunResult, 'variant' | 'ended_early' | 'reps_missed' | 'session_rpe' | 'pain'>>;

/**
 * Plans and runs a 12-week race plan. `perform` says how each run went
 * (default: completed in full at the top of its target RPE, no pain).
 */
function simulate(profile: RunningProfile, opts: {
  equipment?: string[]; lowImpact?: boolean;
  perform?: (week: number, track: Track) => Outcome | 'skip';
} = {}) {
  const equipment = opts.equipment ?? ALL_KIT;
  const phases = planPhases('2027-01-04', '2027-03-27');
  const phaseByWeek: PhaseType[] = phases.flatMap(p => Array(p.weeks).fill(p.phase_type));
  const phaseOf = (w: number) => phaseByWeek[w - 1] ?? null;
  const states: Partial<Record<Track, TrackState>> = {};
  const runWeeks: RunWeek[] = [];
  const longRuns: { week: number; minutes: number }[] = [];
  const lastFull: TrackHistory['last_full'] = {};
  const weeks: ReturnType<typeof planRunningWeek>[] = [];

  phaseByWeek.forEach((phase, i) => {
    const programWeek = i + 1;
    const phaseWeek = phaseByWeek.slice(0, programWeek).filter(p => p === phase).length;
    const lighter = isLighterWeek(programWeek, phaseOf);
    const recent = longRuns.filter(r => programWeek - r.week <= 4).map(r => r.minutes);
    const history: TrackHistory = {
      longest_30d_minutes: recent.length ? Math.max(...recent) : null,
      longest_block_minutes: longRuns.length ? Math.max(...longRuns.map(r => r.minutes)) : null,
      last_full: { ...lastFull },
    };
    const canUse = canUseFor(engineInput({
      available_equipment: equipment, phase_type: phase, low_impact_required: !!opts.lowImpact,
    }));
    const plan = planRunningWeek({
      profile,
      week: { phase, phaseWeek, programWeek, lighter, firstPhase: phaseByWeek[0], profile, equipment, cutover: false },
      history, runWeeks, states: { ...states }, canUse, ergTemplates: ergsFor(canUse),
      canRun: !opts.lowImpact && equipment.some(e => e === 'treadmill' || e === 'outdoor'),
    });
    weeks.push(plan);

    let full = 0; let reduced = 0; let pain = false;
    for (const r of plan.rungs.filter(r => r.role !== 'optional')) {
      const how = opts.perform?.(programWeek, r.track) ?? {};
      if (how === 'skip') continue;
      const result: RunResult = {
        phase: r.phase, position: r.position, dose: r.dose, lighter,
        variant: how.variant ?? 'green', ended_early: how.ended_early ?? false,
        reps_missed: how.reps_missed ?? false,
        session_rpe: 'session_rpe' in how ? how.session_rpe! : rpeCeiling(r.dose),
        pain: how.pain ?? 'none',
      };
      const minutes = r.dose.minutes ?? Math.round(hardRunning(r.dose).hard_minutes);
      if (!r.dose.substitute) longRuns.push({ week: programWeek, minutes });
      result.longest_30d_minutes = Math.max(minutes, ...recent, 0);
      const next = advanceTrack(states[r.track] ?? newTrackState(r.track), result);
      states[r.track] = next.state;
      if (result.variant === 'green' && !result.ended_early && !r.dose.substitute) full += 1;
      else reduced += 1;
      if (result.pain && result.pain !== 'none') pain = true;
      if (!lighter && result.variant === 'green' && !result.ended_early && !r.dose.substitute
          && (r.track === 'quality' || r.track === 'compromised') && measuredHardRunning(r.dose)) {
        lastFull[r.track] = measuredHardRunning(r.dose)!;
      }
    }
    runWeeks.push({ phase, lighter, planned_runs: plan.count.runs, full, reduced, pain });
  });
  return { weeks, phaseByWeek, states };
}

const labelOf = (plan: ReturnType<typeof planRunningWeek>, track: Track) =>
  plan.rungs.find(r => r.track === track && r.role !== 'optional')?.dose.label ?? null;

describe('the 12-week reference plan', () => {
  // docs/running-coach.md: the table the rules produce (decided 27 Dec 2026).
  const REFERENCE: [string | null, string, string | null][] = [
    ['Long run 45 min', 'Tempo 3x6 min', 'Easy 30 min + strides'],
    ['Long run 49 min', 'Tempo 3x8 min', 'Easy 30 min + strides'],
    ['Long run 53 min', 'Tempo 2x12 min', 'Easy 35 min + strides'],
    ['Long run 42 min', 'Threshold 3x6 min', '2 x (station + 400 m)'],
    ['Long run 58 min', 'Threshold 4x6 min', '3 x (station + 400 m)'],
    ['Long run 63 min', 'Threshold 5x5 min', '3 x (station + 600 m)'],
    ['Long run 65 min', 'Threshold 3x1 mile', '4 x (station + 600 m)'],
    ['Long run 52 min', '3x1K', '2 x (station + 1K)'],
    ['Long run 70 min', '4x1K', '3 x (station + 1K)'],
    ['Long run 60 min', '4x1K at race effort', 'Half simulation: 4 x (1K + station)'],
    ['Long run 40 min', '3x1K, crisp', '2 x (station + 1K)'],
    [null, 'Pre-Race Primer 20', null],
  ];

  test('the reference athlete gets the table exactly', () => {
    const { weeks } = simulate(athlete());
    const got = weeks.map(w => [labelOf(w, 'long'), labelOf(w, 'quality'),
      labelOf(w, 'compromised') ?? labelOf(w, 'easy')]);
    assert.deepEqual(got, REFERENCE);
  });

  test('an experienced racer’s Compromised track follows its own table', () => {
    const { weeks } = simulate(athlete({ hybrid_races_completed: 1 }));
    assert.deepEqual(weeks.slice(0, 9).map(w => labelOf(w, 'compromised')), [
      '3 x (station + 400 m)', '3 x (station + 600 m)', '4 x (station + 600 m)',
      '3 x (station + 600 m)', '4 x (station + 600 m)', '4 x (station + 800 m)',
      '5 x (station + 800 m)', '4 x (station + 1K)', '5 x (station + 1K)',
    ]);
    assert.equal(weeks[0].rungs.find(r => r.track === 'long')!.dose.strides, true,
      'Foundation strides ride on the Long run');
  });

  test('no planned Long run exceeds 110% of the longest completed run in the last 30 days', () => {
    for (const profile of [athlete(), athlete({ current_runs_per_week: 5, longest_recent_run_minutes: 80 }),
      athlete({ current_runs_per_week: 1, longest_recent_run_minutes: 30 })]) {
      const { weeks } = simulate(profile);
      const done: { week: number; minutes: number }[] = [];
      weeks.forEach((w, i) => {
        const recent = done.filter(d => i + 1 - d.week <= 4).map(d => d.minutes);
        const long = w.rungs.find(r => r.track === 'long');
        if (long?.dose.minutes && recent.length) {
          assert.ok(long.dose.minutes <= Math.floor(Math.max(...recent) * 1.1),
            `week ${i + 1}: ${long.dose.minutes} after ${Math.max(...recent)}`);
        }
        for (const r of w.rungs) {
          if (r.dose.minutes) done.push({ week: i + 1, minutes: r.dose.minutes });
        }
      });
    }
  });

  test('a "New to it" athlete gets run-walk, and no week repeats one benchmark', () => {
    const novice = athlete({ current_runs_per_week: 0, longest_recent_run_minutes: 10, load_capacity: 1 });
    const { weeks } = simulate(novice, { equipment: ['treadmill'] });
    assert.equal(weeks[0].rungs.find(r => r.track === 'long')!.template_id, 'wo_run_walk_rebuild');
    // Run-walk walks on a treadmill; outdoors the shortest continuous run stands in.
    const outdoors = simulate(novice, { equipment: ['outdoor'] }).weeks[0].rungs.find(r => r.track === 'long')!;
    assert.equal(outdoors.dose.minutes, 20);
    for (const w of weeks) {
      assert.ok(!w.rungs.some(r => byId.get(r.template_id)?.workout_family === 'benchmark'));
    }
  });
});

describe('advanceTrack', () => {
  const rung = { phase: 'build' as PhaseType, position: 1, lighter: false,
    dose: { reps: 5, rep_minutes: 5, rpe: '6-7', label: 'Threshold 5x5 min' } };
  const result = (over: Partial<RunResult> = {}): RunResult => ({
    ...rung, variant: 'green', ended_early: false, reps_missed: false, session_rpe: 7, pain: 'none', ...over,
  });
  const quality = { ...newTrackState('quality'), phase: 'build' as PhaseType, position: 1 };

  test('a clean run advances one rung', () => {
    const { state, reason_code } = advanceTrack(quality, result());
    assert.equal(reason_code, 'RUN_ADVANCE');
    assert.equal(state.position, 2);
  });

  test('a replayed or corrected finish is applied to the state before the session, so it cannot advance twice', () => {
    const first = advanceTrack(quality, result({ session_rpe: null }));
    const row = { state: first.state, prev_state: quality, last_session_id: 's1' };
    // The correction arrives with the RPE: decided again from before the session.
    const corrected = advanceTrack(baseStateForFinish(row, 's1'), result({ session_rpe: 6 }));
    assert.equal(corrected.state.position, 2);
    const replayed = advanceTrack(baseStateForFinish({ ...row, state: corrected.state }, 's1'), result({ session_rpe: 6 }));
    assert.equal(replayed.state.position, 2, 'not 3');
    assert.equal(baseStateForFinish(row, 's2'), first.state, 'a new session starts from the current state');
  });

  test('one miss repeats, two in a row step back', () => {
    const one = advanceTrack(quality, result({ ended_early: true }));
    assert.equal(one.reason_code, 'RUN_REPEAT_MISSED');
    assert.equal(one.state.position, 1);
    const two = advanceTrack(one.state, result({ session_rpe: 9 }));
    assert.equal(two.reason_code, 'RUN_STEP_BACK');
    assert.equal(two.state.position, 0);
  });

  test('a skipped run leaves the rung unchanged', () => {
    const p = athlete();
    const { weeks } = simulate(p, { perform: (w, t) => (w === 5 && t === 'quality' ? 'skip' : {}) });
    assert.equal(labelOf(weeks[4], 'quality'), 'Threshold 4x6 min');
    assert.equal(labelOf(weeks[5], 'quality'), 'Threshold 4x6 min', 'it waits');
  });

  test('Express and Micro credit the week without advancing the track', () => {
    for (const variant of ['yellow', 'red'] as const) {
      const r = advanceTrack(quality, result({ variant }));
      assert.equal(r.reason_code, 'RUN_REPEAT_REDUCED');
      assert.equal(r.state.position, 1);
      assert.equal(r.state.consecutive_misses, 0, 'no miss recorded');
    }
  });

  test('no RPE repeats once, then advances if completed again', () => {
    const once = advanceTrack(quality, result({ session_rpe: null }));
    assert.equal(once.reason_code, 'RUN_REPEAT_NO_EFFORT');
    assert.equal(once.state.position, 1);
    const twice = advanceTrack(once.state, result({ session_rpe: null }));
    assert.equal(twice.reason_code, 'RUN_ADVANCE');
    assert.equal(twice.state.position, 2);
  });

  test('a lighter week holds the rung', () => {
    const r = advanceTrack(quality, result({ lighter: true }));
    assert.equal(r.reason_code, 'RUN_HOLD_LIGHTER_WEEK');
    assert.equal(r.state.position, 1);
  });

  test('"A little" pain repeats; five in a row pause the track', () => {
    let s = quality;
    for (let i = 1; i <= 4; i++) {
      const r = advanceTrack(s, result({ pain: 'little' }));
      assert.equal(r.reason_code, 'RUN_REPEAT_PAIN_LITTLE');
      s = r.state;
    }
    const fifth = advanceTrack(s, result({ pain: 'little' }));
    assert.equal(fifth.reason_code, 'RUN_PAUSED_PAIN');
    assert.equal(fifth.state.status, 'paused');
    assert.equal(advanceTrack(s, result({ pain: 'none' })).state.little_pain, 0, 'a clear run resets the count');
  });

  test('time off steps every track back one rung at 14 days, two at 28', () => {
    const states = { quality: { ...quality, position: 2 }, long: { ...newTrackState('long'), long_minutes: 60 } };
    assert.equal(layoffStepBack(states, 10).rungs, 0);
    assert.equal(layoffStepBack(states, 14).states.quality!.position, 1);
    assert.equal(layoffStepBack(states, 14).states.long!.long_minutes, 55);
    assert.equal(layoffStepBack(states, 28).states.quality!.position, 0);
  });
});

describe('pain and substitutions', () => {
  test('pain pauses hard running and every run becomes easy low-impact work', () => {
    const { weeks, states } = simulate(athlete(), { perform: (w, t) => (w === 5 && t === 'long' ? { pain: 'yes' } : {}) });
    assert.equal(states.long!.status, 'paused');
    for (const r of weeks[5].rungs) {
      assert.equal(r.dose.substitute, 'pain', `${r.track} in week 6`);
      assert.equal(r.dose.rpe, '3-4');
      assert.ok(matchesStimulus(byId.get(r.template_id)!, 'low_impact_aerobic'), byId.get(r.template_id)!.name);
    }
  });

  test('confirming pain-free resumes one rung lower, starting with an easy run', () => {
    const paused = { ...newTrackState('quality'), phase: 'build' as PhaseType, position: 2, status: 'paused' as const };
    const back = resumeTrack(paused);
    assert.equal(back.status, 'resuming');
    assert.equal(back.position, 1);
    const plan = planRunningWeek({
      profile: athlete(),
      week: { phase: 'build', phaseWeek: 3, programWeek: 6, lighter: false, firstPhase: 'foundation',
        profile: athlete(), equipment: ALL_KIT, cutover: false },
      history: { longest_30d_minutes: 50, longest_block_minutes: 50, last_full: {} },
      runWeeks: [], states: { quality: back }, canUse: canUseFor(engineInput()), ergTemplates: [], canRun: true,
    });
    const q = plan.rungs.find(r => r.track === 'quality')!;
    assert.equal(q.reason_code, 'RUN_RESUME_EASY');
    assert.match(q.dose.label, /^Easy/);
    const after = advanceTrack(back, {
      phase: 'build', position: 1, dose: q.dose, lighter: false, variant: 'green',
      ended_early: false, reps_missed: false, session_rpe: 4, pain: 'none',
    });
    assert.equal(after.state.status, 'active');
    assert.equal(after.state.position, 1);
  });

  test('with low impact required, a run is the same minutes and effort on an erg, credited but held', () => {
    const { weeks, states } = simulate(athlete(), { lowImpact: true });
    const w5 = weeks[4];
    const q = w5.rungs.find(r => r.track === 'quality')!;
    assert.equal(q.dose.substitute, 'low_impact');
    assert.equal(q.dose.rpe, '6-7', 'same effort');
    assert.equal(q.rung_id, 'quality.build.1', 'the rung it stands in for');
    assert.ok(!byId.get(q.template_id)!.blocks.some(b => b.exercises.some(e => e.exercise_id === 'ex_run')));
    assert.equal(states.quality!.position, 0, 'the run rung holds');
    assert.deepEqual(w5.unfilled, []);
  });

  test('outside those cases an erg never fills a run slot', () => {
    const { weeks } = simulate(athlete());
    for (const w of weeks) for (const r of w.rungs) assert.equal(r.dose.substitute, undefined);
  });
});
