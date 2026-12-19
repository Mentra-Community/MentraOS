import {expect, test} from 'bun:test';

import {initLanguage, t} from '../i18n';
import {chargerState, OPERATOR_CHECKS, operatorVerdict} from './operatorChecks';

test("Your turn passes only when every check passed, and names the ones that didn't", () => {
  initLanguage('en', () => undefined);
  const all = Object.fromEntries(OPERATOR_CHECKS.map(check => [check.key, true]));
  expect(operatorVerdict(OPERATOR_CHECKS, all).pass).toBe(true);
  const result = operatorVerdict(OPERATOR_CHECKS, {...all, forward_swipe: false, rgb: false});
  expect(result.pass).toBe(false);
  expect(t(result.detail.text, result.detail.params)).toBe('Failed: RGB light, Swipe forward');
});

test('The Charging row passes on a connected charger, full or charging; unplugged only without one', () => {
  expect(chargerState({chargerConnected: true, charging: false})).toBe('plugged');
  expect(chargerState({chargerConnected: false, charging: false})).toBe('unplugged');
  // Mentra Live 1 reports no cable: charging stands for it.
  expect(chargerState({charging: true})).toBe('plugged');
  expect(chargerState({charging: false})).toBe('unplugged');
  const charging = OPERATOR_CHECKS.find(check => check.key === 'charging');
  expect(charging?.kind === 'state' && charging.expect).toBe('plugged');
});
