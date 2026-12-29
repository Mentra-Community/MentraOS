import React, {useCallback, useEffect, useRef, useState} from 'react';
import {ActivityIndicator, Alert, AppState, Image, Pressable, type LayoutChangeEvent, ScrollView, StatusBar, StyleSheet, Switch, Text, View} from 'react-native';
import {SafeAreaProvider, SafeAreaView} from 'react-native-safe-area-context';
import BluetoothSdk, {type VersionInfoResult} from '@mentra/engine/bluetooth-sdk';
import {DeviceTypes, engine} from '@mentra/engine';
import {useMentraLivePairing, type MentraLivePairingController, type MentraLivePairingGlasses} from '@mentra/engine/pairing';
import * as Application from 'expo-application';
import {File} from 'expo-file-system';
import {createMMKV} from 'react-native-mmkv';

import {colors} from './components/theme';

import {initLanguage, setLanguage, t, useLanguage} from './i18n';
import {canAbort} from './qc/abort';
import {checkBoard, checkVersions, errorDetail, msg, notSent, notSentBy, withInterruptions, type CheckResult, type Message} from './qc/checks';
import {QcOperator} from './qc/QcOperator';
import {anyRowFailed, failureVersions, keepVersions, type UnitVersions} from './qc/failureVersions';
import {operatorChecksFor} from './qc/operatorChecks';
import {DEFAULT_SECTIONS, SECTIONS, operatorChecksOn, rowSections, sectionApplies, skippedSections, type Section, type Sections} from './qc/sections';
import {MODELS, modelFrom, rowApplies, type Model} from './qc/model';
import {QcPair} from './qc/QcPair';
import {chooseGlasses} from './qc/glassesSelection';
import {lastVerdict, recordVerdict, runVerdict, skipsOf, unitKey, type LastStatus, type Verdict} from './qc/lastVerdict';
import {QcUpdate, type UpdateLine} from './qc/QcUpdate';
import {startEngine} from './qc/engineRuntime';
import {checkBattery, checkIdentity, checkLed, checkMic, checkSpeakers, checkWifiScan, videoSound, videoSoundVerdict} from './qc/hardwareChecks';
import {RunMedia, type ConfirmMode} from './qc/media';
import {photoWithRetry} from './qc/photoRetry';
import {takeTestPhoto} from './qc/camera';
import {recordTestVideo} from './qc/video';
import {openWifiLink, releaseWifiLink} from './qc/wifiLink';
import {requestPermissions} from './qc/permissions';

type GallerySyncStatus = ReturnType<typeof engine.gallery.status>;

// The worker's language stays chosen across launches.
const settings = createMMKV({id: 'mentra-qc'});
initLanguage(settings.getString('language'), language => settings.set('language', language));

/** The Settings page's sections (src/qc/sections.ts), kept across launches. */
const savedSections = (): Sections =>
  Object.fromEntries(SECTIONS.map(({key}) => [key, settings.getBoolean(`section.${key}`) ?? DEFAULT_SECTIONS[key]])) as Sections;

/** The Settings page's model (src/qc/model.ts), kept across launches. */
const savedModel = (): Model => modelFrom(settings.getString('model'));

/** The model the pairing scan lists and pairs. */
const DEVICE_TYPES = {live: DeviceTypes.LIVE, live_2: DeviceTypes.LIVE_2} as const;

type StepKey =
  | 'pair'
  | 'bes'
  | 'system'
  | 'beforeMedia'
  | 'cleanup'
  | 'versions'
  | 'board'
  | 'identity'
  | 'battery'
  | 'led'
  | 'mic'
  | 'speakers'
  | 'wifi'
  | 'wifiLink'
  | 'photo'
  | 'video'
  | 'gallery'
  | 'videoSound'
  | 'operator'
  | 'unpair';

/** What a check holds while it runs: two checks on the same lane never run together. */
type Lane = 'link' | 'system' | 'status' | 'led' | 'mic' | 'camera' | 'wifi' | 'operator';

/**
 * The checks every unit goes through. Each starts as soon as the checks it comes `after` are done and its lane is
 * free, so checks on different lanes run together. A row that doesn't apply to the model (src/qc/model.ts) ends at once.
 */
const STEPS: {key: StepKey; label: string; lane: Lane; after: StepKey[]}[] = [
  {key: 'pair', label: 'Pairing', lane: 'link', after: []},
  // The BES and the system update side by side, in one Engine update (src/qc/QcUpdate.tsx).
  {key: 'bes', label: 'BES update', lane: 'link', after: ['pair']},
  {key: 'system', label: 'System update', lane: 'system', after: ['pair']},
  {key: 'beforeMedia', label: 'Gallery before QC', lane: 'status', after: ['bes', 'system']},
  {key: 'versions', label: 'Versions', lane: 'status', after: ['beforeMedia']},
  {key: 'board', label: 'Board', lane: 'status', after: ['beforeMedia']},
  {key: 'identity', label: 'Serial and MACs', lane: 'status', after: ['beforeMedia']},
  {key: 'battery', label: 'Battery', lane: 'status', after: ['beforeMedia']},
  {key: 'led', label: 'LED', lane: 'led', after: ['beforeMedia']},

  {key: 'wifi', label: 'Wi-Fi scan', lane: 'wifi', after: ['beforeMedia']},
  // The glasses Wi-Fi link, held until the run ends, so Photo's full-size photo and Gallery sync go over it. After the
  // scan, which the glasses run on the same radio.
  {key: 'wifiLink', label: 'Wi-Fi link', lane: 'wifi', after: ['wifi']},
  {key: 'photo', label: 'Photo', lane: 'camera', after: ['wifiLink']},
  {key: 'video', label: 'Video', lane: 'camera', after: ['photo']},
  // After the video, which records sound too: one recording at a time.
  {key: 'mic', label: 'Microphone', lane: 'mic', after: ['video']},
  {key: 'speakers', label: 'Speakers', lane: 'mic', after: ['video']},
];
// Then the worker's turn, on a screen of its own (src/qc/QcOperator.tsx), once every automatic check is done.
STEPS.push({key: 'operator', label: 'Your turn', lane: 'operator', after: STEPS.map(s => s.key)});
// After the worker's button hold, which records a video: the sync takes it off the glasses with QC's own.
STEPS.push({key: 'gallery', label: 'Gallery sync', lane: 'wifi', after: ['photo', 'video', 'wifi', 'operator']});
// The videos' sound, once they are on the phone.
STEPS.push({key: 'videoSound', label: 'Video sound', lane: 'wifi', after: ['gallery']});
STEPS.push({key: 'cleanup', label: 'Media cleanup', lane: 'wifi', after: ['videoSound']});
// Last, once every other check is done: the unit leaves QC with no owner, so it opens pairing for its customer.
STEPS.push({key: 'unpair', label: 'Unpair', lane: 'link', after: STEPS.map(s => s.key)});

