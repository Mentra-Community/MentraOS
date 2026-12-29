import React, {useEffect, useRef, useState} from 'react';
import {Pressable, StyleSheet, Text, View} from 'react-native';
import BluetoothSdk, {type CameraLightHold, type RgbLedColor} from '@mentra/engine/bluetooth-sdk';
import InternalSdk from '@mentra/bluetooth-sdk/internal';
import {engine} from '@mentra/engine';

import {colors} from '../components/theme';
import {t, useLanguage} from '../i18n';
import {type CheckResult} from './checks';
import {playOperatorTone} from './hardwareChecks';
import {chargerState, GESTURE_TIMEOUT_MS, operatorVerdict, type OperatorCheck} from './operatorChecks';

/** How long a check's green or red stays on screen before the next one. */
const SHOWN_MS = 700;

/**
 * The "Your turn" screen: one check at a time, filling the screen. A gesture check turns green the moment the glasses
 * report it. Not seen in time, it says Not detected and the worker chooses: Retry waits for it again, Continue fails
 * it and goes on; it still turns green if the glasses report it meanwhile. An ask waits for Pass or Fail. Nothing
 * fails unless the worker chooses it. The result covers every check it was given: those of the sections switched on.
 */
export function QcOperator({
  checks,
  onButtonTest,
  onFailure,
  onDone,
}: {
  checks: OperatorCheck[];
  /** A check failed or wasn't detected in time, the first time and each after. */
  onButtonTest: (kind: 'photos' | 'videos') => void;
  onFailure: () => void;
  onDone: (result: CheckResult) => void;
}) {
  const [at, setAt] = useState(0);
  const [mark, setMark] = useState<boolean>();
  // The check wasn't seen in time: the worker retries it or goes on.
  const [missed, setMissed] = useState(false);
  const [playbackFailed, setPlaybackFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const passed = useRef<Record<string, boolean>>({});
  useLanguage();
  const check = checks[at];
  const listening = check?.kind === 'ask' && check.show !== 'privacy' && check.show !== 'rgb';

  // Each check ends once: its answer, its event, or the worker's Continue, whichever comes first.
  const answer = useRef<(pass: boolean) => void>(() => undefined);
  useEffect(() => {
    if (!check) {
      onDone(operatorVerdict(checks, passed.current));
      return;
    }
    if (check.kind === 'button') onButtonTest(check.key === 'hold' ? 'videos' : 'photos');
    let ended = false;
    let next: ReturnType<typeof setTimeout> | undefined;
    const end = (pass: boolean) => {
      if (ended) return;
      ended = true;
      if (listening) stop();
      passed.current[check.key] = pass;
      if (!pass) onFailure();
      setMissed(false);
      setMark(pass);
      next = setTimeout(() => {
        setMark(undefined);
        setAt(at + 1);
      }, SHOWN_MS);
    };
    answer.current = end;
    const notSeen = () => {
      if (ended) return;
      setMissed(true);
      onFailure();
    };
    setPlaybackFailed(false);
    const stop = check.kind === 'ask' ? show(check.show, () => setPlaybackFailed(true)) : listen(check, end, notSeen);
    return () => {
      ended = true;
      clearTimeout(next);
      stop();
    };
    // Each check runs when the worker gets to it, and again on Retry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [at, attempt]);

  if (!check) return null;
  return (
    <View style={styles.screen}>
      <Text style={styles.step}>
        {t('Your turn')} · {t('{done} of {total}', {done: at + 1, total: checks.length})}
      </Text>
      <View style={styles.center}>
        <Text style={[styles.instruction, mark !== undefined && {color: mark ? colors.greenDeep : colors.red}]}>
          {t(check.instruction)}
        </Text>
        {mark !== undefined ? (
          <Text style={[styles.mark, {color: mark ? colors.greenDeep : colors.red}]}>{mark ? '✓' : '✗'}</Text>
        ) : null}
      </View>
      {listening && mark === undefined ? (
        <View style={styles.missed}>
          {playbackFailed ? <Text style={styles.missedText}>{t('Unable to play on the glasses. Check Bluetooth audio and replay.')}</Text> : null}
          <Pressable accessibilityRole="button" style={styles.replay} onPress={() => setAttempt(n => n + 1)}>
            <Text style={styles.replayText}>{t('Replay')}</Text>
          </Pressable>
        </View>
      ) : null}
      {check.kind === 'ask' && mark === undefined ? (
        <View style={styles.answers}>
          <Answer label={t('Fail')} tone={colors.red} onPress={() => answer.current(false)} />
          {listening && playbackFailed ? null : <Answer label={t('Pass')} tone={colors.greenDeep} onPress={() => answer.current(true)} />}
        </View>
      ) : null}
      {check.kind !== 'ask' && missed && mark === undefined ? (
        <View style={styles.missed}>
          <Text style={styles.missedText}>{t('Not detected')}</Text>
          <View style={styles.answers}>
            <Answer label={t('Continue')} tone={colors.red} onPress={() => answer.current(false)} />
            <Answer
              label={t('Retry')}
              tone={colors.ink}
              onPress={() => {
                setMissed(false);
                setAttempt(attempt + 1);
              }}
            />
          </View>
        </View>
      ) : null}
    </View>
  );
}

/** Waits for what the check asks for, and says when it isn't seen in time; returns what stops listening. */
function listen(
  check: Extract<OperatorCheck, {kind: 'touch' | 'button' | 'state'}>,
  end: (pass: boolean) => void,
  notSeen: () => void,
): () => void {
  const timer = setTimeout(notSeen, GESTURE_TIMEOUT_MS);
  const seen = (name: string) => name === check.expect && end(true);
  const stop =
    check.kind === 'touch'
      ? engine.glasses.onTouchGesture(event => seen(event.gestureName))
      : check.kind === 'button'
        ? engine.glasses.onButtonPress(event => seen(event.pressType))
        : check.expect === 'plugged' || check.expect === 'unplugged'
          ? watchCharger(seen)
          : watchWear(seen);
  return () => {
    clearTimeout(timer);
    stop();
  };
}

/** The charger's cable plugged or unplugged as the glasses report it, now and at each change. */
function watchCharger(seen: (state: string) => void): () => void {
  seen(chargerState(engine.glasses.status()));
  return engine.glasses.onStatus(status => seen(chargerState(status)));
}

/** How often QC asks the wear sensor: it answers each query, whatever the glasses' auto power-off setting. */
const WEAR_QUERY_MS = 1000;

/** The wear sensor's worn or unworn, asked every second. */
function watchWear(seen: (state: string) => void): () => void {
  const sub = InternalSdk.addListener('wear_diagnostics', event => seen(event.worn ? 'worn' : 'unworn'));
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
function show(what: Extract<OperatorCheck, {kind: 'ask'}>['show'], failed: () => void): () => void {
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
  return playOperatorTone(what, failed);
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
  missed: {gap: 16},
  missedText: {fontSize: 26, fontWeight: '800', color: colors.red, textAlign: 'center'},
  replay: {borderRadius: 16, paddingVertical: 16, backgroundColor: colors.greenSoft, alignItems: 'center'},
  replayText: {fontSize: 24, fontWeight: '700', color: colors.greenInk},
  answers: {flexDirection: 'row', gap: 16},
  answer: {flex: 1, borderRadius: 16, borderWidth: 3, paddingVertical: 28, alignItems: 'center'},
  answerText: {fontSize: 30, fontWeight: '800'},
});
