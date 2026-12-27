/**
 * Running track doses (`applyDose`): one template serves every rung that
 * shares its shape, at the rung's minutes, reps, distance, rest and station.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { applyDose } from './dose.ts';
import type { WorkoutTemplate } from './types.ts';

const fixture = JSON.parse(readFileSync(
  new URL('../../../tests/engine-fixtures/content.json', import.meta.url), 'utf8'));
const byId = new Map<string, WorkoutTemplate>(fixture.templates.map((t: WorkoutTemplate) => [t.id, t]));
const get = (id: string) => byId.get(id)!;
const main = (t: WorkoutTemplate) => t.blocks.find(b => b.title === 'Main' && (b.rounds ?? 1) > 1)!;

describe('applyDose', () => {
  test('a Long run takes the rung\'s minutes, and its estimate follows', () => {
    const t = applyDose(get('run_long_aerobic_01'), { minutes: 49, rpe: '3-4', label: 'Long run 49 min' });
    assert.equal(t.blocks[0].exercises[0].quantity, 49);
    assert.equal(t.blocks[0].duration_minutes, 49);
    assert.equal(t.estimated_minutes, 49);
    assert.equal(t.dose?.label, 'Long run 49 min');
    assert.equal(get('run_long_aerobic_01').blocks[0].exercises[0].quantity, 60, 'the library copy is untouched');
  });

  test('an interval rung sets reps and rep length and keeps the warm-up and cool-down', () => {
    const t = applyDose(get('run_threshold_02'), { reps: 3, rep_minutes: 6, rest_seconds: 120, rpe: '6-7', label: 'Threshold 3x6 min' });
    const m = main(t);
    assert.equal(m.rounds, 3);
    assert.equal(m.exercises[0].quantity, 6);
    assert.equal(m.exercises[0].target_rpe, 7);
    assert.equal(t.intensity_target, 'RPE 6-7');
    assert.equal(t.blocks.length, get('run_threshold_02').blocks.length);
    assert.ok(t.estimated_minutes < get('run_threshold_02').estimated_minutes, 'one rep fewer is shorter');
  });

  test('a 1K rung can add a rep to a 4x1K template', () => {
    const t = applyDose(get('run_1k_repeats_01'), { reps: 5, rep_meters: 1000, rpe: '6-7', label: '5x1K' });
    assert.equal(main(t).rounds, 5);
    assert.equal(main(t).exercises[0].quantity, 1000);
  });

  test('a compromised rung swaps the station and keeps the run', () => {
    const t = applyDose(get('run_compromised_600'), {
      reps: 4, rep_meters: 600, rpe: '6-7', label: '4 x (station + 600 m)',
      station: { exercise_id: 'ex_skierg', prescription_type: 'distance', quantity: 250, quantity_unit: 'm' },
    });
    const [station, run] = main(t).exercises;
    assert.equal(main(t).rounds, 4);
    assert.equal(station.exercise_id, 'ex_skierg');
    assert.equal(station.quantity, 250);
    assert.equal(run.exercise_id, 'ex_run');
    assert.equal(run.quantity, 600);
  });

  test('strides are added before the cool-down when the template has none', () => {
    const t = applyDose(get('run_long_aerobic_01'), { minutes: 45, strides: true, label: 'Long run 45 min' });
    const strides = t.blocks.find(b => b.title === 'Strides')!;
    assert.equal(strides.rounds, 6);
    assert.equal(strides.exercises[0].quantity_unit, 's');
    const easy = applyDose(get('run_easy_base_03'), { minutes: 30, strides: true, label: 'Easy 30 min + strides' });
    assert.equal(easy.blocks.filter(b => b.exercises.some(e => e.quantity_unit === 's')).length, 1,
      'a template with strides keeps one set of them');
    assert.equal(easy.blocks[0].exercises[0].quantity, 30);
  });

  test('an easy erg session takes minutes too', () => {
    const t = applyDose(get('wo_ski_zone_2_30'), { minutes: 20, rpe: '3-4', label: 'Easy erg 20 min' });
    assert.equal(t.blocks[0].exercises[0].quantity, 20);
  });
});
