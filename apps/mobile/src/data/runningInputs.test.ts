import assert from 'node:assert/strict';
import { test, describe } from 'node:test';

import {
  asksDoubles, confirmPatch, LONGEST_RUN_CHOICES, needsRunningConfirm, NO_RUNNING_INPUTS,
  RUNNING_INPUT_DEFAULTS, runningInputsSummary, runningInputsToSave,
} from './runningInputs.ts';
import { RUNNING_INPUT_DEFAULTS as PLANNER_DEFAULTS } from '../../../../supabase/functions/_shared/running-config.ts';

describe('Running inputs', () => {
  test('the app offers the defaults the planner assumes', () => {
    assert.deepEqual(RUNNING_INPUT_DEFAULTS, PLANNER_DEFAULTS);
  });

  test('doubles are not asked of a rebuilding athlete, and are saved as 0', () => {
    assert.equal(asksDoubles(1), false);
    assert.equal(asksDoubles(2), true);
    assert.equal(asksDoubles(null), true);
    const saved = runningInputsToSave({ ...NO_RUNNING_INPUTS, doubles_per_week: 2 }, 1);
    assert.equal(saved.doubles_per_week, 0);
  });

  test('the confirm prompt shows once, to athletes with a plan', () => {
    assert.equal(needsRunningConfirm({ confirmedAt: null, hasPlan: true }), true);
    assert.equal(needsRunningConfirm({ confirmedAt: null, hasPlan: false }), false);
    assert.equal(needsRunningConfirm({ confirmedAt: '2026-12-01T00:00:00Z', hasPlan: true }), false);
  });

  test('confirming fills the defaults and keeps what was answered', () => {
    const now = new Date('2026-12-27T10:00:00Z');
    const patch = confirmPatch({ ...NO_RUNNING_INPUTS, current_runs_per_week: 4 }, 3, now);
    assert.equal(patch.training_days_per_week, 5);
    assert.equal(patch.doubles_per_week, 0);
    assert.equal(patch.current_runs_per_week, 4);
    assert.equal(patch.longest_recent_run_minutes, null);
    assert.equal(patch.running_inputs_confirmed_at, now.toISOString());
  });

  test('every longest-run choice is inside the stored range', () => {
    for (const c of LONGEST_RUN_CHOICES) assert.ok(c.value >= 0 && c.value <= 180, c.label);
    assert.equal(LONGEST_RUN_CHOICES.find(c => c.value === 90)!.label, '90 min');
    assert.equal(LONGEST_RUN_CHOICES.find(c => c.value === 120)!.label, '2 hours');
  });

  test('the Profile summary reads the answers, or the defaults', () => {
    assert.equal(runningInputsSummary(NO_RUNNING_INPUTS), '5 days · 2 runs a week');
    assert.equal(runningInputsSummary({ ...NO_RUNNING_INPUTS, training_days_per_week: 4,
      doubles_per_week: 1, current_runs_per_week: 1 }), '4 days + 1 doubles · 1 run a week');
  });
});
