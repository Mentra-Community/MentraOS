import {expect, test} from 'bun:test';

import {msg, notSent} from './checks';
import {lastVerdict, recordVerdict, runVerdict, skipsOf, unitKey} from './lastVerdict';

const store = () => {
  const values = new Map<string, string>();
  return {getString: (key: string) => values.get(key), set: (key: string, value: string) => void values.set(key, value)};
};

test('a unit never QC’d on this phone has no mark', () => {
  expect(lastVerdict(store(), 'AA:BB:CC:DD:A3:AC')).toBeUndefined();
});

test('each unit shows its last verdict: pass or fail', () => {
  const saved = store();
  recordVerdict(saved, 'unit-pass', 'PASS');
  recordVerdict(saved, 'unit-fail', 'FAIL');
  saved.set('verdict.unit-partial', 'PARTIAL PASS');
  expect(lastVerdict(saved, 'unit-pass')).toBe('PASS');
  expect(lastVerdict(saved, 'unit-fail')).toBe('FAIL');
  expect(lastVerdict(saved, 'unit-partial')).toBe('PASS');
  // A later run replaces the mark.
  recordVerdict(saved, 'unit-fail', 'PASS');
  expect(lastVerdict(saved, 'unit-fail')).toBe('PASS');
});

test('a unit keeps its mark when the BES update renames it from its address to its serial', () => {
  const saved = store();
  const address = 'F0:74:E4:92:A3:AC';
  recordVerdict(saved, unitKey({id: 'Mentra Live 2:MentraLive2_A3AC', device: {address}}), 'FAIL');
  expect(lastVerdict(saved, unitKey({id: 'Mentra Live 2:MentraLive2_003M', device: {address}}))).toBe('FAIL');
});

test('disabled sections do not affect the verdict, but a failed or missing result prevents a pass', () => {
  const skipped = {pass: true, notChecked: true, detail: msg('Skipped in Settings')} as const;
  expect(runVerdict([skipped, {pass: true, detail: msg('No faults')}])).toBe('PASS');
  expect(runVerdict([skipped, {pass: false, detail: msg('Failed')}])).toBe('FAIL');
  expect(runVerdict([skipped, undefined])).toBe('FAIL');
});

test('an aborted run is the unit’s last status, over the verdict it had', () => {
  const saved = store();
  recordVerdict(saved, 'unit', 'PASS');
  recordVerdict(saved, 'unit', 'Aborted');
  expect(lastVerdict(saved, 'unit')).toBe('Aborted');
  // A later run replaces it in turn.
  recordVerdict(saved, 'unit', 'FAIL');
  expect(lastVerdict(saved, 'unit')).toBe('FAIL');
});

test('a successful run lists skipped checks and their reasons after disabled sections', () => {
  const reason = msg('Software too old to send it: {versions}', {versions: 'glasses app 306000439'});
  const results = [{pass: true, detail: msg('No faults')}, notSent('Board', reason)];
  const skips = skipsOf([{label: 'Operator actions'}], results);
  expect(skips).toEqual([{label: 'Operator actions'}, {label: 'Board', reason}]);
  expect(runVerdict(results)).toBe('PASS');
  expect(skipsOf([], [{pass: true, detail: msg('No faults')}])).toEqual([]);
});
