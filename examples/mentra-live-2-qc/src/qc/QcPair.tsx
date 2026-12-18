import React, {useEffect, useState} from 'react';
import {Pressable, StyleSheet, Text, View} from 'react-native';
import {DeviceTypes, engine} from '@mentra/engine';
import {useMentraLivePairing, type MentraLivePairingGlasses} from '@mentra/engine/pairing';

import {colors} from '../components/theme';
import {t, useLanguage} from '../i18n';
import {msg, type CheckResult} from './checks';

/** The model QC pairs. Mentra Live 2 in the factory; `EXPO_PUBLIC_QC_MODEL=live` develops against a Mentra Live 1. */
const QC_MODEL = process.env.EXPO_PUBLIC_QC_MODEL === 'live' ? DeviceTypes.LIVE : DeviceTypes.LIVE_2;

/**
 * Starts the unit from a clean state, then pairs it. The phone first unpairs whatever glasses it holds, so
 * the unit under test is never a leftover bond. The operator then presses the unit's one button 3 times, which
 * opens pairing on the BES units leave the factory with (3.6.0.437; later ones pair on a 5 s hold instead):
 * only that unit is in pairing mode, so it's the one the scan lists, and it speaks its code. With one unit
 * listed, QC pairs it; with more (another unit left in pairing mode), the operator taps the code they heard.
 */
export function QcPair({onDone}: {onDone: (result: CheckResult, unit?: string) => void}) {
  const [clean, setClean] = useState<'unpairing' | 'ready'>('unpairing');

  useEffect(() => {
    let cancelled = false;
    (async () => {
      // QC starts with no glasses chosen, as a new phone would. A passed unit already unpaired at its last step; this
      // clears what a unit that stopped earlier (failed pairing or update) left on the phone.
      // Unpair keeps the phone's bond on purpose when the glasses keep former owners' keys: the glasses take this phone
      // back with it at the next pairing, so a remaining bond is the expected clean state.
      await engine.glasses.unpair();
      if (!cancelled) setClean('ready');
    })().catch(error => {
      if (!cancelled) onDone({pass: false, detail: msg('Could not unpair this phone: {error}', {error: message(error)})});
    });
    return () => {
      cancelled = true;
    };
    // Runs once when the step opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useLanguage();
  if (clean === 'unpairing') return <Status title={t('Unpairing this phone')} />;
  return <PairUnit onDone={onDone} />;
}

function PairUnit({onDone}: {onDone: (result: CheckResult, unit?: string) => void}) {
  const [unit, setUnit] = useState<string>();
  const controller = useMentraLivePairing({
    initialPage: 'scan',
    model: QC_MODEL,
    onExit: from => onDone({pass: false, detail: msg('Pairing stopped on its {page} page', {page: from})}),
    onFinished: () => onDone({pass: true, detail: msg('{unit}', {unit: unit ?? '?'})}, unit),
    onRetry: () => controller.scanAgain(),
  });
  const {state} = controller;
  useLanguage();
  // Only glasses a button press just put in pairing mode, which say their code. Older firmware lists without pairing
  // mode, so another unit on the bench could be picked by mistake: QC never chooses those.
  const inPairingMode = state.page === 'scan' ? state.glasses.filter(g => g.speaksCode && !g.updateRequired) : [];

  // Drive the flow as a person would, without one.
  useEffect(() => {
    if (state.page === 'prep') controller.continueToScan();
    else if (state.page === 'scan') {
      if (inPairingMode.length === 1) choose(inPairingMode[0]);
      else if (!state.scanning && inPairingMode.length === 0) controller.scanAgain();
    } else if (state.page === 'success') controller.finish();
    else if (state.page === 'failure') onDone({pass: false, detail: msg('Pairing failed: {error}', {error: readable(state.error)})}, unit);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);

  const choose = (glasses: MentraLivePairingGlasses) => {
    setUnit(glasses.label);
    controller.select(glasses);
  };

  if (inPairingMode.length > 1) {
    return (
      <View style={styles.status}>
        <Text style={styles.statusTitle}>{t('Which unit?')}</Text>
        <Text style={styles.body}>{t('Tap the code the unit said.')}</Text>
        {inPairingMode.map(glasses => (
          <Pressable key={glasses.id} style={styles.choice} onPress={() => choose(glasses)}>
            <Text style={styles.choiceText}>{glasses.label}</Text>
          </Pressable>
        ))}
      </View>
    );
  }
  if (state.page === 'connecting') return <Status title={t('Pairing {unit}', {unit: unit ?? ''}).trim()} />;
  if (state.page === 'pair_audio') {
    return <Status title={t('Pairing audio')} body={t('Tap Pair if the phone asks.')} />;
  }
  return (
    <Status title={t('Press the button 3 times')} />
  );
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

/** Engine reports pairing errors as message keys; QC shows their text. */
const PAIRING_ERRORS: Record<string, string> = {
  'errors:pairingCouldNotStart': "Pairing couldn't start. Press the button 3 times again and keep the unit close.",
};
const readable = (error: unknown) => PAIRING_ERRORS[String(error)] ?? String(error);

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

const styles = StyleSheet.create({
  status: {gap: 8},
  statusTitle: {fontSize: 20, fontWeight: '700', color: colors.ink},
  body: {fontSize: 17, lineHeight: 24, color: colors.ink},
  choice: {borderRadius: 14, padding: 18, backgroundColor: 'rgba(15,42,29,0.05)', alignItems: 'center'},
  choiceText: {fontSize: 24, fontWeight: '700', color: colors.ink},
});

