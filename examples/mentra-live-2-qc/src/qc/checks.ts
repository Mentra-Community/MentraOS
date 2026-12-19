import type {VersionInfoResult} from '@mentra/engine/bluetooth-sdk';

/** `previews`: what the check brought to the phone (local file URIs), shown as proof under its row. */
/** `notChecked`: a row that didn't run, switched off in Settings or not on the model, which doesn't fail the unit. */
export type CheckResult = {pass: boolean; notChecked?: true; detail: Message; previews?: {uri: string; video: boolean}[]};

/** English text with its values, translated where it's shown, so a result follows a language change. A value can be
 * a message itself, translated with it. */
export type Message = {text: string; params?: Record<string, string | number | Message>};

export const msg = (text: string, params?: Message['params']): Message => ({text, params});

/** A sync that completed after the engine resumed it says so, with the last reason: a weak Wi-Fi link stays visible. */
export function withInterruptions(detail: Message, interruptions: readonly string[]): Message {
  if (!interruptions.length) return detail;
  return msg('{detail} · after {count} interruption(s): {reason}', {detail, count: interruptions.length, reason: interruptions.at(-1)!});
}

/**
 * A check that threw, as its row says it: the reason the SDK or the glasses gave, with its code. Expo puts that reason
 * after its own "Call to function '…' has been rejected." line, which says nothing about the unit.
 */
export function errorDetail(error: unknown): Message {
  if (!(error instanceof Error)) return msg(String(error));
  const reason = error.message.split('→ Caused by:').pop()!.trim();
  const code = (error as Error & {code?: unknown}).code;
  return typeof code === 'string' && code && !reason.includes(code) ? msg('{reason} ({code})', {reason, code}) : msg(reason);
}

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
