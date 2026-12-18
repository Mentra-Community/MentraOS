import React, {useEffect, useRef, useState} from 'react';
import {Pressable, StyleSheet, Text, View} from 'react-native';
import BluetoothSdk, {type CameraLightHold, type RgbLedColor} from '@mentra/engine/bluetooth-sdk';
import InternalSdk from '@mentra/bluetooth-sdk/internal';
import {engine} from '@mentra/engine';

import {colors} from '../components/theme';
import {t, useLanguage} from '../i18n';
import {type CheckResult} from './checks';
import {playTone} from './hardwareChecks';
import {GESTURE_TIMEOUT_MS, OPERATOR_CHECKS, operatorVerdict, type OperatorCheck} from './operatorChecks';

/** How long a check's green or red stays on screen before the next one. */
const SHOWN_MS = 700;

/**
 * The "Your turn" screen: one check at a time, filling the screen. A gesture check turns green the moment the glasses
 * report it, or red when it isn't seen in time; an ask waits for Pass or Fail. The result covers every check.
 */
export function QcOperator({onDone}: {onDone: (result: CheckResult) => void}) {
  const [at, setAt] = useState(0);
  const [mark, setMark] = useState<boolean>();
  const passed = useRef<Record<string, boolean>>({});
  useLanguage();
  const check = OPERATOR_CHECKS[at];

  // Each check ends once: its answer, its event or its timeout, whichever comes first.
  const answer = useRef<(pass: boolean) => void>(() => undefined);
  useEffect(() => {
    if (!check) {
      onDone(operatorVerdict(passed.current));
      return;
    }
    let ended = false;
    let next: ReturnType<typeof setTimeout> | undefined;
    const end = (pass: boolean) => {
      if (ended) return;
      ended = true;
      passed.current[check.key] = pass;
      setMark(pass);
      next = setTimeout(() => {
        setMark(undefined);
        setAt(at + 1);
      }, SHOWN_MS);
    };
    answer.current = end;
    const stop = check.kind === 'ask' ? show(check.show) : listen(check, end);
    return () => {
      ended = true;
      clearTimeout(next);
      stop();
    };
    // Each check runs once, when the worker gets to it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [at]);

  if (!check) return null;
  return (
    <View style={styles.screen}>
      <Text style={styles.step}>
        {t('Your turn')} · {t('{done} of {total}', {done: at + 1, total: OPERATOR_CHECKS.length})}
      </Text>
      <View style={styles.center}>
        <Text style={[styles.instruction, mark !== undefined && {color: mark ? colors.greenDeep : colors.red}]}>
          {t(check.instruction)}
        </Text>
        {mark !== undefined ? (
          <Text style={[styles.mark, {color: mark ? colors.greenDeep : colors.red}]}>{mark ? '✓' : '✗'}</Text>
        ) : null}
      </View>
      {check.kind === 'ask' && mark === undefined ? (
        <View style={styles.answers}>
          <Answer label={t('Fail')} tone={colors.red} onPress={() => answer.current(false)} />
          <Answer label={t('Pass')} tone={colors.greenDeep} onPress={() => answer.current(true)} />
        </View>
      ) : null}
    </View>
  );
}

/** Waits for what the check asks for; returns what stops listening. */
function listen(check: Extract<OperatorCheck, {kind: 'touch' | 'button' | 'state'}>, end: (pass: boolean) => void): () => void {
  const timer = setTimeout(() => end(false), GESTURE_TIMEOUT_MS);
  const seen = (name: string) => name === check.expect && end(true);
  const stop =
    check.kind === 'touch'
      ? engine.glasses.onTouchGesture(event => seen(event.gestureName))
      : check.kind === 'button'
        ? engine.glasses.onButtonPress(event => seen(event.pressType))
        : check.expect === 'charging'
          ? watchCharging(seen)
          : watchWear(seen);
  return () => {
    clearTimeout(timer);
    stop();
  };
}

/** Charging as the glasses report it, now and at each change. */
function watchCharging(seen: (state: string) => void): () => void {
  if (engine.glasses.status().charging) seen('charging');
  return engine.glasses.onStatus(status => status.charging && seen('charging'));
}

/** How often QC asks the wear sensor: it answers each query, whatever the glasses' auto power-off setting. */
const WEAR_QUERY_MS = 1000;

/** The wear sensor's worn or unworn, asked every second. */
function watchWear(seen: (state: string) => void): () => void {
  const sub = InternalSdk.addListener('wear_state', event => seen(event.worn ? 'worn' : 'unworn'));
  const ask = () => void InternalSdk.queryWearState().catch(() => undefined);
  ask();
  const poll = setInterval(ask, WEAR_QUERY_MS);
  return () => {
    clearInterval(poll);
    sub.remove();
  };
}

/** The RGB LED cycles through one color per die. */
const RGB_LOOP: RgbLedColor[] = ['red', 'green', 'blue'];
const RGB_STEP_MS = 700;

/** Shows what the worker is asked about, until they answer; returns what stops it. */
function show(what: Extract<OperatorCheck, {kind: 'ask'}>['show']): () => void {
  let stopped = false;
  if (what === 'rgb') {
    let i = 0;
    const next = () => {
      if (stopped) return;
      const color = RGB_LOOP[i++ % RGB_LOOP.length];
      void BluetoothSdk.rgbLedControl(`qc-rgb-${color}-${Date.now()}`, null, 'on', color, RGB_STEP_MS, 0, 1).catch(
        () => undefined,
      );
    };
    next();
    const loop = setInterval(next, RGB_STEP_MS);
    return () => {
      stopped = true;
      clearInterval(loop);
      void BluetoothSdk.rgbLedControl(`qc-rgb-off-${Date.now()}`, null, 'off', null, 0, 0, 0).catch(() => undefined);
    };
  }
  if (what === 'privacy') {
    // The glasses' camera light, held on as while the camera is in use.
    let hold: CameraLightHold | undefined;
    void BluetoothSdk.holdCameraLight().then(
      held => (stopped ? void held.release().catch(() => undefined) : (hold = held)),
      () => undefined,
    );
    return () => {
      stopped = true;
      void hold?.release().catch(() => undefined);
    };
  }
  // A speaker: its tone plays again until the worker answers.
  void (async () => {
    while (!stopped) await playTone(what).catch(() => undefined);
  })();
  return () => {
    stopped = true;
  };
}

function Answer({label, tone, onPress}: {label: string; tone: string; onPress: () => void}) {
  return (
    <Pressable accessibilityRole="button" style={[styles.answer, {borderColor: tone}]} onPress={onPress}>
      <Text style={[styles.answerText, {color: tone}]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  screen: {flex: 1, gap: 24},
  step: {fontSize: 18, fontWeight: '700', color: colors.muted},
  center: {flex: 1, justifyContent: 'center', alignItems: 'center', gap: 24},
  instruction: {fontSize: 34, fontWeight: '800', color: colors.ink, textAlign: 'center'},
  mark: {fontSize: 96, fontWeight: '800'},
  answers: {flexDirection: 'row', gap: 16},
  answer: {flex: 1, borderRadius: 16, borderWidth: 3, paddingVertical: 28, alignItems: 'center'},
  answerText: {fontSize: 30, fontWeight: '800'},
});