/** A row of a section switched off in Settings: skipped, which doesn't fail the unit. */
const SKIPPED: CheckResult = {pass: true, notChecked: true, detail: msg('Skipped in Settings')};

/** A row the model doesn't have, such as a Mentra Live 1's updates: neither a fail nor switched off. */
const NOT_ON_LIVE_1: CheckResult = {pass: true, notChecked: true, detail: msg("Doesn't apply to Mentra Live 1")};

/** What a row ends with without running: it doesn't apply to the model, or its section is off (for Your turn, both of
 * the worker's sections are). Undefined: it runs. */
function skipResult(key: StepKey, on: Sections, model: Model): CheckResult | undefined {
  if (!rowApplies(key, model)) return NOT_ON_LIVE_1;
  if (key === 'operator') return !on.actions && !on.questions ? SKIPPED : undefined;
  return rowSections(key).some(section => !on[section]) ? SKIPPED : undefined;
}

/** What the run didn't check that a full QC does (src/qc/lastVerdict.ts), in the checklist's order. */
const runSkips = (on: Sections, model: Model, results: Results) => skipsOf(skippedSections(on, model), STEPS.map(s => results[s.key]));

/** Pairing, updates and an empty gallery gate capture. Cleanup gates release. */
const GATES: StepKey[] = ['pair', 'bes', 'system', 'beforeMedia', 'cleanup'];

/** Only the SDK’s live status response can confirm an empty active gallery. */
const mediaApi = {
  query: () => BluetoothSdk.queryGalleryStatus(),
  wait: (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)),
  sync: syncGallery,
  confirm: ({photos, videos}: {photos: number; videos: number}, mode: ConfirmMode = 'interrupted') =>
    new Promise<boolean>(resolve => {
      Alert.alert(
        t(mode === 'existing' ? 'Clear gallery' : 'Interrupted QC'),
        t('Only proceed if all {photos} photo(s) and {videos} video(s) are QC files. Sync removes them from the active gallery.', {photos, videos}),
        [
          {text: t('Keep files'), onPress: () => resolve(false)},
          {text: t('Only QC files. Sync now'), onPress: () => resolve(true)},
        ],
        {cancelable: true, onDismiss: () => resolve(false)},
      );
    }),
};

type AutoCheck = {run: (signal: AbortSignal, media: RunMedia, results: Results) => Promise<CheckResult>; timeoutMs?: number};
const AUTO_STEPS: Partial<Record<StepKey, AutoCheck>> = {
  beforeMedia: {run: (signal, media) => media.track(media.prepare(signal)), timeoutMs: 480_000},
  versions: {run: async () => checkVersions(await BluetoothSdk.requestVersionInfo())},
  board: {
    run: async () => {
      const info = await BluetoothSdk.requestVersionInfo();
      const reason = savedModel() === 'live_2' ? notSentBy('board', info) : undefined;
      return reason ? notSent('Board', reason) : checkBoard(info);
    },
  },
  identity: {
    run: async () => {
      const reason = savedModel() === 'live_2' ? notSentBy('identity', await BluetoothSdk.requestVersionInfo()) : undefined;
      return reason ? notSent('Serial and MACs', reason) : checkIdentity();
    },
  },
  battery: {run: checkBattery},
  led: {run: checkLed},
  mic: {run: checkMic},
  speakers: {run: checkSpeakers},
  wifi: {run: checkWifiScan},
  // Joining the glasses' Wi-Fi can take a while on the phone's side.
  wifiLink: {run: () => openWifiLink(), timeoutMs: 90_000},
  photo: {run: (signal, media) => media.track(photoWithRetry(() => {
    media.expect('photos');
    return takeTestPhoto();
  }, signal)), timeoutMs: 90_000},
  // Two tries of up to 15 s each, the stop of a late first start, and the 5 s video.
  video: {run: (signal, media) => media.track(recordTestVideo(BluetoothSdk, undefined, signal, () => media.expect('videos'))), timeoutMs: 90_000},
  // The engine resumes a transfer that died up to 3 times, one of them after 3 minutes without progress.
  gallery: {run: (signal, media, results) => media.track(media.gallery(signal, !!(results.photo?.pass && results.video?.pass))), timeoutMs: 480_000},
  videoSound: {run: (_, media, results) => checkSyncedVideoSound(results.gallery?.pass ? media.videos : [])},
  cleanup: {run: (signal, media) => media.cleanup(signal), timeoutMs: 480_000},
  unpair: {run: unpairUnit},
};

