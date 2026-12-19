import {useEffect, useRef, useState} from 'react';
import {BluetoothSdk} from '@mentra/engine/bluetooth-sdk';
import {useMentraLiveOta, type MentraLiveOtaState} from '@mentra/engine/ota';

import {useLanguage} from '../i18n';
import {msg, type CheckResult, type Message} from './checks';
import {UPDATE_ERRORS} from './engineErrors';
import {packagedSystem, setUpdateParts} from './packagedUpdate';

/** QC's two update lines: the BES, and the system. Engine installs them side by side. */
export type UpdateLine = 'bes' | 'system';

/** The engine's name for each line's part of the update. */
const PART: Record<UpdateLine, 'bes' | 'mtk'> = {bes: 'bes', system: 'mtk'};

/** One retry of a failed check or install before the unit fails: a factory line has no one to press Retry. */
const RETRIES = 1;

/**
 * Engine's Mentra Live update flow, driven by QC instead of a person, from the update packaged in QC (packagedUpdate):
 * the BES and the system patch from the factory system, each on its own line, installed side by side as the Mentra App
 * installs them. It installs whatever the check offers, finishes each completed pass, and passes when the unit is up
 * to date. A line passes as soon as its part is done; the last one ends with Engine's flow, so the checks after it
 * find the update finished. Anything that would ask a person (low battery, no update information) fails the lines
 * still running with the reason. A unit on a system with no packaged patch fails the system line at once.
 */
export function QcUpdate({
  lines,
  onDone,
  onProgress,
}: {
  /** The lines this run updates, as the Settings page's switches have them; fixed for the run. */
  lines: UpdateLine[];
  onDone: (line: UpdateLine, result: CheckResult) => void;
  onProgress: (line: UpdateLine, progress: Message | null) => void;
}) {
  useLanguage();
  // What the check offers follows the lines, set before the flow's first check.
  useState(() => setUpdateParts({bes: lines.includes('bes'), system: lines.includes('system')}));
  const ota = useMentraLiveOta({initialPage: 'check', initializeRuntime: true});
  const {state} = ota;
  const retries = useRef(0);
  const acted = useRef<string | null>(null);
  const pending = useRef(new Set(lines));

  const settle = useRef((line: UpdateLine, result: CheckResult) => {
    if (!pending.current.delete(line)) return;
    onProgress(line, null);
    onDone(line, result);
  }).current;

  // The system line, before Engine's check: a unit on the pinned system passes, one no packaged patch starts from fails.
  useEffect(() => {
    if (!lines.includes('system')) return;
    systemVerdict(false).then(result => result && settle('system', result));
    // Once, as the line starts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (pending.current.size === 0) return;
    for (const line of pending.current) onProgress(line, progressText(state, line));
    // A line whose part is done passes, unless it is the last: that one waits for Engine's flow to end.
    for (const line of [...pending.current]) {
      if (pending.current.size > 1 && state.parts?.some(part => part.kind === PART[line] && part.state === 'done')) {
        settle(line, {pass: true, detail: msg('Updated')});
      }
    }
    const settleAll = (result: (line: UpdateLine) => CheckResult | Promise<CheckResult>) => {
      for (const line of [...pending.current]) Promise.resolve(result(line)).then(r => settle(line, r));
    };
    // Each screen's action runs once: the controller re-renders on every progress tick.
    const once = (action: () => void) => {
      if (acted.current === state.screen) return;
      acted.current = state.screen;
      action();
    };
    const retryOr = (retry: () => void) =>
      retries.current < RETRIES
        ? once(() => {
            retries.current += 1;
            retry();
          })
        : once(() => settleAll(() => ({pass: false, detail: failure(state)})));

    switch (state.screen) {
      case 'update_available':
        return once(ota.install);
      case 'complete':
        // Back to the check, which offers the next part of a version change or reports up to date.
        return once(ota.finish);
      case 'up_to_date':
        return once(() =>
          settleAll(async line =>
            line === 'system'
              ? ((await systemVerdict(true)) as CheckResult)
              : {pass: true, detail: state.completedUpdate ? msg('Updated') : msg('Up to date')},
          ),
        );
      case 'failed':
        return state.canRetry ? retryOr(ota.retryInstall) : once(() => settleAll(() => ({pass: false, detail: failure(state)})));
      case 'check_failed':
        return retryOr(ota.retryCheck);
      case 'battery_required':
      case 'wifi_required':
      case 'dev_build':
      case 'unofficial_client':
      case 'unsupported_model':
      case 'update_info_unavailable':
        return once(() => settleAll(() => ({pass: false, detail: failure(state)})));
      default:
        // Checking, installing, restarting, verifying, reconnecting: the controller moves on by itself.
        acted.current = null;
    }
  }, [ota, onProgress, settle, state]);

  return null;
}

/**
 * The system line's verdict from the system the unit runs: the pinned one passes; one no packaged patch starts from
 * fails, as QC can't update it. One a patch starts from is still to update: null, unless `final`, once Engine's flow
 * ended without updating it.
 */
async function systemVerdict(final: boolean): Promise<CheckResult | null> {
  let running: string;
  let packaged: {version: string; from: string[]};
  try {
    packaged = await packagedSystem();
    running = (await BluetoothSdk.requestVersionInfo()).mtkFirmwareVersion?.trim() ?? '';
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {pass: false, detail: msg('Update failed: {error}', {error: reason})};
  }
  if (!running) return {pass: false, detail: msg("Couldn't read the unit's versions. Keep it connected.")};
  if (running === packaged.version) return {pass: true, detail: msg('{version}', {version: running})};
  if (!packaged.from.includes(running)) {
    return {
      pass: false,
      detail: msg('No system update from {version} in QC: it updates units flashed with {from}', {version: running, from: packaged.from.join(', ')}),
    };
  }
  return final ? {pass: false, detail: msg('Still on system {version}', {version: running})} : null;
}

function failure(state: MentraLiveOtaState): Message {
  if (state.screen === 'battery_required') return msg('Battery {level}%: charge the unit', {level: state.batteryLevel ?? '?'});
  const key = state.error?.copyKey ?? null;
  if (key && UPDATE_ERRORS[key]) return msg('Update failed: {error}', {error: msg(UPDATE_ERRORS[key])});
  if (state.error) return msg('Update failed: {error}', {error: key ?? state.error.glassesCode ?? state.error.code});
  return msg('Update stopped: {screen}', {screen: state.screen});
}

/** What a line's part is doing, from Engine's parts while they run. */
function progressText(state: MentraLiveOtaState, line: UpdateLine): Message {
  const part = state.parts?.find(candidate => candidate.kind === PART[line]);
  switch (state.screen) {
    case 'updating':
    case 'starting':
    case 'preparing_hotspot':
      if (!part || part.state === 'waiting') return msg('Waiting');
      if (part.state === 'done') return msg('Installed');
      if (part.phase === 'prepare') return msg('Preparing');
      return part.percent === null ? msg('Installing') : msg('Installing {percent}%', {percent: Math.round(part.percent)});
    case 'restarting':
    case 'verifying':
      return msg('The unit is restarting');
    case 'disconnected':
      return msg('Reconnecting');
    default:
      return msg('Checking the version');
  }
}
