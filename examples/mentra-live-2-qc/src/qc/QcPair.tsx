import React, {useEffect} from 'react';
import {StyleSheet, Text, View} from 'react-native';
import {DeviceTypes} from '@mentra/engine';
import type {MentraLivePairingController, MentraLivePairingGlasses} from '@mentra/engine/pairing';

import {colors} from '../components/theme';
import {t, useLanguage} from '../i18n';
import {msg, type CheckResult} from './checks';
import {PAIRING_ERRORS} from './engineErrors';

/**
 * The model QC lists and pairs. Mentra Live 2 in the factory; `EXPO_PUBLIC_QC_MODEL=live` develops against a Mentra
 * Live 1: the Start page's selector then lists Mentra Live 1 units in pairing mode.
 */
export const QC_MODEL = process.env.EXPO_PUBLIC_QC_MODEL === 'live' ? DeviceTypes.LIVE : DeviceTypes.LIVE_2;

/**
 * Pairs the unit the worker selected on the Start page, at once: the Start page's scan (the same pairing controller)
 * found it in pairing mode, so the worker presses nothing. Success is reported by the controller's `onFinished`.
 */
export function QcPair({
  controller,
  glasses,
  onFail,
}: {
  controller: MentraLivePairingController;
  glasses: MentraLivePairingGlasses;
  onFail: (result: CheckResult) => void;
}) {
  const {state} = controller;
  useLanguage();

  useEffect(() => {
    controller.select(glasses);
    // Pairs once, when the step opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Drive the flow as a person would, without one.
  useEffect(() => {
    if (state.page === 'success') controller.finish();
    else if (state.page === 'failure') onFail({pass: false, detail: msg('Pairing failed: {error}', {error: readable(state.error)})});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);

  if (state.page === 'pair_audio') return <Status title={t('Pairing audio')} body={t('Tap Pair if the phone asks.')} />;
  return <Status title={t('Pairing {unit}', {unit: glasses.label})} />;
}

/** The pairing row's live detail, shown under it in the checklist. */
function Status({title, body}: {title: string; body?: string}) {
  return (
    <View style={styles.status}>
      <Text style={styles.statusTitle}>{title}</Text>
      {body ? <Text style={styles.body}>{body}</Text> : null}
    </View>
  );
}

const readable = (error: unknown) => (PAIRING_ERRORS[String(error)] ? msg(PAIRING_ERRORS[String(error)]) : String(error));

const styles = StyleSheet.create({
  status: {gap: 8},
  statusTitle: {fontSize: 20, fontWeight: '700', color: colors.ink},
  body: {fontSize: 17, lineHeight: 24, color: colors.ink},
});