/**
 * The unit leaves QC with no owner, so it opens pairing at its next start, and this phone removes its bond. Engine sends
 * the unpair and doesn't wait for the glasses to confirm it. The bonds they keep go at ship mode, the last factory step.
 */
async function unpairUnit(): Promise<CheckResult> {
  await engine.glasses.unpair({removeBond: true});
  return {pass: true, detail: msg('Unpaired from this phone')};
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

/** QC asks its permissions and starts Engine once; then each unit gets its own session, from the Start page to its result. */
export default function App() {
  const [ready, setReady] = useState(false);
  const [unitNumber, setUnitNumber] = useState(0);
  const next = useCallback(() => setUnitNumber(n => n + 1), []);
  return (
    <SafeAreaProvider>
      <StatusBar barStyle="dark-content" />
      {ready ? <QcUnit key={unitNumber} onNextUnit={next} /> : <PreparePage onReady={() => setReady(true)} />}
    </SafeAreaProvider>
  );
}

/**
 * One unit: the Start page selects it among the glasses in pairing mode, then the checklist runs on it. Its pairing
 * controller is the one scan for glasses: the Start page lists what it finds, and the Pairing row pairs the selected unit.
 */
function QcUnit({onNextUnit}: {onNextUnit: () => void}) {
  const [phase, setPhase] = useState<'start' | 'settings' | 'running' | 'result'>('start');
  // The sections switched on, as saved, and as the current run took them at Start.
  const [sections, setSections] = useState(savedSections);
  const [runSections, setRunSections] = useState(sections);
  // The model, saved, as this unit's scan took it: a change on the Settings page starts a new scan.
  const [model] = useState(savedModel);
  const [chosenModel, setChosenModel] = useState(model);
  const media = useRef<RunMedia | null>(null);
  const [started, setStarted] = useState<Set<StepKey>>(new Set());
  const [results, setResults] = useState<Results>({});
  const [unit, setUnit] = useState<string>();
  // The worker pressed Abort (src/qc/abort.ts).
  const [aborted, setAborted] = useState(false);
  const [clearingGallery, setClearingGallery] = useState(false);
  const clearAbort = useRef<AbortController | null>(null);
  useEffect(() => () => clearAbort.current?.abort(), []);
  // Your turn showed a check failed or not detected: from then on the header names the unit's software.
  const [operatorFailed, setOperatorFailed] = useState(false);
  useLanguage();

  // Start every check that can run; the run ends when none is running and none can start. An abort starts nothing more.
  useEffect(() => {
    if (phase !== 'running' || aborted) return;
    const ready = readySteps(started, results);
    const skipped = ready.flatMap(key => {
      const result = skipResult(key, runSections, model);
      return result ? [[key, result] as const] : [];
    });
    if (skipped.length) setResults(r => ({...r, ...Object.fromEntries(skipped)}));
    if (ready.length) setStarted(s => new Set([...s, ...ready]));
    else if (STEPS.every(s => !started.has(s.key) || results[s.key])) setPhase('result');
  }, [phase, started, results, aborted, runSections, model]);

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

  const finish = useCallback((key: StepKey, result: CheckResult) => {
    setResults(r => ({...r, [key]: result}));
  }, []);

  // What each update line is doing while it runs (src/qc/QcUpdate.tsx).
  const [updateProgress, setUpdateProgress] = useState<Partial<Record<UpdateLine, Message>>>({});
  const showUpdateProgress = useCallback((line: UpdateLine, progress: Message | null) => {
    setUpdateProgress(p => (JSON.stringify(p[line] ?? null) === JSON.stringify(progress) ? p : {...p, [line]: progress ?? undefined}));
  }, []);
  // The update lines this run started, fixed when they start: one Engine update installs both.
  const updateLines = (['bes', 'system'] as const).filter(line => started.has(line) && !skipResult(line, runSections, model));

  // The glasses the worker started with, which the Pairing row pairs.
  const [glasses, setGlasses] = useState<MentraLivePairingGlasses>();
  const controller = useMentraLivePairing({
    initialPage: 'prep',
    model: DEVICE_TYPES[model],
    onExit: from => finish('pair', {pass: false, detail: msg('Pairing stopped on its {page} page', {page: from})}),
    onFinished: () => {
      setUnit(glasses?.label);
      finish('pair', {pass: true, detail: msg('{unit} verified', {unit: glasses?.label ?? '?'})});
    },
  });

  // QC starts with no glasses chosen, as a new phone would, then scans. A passed unit already unpaired at its last step;
  // this clears what a unit that stopped earlier (failed pairing or update) left on the phone. Unpair keeps the phone's
  // bond on purpose when the glasses keep former owners' keys: the glasses take this phone back with it at the next
  // pairing, so a remaining bond is the expected clean state.
  const [unpairError, setUnpairError] = useState<string>();
  const cleanStart = useCallback(() => {
    setUnpairError(undefined);
    engine.glasses.unpair().then(controller.continueToScan, error => setUnpairError(error instanceof Error ? error.message : String(error)));
    // The controller's actions read its latest state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(cleanStart, [cleanStart]);

  // The scan gives up after a while with nothing listed: on the Start page it keeps looking until a unit shows.
  const {state} = controller;
  useEffect(() => {
    if (phase === 'start' && state.page === 'scan' && !state.scanning && state.glasses.length === 0) controller.scanAgain();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, state]);

  const start = useCallback((selected: MentraLivePairingGlasses) => {
    const key = unitKey(selected);
    recordVerdict(settings, key, 'Aborted'); // Invalidate a previous PASS even if the app is killed.
    media.current = new RunMedia(key, settings, mediaApi);
    setGlasses(selected);
    setRunSections(savedSections());
    setPhase('running');
  }, []);

  const clearGallery = useCallback(async () => {
    if (!media.current || !glasses || clearingGallery) return;
    setClearingGallery(true);
    const controller = new AbortController();
    clearAbort.current = controller;
    const timer = setTimeout(() => controller.abort(), 480_000);
    try {
      const result = await media.current.track(media.current.clearExisting(controller.signal));
      if (controller.signal.aborted) return;
      if (result.pass) {
        // The unit is still paired: resume the checklist from after Gallery before QC.
        recordVerdict(settings, unitKey(glasses), 'Aborted');
        setStarted(new Set<StepKey>(['pair', 'bes', 'system', 'beforeMedia']));
        setResults(r => ({pair: r.pair, bes: r.bes, system: r.system, beforeMedia: result}));
        setPhase('running');
      } else {
        setResults(r => ({...r, beforeMedia: result}));
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setResults(r => ({...r, beforeMedia: {pass: false, detail: errorDetail(error)}}));
      }
    } finally {
      clearTimeout(timer);
      if (clearAbort.current === controller) clearAbort.current = null;
      setClearingGallery(false);
    }
  }, [clearingGallery, glasses]);

  const verdict = runVerdict(STEPS.map(s => results[s.key]));
  // The unit's verdict stays on this phone, so the Start page marks units already QC'd.
  useEffect(() => {
    if (phase === 'result' && glasses) recordVerdict(settings, unitKey(glasses), verdict);
    // Once, when the run ends.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);

  // The software this unit reported, kept for the unit: read from Engine once the unit paired (before that Engine's
  // versions are the last unit's), and a version stays once read, though Engine forgets the BES's when the unit unpairs.
  const paired = results.pair?.pass === true;
  const [versions, setVersions] = useState<UnitVersions>({});
  useEffect(() => {
    if (!paired) return;
    const keep = (info: UnitVersions) => setVersions(kept => keepVersions(kept, info));
    keep(engine.glasses.info());
    return engine.glasses.onInfo(keep);
  }, [paired]);

  // The Wi-Fi link row's hold ends with the run, an abort, or the unit's session: the link goes down once nobody
  // else holds it.
  useEffect(() => {
    if (phase === 'result') void releaseWifiLink();
  }, [phase]);
  useEffect(() => () => void releaseWifiLink(), []);

  if (phase === 'start') {
    return (
      <StartPage
        controller={controller}
        unpairError={unpairError}
        onRetryUnpair={cleanStart}
        onStart={start}
        onSettings={() => setPhase('settings')}
        skipped={skippedSections(sections, model)}
        model={model}
        checkPhone={sections.auto || sections.actions || (model === 'live_2' && sections.system)}
      />
    );
  }

  if (phase === 'settings') {
    return (
      <SettingsPage
        sections={sections}
        onChange={(key, on) => {
          settings.set(`section.${key}`, on);
          setSections(savedSections());
        }}
        model={chosenModel}
        onModelChange={next => {
          settings.set('model', next);
          setChosenModel(next);
        }}
        // A new model needs a new scan: a fresh unit session scans for it from a clean start.
        onDone={() => (chosenModel === model ? setPhase('start') : onNextUnit())}
      />
    );
  }

  // The pairing controller outlives the Pairing row: an attempt still under way is cancelled first, so it can't
  // reconnect the unit while the abort releases it.
  const abort = () => {
    if (state.page === 'connecting') controller.back();
    else if (state.page === 'pair_audio') void controller.cancelPairing();
    // The unit's last status, from the moment the worker aborts, whether or not the unpair succeeds.
    if (glasses) recordVerdict(settings, unitKey(glasses), 'Aborted');
    setAborted(true);
  };

  if (aborted) return <AbortPage media={media.current!} unit={unit} onDone={onNextUnit} />;

  const done = phase === 'result';
  const skippedRun = runSkips(runSections, model, results);
  return (
    <SafeAreaView style={styles.page}>
        <TopBar under={operatorFailed || anyRowFailed(results) ? <FailureVersions versions={versions} /> : null}>
          {done ? (
            <Text style={[styles.verdict, {color: VERDICT_COLORS[verdict]}]}>
              {t(verdict)}
              {unit ? <Text style={styles.unit}>  {unit}</Text> : null}
            </Text>
          ) : (
            <Text style={styles.title}>{unit ? t('Checking {unit}', {unit}) : t('Checking a unit')}</Text>
          )}
          {done ? null : (
            <Pressable
              style={[styles.abortButton, !canAbort(running) && styles.abortDisabled]}
              disabled={!canAbort(running)}
              onPress={abort}>
              <Text style={styles.abortText}>{t('Abort')}</Text>
            </Pressable>
          )}
        </TopBar>
        {done && skippedRun.length ? <SkippedNote skipped={skippedRun} /> : null}
        {running.includes('operator') ? (
          <QcOperator
            checks={operatorChecksOn(operatorChecksFor(model === 'live_2' ? versions.mtkFirmware : undefined), runSections)}
            onButtonTest={kind => media.current!.expect(kind)}
            onFailure={() => setOperatorFailed(true)}
            onDone={result => finish('operator', result)}
          />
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
                      <StatusMark status={result ? (result.notChecked ? 'skipped' : result.pass ? 'pass' : 'fail') : 'pending'} />
                    )}
                    <Text style={styles.rowName}>{t(label)}</Text>
                    {result ? (
                      <Text style={[styles.rowDetail, !result.pass && styles.rowDetailFail]}>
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
                {isRunning && (key === 'bes' || key === 'system') && updateProgress[key] ? (
                  <Text style={styles.progress}>{t(updateProgress[key].text, updateProgress[key].params)}</Text>
                ) : null}
                {isRunning && key === 'pair' && glasses ? (
                  <QcPair controller={controller} glasses={glasses} model={model} onFail={result => finish('pair', result)} />
                ) : null}
                {done && key === 'beforeMedia' && !result?.pass && media.current?.needsClear && results.pair?.pass && !results.unpair ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{disabled: clearingGallery}}
                    style={[styles.clearGalleryButton, clearingGallery && styles.buttonDisabled]}
                    disabled={clearingGallery}
                    onPress={() => void clearGallery()}>
                    {clearingGallery ? (
                      <View style={styles.clearGalleryBusy}>
                        <ActivityIndicator color={colors.greenInk} />
                        <Text style={styles.clearGalleryText}>{t('Clearing gallery…')}</Text>
                      </View>
                    ) : (
                      <Text style={styles.clearGalleryText}>{t('Clear gallery')}</Text>
                    )}
                  </Pressable>
                ) : null}
              </View>
            );
          })}
          {done ? <Button label={t('Next unit')} disabled={clearingGallery} onPress={onNextUnit} /> : null}
        </ScrollView>
        )}
        {running.includes('bes') || running.includes('system') ? (
          <QcUpdate lines={updateLines} onDone={finish} onProgress={showUpdateProgress} />
        ) : null}
        {running.map(key => {
          const auto = AUTO_STEPS[key];
          return auto ? (
            <AutoStep
              key={key}
              run={signal => auto.run(signal, media.current!, results)}
              timeoutMs={auto.timeoutMs}
              onDone={result => finish(key, result)}
            />
          ) : null;
        })}
    </SafeAreaView>
  );
}

