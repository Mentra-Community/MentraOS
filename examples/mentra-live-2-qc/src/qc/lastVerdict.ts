import type {CheckResult, Message} from './checks';

/** A unit's QC verdict: PASS, PARTIAL PASS when sections were off in Settings or checks were skipped, or FAIL. */
export type Verdict = 'PASS' | 'PARTIAL PASS' | 'FAIL';

/** A unit's last status on this phone: its last run's verdict, or Aborted when the worker aborted it last. */
export type LastStatus = Verdict | 'Aborted';

const STATUSES: readonly LastStatus[] = ['PASS', 'PARTIAL PASS', 'FAIL', 'Aborted'];

/** QC's settings on the phone (App.tsx's MMKV), where it also keeps each unit's last verdict. */
export type VerdictStore = {getString(key: string): string | undefined; set(key: string, value: string): void};

/** The run's verdict, from whether every row passed and how many sections or checks it skipped (skipsOf). */
export function runVerdict(pass: boolean, skipped: number): Verdict {
  return pass ? (skipped ? 'PARTIAL PASS' : 'PASS') : 'FAIL';
}

/** What a run didn't check that a full QC does: the sections switched off, then what its rows skipped by themselves
 * (a unit's software that doesn't send an answer, Charging on a full battery), with why. The result names them all. */
export function skipsOf(sectionsOff: {label: string}[], results: (CheckResult | undefined)[]): {label: string; reason?: Message}[] {
  return [...sectionsOff, ...results.flatMap(result => result?.skipped ?? [])];
}

/** Keyed by the unit's Bluetooth address, as the scan reports it (`MentraLivePairingGlasses.id` on Android). */
const key = (unitId: string) => `verdict.${unitId}`;

/** The last status this phone gave the unit, or undefined if this phone never finished or aborted a QC of it. */
export function lastVerdict(store: VerdictStore, unitId: string): LastStatus | undefined {
  const saved = store.getString(key(unitId));
  return STATUSES.find(status => status === saved);
}

/** Kept when a run ends with a verdict, or the moment the worker aborts it: either replaces what the unit had. */
export function recordVerdict(store: VerdictStore, unitId: string, status: LastStatus) {
  store.set(key(unitId), status);
}
