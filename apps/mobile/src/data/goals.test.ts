import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  draftGoals, targetsText,
  formatDuration, formatFinish, goalProblem, parseFinish, parsePace, repeatPace,
  roxzoneEstimate, splitOf, suggestedPace,
} from './goals.ts';

describe('Goals', () => {
  test('a finish time reads the way people type it', () => {
    assert.equal(parseFinish('1:15:00'), 4500);
    assert.equal(parseFinish('1:15'), 4500, 'two parts with a small first part are h:mm');
    assert.equal(parseFinish('75:30'), 4530, 'a large first part is mm:ss');
    assert.equal(parseFinish('75'), 4500, 'a bare number is minutes');
    assert.equal(parseFinish(''), null);
    assert.equal(parseFinish('1:75:00'), null);
    assert.equal(parseFinish('abc'), null);
  });

  test('a pace reads with or without the colon', () => {
    assert.equal(parsePace('5:00'), 300);
    assert.equal(parsePace('4:45'), 285);
    assert.equal(parsePace('445'), 285);
    assert.equal(parsePace('5'), 300);
    assert.equal(parsePace('5:75'), null);
  });

  test('times format back', () => {
    assert.equal(formatFinish(4500), '1:15:00');
    assert.equal(formatDuration(2400), '40:00');
    assert.equal(formatDuration(3750), '1:02:30');
  });

  test('1:15 with 5:00 legs leaves about 29 minutes of stations', () => {
    const split = splitOf({ finish_seconds: 4500, run_pace_seconds_per_km: 300, roxzone_seconds: null })!;
    assert.equal(split.runs, 2400);
    assert.equal(split.roxzone, 360, '8% of 1:15:00 is 6:00');
    assert.equal(split.stations, 1740);
    assert.equal(split.roxzone_estimated, true);
  });

  test("the athlete's own Roxzone replaces the estimate", () => {
    const split = splitOf({ finish_seconds: 4500, run_pace_seconds_per_km: 300, roxzone_seconds: 480 })!;
    assert.equal(split.stations, 1620);
    assert.equal(split.roxzone_estimated, false);
  });

  test('an impossible pair is a problem, a hard one is not', () => {
    assert.equal(goalProblem({ finish_seconds: 4500, run_pace_seconds_per_km: 300, roxzone_seconds: null }), null);
    assert.match(goalProblem({ finish_seconds: 3000, run_pace_seconds_per_km: 300, roxzone_seconds: null })!,
      /for all eight stations/);
    assert.match(goalProblem({ finish_seconds: 2400, run_pace_seconds_per_km: 330, roxzone_seconds: null })!,
      /runs alone/);
    assert.match(goalProblem({ finish_seconds: null, run_pace_seconds_per_km: 120, roxzone_seconds: null })!,
      /2:30 and 10:00/);
  });

  test('a run pace on its own needs no finish time', () => {
    assert.equal(goalProblem({ finish_seconds: null, run_pace_seconds_per_km: 300, roxzone_seconds: null }), null);
  });

  test('suggestions and the repeat pace', () => {
    assert.equal(suggestedPace(4500), 300);
    assert.equal(roxzoneEstimate(4500), 360);
    assert.equal(repeatPace(300), 285);
  });

  test('the form reads blank as no target and junk as a problem', () => {
    const kept = { finish_seconds: 4500, run_pace_seconds_per_km: 300, roxzone_seconds: null };
    assert.deepEqual(draftGoals({ finish: '1:15:00', pace: '5:00', roxzone: '' }, true, kept).goals, kept);
    assert.equal(draftGoals({ finish: '', pace: '', roxzone: '' }, true, kept).goals.finish_seconds, null);
    assert.match(draftGoals({ finish: '1:15:', pace: '', roxzone: '' }, true, kept).problem!, /1:15:00/);
  });

  test('a block keeps the finish time it does not show', () => {
    const kept = { finish_seconds: 4500, run_pace_seconds_per_km: 300, roxzone_seconds: 420 };
    const { goals, problem } = draftGoals({ finish: '', pace: '4:50', roxzone: '' }, false, kept);
    assert.equal(goals.finish_seconds, 4500);
    assert.equal(goals.roxzone_seconds, 420);
    assert.equal(goals.run_pace_seconds_per_km, 290);
    assert.equal(problem, null);
  });

  test('stored targets round-trip through the form', () => {
    const goals = { finish_seconds: 4530, run_pace_seconds_per_km: 295, roxzone_seconds: 400 };
    assert.deepEqual(draftGoals(targetsText(goals), true, goals).goals, goals);
  });
});