/** The Mentra App's gallery sync (engine's service): the unit passes when the photo and video it just took are on
 * the phone. Every synced file is shown under the row. */
async function syncGallery(signal: AbortSignal): Promise<CheckResult & {photos?: number; videos?: string[]}> {
  const startedAt = Date.now();
  signal.throwIfAborted();
  // Engine retains the last display queue until a new manifest arrives, including after an error.
  engine.gallery.clearQueue();
  const cancel = () => void engine.gallery.cancel().catch(() => undefined);
  signal.addEventListener('abort', cancel);
  let status: GallerySyncStatus;
  try {
    await engine.gallery.sync();
    signal.throwIfAborted();
    status = await galleryEnd(signal);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
  const ended = status.syncState;
  const synced = status.queue.filter(item => item.filePath && fileSize(item.filePath) > 0);
  const previews = synced.map(item => ({uri: item.thumbnailPath ?? item.url, video: !!item.is_video}));
  const videos = synced.filter(item => item.is_video).length;
  const photos = synced.length - videos;
  if (ended !== 'complete' || status.failedFiles.length) {
    return {pass: false, detail: msg('Sync {state}: {reason}', {state: msg(ended), reason: [status.lastError, status.failedFiles.join(', ')].filter(Boolean).join(' · ') || msg('no reason given')}), previews};
  }
  // The whole sync, from joining the glasses' Wi-Fi to the last byte: a weak antenna makes it slow.
  const seconds = Math.round((Date.now() - startedAt) / 1000);
  const bytes = synced.reduce((sum, item) => sum + fileSize(item.filePath!), 0);
  const detail = msg('{photos} photo(s), {videos} video(s) · {mb} MB in {seconds} s', {photos, videos, mb: (bytes / 1e6).toFixed(1), seconds});
  const distinct = new Set(synced.map(item => item.name)).size === synced.length;
  return {
    pass: distinct && photos > 0 && videos > 0,
    detail: withInterruptions(detail, status.interruptions),
    previews,
    photos,
    videos: synced.filter(item => item.is_video).map(item => item.filePath!),
  };
}

/** Every video the sync brought, QC's and the button's, must have sound: the row shows a silent one, or else the first. */
async function checkSyncedVideoSound(videos: string[]): Promise<CheckResult> {
  if (!videos.length) return {pass: false, detail: msg('No video from this QC run')};
  const results = [];
  for (const path of videos) {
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

function galleryEnd(signal: AbortSignal): Promise<GallerySyncStatus> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      unsubscribe();
      reject(new Error('Sync cancelled'));
    };
    const check = (status: GallerySyncStatus) => {
      if (!['complete', 'error', 'cancelled'].includes(status.syncState)) return;
      unsubscribe();
      signal.removeEventListener('abort', abort);
      resolve(status);
    };
    const unsubscribe = engine.gallery.onStatus(check);
    signal.addEventListener('abort', abort);
    check(engine.gallery.status());
  });
}

