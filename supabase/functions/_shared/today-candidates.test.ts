import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { todayCandidateTiers } from './today-candidates.ts';

const t = (id: string) => ({ id } as any);
const LIB = [t('k1'), t('ski'), t('lunge'), t('z2'), t('other')];
const ids = (tiers: any[][]) => tiers.map(tier => tier.map(x => x.id));

describe("today's candidates", () => {
  test("the week's open queue first, without what is already done this week", () => {
    const tiers = todayCandidateTiers({
      library: LIB,
      queue: [
        { workout_template_id: 'k1', state: 'queued' },
        { workout_template_id: 'ski', state: 'queued' },
        { workout_template_id: 'lunge', state: 'completed' },
        { workout_template_id: 'z2', state: 'skipped' },
      ],
      completedTemplateIds: new Set(['k1']),
    });
    assert.deepEqual(ids(tiers)[0], ['ski'], 'a done 1K is not offered again; skipped and completed are not open');
    assert.deepEqual(ids(tiers)[1], ['ski', 'lunge', 'z2', 'other']);
    assert.deepEqual(ids(tiers)[2], ['k1', 'ski', 'lunge', 'z2', 'other']);
  });

  test('with no queue, the library minus what is done, then the library', () => {
    assert.deepEqual(ids(todayCandidateTiers({
      library: LIB, queue: [], completedTemplateIds: new Set(['z2']),
    })), [['k1', 'ski', 'lunge', 'other'], ['k1', 'ski', 'lunge', 'z2', 'other']]);
  });

  test('nothing done: no duplicate tiers', () => {
    assert.deepEqual(ids(todayCandidateTiers({
      library: LIB, queue: [], completedTemplateIds: new Set(),
    })), [['k1', 'ski', 'lunge', 'z2', 'other']]);
  });
});
