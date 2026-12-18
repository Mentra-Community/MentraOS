import React, {useCallback, useEffect, useRef, useState} from 'react';
import {ActivityIndicator, Image, Pressable, type LayoutChangeEvent, ScrollView, StatusBar, StyleSheet, Switch, Text, View} from 'react-native';
import {SafeAreaProvider, SafeAreaView} from 'react-native-safe-area-context';
import BluetoothSdk, {type VersionInfoResult} from '@mentra/engine/bluetooth-sdk';
import {engine} from '@mentra/engine';
import {File} from 'expo-file-system';
import {createMMKV} from 'react-native-mmkv';

import {colors} from './components/theme';

import {initLanguage, setLanguage, t, useLanguage} from './i18n';
import {canAbort} from './qc/abort';
import {checkBoard, checkVersions, msg, type CheckResult} from './qc/checks';
import {QcOperator} from './qc/QcOperator';
import {OPERATOR_CHECKS} from './qc/operatorChecks';
import {ALL_ON, SECTIONS, operatorChecksOn, rowSection, skippedSections, type Section, type Sections} from './qc/sections';
import {QcPair} from './qc/QcPair';
import {QcUpdate} from './qc/QcUpdate';
import {startEngine} from './qc/engineRuntime';
import {checkBattery, checkIdentity, checkLed, checkMic, checkSpeakers, checkWifiScan, videoSound, videoSoundVerdict} from './qc/hardwareChecks';
import {takeTestPhoto} from './qc/camera';
import {requestPermissions} from './qc/permissions';

type GallerySyncStatus = ReturnType<typeof engine.gallery.status>;

// The worker's language stays chosen across launches.
const settings = createMMKV({id: 'mentra-qc'});
initLanguage(settings.getString('language'), language => settings.set('language', language));

/** The Settings page's sections (src/qc/sections.ts), kept across launches. */
const savedSections = (): Sections =>
  Object.fromEntries(SECTIONS.map(({key}) => [key, settings.getBoolean(`section.${key}`) ?? ALL_ON[key]])) as Sections;

/** `EXPO_PUBLIC_QC_MODEL=live`: developing against a Mentra Live 1, which skips the Mentra Live 2 update. */
const DEVELOPING_ON_LIVE_1 = process.env.EXPO_PUBLIC_QC_MODEL === 'live';

type StepKey =
  | 'pair'
  | 'update'
  | 'versions'
  | 'board'
  | 'identity'
  | 'battery'
  | 'led'
  | 'mic'
  | 'speakers'
  | 'wifi'
  | 'photo'
  | 'video'
  | 'gallery'
  | 'videoSound'
  | 'operator'
  | 'unpair';

/** What a check holds while it runs: two checks on the same lane never run together. */
type Lane = 'link' | 'status' | 'led' | 'mic' | 'camera' | 'wifi' | 'operator';

/** Checks run once the unit has its QC software; a Mentra Live 1 (development) has no Mentra Live 2 update. */
const UPDATED: StepKey = DEVELOPING_ON_LIVE_1 ? 'pair' : 'update';

/**
 * The checks every unit goes through. Each starts as soon as the checks it comes `after` are done and its lane is
 * free, so checks on different lanes run together.
 */