/** How long an automatic step may take before it fails: a stuck step must end the run, not spin. */
const STEP_TIMEOUT_MS = 45_000;

/** A page's title row, with the language toggle always at its right. */
function TopBar({children, under}: {children: React.ReactNode; under?: React.ReactNode}) {
  const language = useLanguage();
  // The title, with what shows under it (a failing unit's software), then any controls beside it (Abort).
  const [first, ...rest] = React.Children.toArray(children);
  return (
    // Development builds float Expo's menu button at the top right; the toggle sits left of it.
    <View style={[styles.topBar, __DEV__ && {paddingRight: 64}]}>
      <View style={styles.topBarTitle}>
        {first}
        {under}
      </View>
      {rest}
      <Pressable style={styles.languageToggle} onPress={() => setLanguage(language === 'en' ? 'zh' : 'en')}>
        <Text style={styles.languageText}>{language === 'en' ? '中文' : 'EN'}</Text>
      </Pressable>
    </View>
  );
}

/** QC's version: the APK's version name and code (the release's family build number). */
const QC_VERSION = Application.nativeApplicationVersion
  ? `${Application.nativeApplicationVersion} (${Application.nativeBuildVersion ?? '–'})`
  : undefined;

/** Under a failing unit's title: QC's version and the software the unit reported, for the failure report. None until
 * the unit reported any. */
