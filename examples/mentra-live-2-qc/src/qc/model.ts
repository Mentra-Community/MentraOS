/**
 * The glasses QC checks, chosen on the Settings page and kept on the phone with the sections: Mentra Live 2, the
 * factory's, unless the worker picks Mentra Live 1. One APK does both.
 */
export type Model = 'live_2' | 'live';

export const MODELS: {key: Model; label: string}[] = [
  {key: 'live_2', label: 'Mentra Live 2'},
  {key: 'live', label: 'Mentra Live 1'},
];

export const DEFAULT_MODEL: Model = 'live_2';

/** The saved choice, or Mentra Live 2 when there is none. */
export const modelFrom = (saved: string | undefined): Model => (saved === 'live' ? 'live' : DEFAULT_MODEL);

/**
 * Rows only a Mentra Live 2 has: its BES and system updates (QC packages Mentra Live 2's), and the speakers loopback, whose tone
 * a Mentra Live 1's microphone doesn't hear (D910, Dec 16). On a Mentra Live 1 they don't apply, which is neither a
 * fail nor a section switched off.
 */
const LIVE_2_ONLY_ROWS = ['bes', 'system', 'speakers'];

export const rowApplies = (row: string, model: Model) => model === 'live_2' || !LIVE_2_ONLY_ROWS.includes(row);
