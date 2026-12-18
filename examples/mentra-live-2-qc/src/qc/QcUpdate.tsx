import React, {useEffect, useRef} from 'react';
import {StyleSheet, Text} from 'react-native';
import {useMentraLiveOta, type MentraLiveOtaState} from '@mentra/engine/ota';

import {colors} from '../components/theme';
import {t, useLanguage} from '../i18n';
import {msg, type CheckResult} from './checks';
import {UPDATE_ERRORS} from './engineErrors';

/** One retry of a failed check or install before the unit fails: a factory line has no one to press Retry. */
const RETRIES = 1;

/**
 * Engine's Mentra Live update flow, driven by QC instead of a person, from the update packaged in QC (packagedUpdate:
 * the BES alone): it installs whatever the check offers,
 * finishes each completed pass, and passes when the unit is up to date. Anything that would ask a person
 * (low battery, a development build, no update information) fails the unit with the reason.
 */
export function QcUpdate({onDone}: {onDone: (result: CheckResult) => void}) {
  useLanguage();
  const ota = useMentraLiveOta({initialPage: 'check', initializeRuntime: true});
  const {state} = ota;
  const retries = useRef(0);
  const acted = useRef<string | null>(null);
  const done = useRef(false);

  useEffect(() => {
    if (done.current) return;
    const settle = (result: CheckResult) => {
      done.current = true;
      onDone(result);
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
        : settle({pass: false, detail: failure(state)});

    switch (state.screen) {
      case 'update_available':
        return once(ota.install);
      case 'complete':
        // Back to the check, which offers the next part of a version change or reports up to date.
        return once(ota.finish);
      case 'up_to_date':
        return settle({pass: true, detail: state.completedUpdate ? msg('Updated') : msg('Up to date')});
      case 'failed':
        return state.canRetry ? retryOr(ota.retryInstall) : settle({pass: false, detail: failure(state)});
      case 'check_failed':
        return retryOr(ota.retryCheck);
      case 'battery_required':
      case 'wifi_required':
      case 'dev_build':
      case 'unofficial_client':
      case 'unsupported_model':
      case 'update_info_unavailable':
        return settle({pass: false, detail: failure(state)});
      default:
        // Checking, installing, restarting, verifying, reconnecting: the controller moves on by itself.
        acted.current = null;
    }
  }, [ota, onDone, state]);

  return <Text style={styles.progress}>{progressText(state)}</Text>;
}

function failure(state: MentraLiveOtaState) {
  if (state.screen === 'battery_required') return msg('Battery {level}%: charge the unit', {level: state.batteryLevel ?? '?'});
  const key = state.error?.copyKey ?? null;
  if (key && UPDATE_ERRORS[key]) return msg('Update failed: {error}', {error: msg(UPDATE_ERRORS[key])});
  if (state.error) return msg('Update failed: {error}', {error: key ?? state.error.glassesCode ?? state.error.code});
  return msg('Update stopped: {screen}', {screen: state.screen});
}

function progressText(state: MentraLiveOtaState) {
  switch (state.screen) {
    case 'updating':
      return state.progress === null ? t('Installing') : t('Installing {percent}%', {percent: Math.round(state.progress)});
    case 'restarting':
    case 'verifying':
      return t('The unit is restarting');
    case 'disconnected':
      return t('Reconnecting');
    default:
      return t('Checking the version');
  }
}

const styles = StyleSheet.create({
  progress: {color: colors.muted, fontSize: 14, marginTop: 6},
});
