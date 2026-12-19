import {msg, type CheckResult, type Message} from './checks';

/** Whether a row of the run failed: one that ran (not skipped) and didn't pass. */
export const anyRowFailed = (results: Partial<Record<string, CheckResult>>): boolean =>
  Object.values(results).some(result => result && !result.pass && !result.notChecked);

/**
 * The software a failing unit ran with, for the worker to read out with the failure: this QC app's version and the
 * versions the glasses report for their system, glasses app (ASG client) and BES. A dash for what isn't known.
 */
export function failureVersions(
  qc: string | undefined,
  glasses: {mtkFirmware?: string; buildNumber?: string; besFirmware?: string},
): Message {
  const known = (version: string | undefined) => version?.trim() || '–';
  return msg('QC {qc} · System {system} · ASG {asg} · BES {bes}', {
    qc: known(qc),
    system: known(glasses.mtkFirmware),
    asg: known(glasses.buildNumber),
    bes: known(glasses.besFirmware),
  });
}
