import React, {useEffect, useRef, useState} from 'react';
import {Pressable, StyleSheet, Text, View} from 'react-native';
import BluetoothSdk, {type CameraLightHold, type RgbLedColor} from '@mentra/engine/bluetooth-sdk';
import InternalSdk from '@mentra/bluetooth-sdk/internal';
import {engine} from '@mentra/engine';

import {colors} from '../components/theme';
import {t, useLanguage} from '../i18n';
import {type CheckResult, type Message} from './checks';
import {playTone} from './hardwareChecks';
import {GESTURE_TIMEOUT_MS, operatorSkip, operatorVerdict, type OperatorCheck} from './operatorChecks';

/** How long a check's green or red stays on screen before the next one. */
const SHOWN_MS = 700;
/** How long a skipped check's reason stays on screen: long enough to read. */
const SKIP_SHOWN_MS = 2000;

/**
 * The "Your turn" screen: one check at a time, filling the screen. A gesture check turns green the moment the glasses
 * report it. Not seen in time, it says Not detected and the worker chooses: Retry waits for it again, Continue fails
 * it and goes on; it still turns green if the glasses report it meanwhile. An ask waits for Pass or Fail. Nothing
 * fails unless the worker chooses it. A check QC can't do now (operatorSkip: Charging on a full battery) shows grey with
 * its reason and is skipped. The result covers every check it was given: those of the sections switched on.
 */
export function QcOperator({checks, onDone}: {checks: OperatorCheck[]; onDone: (result: CheckResult) => void}) {
  const [at, setAt] = useState(0);
  const [mark, setMark] = useState<boolean>();
  // The check wasn't seen in time: the worker retries it or goes on.
  const [missed, setMissed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const passed = useRef<Record<string, boolean>>({});
  const skipped = useRef<Record<string, Message>>({});
  // The check on screen was skipped, and why.
  const [skipReason, setSkipReason] = useState<Message>();
  useLanguage();
  const check = checks[at];

  // Each check ends once: its answer, its event, or the worker's Continue, whichever comes first.
  const answer = useRef<(pass: boolean) => void>(() => undefined);
  useEffect(() => {
    if (!check) {
      onDone(operatorVerdict(checks, passed.current, skipped.current));
      return;
    }
    let ended = false;
    let next: ReturnType<typeof setTimeout> | undefined;
    const reason = operatorSkip(check, engine.glasses.status());
    if (reason) {
      skipped.current[check.key] = reason;
      setSkipReason(reason);
      next = setTimeout(() => {
        setSkipReason(undefined);
        setAt(at + 1);
      }, SKIP_SHOWN_MS);
      return () => clearTimeout(next);
    }
    const end = (pass: boolean) => {
      if (ended) return;
      ended = true;
      passed.current[check.key] = pass;
      setMissed(false);
      setMark(pass);
      next = setTimeout(() => {
        setMark(undefined);
        setAt(at + 1);
      }, SHOWN_MS);
    };
    answer.current = end;
    const stop = check.kind === 'ask' ? show(check.show) : listen(check, end, () => !ended && setMissed(true));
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
        <Text style={[styles.instruction, mark !== undefined && {color: mark ? colors.greenDeep : colors.red}, skipReason && {color: colors.muted}]}>
          {t(check.instruction)}
        </Text>
        {mark !== undefined ? (
          <Text style={[styles.mark, {color: mark ? colors.greenDeep : colors.red}]}>{mark ? '✓' : '✗'}</Text>
        ) : null}
        {skipReason ? (
          <>
            <Text style={[styles.mark, {color: colors.muted}]}>–</Text>
            <Text style={styles.skipText}>{t('Skipped: {reason}', {reason: skipReason})}</Text>
          </>
        ) : null}
      </View>
      {check.kind === 'ask' && mark === undefined && !skipReason ? (
        <View style={styles.answers}>
          <Answer label={t('Fail')} tone={colors.red} onPress={() => answer.current(false)} />
          <Answer label={t('Pass')} tone={colors.greenDeep} onPress={() => answer.current(true)} />
        </View>
      ) : null}
      {check.kind !== 'ask' && missed && mark === undefined && !skipReason ? (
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
        : check.expect === 'charging' || check.expect === 'unplugged'
          ? watchCharging(seen)
          : watchWear(seen);
  return () => {
    clearTimeout(timer);
    stop();
  };
}

/** Charging or unplugged as the glasses report it, now and at each change. */
function watchCharging(seen: (state: string) => void): () => void {
  const report = (charging: boolean) => seen(charging ? 'charging' : 'unplugged');
  report(!!engine.glasses.status().charging);
  return engine.glasses.onStatus(status => report(!!status.charging));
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
  missed: {gap: 16},
  skipText: {fontSize: 26, fontWeight: '700', color: colors.muted, textAlign: 'center'},
  missedText: {fontSize: 26, fontWeight: '800', color: colors.red, textAlign: 'center'},
  answers: {flexDirection: 'row', gap: 16},
  answer: {flex: 1, borderRadius: 16, borderWidth: 3, paddingVertical: 28, alignItems: 'center'},
  answerText: {fontSize: 30, fontWeight: '800'},
});