function FailureVersions({versions}: {versions: UnitVersions}) {
  useLanguage();
  if (!Object.values(versions).some(Boolean)) return null;
  const line = failureVersions(QC_VERSION, versions);
  return <Text style={styles.failureVersions}>{t(line.text, line.params)}</Text>;
}

/** The sections a run skipped, and the checks it skipped by themselves with why, under its verdict and on the Start
 * page. */
function SkippedNote({skipped}: {skipped: {label: string; reason?: Message}[]}) {
  useLanguage();
  const named = ({label, reason}: {label: string; reason?: Message}) => (reason ? msg('{label} ({reason})', {label: msg(label), reason}) : msg(label));
  const names = msg(skipped.map((_, i) => `{s${i}}`).join(', '), Object.fromEntries(skipped.map((s, i) => [`s${i}`, named(s)])));
  return <Text style={[styles.body, styles.skipped]}>{t('Skipped: {sections}', {sections: names})}</Text>;
}

/**
 * The model (src/qc/model.ts), then a switch per section (src/qc/sections.ts), all saved on the phone as they
 * change. On Mentra Live 1 what it doesn't have is greyed out and says so.
 */
function SettingsPage({
  sections,
  onChange,
  model,
  onModelChange,
  onDone,
}: {
  sections: Sections;
  onChange: (key: Section, on: boolean) => void;
  model: Model;
  onModelChange: (model: Model) => void;
  onDone: () => void;
}) {
  useLanguage();
  return (
    <SafeAreaView style={styles.page}>
      <TopBar>
        <Text style={styles.title}>{t('Settings')}</Text>
      </TopBar>
      <Text style={styles.rowName}>{t('Glasses')}</Text>
      <View style={styles.modelChoice}>
        {MODELS.map(({key, label}) => {
          const isSelected = key === model;
          return (
            <Pressable
              key={key}
              accessibilityRole="radio"
              accessibilityLabel={label}
              accessibilityState={{selected: isSelected, checked: isSelected}}
              style={[styles.modelOption, isSelected && styles.glassesRowSelected]}
              onPress={() => onModelChange(key)}>
              <Text style={[styles.mark, {color: isSelected ? colors.greenDeep : colors.muted}]}>{isSelected ? '●' : '○'}</Text>
              <Text style={styles.rowName}>{label}</Text>
            </Pressable>
          );
        })}
      </View>
      {SECTIONS.map(({key, label}) => {
        const applies = sectionApplies(key, model);
        return (
          <View key={key} style={[styles.settingRow, !applies && styles.notApplicable]}>
            <Text style={styles.rowName}>{t(label)}</Text>
            <Switch accessibilityLabel={t(label)} disabled={!applies} value={sections[key]} onValueChange={on => onChange(key, on)} />
          </View>
        );
      })}
      {model === 'live' ? <Text style={[styles.body, {color: colors.muted}]}>{t("The BES and system updates and the speakers loopback don't apply to Mentra Live 1.")}</Text> : null}
      <Button label={t('Done')} onPress={onDone} />
    </SafeAreaView>
  );
}

