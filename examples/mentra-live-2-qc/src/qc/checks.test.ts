import {expect, test} from 'bun:test';

import {checkBoard} from './checks';

test('the Board row fails on any board fault but the amplifiers, and when none are reported', () => {
  expect(checkBoard({boardFaults: []}).pass).toBe(true);
  expect(checkBoard({boardFaults: ['amplifier_right', 'amplifiers_unchecked']}).pass).toBe(true);
  expect(checkBoard({boardFaults: ['charger', 'amplifier_left', 'fuel_gauge']})).toEqual({
    pass: false,
    detail: {text: 'Faults: {faults}', params: {faults: 'charger, fuel_gauge'}},
  });
  expect(checkBoard({})).toEqual({pass: false, detail: {text: 'Faults not reported', params: undefined}});
});