const STEPS: {key: StepKey; label: string; lane: Lane; after: StepKey[]}[] = [
  {key: 'pair', label: 'Pairing', lane: 'link', after: []},
  ...(DEVELOPING_ON_LIVE_1 ? [] : [{key: 'update' as const, label: 'Update', lane: 'link' as const, after: ['pair' as const]}]),
  {key: 'versions', label: 'Versions', lane: 'status', after: [UPDATED]},
  {key: 'board', label: 'Board', lane: 'status', after: [UPDATED]},
  {key: 'identity', label: 'Serial and MACs', lane: 'status', after: [UPDATED]},
  {key: 'battery', label: 'Battery', lane: 'status', after: [UPDATED]},
  {key: 'led', label: 'LED', lane: 'led', after: [UPDATED]},

  {key: 'wifi', label: 'Wi-Fi scan', lane: 'wifi', after: [UPDATED]},
  {key: 'photo', label: 'Photo', lane: 'camera', after: [UPDATED]},
  {key: 'video', label: 'Video', lane: 'camera', after: ['photo']},
  // After the video, which records sound too: one recording at a time.
  {key: 'mic', label: 'Microphone', lane: 'mic', after: ['video']},
  // On a Mentra Live 1 the microphone doesn't hear this tone (D910, Dec 16), so the loopback is for Mentra Live 2.
  ...(DEVELOPING_ON_LIVE_1 ? [] : [{key: 'speakers' as const, label: 'Speakers', lane: 'mic' as const, after: ['video' as const]}]),
];
// Then the worker's turn, on a screen of its own (src/qc/QcOperator.tsx), once every automatic check is done.
STEPS.push({key: 'operator', label: 'Your turn', lane: 'operator', after: STEPS.map(s => s.key)});
// After the worker's button hold, which records a video: the sync takes it off the glasses with QC's own.
STEPS.push({key: 'gallery', label: 'Gallery sync', lane: 'wifi', after: ['photo', 'video', 'wifi', 'operator']});
// The videos' sound, once they are on the phone.
STEPS.push({key: 'videoSound', label: 'Video sound', lane: 'wifi', after: ['gallery']});
// Last, once every other check is done: the unit leaves QC with no owner, so it opens pairing for its customer.
STEPS.push({key: 'unpair', label: 'Unpair', lane: 'link', after: STEPS.map(s => s.key)});

/**
 * The PVT batch keeps its factory system and glasses app, which can't report these rows: they show Not checked and
 * don't fail the unit. Production batch 1 updates those too and checks every row again: empty this list then.
 */
const NOT_CHECKED_THIS_BATCH: StepKey[] = ['identity', 'board'];
const notChecked = async (): Promise<CheckResult> => ({pass: true, notChecked: true, detail: msg('Not checked in this batch')});
/** A row of a section switched off in Settings: skipped, which doesn't fail the unit. */
const SKIPPED: CheckResult = {pass: true, notChecked: true, detail: msg('Skipped in Settings')};

/** Whether the run skips the row: its section is off, or for Your turn, both of the worker's sections are. */
function skips(key: StepKey, on: Sections): boolean {
  if (key === 'operator') return !on.actions && !on.questions;
  const section = rowSection(key);
  return section !== undefined && !on[section];
}

/** A unit that didn't pair or update can't be checked further. */
const GATES: StepKey[] = ['pair', 'update'];

/** The checks that run on their own, with how long each may take. */
const AUTO_STEPS: Partial<Record<StepKey, {run: () => Promise<CheckResult>; timeoutMs?: number}>> = {
  versions: {run: async () => checkVersions(await BluetoothSdk.requestVersionInfo())},
  board: {run: async () => checkBoard(await BluetoothSdk.requestVersionInfo())},
  identity: {run: checkIdentity},
  battery: {run: checkBattery},
  led: {run: checkLed},
  mic: {run: checkMic},
  speakers: {run: checkSpeakers},
  wifi: {run: checkWifiScan},
  photo: {run: takeTestPhoto},
  video: {run: recordTestVideo},
  gallery: {run: syncGallery, timeoutMs: 120_000},
  videoSound: {run: checkSyncedVideoSound},
  unpair: {run: unpairUnit},
};

/**
 * The unit leaves as it was flashed: the glasses forget every phone, this one and its former-owner keys included, and
 * this phone forgets them (the pairing spec's last QC step). The glasses answer with what they kept, so QC checks it:
 * no owner and no bond, or the customer's first pairing could find this phone in the way.
 */
/** With the update off, the unit keeps a BES from before forget-all (3.6.0.437 has none): the phone unpairs it as an
 * abort does, which clears its owner, this phone, and removes this phone's bond. */
async function unpairThisPhone(): Promise<CheckResult> {
  await engine.glasses.unpair({removeBond: true});
  return {pass: true, detail: msg('Unpaired from this phone')};
}

async function unpairUnit(): Promise<CheckResult> {
  const kept = await engine.glasses.forgetAllPhones();
  if (kept.ownerExists || kept.bonds > 0) {
    return {pass: false, detail: msg('The unit kept an owner or bond: owner {owner}, bonds {bonds}', {owner: String(kept.ownerExists), bonds: String(kept.bonds)})};
  }
  return {pass: true, detail: msg('Owner cleared')};
}

