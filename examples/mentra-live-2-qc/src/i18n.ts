import {useSyncExternalStore} from 'react';

import type {Message} from './qc/checks';
import {ZH} from './zh';

/**
 * QC's two languages. English text is the key; `ZH` (zh.ts) holds its Chinese. `{name}` marks a value filled in by `t`.
 * The app keeps the choice on the phone (`App.tsx`), so a worker picks it once.
 */
export type Language = 'en' | 'zh';

let current: Language = 'zh';
let save: (language: Language) => void = () => undefined;
const listeners = new Set<() => void>();

/** Starts in Chinese, the factory's language, or in English if the worker picked it; saves each pick from now on. */
export function initLanguage(saved: string | undefined, saveLanguage: (language: Language) => void) {
  current = saved === 'en' ? 'en' : 'zh';
  save = saveLanguage;
}

/** The worker picked a language. */
export function setLanguage(language: Language) {
  current = language;
  save(language);
  listeners.forEach(listener => listener());
}

/** The current language; components that call it re-render when it changes. */
export function useLanguage(): Language {
  return useSyncExternalStore(
    listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => current,
  );
}

/** `en` in the current language, with `{name}` replaced by `params.name`. */
export function t(en: string, params?: Record<string, string | number | Message>): string {
  const text = current === 'zh' ? (ZH[en] ?? en) : en;
  return params
    ? text.replace(/\{(\w+)\}/g, (_, key: string) => {
        const value = params[key] ?? '';
        return typeof value === 'object' ? t(value.text, value.params) : String(value);
      })
    : text;
}
