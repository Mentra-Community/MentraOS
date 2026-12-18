import {expect, test} from 'bun:test';

import {initLanguage, t} from '../i18n';
import {OPERATOR_CHECKS, operatorVerdict} from './operatorChecks';

test("Your turn passes only when every check passed, and names the ones that didn't", () => {
  initLanguage('en', () => undefined);
  const all = Object.fromEntries(OPERATOR_CHECKS.map(check => [check.key, true]));
  expect(operatorVerdict(OPERATOR_CHECKS, all).pass).toBe(true);
  const result = operatorVerdict(OPERATOR_CHECKS, {...all, forward_swipe: false, rgb: false});
  expect(result.pass).toBe(false);
  expect(t(result.detail.text, result.detail.params)).toBe('Failed: RGB light, Swipe forward');
});