/** Before any unit: QC asks every permission it needs, once, so nothing asks during a run, then starts Engine. */
function PreparePage({onReady}: {onReady: () => void}) {
  useLanguage();
  const [denied, setDenied] = useState<string[] | null>(null);
  const [engineError, setEngineError] = useState<string>();
  const ask = useCallback(() => {
    // Engine starts once the permissions it needs are granted.
    requestPermissions().then(
      refused => {
        setDenied(refused);
        if (!refused.length) startEngine().then(onReady, e => setEngineError(String(e)));
      },
      () => setDenied(['unknown']),
    );
    // Asked once, when QC opens, and again from the button.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(ask, [ask]);
  return (
    <SafeAreaView style={styles.page}>
      <TopBar>
        <Text style={styles.title}>{t('Mentra QC')}</Text>
      </TopBar>
      {engineError ? (
        <Text style={[styles.body, {color: colors.red}]}>{t("Mentra Engine didn't start: {error}", {error: engineError})}</Text>
      ) : denied?.length ? (
        <>
          <Text style={[styles.body, {color: colors.red}]}>{t('Allow every permission to start: {list}', {list: denied.join(', ')})}</Text>
          <Button label={t('Allow permissions')} onPress={ask} />
        </>
      ) : (
        <ActivityIndicator color={colors.greenPrimary} />
      )}
    </SafeAreaView>
  );
}

/**
 * The glasses selector: every unit in pairing mode, live from the pairing controller's scan (src/qc/glassesSelection.ts).
 * One is selected by itself; with several, the worker taps theirs. Start pairs the selected unit.
 */
function StartPage({
  controller,
  unpairError,
  onRetryUnpair,
  onStart,
  onSettings,
  skipped,
  model,
  checkPhone,
}: {
  controller: MentraLivePairingController;
  unpairError?: string;
  onRetryUnpair: () => void;
  onStart: (glasses: MentraLivePairingGlasses) => void;
  onSettings: () => void;
  skipped: {label: string}[];
  model: Model;
  /** Whether the automatic checks (with the Wi-Fi link and Gallery sync) or the system update run, so the phone must
   * be ready for them: the system patch goes over the glasses' hotspot. */
  checkPhone: boolean;
}) {
  useLanguage();
  const [chosenId, setChosenId] = useState<string>();
  const {state} = controller;
  const choice = chooseGlasses(state.page === 'scan' ? state.glasses : [], chosenId);
  const {selected} = choice;
  const phone = usePhoneReadiness(checkPhone);
  const phoneProblems = phone
    ? [
        ...(phone.locationServices ? [] : [t('Turn on Location on this phone.')]),
        ...(phone.wifi ? [] : [t('Turn on Wi-Fi on this phone. No internet is needed.')]),
        ...(phone.storage ? [] : [t('Free up storage on this phone: gallery sync needs 500 MB, {free} MB free.', {free: String(phone.freeSpaceMB ?? '?')})]),
      ]
    : [];
  const phoneReady = !checkPhone || (phone !== null && phoneProblems.length === 0);
  return (
    <SafeAreaView style={styles.page}>
      <TopBar>
        <Text style={styles.title}>{t('Mentra QC')}</Text>
      </TopBar>
      {unpairError !== undefined ? (
        <>
          <Text style={[styles.body, {color: colors.red}]}>{t('Could not unpair this phone: {error}', {error: unpairError})}</Text>
          <Button label={t('Try again')} onPress={onRetryUnpair} />
        </>
      ) : state.page !== 'scan' ? (
        <>
          <Text style={styles.body}>{t('Unpairing this phone')}</Text>
          <ActivityIndicator color={colors.greenPrimary} />
        </>
      ) : (
        <>
          <Text style={styles.rowName}>{t('Glasses in pairing mode')}</Text>
          {choice.hint ? (
            <View style={styles.hint}>
              <ActivityIndicator color={colors.greenPrimary} />
              <Text style={styles.body}>{t('Turn the glasses on.')}</Text>
              <Text style={styles.body}>
                {model === 'live_2'
                  ? t("If they don't appear, put them in pairing mode: hold the button for 5 seconds.")
                  : t("If they don't appear, put them in pairing mode: press the power button 3 times.")}
              </Text>
            </View>
          ) : (
            <ScrollView style={styles.glassesList} contentContainerStyle={styles.scroll}>
              {choice.listed.map(glasses => {
                const isSelected = glasses.id === selected?.id;
                return (
                  <Pressable
                    key={glasses.id}
                    accessibilityRole="radio"
                    accessibilityLabel={glasses.label}
                    accessibilityState={{selected: isSelected, checked: isSelected}}
                    style={[styles.glassesRow, isSelected && styles.glassesRowSelected]}
                    onPress={() => setChosenId(glasses.id)}>
                    <Text style={[styles.mark, {color: isSelected ? colors.greenDeep : colors.muted}]}>{isSelected ? '●' : '○'}</Text>
                    <Text style={styles.glassesLabel}>{glasses.label}</Text>
                    <VerdictMark verdict={lastVerdict(settings, unitKey(glasses))} />
                  </Pressable>
                );
              })}
            </ScrollView>
          )}
        </>
      )}
      {phoneProblems.map(problem => (
        <Text key={problem} style={[styles.body, {color: colors.red}]}>
          {problem}
        </Text>
      ))}
      <Button label={t('Start')} disabled={!selected || !phoneReady} onPress={() => selected && phoneReady && onStart(selected)} />
      {skipped.length ? <SkippedNote skipped={skipped} /> : null}
      <Pressable accessibilityRole="button" style={styles.settingsLink} onPress={onSettings}>
        <Text style={styles.settingsText}>{t('Settings')}</Text>
      </Pressable>
    </SafeAreaView>
  );
}

type PhoneReadiness = Awaited<ReturnType<typeof engine.gallery.phoneReadiness>>;

/**
 * The phone settings Gallery sync needs (Location, Wi-Fi, free storage), as Engine's sync checks them
 * (engine.gallery.phoneReadiness), so a unit never fails for a phone setting. Read again every 3 s and when QC comes
 * back to the foreground, so a setting the worker fixes shows at once. Null until the first read.
 */
function usePhoneReadiness(on: boolean): PhoneReadiness | null {
  const [readiness, setReadiness] = useState<PhoneReadiness | null>(null);
  useEffect(() => {
    if (!on) return;
    let live = true;
    const read = () => engine.gallery.phoneReadiness().then(r => live && setReadiness(r), () => {});
    read();
    const timer = setInterval(read, 3000);
    const foreground = AppState.addEventListener('change', s => s === 'active' && read());
    return () => {
      live = false;
      clearInterval(timer);
      foreground.remove();
    };
  }, [on]);
  return readiness;
}

const VERDICT_COLORS: Record<Verdict, string> = {PASS: colors.greenDeep, FAIL: colors.red};

type MarkStatus = 'pass' | 'fail' | 'skipped' | 'pending';

/** The checklist's marks: a check, a cross, a dash for skipped, a circle for not yet. */
const MARKS: Record<MarkStatus, {symbol: string; color: string}> = {
  pass: {symbol: '✓', color: colors.greenDeep},
  fail: {symbol: '✗', color: colors.red},
  skipped: {symbol: '–', color: colors.muted},
  pending: {symbol: '○', color: colors.muted},
};

/** One mark, as a checklist row and a listed unit show it. */
function StatusMark({status, label}: {status: MarkStatus; label?: string}) {
  const {symbol, color} = MARKS[status];
  return (
    <Text accessibilityLabel={label} style={[styles.mark, {color}]}>
      {symbol}
    </Text>
  );
}

const LAST_STATUS_MARKS: Record<LastStatus, MarkStatus> = {PASS: 'pass', FAIL: 'fail', Aborted: 'skipped'};

/** A listed unit's last status on this phone, as the checklist's mark; none for a unit this phone never finished. */
function VerdictMark({verdict}: {verdict?: LastStatus}) {
  useLanguage();
  if (!verdict) return null;
  return <StatusMark status={LAST_STATUS_MARKS[verdict]} label={t(verdict)} />;
}

/**
 * The worker aborted the unit: QC unpairs it, so it leaves with no owner and this phone keeps no bond, then goes back
 * to Start. A failed unpair stays on screen; the next unit's pairing clears the phone again. An aborted unit is QC'd again.
 */
function AbortPage({media, unit, onDone}: {media: RunMedia; unit?: string; onDone: () => void}) {
  useLanguage();
  const [error, setError] = useState<string>();
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
      setError(t('Cleanup pending. Keep this unit aside and retry QC on this phone.'));
    }, 480_000);
    media.cleanup(controller.signal).then(async result => {
      controller.signal.throwIfAborted();
      if (!result.pass) throw new Error(t(result.detail.text, result.detail.params));
      await engine.glasses.unpair({removeBond: true});
      if (!controller.signal.aborted) onDone();
    }).catch(e => !controller.signal.aborted && setError(e instanceof Error ? e.message : String(e))).finally(() => clearTimeout(timer));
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
  run: (signal: AbortSignal) => Promise<CheckResult>;
  onDone: (result: CheckResult) => void;
}) {
  useEffect(() => {
    const controller = new AbortController();
    let settled = false;
    const settle = (result: CheckResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      onDone(result);
    };
    const timer = setTimeout(() => {
      controller.abort();
      settle({pass: false, detail: msg('No answer within {seconds} s', {seconds: timeoutMs / 1000})});
    }, timeoutMs);
    run(controller.signal).then(settle, error => settle({pass: false, detail: errorDetail(error)}));
    return () => {
      settled = true;
      controller.abort();
      clearTimeout(timer);
    };
    // The step runs once when it opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return null;
}

function Button({label, onPress, disabled = false}: {label: string; onPress: () => void; disabled?: boolean}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{disabled}}
      disabled={disabled}
      style={[styles.button, disabled && styles.buttonDisabled]}
      onPress={onPress}>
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
  failureVersions: {fontSize: 13, color: colors.muted, marginTop: 2},
  languageToggle: {borderRadius: 18, borderWidth: 1.5, borderColor: colors.greenPrimary, paddingHorizontal: 14, paddingVertical: 6},
  languageText: {fontSize: 16, fontWeight: '700', color: colors.greenDeep},
  previews: {gap: 8},
  preview: {width: 64, height: 48, borderRadius: 6, backgroundColor: '#ddd'},
  videoBadge: {position: 'absolute', left: 25, top: 12, fontSize: 18, color: '#fff'},
  unit: {fontSize: 22, fontWeight: '600', color: colors.ink},
  rowName: {fontSize: 17, fontWeight: '600', color: colors.ink},
  rowDetail: {flex: 1, fontSize: 15, color: colors.muted, textAlign: 'right'},
  progress: {color: colors.muted, fontSize: 14, marginTop: 6},
  rowDetailFail: {color: colors.red, textAlign: 'left'},
  clearGalleryButton: {backgroundColor: colors.greenSoft, borderRadius: 10, paddingVertical: 12, alignItems: 'center', marginTop: 4},
  clearGalleryBusy: {flexDirection: 'row', alignItems: 'center', gap: 8},
  clearGalleryText: {color: colors.greenInk, fontSize: 16, fontWeight: '700'},
  button: {backgroundColor: colors.greenPrimary, borderRadius: 14, paddingVertical: 16, alignItems: 'center', marginTop: 8},
  buttonText: {color: '#fff', fontSize: 18, fontWeight: '700'},
  buttonDisabled: {opacity: 0.35},
  hint: {gap: 8},
  glassesList: {flexGrow: 0},
  glassesRow: {flexDirection: 'row', alignItems: 'center', gap: 12, borderRadius: 14, padding: 18, backgroundColor: 'rgba(15,42,29,0.05)'},
  glassesRowSelected: {borderWidth: 2, borderColor: colors.greenPrimary, backgroundColor: '#fff'},
  glassesLabel: {flex: 1, fontSize: 24, fontWeight: '700', color: colors.ink},
  modelChoice: {flexDirection: 'row', gap: 12},
  modelOption: {flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10, borderRadius: 14, padding: 14, backgroundColor: 'rgba(15,42,29,0.05)'},
  notApplicable: {opacity: 0.35},
  abortButton: {borderRadius: 18, borderWidth: 1.5, borderColor: colors.red, paddingHorizontal: 14, paddingVertical: 6},
  abortText: {fontSize: 16, fontWeight: '700', color: colors.red},
  abortDisabled: {opacity: 0.35},
  skipped: {color: colors.muted},
  settingRow: {flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 8},
  settingsLink: {alignSelf: 'center', padding: 12},
  settingsText: {fontSize: 17, fontWeight: '600', color: colors.greenDeep},
});
