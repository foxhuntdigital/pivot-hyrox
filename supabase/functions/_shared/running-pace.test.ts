/**
 * Pace targets (docs/running-coach.md, "Pace targets").
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  comparablePaceSeries, goalCheck, paceTargetFor, raceLegEstimate, type PaceSession,
} from './running-pace.ts';
import { RACE_LEG_ALLOWANCE_SECONDS } from './running-config.ts';
import { TIRED_LEGS_ALLOWANCE } from '../../../apps/mobile/src/data/goals.ts';

const THRESHOLD = { kind: 'threshold', dose: { reps: 4, rep_minutes: 6, rpe: '6-7', label: 'Threshold 4x6 min' } };
const ONE_K = { kind: 'one_k', dose: { reps: 4, rep_meters: 1000, rpe: '6-7', label: '4x1K' } };

/** A threshold session: four 6-minute reps at `pace` s/km (1,200 m at 5:00/km). */
const threshold = (date: string, pace: number, rpe: number | null = 7, over: Partial<PaceSession> = {}): PaceSession => ({
  session_id: `t-${date}`, date, type: 'threshold', context: 'fresh', surface: 'outdoor', rpe,
  rep_minutes: 6, reps: Array(4).fill({ meters: Math.round(360 / pace * 1000), seconds: 360 }), ...over,
});
const oneK = (date: string, pace: number, rpe = 7, over: Partial<PaceSession> = {}): PaceSession => ({
  session_id: `k-${date}`, date, type: 'one_k', context: 'fresh', surface: 'outdoor', rpe,
  rep_meters: 1000, reps: Array(4).fill({ meters: 1000, seconds: pace }), ...over,
});
const TODAY = '2027-02-01';
const target = (rung: typeof THRESHOLD, sessions: PaceSession[], benchmark: { pace_seconds_per_km: number; date: string } | null = null) =>
  paceTargetFor(rung, sessions, benchmark, { today: TODAY, surface: 'outdoor' });

describe('stages', () => {
  test('no pace appears before 3 comparable sessions or a 5K benchmark', () => {
    const two = [threshold('2027-01-20', 300), threshold('2027-01-27', 300)];
    const t = target(THRESHOLD, two);
    assert.equal(t.stage, 'effort');
    assert.equal(t.range, undefined);
    assert.equal(t.cue, 'You could speak in short sentences.');
  });

  test('three comparable sessions in 28 days show the median plus or minus 5 s/km, rounded to 5', () => {
    const t = target(THRESHOLD, [threshold('2027-01-10', 302), threshold('2027-01-20', 298), threshold('2027-01-27', 301)]);
    assert.equal(t.stage, 'range');
    assert.deepEqual(t.range, { fast: 295, slow: 305 });
    assert.equal(t.source, 'comparable');
    assert.match(t.note!, /effort wins/);
  });

  test('a 6-minute threshold rep counts, though it is 1,200 m and no distance band', () => {
    const s = comparablePaceSeries([threshold('2027-01-10', 300)], { type: 'threshold', context: 'fresh', surface: 'outdoor' });
    assert.equal(s.sessions.length, 1);
  });

  test('a 5K benchmark unlocks a provisional range, which three comparable sessions replace', () => {
    const bench = { pace_seconds_per_km: 280, date: '2027-01-05' };
    const pro = target(ONE_K, [], bench);
    assert.deepEqual(pro.range, { fast: 285, slow: 295 });
    assert.equal(pro.label, 'Estimated from your 5K');
    assert.deepEqual(target(THRESHOLD, [], bench).range, { fast: 295, slow: 305 });
    const earned = target(ONE_K, [oneK('2027-01-12', 290), oneK('2027-01-19', 292), oneK('2027-01-26', 288)], bench);
    assert.equal(earned.source, 'comparable');
    assert.equal(earned.label, undefined);
  });

  test('tempo has no benchmark shortcut', () => {
    const tempo = { kind: 'tempo', dose: { reps: 3, rep_minutes: 6, rpe: '6-7', label: 'Tempo 3x6 min' } };
    assert.equal(target(tempo, [], { pace_seconds_per_km: 280, date: '2027-01-05' }).stage, 'effort');
  });
});

describe('earned updates', () => {
  const base = [threshold('2027-01-04', 300), threshold('2027-01-06', 300), threshold('2027-01-08', 300)];

  test('a faster run at a higher RPE does not move the range', () => {
    const t = target(THRESHOLD, [...base, threshold('2027-01-20', 285, 8), threshold('2027-01-27', 284, 8)]);
    assert.deepEqual(t.range, { fast: 295, slow: 305 });
  });

  test('faster at the same RPE moves it, once a week at most', () => {
    const faster = [...base, threshold('2027-01-16', 288), threshold('2027-01-17', 288)];
    assert.deepEqual(target(THRESHOLD, faster).range, { fast: 285, slow: 295 });
    // A second move inside the same week waits.
    const again = [...faster, threshold('2027-01-19', 276), threshold('2027-01-20', 276), threshold('2027-01-21', 276)];
    const t = paceTargetFor(THRESHOLD, again, null, { today: '2027-01-21', surface: 'outdoor' });
    assert.deepEqual(t.range, { fast: 285, slow: 295 });
  });

  test('a change under 1% does not move it', () => {
    const t = target(THRESHOLD, [...base, threshold('2027-01-20', 298), threshold('2027-01-27', 298)]);
    assert.deepEqual(t.range, { fast: 295, slow: 305 });
  });
});