type Results = Partial<Record<StepKey, CheckResult>>;

/** The checks to start now: not started, everything they wait for is done, and their lane is free. */
function readySteps(started: Set<StepKey>, results: Results): StepKey[] {
  const busy = new Set(STEPS.filter(s => started.has(s.key) && !results[s.key]).map(s => s.lane));
  const ready: StepKey[] = [];
  for (const step of STEPS) {
    if (started.has(step.key) || busy.has(step.lane)) continue;
    if (!step.after.every(key => results[key])) continue;
    if (step.after.some(key => GATES.includes(key) && !results[key]!.pass)) continue;
    ready.push(step.key);
    busy.add(step.lane);
  }
  return ready;
}

export default function App() {
  const [phase, setPhase] = useState<'start' | 'settings' | 'running' | 'result'>('start');
  // The sections switched on, as saved, and as the current run took them at Start.
  const [sections, setSections] = useState(savedSections);
  const [runSections, setRunSections] = useState(sections);
  const [started, setStarted] = useState<Set<StepKey>>(new Set());
  const [results, setResults] = useState<Results>({});
  const [unit, setUnit] = useState<string>();
  // The worker pressed Abort (src/qc/abort.ts).
  const [aborted, setAborted] = useState(false);
  useLanguage();

  // Start every check that can run; the run ends when none is running and none can start. An abort starts nothing more.
  useEffect(() => {
    if (phase !== 'running' || aborted) return;
    const ready = readySteps(started, results);
    const skipped = ready.filter(key => skips(key, runSections));
    if (skipped.length) setResults(r => ({...r, ...Object.fromEntries(skipped.map(key => [key, SKIPPED]))}));
    if (ready.length) setStarted(s => new Set([...s, ...ready]));
    else if (STEPS.every(s => !started.has(s.key) || results[s.key])) setPhase('result');
  }, [phase, started, results, aborted, runSections]);

  const running = STEPS.filter(s => started.has(s.key) && !results[s.key]).map(s => s.key);

  // The first running check stays in view; at the end, the bottom does, where Next unit is.
  const scroll = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const rowY = useRef<Partial<Record<StepKey, number>>>({});
  const firstRunning = running[0];
  useEffect(() => {
    const timer = setTimeout(() => {
      if (phase === 'result') scroll.current?.scrollToEnd({animated: true});
      else if (firstRunning) scroll.current?.scrollTo({y: Math.max(0, (rowY.current[firstRunning] ?? 0) - 16), animated: true});
    }, 100);
    return () => clearTimeout(timer);
  }, [phase, firstRunning]);

  const restart = useCallback(() => {
    setRunSections(savedSections());
    setResults({});
    setStarted(new Set());
    setUnit(undefined);
    setAborted(false);
    setPhase('running');
  }, []);

  const toStart = useCallback(() => {
    setAborted(false);
    setPhase('start');
  }, []);

  const finish = useCallback((key: StepKey, result: CheckResult) => {
    setResults(r => ({...r, [key]: result}));
  }, []);

  if (phase === 'start') {
    return (
      <SafeAreaProvider>
        <StatusBar barStyle="dark-content" />
        <StartPage onStart={restart} onSettings={() => setPhase('settings')} skipped={skippedSections(sections)} />
      </SafeAreaProvider>
    );
  }

  if (phase === 'settings') {
    return (
      <SafeAreaProvider>
        <StatusBar barStyle="dark-content" />
        <SettingsPage
          sections={sections}
          onChange={(key, on) => {
            settings.set(`section.${key}`, on);
            setSections(savedSections());
          }}
          onDone={toStart}
        />
      </SafeAreaProvider>
    );
  }

  if (aborted) {
    return (
      <SafeAreaProvider>
        <StatusBar barStyle="dark-content" />
        <AbortPage unit={unit} onDone={toStart} />
      </SafeAreaProvider>
    );
  }

  const done = phase === 'result';
  const pass = done && STEPS.every(s => results[s.key]?.pass);
  // A pass with sections off is a partial one, and says which.
  const skippedRun = skippedSections(runSections);
  return (
    <SafeAreaProvider>
      <StatusBar barStyle="dark-content" />
      <SafeAreaView style={styles.page}>
        <TopBar>
          {done ? (
            <Text style={[styles.verdict, {color: pass ? (skippedRun.length ? colors.amber : colors.greenDeep) : colors.red}]}>
              {t(pass ? (skippedRun.length ? 'PARTIAL PASS' : 'PASS') : 'FAIL')}
              {unit ? <Text style={styles.unit}>  {unit}</Text> : null}
            </Text>
          ) : (
            <Text style={styles.title}>{unit ? t('Checking {unit}', {unit}) : t('Checking a unit')}</Text>
          )}
          {done ? null : (
            <Pressable
              style={[styles.abortButton, !canAbort(running) && styles.abortDisabled]}
              disabled={!canAbort(running)}
              onPress={() => setAborted(true)}>
              <Text style={styles.abortText}>{t('Abort')}</Text>
            </Pressable>
          )}
        </TopBar>
        {done && skippedRun.length ? <SkippedNote skipped={skippedRun} /> : null}
        {running.includes('operator') ? (
          <QcOperator checks={operatorChecksOn(OPERATOR_CHECKS, runSections)} onDone={result => finish('operator', result)} />
        ) : (
          <ScrollView ref={scroll} contentContainerStyle={styles.scroll}>
            {STEPS.map(({key, label}) => {
              const result = results[key];
              const isRunning = running.includes(key);
              return (
                <View
                  key={key}
                  style={[styles.row, isRunning && styles.rowRunning]}
                  onLayout={(event: LayoutChangeEvent) => {
                    rowY.current[key] = event.nativeEvent.layout.y;
                  }}>
                  <View style={styles.rowHead}>
                    {isRunning ? (
                      <ActivityIndicator color={colors.greenPrimary} />
                    ) : (
                      <Text style={[styles.mark, {color: result && !result.notChecked ? (result.pass ? colors.greenDeep : colors.red) : colors.muted}]}>
                        {result ? (result.notChecked ? '–' : result.pass ? '✓' : '✗') : '○'}
                      </Text>
                    )}
                    <Text style={styles.rowName}>{t(label)}</Text>
                    {result ? (
                      <Text style={[styles.rowDetail, !result.pass && styles.rowDetailFail]} numberOfLines={result.pass ? 2 : 3}>
                        {t(result.detail.text, result.detail.params)}
                      </Text>
                    ) : null}
                    {!result && done ? <Text style={styles.rowDetail}>{t('Not run')}</Text> : null}
                  </View>
                  {result?.previews?.length ? (
                    <ScrollView horizontal contentContainerStyle={styles.previews}>
                      {result.previews.map(preview => (
                        <View key={preview.uri}>
                          <Image source={{uri: preview.uri}} style={styles.preview} />
                          {preview.video ? <Text style={styles.videoBadge}>▶</Text> : null}
                        </View>
                      ))}
                    </ScrollView>
                ) : null}
                {isRunning && key === 'update' ? <QcUpdate onDone={result => finish('update', result)} /> : null}
                {isRunning && key === 'pair' ? (
                  <QcPair
                    onDone={(result, paired) => {
                      setUnit(paired);
                      finish('pair', result);
                    }}
                  />
                ) : null}
              </View>
            );
          })}
          {done ? <Button label={t('Next unit')} onPress={restart} /> : null}
        </ScrollView>
        )}
        {running.map(key => {
          const auto = AUTO_STEPS[key];
          return auto ? (
            <AutoStep
              key={key}
              run={NOT_CHECKED_THIS_BATCH.includes(key) ? notChecked : key === 'unpair' && !runSections.update ? unpairThisPhone : auto.run}
              timeoutMs={auto.timeoutMs}
              onDone={result => finish(key, result)}
            />
          ) : null;
        })}
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

async function recordTestVideo(): Promise<CheckResult> {
  const requestId = `qc-video-${Date.now()}`;
  await BluetoothSdk.startVideoRecording(requestId, true, true);
  await new Promise(resolve => setTimeout(resolve, 5_000));
  await BluetoothSdk.stopVideoRecording(requestId);
  return {pass: true, detail: msg('5 s')};
}

/** The Mentra App's gallery sync (engine's service): the unit passes when the photo and video it just took are on
 * the phone. Every synced file is shown under the row. */
async function syncGallery(): Promise<CheckResult> {
  // The glasses answer the status query a moment after it's sent.
  await engine.gallery.refreshStatus();
  const onGlasses = await galleryState(({glassesGallery}) => glassesGallery.photos > 0 && glassesGallery.videos > 0, 10_000);
  if (!onGlasses) return {pass: false, detail: msg("The test photo and video aren't in the glasses' gallery")};
  const startedAt = Date.now();
  await engine.gallery.sync();
  // The sync runs on its own after `sync()` returns; it ends complete, failed or cancelled.
  const ended = (await galleryState(({syncState}) => ['complete', 'error', 'cancelled'].includes(syncState)))!.syncState;
  const status = engine.gallery.status();
  const synced = status.queue.filter(item => item.filePath);
  const previews = synced.map(item => ({uri: item.thumbnailPath ?? item.url, video: !!item.is_video}));
  const videos = synced.filter(item => item.is_video).length;
  const photos = synced.length - videos;
  if (ended !== 'complete') {
    return {pass: false, detail: msg('Sync {state}: {reason}', {state: msg(ended), reason: status.failedFiles.join(', ') || msg('no reason given')}), previews};
  }
  // The whole sync, from joining the glasses' Wi-Fi to the last byte: a weak antenna makes it slow.
  const seconds = Math.round((Date.now() - startedAt) / 1000);
  const bytes = synced.reduce((sum, item) => sum + fileSize(item.filePath!), 0);
  const detail = msg('{photos} photo(s), {videos} video(s) · {mb} MB in {seconds} s', {photos, videos, mb: (bytes / 1e6).toFixed(1), seconds});
  return {pass: photos > 0 && videos > 0, detail, previews};
}

/** Every video the sync brought, QC's and the button's, must have sound: the row shows a silent one, or else the first. */
async function checkSyncedVideoSound(): Promise<CheckResult> {
  const videos = engine.gallery.status().queue.filter(item => item.is_video && item.filePath);
  if (!videos.length) return {pass: false, detail: msg('No video on the phone')};
  const results = [];
  for (const video of videos) {
    const path = video.filePath!;
    results.push(videoSoundVerdict(await videoSound(path.startsWith('file://') ? path : `file://${path}`)));
  }
  return results.find(result => !result.pass) ?? results[0];
}

function fileSize(path: string): number {
  try {
    return new File(path.startsWith('file://') ? path : `file://${path}`).size ?? 0;
  } catch {
    return 0;
  }
}

/** Resolves with the gallery status once `holds` is true of it, or null after `ms`. */
function galleryState(holds: (status: GallerySyncStatus) => boolean, ms = Infinity): Promise<GallerySyncStatus | null> {
  return new Promise(resolve => {
    const finish = (status: GallerySyncStatus | null) => {
      unsubscribe();
      clearTimeout(timer);
      resolve(status);
    };
    const unsubscribe = engine.gallery.onStatus(status => holds(status) && finish(status));
    const timer = Number.isFinite(ms) ? setTimeout(() => finish(null), ms) : undefined;
    const now = engine.gallery.status();
    if (holds(now)) finish(now);
  });
}

/** How long an automatic step may take before it fails: a stuck step must end the run, not spin. */
const STEP_TIMEOUT_MS = 45_000;

/** A page's title row, with the language toggle always at its right. */
function TopBar({children}: {children: React.ReactNode}) {
  const language = useLanguage();
  // The title, then any controls beside it (Abort).
  const [first, ...rest] = React.Children.toArray(children);
  return (
    // Development builds float Expo's menu button at the top right; the toggle sits left of it.
    <View style={[styles.topBar, __DEV__ && {paddingRight: 64}]}>
      <View style={styles.topBarTitle}>{first}</View>
      {rest}
      <Pressable style={styles.languageToggle} onPress={() => setLanguage(language === 'en' ? 'zh' : 'en')}>
        <Text style={styles.languageText}>{language === 'en' ? '中文' : 'EN'}</Text>
      </Pressable>
    </View>
  );
}

/** The sections a run skipped, under its verdict and on the Start page: never taken for a full QC. */
function SkippedNote({skipped}: {skipped: {label: string}[]}) {
  useLanguage();
  const names = msg(skipped.map((_, i) => `{s${i}}`).join(', '), Object.fromEntries(skipped.map((s, i) => [`s${i}`, msg(s.label)])));
  return <Text style={[styles.body, styles.skipped]}>{t('Not a full QC. Skipped: {sections}', {sections: names})}</Text>;
}

/** Four switches, one per section (src/qc/sections.ts), saved on the phone as they change. */
function SettingsPage({sections, onChange, onDone}: {sections: Sections; onChange: (key: Section, on: boolean) => void; onDone: () => void}) {
  useLanguage();
  return (
    <SafeAreaView style={styles.page}>
      <TopBar>
        <Text style={styles.title}>{t('Settings')}</Text>
      </TopBar>
      {SECTIONS.map(({key, label}) => (
        <View key={key} style={styles.settingRow}>
          <Text style={styles.rowName}>{t(label)}</Text>
          <Switch accessibilityLabel={t(label)} value={sections[key]} onValueChange={on => onChange(key, on)} />
        </View>
      ))}
      <Button label={t('Done')} onPress={onDone} />
    </SafeAreaView>
  );
}

function StartPage({onStart, onSettings, skipped}: {onStart: () => void; onSettings: () => void; skipped: {label: string}[]}) {
  useLanguage();
  // Every permission QC needs is asked here, once, so nothing asks during a run.
  const [denied, setDenied] = useState<string[] | null>(null);
  const [engineError, setEngineError] = useState<string>();
  const ask = useCallback(() => {
    // Engine starts once the permissions it needs are granted.
    requestPermissions().then(
      refused => {
        setDenied(refused);
        if (!refused.length) startEngine().then(() => setEngineError(''), e => setEngineError(String(e)));
      },
      () => setDenied(['unknown']),
    );
  }, []);
  useEffect(ask, [ask]);
  return (
    <SafeAreaView style={styles.page}>
      <TopBar>
        <Text style={styles.title}>{t('Mentra QC')}</Text>
      </TopBar>
      <Text style={styles.body}>{t('Turn the unit on, then press Start.')}</Text>
      {engineError ? (
        <Text style={[styles.body, {color: colors.red}]}>{t("Mentra Engine didn't start: {error}", {error: engineError})}</Text>
      ) : null}
      {denied === null || (!denied.length && engineError === undefined) ? (
        <ActivityIndicator color={colors.greenPrimary} />
      ) : denied.length ? (
        <>
          <Text style={[styles.body, {color: colors.red}]}>{t('Allow every permission to start: {list}', {list: denied.join(', ')})}</Text>
          <Button label={t('Allow permissions')} onPress={ask} />
        </>
      ) : engineError ? null : (
        <Button label={t('Start')} onPress={onStart} />
      )}
      {skipped.length ? <SkippedNote skipped={skipped} /> : null}
      <Pressable accessibilityRole="button" style={styles.settingsLink} onPress={onSettings}>
        <Text style={styles.settingsText}>{t('Settings')}</Text>
      </Pressable>
    </SafeAreaView>
  );
}

/**
 * The worker aborted the unit: QC unpairs it, so it leaves with no owner and this phone keeps no bond, then goes back
 * to Start. Not the last step's forget-all: an abort can come before pairing, or before the update brings a BES that
 * has it. A failed unpair stays on screen; the next unit's pairing clears the phone again. An aborted unit is QC'd again.
 */
function AbortPage({unit, onDone}: {unit?: string; onDone: () => void}) {
  useLanguage();
  const [error, setError] = useState<string>();
  useEffect(() => {
    engine.glasses.unpair({removeBond: true}).then(onDone, e => setError(e instanceof Error ? e.message : String(e)));
    // Unpairs once, when the worker aborts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <SafeAreaView style={styles.page}>
      <TopBar>
        <Text style={styles.title}>{unit ? t('Aborting {unit}', {unit}) : t('Aborting')}</Text>
      </TopBar>
      {error === undefined ? (
        <>
          <Text style={styles.body}>{t('Unpairing the unit')}</Text>
          <ActivityIndicator color={colors.greenPrimary} />
        </>
      ) : (
        <>
          <Text style={[styles.body, {color: colors.red}]}>{t("Couldn't unpair the unit: {error}", {error})}</Text>
          <Button label={t('Next unit')} onPress={onDone} />
        </>
      )}
    </SafeAreaView>
  );
}

/** Runs one automatic step; its row in the checklist shows that it's running. */
function AutoStep({
  run,
  onDone,
  timeoutMs = STEP_TIMEOUT_MS,
}: {
  timeoutMs?: number;
  run: () => Promise<CheckResult>;
  onDone: (result: CheckResult) => void;
}) {
  useEffect(() => {
    let settled = false;
    const settle = (result: CheckResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      onDone(result);
    };
    const timer = setTimeout(() => settle({pass: false, detail: msg('No answer within {seconds} s', {seconds: timeoutMs / 1000})}), timeoutMs);
    run().then(settle, error => settle({pass: false, detail: msg(error instanceof Error ? error.message : String(error))}));
    return () => {
      settled = true;
      clearTimeout(timer);
    };
    // The step runs once when it opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return null;
}

function Button({label, onPress}: {label: string; onPress: () => void}) {
  return (
    <Pressable style={styles.button} onPress={onPress}>
      <Text style={styles.buttonText}>{label}</Text>
    </Pressable>
  );
}

export type {VersionInfoResult};

const styles = StyleSheet.create({
  page: {flex: 1, backgroundColor: '#fff', padding: 24, gap: 16},
  center: {alignItems: 'center', justifyContent: 'center'},
  scroll: {gap: 8},
  title: {fontSize: 28, fontWeight: '700', color: colors.ink},
  body: {fontSize: 17, lineHeight: 24, color: colors.ink},
  verdict: {fontSize: 40, fontWeight: '800'},
  row: {borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10, backgroundColor: 'rgba(15,42,29,0.05)', gap: 6},
  rowRunning: {borderWidth: 2, borderColor: colors.greenPrimary, backgroundColor: '#fff'},
  rowHead: {flexDirection: 'row', alignItems: 'center', gap: 10},
  mark: {fontSize: 20, fontWeight: '800', width: 20, textAlign: 'center'},
  topBar: {flexDirection: 'row', alignItems: 'center', gap: 12},
  topBarTitle: {flex: 1},
  languageToggle: {borderRadius: 18, borderWidth: 1.5, borderColor: colors.greenPrimary, paddingHorizontal: 14, paddingVertical: 6},
  languageText: {fontSize: 16, fontWeight: '700', color: colors.greenDeep},
  previews: {gap: 8},
  preview: {width: 64, height: 48, borderRadius: 6, backgroundColor: '#ddd'},
  videoBadge: {position: 'absolute', left: 25, top: 12, fontSize: 18, color: '#fff'},
  unit: {fontSize: 22, fontWeight: '600', color: colors.ink},
  rowName: {fontSize: 17, fontWeight: '600', color: colors.ink},
  rowDetail: {flex: 1, fontSize: 15, color: colors.muted, textAlign: 'right'},
  rowDetailFail: {color: colors.red, textAlign: 'left'},
  button: {backgroundColor: colors.greenPrimary, borderRadius: 14, paddingVertical: 16, alignItems: 'center', marginTop: 8},
  buttonText: {color: '#fff', fontSize: 18, fontWeight: '700'},
  abortButton: {borderRadius: 18, borderWidth: 1.5, borderColor: colors.red, paddingHorizontal: 14, paddingVertical: 6},
  abortText: {fontSize: 16, fontWeight: '700', color: colors.red},
  abortDisabled: {opacity: 0.35},
  skipped: {color: colors.amber, fontWeight: '700'},
  settingRow: {flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 8},
  settingsLink: {alignSelf: 'center', padding: 12},
  settingsText: {fontSize: 17, fontWeight: '600', color: colors.greenDeep},
});
