import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  paceFromSpeed, paceLabel, plausibleSpeed, speedFromPace, speedLabel,
} from './speed.ts';

describe('Treadmill speed', () => {
  test('6.5 mph is 5:44 /km', () => {
    assert.equal(paceLabel(paceFromSpeed(6.5, 'mph')), '5:44');
  });

  test('12 km/h is 5:00 /km', () => {
    assert.equal(paceFromSpeed(12, 'kmh'), 300);
  });

  test('a pace converts back to the 0.1 a belt steps in', () => {
    assert.equal(speedFromPace(300, 'mph'), 7.5);
    assert.equal(speedFromPace(285, 'mph'), 7.8);
    assert.equal(speedFromPace(300, 'kmh'), 12);
  });

  test('only speeds a belt runs are kept', () => {
    assert.equal(plausibleSpeed(6.5, 'mph'), 6.5);
    assert.equal(plausibleSpeed(25, 'mph'), null);
    assert.equal(plausibleSpeed(25, 'kmh'), 25);
    assert.equal(plausibleSpeed(0, 'mph'), null);
    assert.equal(plausibleSpeed(null, 'mph'), null);
  });

  test('labels keep one decimal', () => {
    assert.equal(speedLabel(7, 'mph'), '7.0 mph');
    assert.equal(speedLabel(12, 'kmh'), '12.0 km/h');
  });
});