describe('what never compares', () => {
  test('treadmill and outdoor, fresh and compromised never share a set', () => {
    const mixed = [threshold('2027-01-10', 300), threshold('2027-01-20', 300, 7, { surface: 'treadmill' }),
      threshold('2027-01-27', 300, 7, { context: 'compromised' })];
    assert.equal(target(THRESHOLD, mixed).stage, 'effort');
  });

  test('a session without a surface, an RPE or two full reps does not count', () => {
    const s = comparablePaceSeries([
      threshold('2027-01-10', 300, 7, { surface: null }),
      threshold('2027-01-11', 300, null),
      threshold('2027-01-12', 300, 7, { reps: [{ meters: 1200, seconds: 360 }, { meters: 400, seconds: 120 }] }),
    ], { type: 'threshold', context: 'fresh', surface: 'outdoor' });
    assert.equal(s.sessions.length, 0);
  });

  test('an RPE more than 1 from the set’s median is left out', () => {
    const s = comparablePaceSeries([threshold('2027-01-10', 300), threshold('2027-01-11', 300),
      threshold('2027-01-12', 300), threshold('2027-01-13', 260, 9)], { type: 'threshold', context: 'fresh', surface: 'outdoor' });
    assert.equal(s.sessions.length, 3);
  });
});

describe('limits', () => {
  test('Easy and Long show a recent pace as information only', () => {
    const easy = { kind: 'long', dose: { minutes: 50, rpe: '3-4', label: 'Long run 50 min' } };
    const run: PaceSession = { session_id: 'e1', date: '2027-01-20', type: 'easy', context: 'fresh',
      surface: 'outdoor', rpe: 3, reps: [{ meters: 8000, seconds: 3000 }, { meters: 2000, seconds: 760 }] };
    const t = target(easy as any, [run]);
    assert.equal(t.stage, 'info');
    assert.equal(t.range, undefined);
    assert.ok(t.recent_pace);
  });

  test('compromised runs show effort only, and only 1K compromised runs unlock a pace', () => {
    const comp = (m: number) => (date: string): PaceSession => ({
      session_id: `c${m}-${date}`, date, type: `compromised_${m}`, context: 'compromised', surface: 'outdoor',
      rpe: 7, rep_meters: m, reps: Array(4).fill({ meters: m, seconds: m * 0.31 }),
    });
    const dates = ['2027-01-10', '2027-01-20', '2027-01-27'];
    const r600 = { kind: 'compromised', dose: { reps: 4, rep_meters: 600, rpe: '6-7', label: '' } };
    const r1k = { kind: 'compromised', dose: { reps: 4, rep_meters: 1000, rpe: '6-7', label: '' } };
    assert.equal(target(r600 as any, dates.map(comp(600))).stage, 'effort');
    assert.equal(target(r1k as any, dates.slice(0, 2).map(comp(1000))).stage, 'effort');
    assert.equal(target(r1k as any, dates.map(comp(1000))).stage, 'range');
  });

  test('on a treadmill the range is also a speed, in the athlete’s unit', () => {
    const tm = [threshold('2027-01-10', 300, 7, { surface: 'treadmill' }), threshold('2027-01-20', 300, 7, { surface: 'treadmill' }),
      threshold('2027-01-27', 300, 7, { surface: 'treadmill' })];
    const mph = paceTargetFor(THRESHOLD, tm, null, { today: TODAY, surface: 'treadmill', speedUnit: 'mph' });
    assert.deepEqual(mph.speed, { slow: 7.3, fast: 7.6, unit: 'mph' });
    const kmh = paceTargetFor(THRESHOLD, tm, null, { today: TODAY, surface: 'treadmill', speedUnit: 'kmh' });
    assert.deepEqual(kmh.speed, { slow: 11.8, fast: 12.2, unit: 'kmh' });
  });

  test('a run done on an erg has no pace', () => {
    const sub = { kind: 'threshold', dose: { ...THRESHOLD.dose, substitute: 'low_impact' as const } };
    assert.equal(target(sub as any, [threshold('2027-01-10', 300), threshold('2027-01-20', 300), threshold('2027-01-27', 300)]).stage, 'effort');
  });
});

describe('goal check', () => {
  const repeats = [oneK('2027-01-12', 310), oneK('2027-01-19', 310), oneK('2027-01-26', 310)];

  test('changing the race goal changes no pace target', () => {
    const before = target(ONE_K, repeats);
    goalCheck(300, repeats, TODAY);
    goalCheck(270, repeats, TODAY);
    assert.deepEqual(target(ONE_K, repeats), before);
  });

  test('from 1K repeats, race legs are the median plus 15 s/km, labelled an estimate', () => {
    const g = goalCheck(300, repeats, TODAY)!;
    assert.equal(g.estimate, 325);
    assert.equal(g.from, 'repeats');
    assert.equal(g.text, 'Your fitness points to about 5:25 race legs (estimated from your 1K repeats). Your goal is 5:00.');
  });

  test('three compromised 1K runs are the race-leg estimate itself', () => {
    const comp = ['2027-01-12', '2027-01-19', '2027-01-26'].map(date => ({
      session_id: `c-${date}`, date, type: 'compromised_1000' as const, context: 'compromised' as const,
      surface: 'outdoor' as const, rpe: 7, rep_meters: 1000, reps: Array(4).fill({ meters: 1000, seconds: 322 }),
    }));
    assert.deepEqual(raceLegEstimate([...repeats, ...comp], TODAY), { pace: 322, from: 'compromised' });
  });

  test('no goal, or no evidence, says nothing', () => {
    assert.equal(goalCheck(null, repeats, TODAY), null);
    assert.equal(goalCheck(300, [], TODAY), null);
  });

  test('the app and the server use the same race-leg allowance', () => {
    assert.equal(TIRED_LEGS_ALLOWANCE, RACE_LEG_ALLOWANCE_SECONDS);
  });
});
