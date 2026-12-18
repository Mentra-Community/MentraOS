import {expect, test} from 'bun:test';

import {canAbort} from './abort';

test('Abort works during pairing and the checks', () => {
  expect(canAbort(['pair'])).toBe(true);
  expect(canAbort(['photo', 'wifi', 'led'])).toBe(true);
});

test('Abort is disabled while the update runs', () => {
  expect(canAbort(['update'])).toBe(false);
});
