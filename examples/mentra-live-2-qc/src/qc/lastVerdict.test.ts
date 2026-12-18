import {expect, test} from 'bun:test';

import {lastVerdict, recordVerdict, runVerdict} from './lastVerdict';

const store = () => {
  const values = new Map<string, string>();
  return {getString: (key: string) => values.get(key), set: (key: string, value: string) => void values.set(key, value)};
};

test('a unit never QC’d on this phone has no mark', () => {
  expect(lastVerdict(store(), 'AA:BB:CC:DD:A3:AC')).toBeUndefined();
});

test('each unit shows its last verdict: pass, fail or partial pass', () => {
  const saved = store();
  recordVerdict(saved, 'unit-pass', runVerdict(true, 0));
  recordVerdict(saved, 'unit-fail', runVerdict(false, 0));
  recordVerdict(saved, 'unit-partial', runVerdict(true, 2));
  expect(lastVerdict(saved, 'unit-pass')).toBe('PASS');
  expect(lastVerdict(saved, 'unit-fail')).toBe('FAIL');
  expect(lastVerdict(saved, 'unit-partial')).toBe('PARTIAL PASS');
  // A later run replaces the mark.
  recordVerdict(saved, 'unit-fail', runVerdict(true, 0));
  expect(lastVerdict(saved, 'unit-fail')).toBe('PASS');
});

test('a fail with sections skipped is still a fail', () => {
  expect(runVerdict(false, 3)).toBe('FAIL');
});

test('an aborted run is the unit’s last status, over the verdict it had', () => {
  const saved = store();
  recordVerdict(saved, 'unit', runVerdict(true, 0));
  recordVerdict(saved, 'unit', 'Aborted');
  expect(lastVerdict(saved, 'unit')).toBe('Aborted');
  // A later run replaces it in turn.
  recordVerdict(saved, 'unit', runVerdict(false, 0));
  expect(lastVerdict(saved, 'unit')).toBe('FAIL');
});
