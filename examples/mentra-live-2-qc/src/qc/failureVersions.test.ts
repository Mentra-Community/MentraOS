import {expect, test} from 'bun:test';

import {initLanguage, t} from '../i18n';
import {anyRowFailed, failureVersions, keepVersions} from './failureVersions';

test('The versions line names QC and what the glasses report, with dashes for what is unknown', () => {
  const line = failureVersions('3.6.0 (306000695)', {mtkFirmware: '306000741', buildNumber: '306000741', besFirmware: ''});
  initLanguage('en', () => undefined);
  expect(t(line.text, line.params)).toBe('QC 3.6.0 (306000695) · System 306000741 · ASG 306000741 · BES –');
  initLanguage(undefined, () => undefined);
  expect(t(line.text, line.params)).toBe('质检 3.6.0 (306000695) · 系统 306000741 · ASG 306000741 · BES –');
});

test('Only a row that ran and failed counts as a failure', () => {
  const pass = {pass: true, detail: {text: 'ok'}};
  expect(anyRowFailed({a: pass, b: {pass: true, notChecked: true, detail: {text: 'skipped'}}})).toBe(false);
  expect(anyRowFailed({a: pass, b: {pass: false, detail: {text: 'Not detected'}}})).toBe(true);
});

test("A unit's versions stay once read: an unpair that empties the BES's keeps it, an update replaces it", () => {
  const read = keepVersions({}, {mtkFirmware: '306000767', buildNumber: '306000767', besFirmware: '3.6.0.767'});
  expect(keepVersions(read, {mtkFirmware: '306000767', buildNumber: '306000767', besFirmware: ''})).toBe(read);
  expect(keepVersions(read, {besFirmware: '3.6.0.768'}).besFirmware).toBe('3.6.0.768');
});
