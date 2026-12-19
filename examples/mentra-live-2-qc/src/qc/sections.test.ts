import {expect, test} from 'bun:test';

import {OPERATOR_CHECKS} from './operatorChecks';
import {ALL_ON, operatorChecksOn, rowSection, skippedSections} from './sections';

test('each row belongs to its section, and pairing and unpairing always run', () => {
  expect(rowSection('bes')).toBe('bes');
  expect(rowSection('system')).toBe('system');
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
  expect(skippedSections({...ALL_ON, system: false, questions: false}, 'live_2').map(s => s.label)).toEqual(['System firmware', 'Operator questions']);
});
