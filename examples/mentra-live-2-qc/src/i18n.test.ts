import {expect, test} from 'bun:test';

import {initLanguage, t} from './i18n';

test('QC opens in Chinese unless the worker picked English', () => {
  initLanguage(undefined, () => undefined);
  expect(t('Start')).toBe('开始');
  initLanguage('en', () => undefined);
  expect(t('Start')).toBe('Start');
});
