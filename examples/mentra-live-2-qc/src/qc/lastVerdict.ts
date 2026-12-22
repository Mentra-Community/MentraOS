import type {CheckResult, Message} from './checks';

export type Verdict = 'PASS' | 'FAIL';

/** A unit's last status on this phone: its last run's verdict, or Aborted when the worker aborted it last. */
export type LastStatus = Verdict | 'Aborted';

const STATUSES: readonly LastStatus[] = ['PASS', 'FAIL', 'Aborted'];

/** QC's settings on the phone (App.tsx's MMKV), where it also keeps each unit's last verdict. */
export type VerdictStore = {getString(key: string): string | undefined; set(key: string, value: string): void};

/** Skipped rows are successful results. A failed or unfinished row prevents a pass. */
export function runVerdict(results: (CheckResult | undefined)[]): Verdict {
  return results.every(result => result?.pass) ? 'PASS' : 'FAIL';
}

/** What a run didn't check that a full QC does: the sections switched off, then what its rows skipped by themselves
 * (a unit's software that doesn't send an answer, Charging on a full battery), with why. The result names them all. */
export function skipsOf(sectionsOff: {label: string}[], results: (CheckResult | undefined)[]): {label: string; reason?: Message}[] {
  return [...sectionsOff, ...results.flatMap(result => result?.skipped ?? [])];
}

/**
 * The unit a verdict belongs to: its Bluetooth address, which stays the same for the unit's life. Not the scan's `id`,
 * which comes from the Bluetooth name: QC's BES update renames a unit from its address to its serial number. iOS
 * scans report no address (QC runs on Android): there the scan's `id` is all there is.
 */
export const unitKey = (glasses: {id: string; device: {address?: string}}) => glasses.device.address || glasses.id;

const key = (unit: string) => `verdict.${unit}`;

/** The last status this phone gave the unit, or undefined if this phone never finished or aborted a QC of it. */
export function lastVerdict(store: VerdictStore, unit: string): LastStatus | undefined {
  const saved = store.getString(key(unit));
  if (saved === 'PARTIAL PASS') return 'PASS'; // Older versions marked successful runs with skips separately.
  return STATUSES.find(status => status === saved);
}

/** Kept when a run ends with a verdict, or the moment the worker aborts it: either replaces what the unit had. */
export function recordVerdict(store: VerdictStore, unit: string, status: LastStatus) {
  store.set(key(unit), status);
}
