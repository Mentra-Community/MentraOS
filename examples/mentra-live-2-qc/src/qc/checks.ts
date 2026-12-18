import type {VersionInfoResult} from '@mentra/engine/bluetooth-sdk';

/** `previews`: what the check brought to the phone (local file URIs), shown as proof under its row. */
/** `notChecked`: a row this batch's software can't check (App.tsx NOT_CHECKED_THIS_BATCH), which doesn't fail the unit. */
export type CheckResult = {pass: boolean; notChecked?: true; detail: Message; previews?: {uri: string; video: boolean}[]};

/** English text with its values, translated where it's shown, so a result follows a language change. A value can be
 * a message itself, translated with it. */
export type Message = {text: string; params?: Record<string, string | number | Message>};

export const msg = (text: string, params?: Message['params']): Message => ({text, params});

/** The unit reports its system build and BES. Whether the BES is the right one is the Update check's answer: it
 * compares it with the update index the app is built with, and updates it when they differ. The system stays the one
 * the unit was flashed with. */
export function checkVersions(info: Pick<VersionInfoResult, 'buildNumber' | 'besFirmwareVersion'>): CheckResult {
  const system = info.buildNumber?.trim() || 'unknown';
  const bes = info.besFirmwareVersion?.trim() || 'unknown';
  return {pass: system !== 'unknown' && bes !== 'unknown', detail: msg('{system} · BES {bes}', {system, bes})};
}

/** The amplifier faults are the Speakers row's: `amplifiers_unchecked` is neither a pass nor a fault. */
const SPEAKER_FAULTS = ['amplifier_left', 'amplifier_right', 'amplifiers_unchecked'];

/** The BES's board faults at the unit's last link-up, except the amplifiers, which the Speakers row reports. A unit
 * that doesn't report them fails: the BES QC installs does. */
export function checkBoard(info: Pick<VersionInfoResult, 'boardFaults'>): CheckResult {
  if (!info.boardFaults) return {pass: false, detail: msg('Faults not reported')};
  const faults = info.boardFaults.filter(fault => !SPEAKER_FAULTS.includes(fault));
  return faults.length
    ? {pass: false, detail: msg('Faults: {faults}', {faults: faults.join(', ')})}
    : {pass: true, detail: msg('No faults')};
}
