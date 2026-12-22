import {expect, test} from 'bun:test';

import {OPERATOR_CHECKS} from './operatorChecks';
import {DEFAULT_SECTIONS, operatorChecksOn, rowSections, skippedSections} from './sections';

const ALL_ON = {...DEFAULT_SECTIONS, bes: true, system: true};

test('only the firmware updates default to off', () => {
  expect(skippedSections(DEFAULT_SECTIONS, 'live_2').map(s => s.key)).toEqual(['bes', 'system']);
});

test('each row belongs to its sections, and pairing and unpairing always run', () => {
  expect(rowSections('bes')).toEqual(['bes']);
  expect(rowSections('system')).toEqual(['system']);
  expect(rowSections('photo')).toEqual(['auto']);
  // The Wi-Fi link serves Photo and Gallery sync, so it runs with the automatic checks, Gallery sync on or off.
  expect(rowSections('wifiLink')).toEqual(['auto']);
  expect(rowSections('pair')).toEqual([]);
  expect(rowSections('unpair')).toEqual([]);
});

test('Gallery sync switched off skips Gallery sync and Video sound, and the result names it', () => {
  expect(rowSections('gallery')).toContain('gallery');
  expect(rowSections('videoSound')).toContain('gallery');
  expect(rowSections('photo')).not.toContain('gallery');
  expect(skippedSections({...ALL_ON, gallery: false}, 'live_2').map(s => s.label)).toEqual(['Gallery sync']);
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
