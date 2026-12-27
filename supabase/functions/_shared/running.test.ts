/**
 * The running coach's weekly budget, ramp and track choice
 * (docs/running-coach.md, "Weekly run count").
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  isExperiencedRacer, isLighterWeek, runCountThisWeek, tracksForWeek, TRACK_STIMULUS,
  weeklySessionBudget, weekOutcome, type RunningProfile, type RunWeek,
} from './running.ts';
import { planPhases, trackWeekStimuli, type PhaseType } from './periodization.ts';

const athlete = (over: Partial<RunningProfile> = {}): RunningProfile => ({
  training_days_per_week: 5, doubles_per_week: 0, current_runs_per_week: 3,
  longest_recent_run_minutes: 45, hybrid_races_completed: 0, load_capacity: 2,
  running_weakness: false, aerobic_weakness: false, rebuilding: false, pain: false,
  ...over,
});

const cleanWeek = (phase: PhaseType = 'build', planned = 3): RunWeek =>
  ({ phase, lighter: false, planned_runs: planned, full: planned, reduced: 0, pain: false });

describe('weekly session budget', () => {
  test('five training days gives three runs and two strength sessions', () => {
    const b = weeklySessionBudget(athlete(), 'build');
    assert.equal(b.target_runs, 3);
    assert.equal(b.strength, 2);
    assert.equal(b.optional_run, false);
  });

  test('a Running speed weakness at five days keeps 3 runs and 2 strength, and adds an Optional run', () => {
    const b = weeklySessionBudget(athlete({ running_weakness: true }), 'build');
    assert.equal(b.target_runs, 3);
    assert.equal(b.strength, 2);
    assert.equal(b.optional_run, true);
  });

  test('three training days and no doubles gives two runs and one strength session', () => {
    const b = weeklySessionBudget(athlete({ training_days_per_week: 3 }), 'build');
    assert.equal(b.target_runs, 2);
    assert.equal(b.strength, 1);
    assert.equal(b.optional_run, false);
  });

  test('the table, row by row', () => {
    const rows: [number, boolean, number, number, number][] = [
      [3, false, 2, 1, 0], [4, false, 3, 1, 0], [5, false, 3, 2, 0], [5, true, 3, 2, 0],
      [6, false, 3, 2, 1], [6, true, 4, 2, 0], [7, false, 3, 2, 2], [7, true, 4, 2, 1],
    ];
    for (const [sessions, weakness, runs, strength, erg] of rows) {
      const days = Math.min(6, sessions);
      const b = weeklySessionBudget(athlete({
        training_days_per_week: days, doubles_per_week: sessions - days, running_weakness: weakness,
      }), 'build');
      assert.deepEqual([b.sessions, b.target_runs, b.strength, b.easy_erg],
        [sessions, runs, strength, erg], `${sessions} sessions, weakness ${weakness}`);
    }
  });

  test('doubles are capped at seven sessions and ignored at load capacity 1', () => {
    assert.equal(weeklySessionBudget(athlete({ training_days_per_week: 6, doubles_per_week: 3 }), 'build').sessions, 7);
    assert.equal(weeklySessionBudget(athlete({ doubles_per_week: 2, load_capacity: 1 }), 'build').sessions, 5);
  });

  test('raising doubles never adds a hard run', () => {
    for (const phase of ['foundation', 'build', 'specific', 'peak', 'taper'] as const) {
      const hard = (doubles: number) => {
        const p = athlete({ training_days_per_week: 4, doubles_per_week: doubles });
        const slots = tracksForWeek(weeklySessionBudget(p, phase).target_runs, phase, false);
        return slots.filter(s => s.track === 'quality' || s.track === 'compromised').length;
      };
      for (let d = 1; d <= 3; d++) assert.ok(hard(d) <= hard(0), `${phase}, ${d} doubles`);
    }
  });

  test('a running weakness never lowers the strength count', () => {
    for (let days = 3; days <= 6; days++) {
      for (let doubles = 0; doubles <= 3; doubles++) {
        for (const phase of ['foundation', 'build', 'specific', 'peak', 'taper', 'race'] as const) {
          const p = { training_days_per_week: days, doubles_per_week: doubles };
          assert.ok(weeklySessionBudget(athlete({ ...p, running_weakness: true }), phase).strength
            >= weeklySessionBudget(athlete(p), phase).strength, `${days}+${doubles} ${phase}`);
        }
      }
    }
  });

  test('peak and taper drop to one strength session, race week to none, and nothing fills the slot', () => {
    for (const [phase, strength] of [['peak', 1], ['taper', 1], ['race', 0]] as const) {
      const b = weeklySessionBudget(athlete({ training_days_per_week: 6 }), phase);
      assert.equal(b.strength, strength, phase);
      assert.equal(b.easy_erg, phase === 'race' ? 0 : 1, `${phase} erg is unchanged`);
    }
    assert.equal(weeklySessionBudget(athlete(), 'race').target_runs, 1);
    assert.equal(weeklySessionBudget(athlete(), 'race').race_week_easy, true);
  });

  test('no optional run in peak, taper or race week', () => {
    for (const phase of ['peak', 'taper', 'race'] as const) {
      assert.equal(weeklySessionBudget(athlete({ running_weakness: true }), phase).optional_run, false);
    }
  });
});

describe('the ramp', () => {
  const sixWithWeakness = athlete({
    training_days_per_week: 6, current_runs_per_week: 1, running_weakness: true,
  });

  test('starts at two for an athlete running once a week, then three and four no sooner than two weeks apart', () => {
    const budget = weeklySessionBudget(sixWithWeakness, 'build');
    assert.equal(budget.target_runs, 4);
    const weeks: RunWeek[] = [];
    const counts: number[] = [];
    for (let w = 0; w < 8; w++) {
      const c = runCountThisWeek(sixWithWeakness, { weeks, week: { phase: 'build', lighter: false }, budget });
      counts.push(c.runs);
      assert.equal(c.easy_erg, 4 - c.runs, 'the open slot is easy erg work');
      weeks.push(cleanWeek('build', c.runs));
    }
    assert.deepEqual(counts, [2, 2, 3, 3, 4, 4, 4, 4]);
  });

  test('a missed run resets the counter and a lighter week pauses it', () => {
    const budget = weeklySessionBudget(sixWithWeakness, 'build');
    const run = (weeks: RunWeek[]) =>
      runCountThisWeek(sixWithWeakness, { weeks, week: { phase: 'build', lighter: false }, budget }).runs;
    const missed = { ...cleanWeek('build', 2), full: 1 };
    assert.equal(run([cleanWeek('build', 2), missed]), 2);
    const lighter = { ...cleanWeek('build', 2), lighter: true };
    assert.equal(run([cleanWeek('build', 2), lighter]), 2, 'paused, not counted');
    assert.equal(run([cleanWeek('build', 2), lighter, cleanWeek('build', 2)]), 3);
  });

  test('never adds a run into a lighter week, peak, taper or race week', () => {
    const budget = weeklySessionBudget(sixWithWeakness, 'build');
    const two = [cleanWeek('build', 2), cleanWeek('build', 2)];
    for (const week of [{ phase: 'build' as const, lighter: true }, { phase: 'peak' as const, lighter: false }]) {
      assert.equal(runCountThisWeek(sixWithWeakness, { weeks: two, week, budget }).runs, 2);
    }
  });

  test('pain resets the counter, "A little" included', () => {
    assert.equal(weekOutcome({ ...cleanWeek(), pain: true }), 'reset');
    assert.equal(weekOutcome({ ...cleanWeek(), lighter: true, pain: true }), 'reset');
    assert.equal(weekOutcome({ ...cleanWeek(), full: 2, reduced: 1 }), 'paused');
  });

  test('a 28-day layoff returns to the starting run count', () => {
    const budget = weeklySessionBudget(sixWithWeakness, 'build');
    const weeks: (RunWeek & { outcome?: 'layoff' })[] = [
      cleanWeek('build', 2), cleanWeek('build', 2), cleanWeek('build', 3), cleanWeek('build', 3),
      { ...cleanWeek('build', 4), outcome: 'layoff' },
    ];
    assert.equal(runCountThisWeek(sixWithWeakness, { weeks, week: { phase: 'build', lighter: false }, budget }).runs, 2);
  });

  test('the Optional run is offered only after two clean weeks at three runs', () => {
    const p = athlete({ running_weakness: true });
    const budget = weeklySessionBudget(p, 'build');
    const week = { phase: 'build' as const, lighter: false };
    assert.equal(runCountThisWeek(p, { weeks: [cleanWeek()], week, budget }).optional_run, false);
    assert.equal(runCountThisWeek(p, { weeks: [cleanWeek(), cleanWeek()], week, budget }).optional_run, true);
    assert.equal(runCountThisWeek(p, { weeks: [cleanWeek(), cleanWeek()],
      week: { phase: 'build', lighter: true }, budget }).optional_run, false, 'never in a lighter week');
  });
});

describe('which tracks run', () => {
  test('two runs in Build alternate Quality and Compromised from the first Build week', () => {
    const second = (phaseWeek: number) => tracksForWeek(2, 'build', false, { phaseWeek })
      .map(s => s.track).find(t => t !== 'long');
    assert.deepEqual([1, 2, 3, 4].map(second), ['quality', 'compromised', 'quality', 'compromised']);
  });

  test('three runs, by phase, with the protected order setting Key and rank', () => {
    const shape = (phase: PhaseType, experienced = false) =>
      tracksForWeek(3, phase, experienced).map(s => `${s.track}${s.variant ? `:${s.variant}` : ''}/${s.role}`);
    assert.deepEqual(shape('foundation'), ['long/key', 'quality/key', 'easy:strides/supporting']);
    assert.deepEqual(shape('foundation', true), ['long/key', 'quality/key', 'compromised:light/supporting']);
    assert.deepEqual(shape('build'), ['quality/key', 'long/key', 'compromised/supporting']);
    assert.deepEqual(shape('specific'), ['compromised/key', 'quality/key', 'long/supporting']);
    assert.deepEqual(shape('taper'), ['quality/key', 'compromised/key', 'long/supporting']);
    assert.deepEqual(shape('race'), ['quality/key']);
  });

  test('a fourth run is Easy, and Taper has no fourth run', () => {
    assert.equal(tracksForWeek(4, 'build', false).at(-1)!.track, 'easy');
    assert.equal(tracksForWeek(4, 'taper', false).length, 3);
  });

  test('the Optional run ranks last', () => {
    const slots = tracksForWeek(3, 'build', false, { optionalRun: true });
    assert.deepEqual(slots.at(-1), { track: 'easy', role: 'optional', rank: 3 });
  });

  test('an experienced racer needs a race, three runs a week and no pain — not a fitness label', () => {
    assert.equal(isExperiencedRacer(athlete({ hybrid_races_completed: 1 })), true);
    assert.equal(isExperiencedRacer(athlete({ hybrid_races_completed: 0, load_capacity: 4 })), false);
    assert.equal(isExperiencedRacer(athlete({ hybrid_races_completed: 2, current_runs_per_week: 2 })), false);
    assert.equal(isExperiencedRacer(athlete({ hybrid_races_completed: 2, pain: true })), false);
    assert.equal(isExperiencedRacer(athlete({ hybrid_races_completed: 2, rebuilding: true })), false);
  });
});

describe('lighter weeks', () => {
  test('a 12-week plan is lighter in weeks 4 and 8 only', () => {
    const phases = planPhases('2027-01-04', '2027-03-27');
    assert.equal(phases.reduce((n, p) => n + p.weeks, 0), 12);
    const byWeek: PhaseType[] = phases.flatMap(p => Array(p.weeks).fill(p.phase_type));
    const phaseOf = (w: number) => byWeek[w - 1] ?? null;
    const lighter = byWeek.map((_, i) => i + 1).filter(w => isLighterWeek(w, phaseOf));
    assert.deepEqual(lighter, [4, 8]);
  });

  test('a lighter week directly before Taper is skipped', () => {
    const byWeek: PhaseType[] = ['foundation', 'build', 'build', 'specific', 'taper', 'race'];
    assert.equal(isLighterWeek(4, w => byWeek[w - 1] ?? null), false);
    const longer: PhaseType[] = ['foundation', 'build', 'build', 'specific', 'specific', 'taper'];
    assert.equal(isLighterWeek(4, w => longer[w - 1] ?? null), true);
  });
});

describe('the week\'s requirements', () => {
  test('Key runs, then strength, then Supporting runs, then easy erg; Optional writes nothing', () => {
    const slots = tracksForWeek(3, 'build', false, { optionalRun: true });
    const stimuli = trackWeekStimuli({
      slots, stimulusFor: t => TRACK_STIMULUS[t as keyof typeof TRACK_STIMULUS],
      strength: 2, easyErg: 1, easyAerobicFirst: false,
    });
    assert.deepEqual(stimuli.map(s => [s.stimulus_type, s.target_exposures, s.priority]), [
      ['track_quality', 1, 1], ['track_long', 1, 1], ['strength', 2, 2],
      ['track_compromised', 1, 2], ['low_impact_aerobic', 1, 3],
    ]);
  });

  test('an Aerobic endurance weakness makes the first erg slot easy aerobic work on a run or an erg', () => {
    const stimuli = trackWeekStimuli({
      slots: [], stimulusFor: t => t, strength: 0, easyErg: 2, easyAerobicFirst: true,
    });
    assert.deepEqual(stimuli.map(s => s.stimulus_type), ['easy_aerobic', 'low_impact_aerobic']);
  });
});
