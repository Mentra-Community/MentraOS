import {expect, test} from 'bun:test';

import {runVerdict} from './lastVerdict';
import {DEFAULT_MODEL, modelFrom, rowApplies} from './model';
import {ALL_ON, sectionApplies, skippedSections} from './sections';

test('QC checks a Mentra Live 2 unless the worker picked Mentra Live 1', () => {
  expect(DEFAULT_MODEL).toBe('live_2');
  expect(modelFrom(undefined)).toBe('live_2');
  expect(modelFrom('something else')).toBe('live_2');
  expect(modelFrom('live')).toBe('live');
});

test('the BES update and the speakers loopback are Mentra Live 2 only', () => {
  for (const row of ['pair', 'update', 'versions', 'board', 'mic', 'speakers', 'photo', 'operator', 'unpair']) {
    expect(rowApplies(row, 'live_2')).toBe(true);
  }
  expect(rowApplies('update', 'live')).toBe(false);
  expect(rowApplies('speakers', 'live')).toBe(false);
  expect(rowApplies('mic', 'live')).toBe(true);
  expect(rowApplies('pair', 'live')).toBe(true);
  expect(sectionApplies('update', 'live')).toBe(false);
  expect(sectionApplies('auto', 'live')).toBe(true);
  expect(sectionApplies('update', 'live_2')).toBe(true);
});

test('a Mentra Live 1 run with every applicable section on is a full PASS', () => {
  // The update doesn't apply, whatever its switch says: not a section switched off.
  expect(skippedSections(ALL_ON, 'live')).toEqual([]);
  expect(skippedSections({...ALL_ON, update: false}, 'live')).toEqual([]);
  expect(runVerdict(true, skippedSections({...ALL_ON, update: false}, 'live').length)).toBe('PASS');
  // On Mentra Live 2 the same switch makes it partial.
  expect(runVerdict(true, skippedSections({...ALL_ON, update: false}, 'live_2').length)).toBe('PARTIAL PASS');
  // A section that applies still counts on Mentra Live 1.
  expect(skippedSections({...ALL_ON, questions: false}, 'live').map(s => s.key)).toEqual(['questions']);
});
