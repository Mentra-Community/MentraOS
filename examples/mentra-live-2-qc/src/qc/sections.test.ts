import {expect, test} from 'bun:test';

import {OPERATOR_CHECKS} from './operatorChecks';
import {ALL_ON, forgetsAllPhones, operatorChecksOn, rowSection, skippedSections} from './sections';

test('each row belongs to its section, and pairing and unpairing always run', () => {
  expect(rowSection('update')).toBe('update');
  expect(rowSection('photo')).toBe('auto');
  expect(rowSection('gallery')).toBe('auto');
  expect(rowSection('pair')).toBeUndefined();
  expect(rowSection('unpair')).toBeUndefined();
});

test("Your turn keeps the worker's actions and questions that are on", () => {
  const actions = operatorChecksOn(OPERATOR_CHECKS, {...ALL_ON, questions: false});
  expect(actions.some(check => check.kind === 'ask')).toBe(false);
  expect(actions.map(check => check.key)).toContain('single_tap');
  const questions = operatorChecksOn(OPERATOR_CHECKS, {...ALL_ON, actions: false});
  expect(questions.every(check => check.kind === 'ask')).toBe(true);
  expect(operatorChecksOn(OPERATOR_CHECKS, ALL_ON)).toEqual(OPERATOR_CHECKS);
});

test('the result names the sections switched off', () => {
  expect(skippedSections(ALL_ON, 'live_2')).toEqual([]);
  expect(skippedSections({...ALL_ON, update: false, questions: false}, 'live_2').map(s => s.label)).toEqual(['BES update', 'Operator questions']);
});

test('only an updated Mentra Live 2 ends with forget-all; otherwise this phone only unpairs', () => {
  expect(forgetsAllPhones(ALL_ON, 'live_2')).toBe(true);
  expect(forgetsAllPhones({...ALL_ON, update: false}, 'live_2')).toBe(false);
  // Mentra Live 1 refuses forget-all, with every section on.
  expect(forgetsAllPhones(ALL_ON, 'live')).toBe(false);
});
