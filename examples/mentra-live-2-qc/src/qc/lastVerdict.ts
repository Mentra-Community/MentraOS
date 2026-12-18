/** A unit's QC verdict: PASS, PARTIAL PASS when sections were off in Settings, or FAIL. */
export type Verdict = 'PASS' | 'PARTIAL PASS' | 'FAIL';

const VERDICTS: readonly Verdict[] = ['PASS', 'PARTIAL PASS', 'FAIL'];

/** QC's settings on the phone (App.tsx's MMKV), where it also keeps each unit's last verdict. */
export type VerdictStore = {getString(key: string): string | undefined; set(key: string, value: string): void};

/** The run's verdict, from whether every row passed and how many sections it skipped. */
export function runVerdict(pass: boolean, skippedSections: number): Verdict {
  return pass ? (skippedSections ? 'PARTIAL PASS' : 'PASS') : 'FAIL';
}

/** Keyed by the unit's Bluetooth address, as the scan reports it (`MentraLivePairingGlasses.id` on Android). */
const key = (unitId: string) => `verdict.${unitId}`;

/** The last verdict this phone gave the unit, or undefined if this phone never finished a QC of it. */
export function lastVerdict(store: VerdictStore, unitId: string): Verdict | undefined {
  const saved = store.getString(key(unitId));
  return VERDICTS.find(verdict => verdict === saved);
}

/** Kept when a run ends with a verdict; an aborted unit keeps the verdict it had. */
export function recordVerdict(store: VerdictStore, unitId: string, verdict: Verdict) {
  store.set(key(unitId), verdict);
}
