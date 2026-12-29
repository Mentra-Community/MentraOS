import {expect, test} from 'bun:test';

import {DEFAULT_MODEL, modelFrom, rowApplies} from './model';
import {DEFAULT_SECTIONS, sectionApplies, skippedSections} from './sections';

test('QC checks a Mentra Live 2 unless the worker picked Mentra Live 1', () => {
  expect(DEFAULT_MODEL).toBe('live_2');
  expect(modelFrom(undefined)).toBe('live_2');
  expect(modelFrom('something else')).toBe('live_2');
  expect(modelFrom('live')).toBe('live');
});

test('the updates and the speakers loopback are Mentra Live 2 only', () => {
  for (const row of ['pair', 'bes', 'system', 'versions', 'board', 'mic', 'speakers', 'photo', 'operator', 'unpair']) {
    expect(rowApplies(row, 'live_2')).toBe(true);
  }
  expect(rowApplies('bes', 'live')).toBe(false);
  expect(rowApplies('system', 'live')).toBe(false);
  expect(rowApplies('speakers', 'live')).toBe(false);
  expect(rowApplies('mic', 'live')).toBe(true);
  expect(rowApplies('pair', 'live')).toBe(true);
  expect(sectionApplies('bes', 'live')).toBe(false);
  expect(sectionApplies('system', 'live')).toBe(false);
  expect(sectionApplies('auto', 'live')).toBe(true);
  expect(sectionApplies('bes', 'live_2')).toBe(true);
  expect(sectionApplies('system', 'live_2')).toBe(true);
});

test('Mentra Live 1 omits the firmware updates from its skipped sections', () => {
  expect(skippedSections(DEFAULT_SECTIONS, 'live')).toEqual([]);
  expect(skippedSections({...DEFAULT_SECTIONS, bes: true, system: true}, 'live')).toEqual([]);
  expect(skippedSections({...DEFAULT_SECTIONS, questions: false}, 'live').map(s => s.key)).toEqual(['questions']);
});
