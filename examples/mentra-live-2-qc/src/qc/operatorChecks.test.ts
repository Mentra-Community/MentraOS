import {expect, test} from 'bun:test';

import {initLanguage, t} from '../i18n';
import {FULL_BATTERY_SKIP_IS_PARTIAL, OPERATOR_CHECKS, operatorSkip, operatorVerdict} from './operatorChecks';

test("Your turn passes only when every check passed, and names the ones that didn't", () => {
  initLanguage('en', () => undefined);
  const all = Object.fromEntries(OPERATOR_CHECKS.map(check => [check.key, true]));
  expect(operatorVerdict(OPERATOR_CHECKS, all).pass).toBe(true);
  const result = operatorVerdict(OPERATOR_CHECKS, {...all, forward_swipe: false, rgb: false});
  expect(result.pass).toBe(false);
  expect(t(result.detail.text, result.detail.params)).toBe('Failed: RGB light, Swipe forward');
});

const charging = OPERATOR_CHECKS.find(check => check.key === 'charging')!;
const unplugged = OPERATOR_CHECKS.find(check => check.key === 'unplugged')!;

test('a full battery that is not charging skips Charging, which the result names with its reason', () => {
  initLanguage('en', () => undefined);
  const reason = operatorSkip(charging, {battery: 100, charging: false});
  expect(reason).toEqual({text: 'Battery full', params: undefined});
  // Only Charging: Charger unplugged still runs.
  expect(operatorSkip(unplugged, {battery: 100, charging: false})).toBeUndefined();
  const passed = Object.fromEntries(OPERATOR_CHECKS.filter(check => check !== charging).map(check => [check.key, true]));
  const result = operatorVerdict(OPERATOR_CHECKS, passed, {charging: reason!});
  expect(result.pass).toBe(true);
  expect(result.skipped).toEqual(FULL_BATTERY_SKIP_IS_PARTIAL ? [{label: 'Charging', reason: reason!}] : []);
});

test('a battery not full and not charging still fails Charging', () => {
  expect(operatorSkip(charging, {battery: 99, charging: false})).toBeUndefined();
  const passed = Object.fromEntries(OPERATOR_CHECKS.map(check => [check.key, check !== charging]));
  expect(operatorVerdict(OPERATOR_CHECKS, passed).pass).toBe(false);
});
