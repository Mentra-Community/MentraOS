import type {VersionInfoResult} from '@mentra/engine/bluetooth-sdk';

/** `previews`: what the check brought to the phone (local file URIs), shown as proof under its row. */
/** `notChecked`: a row that didn't run, switched off in Settings or not on the model, which doesn't fail the unit. */
export type CheckResult = {pass: boolean; notChecked?: true; detail: Message; previews?: {uri: string; video: boolean}[]};

/** English text with its values, translated where it's shown, so a result follows a language change. A value can be
 * a message itself, translated with it. */
export type Message = {text: string; params?: Record<string, string | number | Message>};

export const msg = (text: string, params?: Message['params']): Message => ({text, params});

/** The unit reports its system build and BES. Whether they are the right ones is the update lines' answer: they
 * compare them with the update packaged in QC, and update them when they differ. */
export function checkVersions(info: Pick<VersionInfoResult, 'mtkFirmwareVersion' | 'besFirmwareVersion'>): CheckResult {
  const system = info.mtkFirmwareVersion?.trim() || 'unknown';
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
