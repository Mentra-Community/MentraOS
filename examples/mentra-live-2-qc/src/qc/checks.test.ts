import {expect, test} from 'bun:test';

import {checkBoard, forgetsAllPhones} from './checks';

test('Unpair forgets every phone on a BES that has forget-all, whatever ran before', () => {
  expect(forgetsAllPhones('3.6.0.573')).toBe(true);
  expect(forgetsAllPhones('3.6.0.639')).toBe(true);
  expect(forgetsAllPhones('3.6.0.563')).toBe(false);
  expect(forgetsAllPhones('3.6.0.437')).toBe(false);
  expect(forgetsAllPhones('17.26.1.14')).toBe(false);
});

test('the Board row fails on any board fault but the amplifiers, and when none are reported', () => {
  expect(checkBoard({boardFaults: []}).pass).toBe(true);
  expect(checkBoard({boardFaults: ['amplifier_right', 'amplifiers_unchecked']}).pass).toBe(true);
  expect(checkBoard({boardFaults: ['charger', 'amplifier_left', 'fuel_gauge']})).toEqual({
    pass: false,
    detail: {text: 'Faults: {faults}', params: {faults: 'charger, fuel_gauge'}},
  });
  expect(checkBoard({})).toEqual({pass: false, detail: {text: 'Faults not reported', params: undefined}});
});
