import type {VersionInfoResult} from '@mentra/engine/bluetooth-sdk';

/** `previews`: what the check brought to the phone (local file URIs), shown as proof under its row. */
/** `notChecked`: a row that didn't run, switched off in Settings, not on the model, or that the unit can't answer,
 * which doesn't fail the unit. */
/** `skipped`: checks this row skipped and why, shown under the verdict. */
export type CheckResult = {
  pass: boolean;
  notChecked?: true;
  skipped?: Skip[];
  detail: Message;
  previews?: {uri: string; video: boolean}[];
};

/** A check QC skipped by itself, by its label, with the reason the result shows beside it. */
export type Skip = {label: string; reason: Message};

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

// Factory and updated Live 2 units use a shared tone. The operator checks both sides by ear.
export function usesMonoTone(system: string | undefined): boolean {
  const build = familyBuildNumber(system);
  return build === 306000765 || build === 306000767;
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

/**
 * The glasses software a row's answer first came with, by family build number (MAJOR*10^8 + MINOR*10^6 + PATCH*10^4 +
 * sequence, release-family.mjs). Releases take their sequence from one counter on dev, below 3000, so release numbers
 * grow with the code; local and pull-request builds take 3000 and up, so they read as newer and are always checked.
 * - Board: the BES sends `faults` in its version answer and the glasses app passes them on, both from #3283, first
 *   released in 306000515 (BES 3.6.0.515, glasses app 306000515).
 * - Serial and MACs: the glasses app sends `serial`, `bluetooth_mac` and `wifi_mac` from #3281, and the system lets it
 *   read the factory Wi-Fi address, both first released in 306000519.
 * The PVT factory software (306000439, BES 3.6.0.437) sends neither.
 */
const FIRST_SENT: Record<'board' | 'identity', Partial<Record<'asg' | 'system' | 'bes', number>>> = {
  board: {asg: 306000515, bes: 306000515},
  identity: {asg: 306000519, system: 306000519},
};

/** A version as a family build number: the system's and glasses app's are one ("306000669"), the BES's is
 * MAJOR.MINOR.PATCH.sequence ("3.6.0.667"). Undefined for anything else, such as an empty one. */
export function familyBuildNumber(version: string | undefined): number | undefined {
  const text = version?.trim() ?? '';
  if (/^\d{9}$/.test(text)) return Number(text);
  const bes = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (!bes || Number(bes[4]) >= 10_000) return undefined;
  return Number(bes[1]) * 100_000_000 + Number(bes[2]) * 1_000_000 + Number(bes[3]) * 10_000 + Number(bes[4]);
}

/**
 * Why a Mentra Live 2 unit can't answer the row: its glasses software predates the answer (FIRST_SENT), by the versions
 * it reports. Undefined when it can: then a missing answer is a fault. A version the unit doesn't report, or that isn't
 * a family build number, never skips the row.
 */
export function notSentBy(
  row: keyof typeof FIRST_SENT,
  info: Pick<VersionInfoResult, 'buildNumber' | 'mtkFirmwareVersion' | 'besFirmwareVersion'>,
): Message | undefined {
  const reported = {asg: info.buildNumber, system: info.mtkFirmwareVersion, bes: info.besFirmwareVersion};
  const old = (Object.entries(FIRST_SENT[row]) as ['asg' | 'system' | 'bes', number][]).filter(([piece, first]) => {
    const number = familyBuildNumber(reported[piece]);
    return number !== undefined && number < first;
  });
  if (!old.length) return undefined;
  const named = (piece: 'asg' | 'system' | 'bes', version: string) =>
    piece === 'asg' ? msg('glasses app {version}', {version}) : piece === 'system' ? msg('system {version}', {version}) : msg('BES {version}', {version});
  const versions = msg(
    old.map((_, i) => `{v${i}}`).join(', '),
    Object.fromEntries(old.map(([piece], i) => [`v${i}`, named(piece, reported[piece]!.trim())])),
  );
  return msg('Software too old to send it: {versions}', {versions});
}

/** A row the unit's software can't answer: skipped with its reason, named in the result. */
export const notSent = (label: string, reason: Message): CheckResult => ({pass: true, notChecked: true, detail: reason, skipped: [{label, reason}]});
