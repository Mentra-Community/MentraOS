import {expect, test} from 'bun:test';

import {readFileSync} from 'fs';
import {join} from 'path';

import {initLanguage, t} from './i18n';
import {PAIRING_ERRORS, UPDATE_ERRORS} from './qc/engineErrors';

test('QC opens in Chinese unless the worker picked English', () => {
  initLanguage(undefined, () => undefined);
  expect(t('Start')).toBe('开始');
  initLanguage('en', () => undefined);
  expect(t('Start')).toBe('Start');
});

test('Every text QC shows has its Chinese', () => {
  initLanguage(undefined, () => undefined);
  const root = join(import.meta.dir);
  const files = new Bun.Glob('**/*.{ts,tsx}').scanSync(root);
  const texts = new Set<string>([...Object.values(UPDATE_ERRORS), ...Object.values(PAIRING_ERRORS).flatMap(Object.values)]);
  for (const file of files) {
    if (file.includes('.test.')) continue;
    for (const [, quote, text] of readFileSync(join(root, file), 'utf8').matchAll(/\b(?:msg|t)\(\s*(['"])((?:\\.|(?!\1).)*)\1/g)) {
      texts.add(text.replace(new RegExp(`\\\\${quote}`, 'g'), quote));
    }
  }
  // Texts made only of values (and units or names: BES, dB) have nothing to translate.
  const words = (text: string) => /[A-Za-z]/.test(text.replace(/\{\w+\}|BES|dB/g, ''));
  const missing = [...texts].filter(text => words(text) && t(text) === text);
  expect(missing).toEqual([]);
});
