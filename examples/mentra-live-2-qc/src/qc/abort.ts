/**
 * Aborting a QC session: the worker stops the unit (the wrong glasses, a stuck step), QC unpairs it as its last step
 * would, and the Start page takes the next unit.
 *
 * The updates can't be interrupted: the BES write runs beside the system install, a BES that stops mid-write needs a
 * power cycle, and neither Mentra Engine nor the glasses can cancel an install. So Abort is disabled while either
 * update runs, and enabled again the moment both end. Every other step stops at once.
 */
export function canAbort(running: readonly string[]): boolean {
  return !running.includes('bes') && !running.includes('system');
}
