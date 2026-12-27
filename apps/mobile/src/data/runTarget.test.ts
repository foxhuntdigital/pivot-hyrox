import assert from 'node:assert/strict';
import { test, describe } from 'node:test';

import { effortLine, paceLine, targetPace, type RunTarget } from './runTarget.ts';

describe('Run target', () => {
  const effort: RunTarget = { stage: 'effort', rpe: '6-7', cue: 'You could speak in short sentences.' };

  test('effort leads, and there is no pace before one is earned', () => {
    assert.equal(effortLine(effort), 'RPE 6-7 · You could speak in short sentences.');
    assert.equal(paceLine(effort), null);
    assert.equal(targetPace(effort), null);
  });

  test('a range reads as pace, speed on a treadmill, and where it came from', () => {
    const t: RunTarget = { ...effort, stage: 'range', range: { fast: 295, slow: 305 },
      speed: { slow: 7.3, fast: 7.6, unit: 'mph' }, label: 'Estimated from your 5K' };
    assert.equal(paceLine(t), '4:55–5:05 /km · 7.3–7.6 mph · Estimated from your 5K');
    assert.equal(targetPace(t), 300);
  });

  test('an easy run’s pace is information only', () => {
    const t: RunTarget = { stage: 'info', rpe: '3-4', cue: 'You can hold a conversation.', recent_pace: 372 };
    assert.equal(paceLine(t), 'Recent easy pace 6:12 /km, for information');
    assert.equal(targetPace(t), null);
  });
});
