import BluetoothSdk, {type RgbLedColor} from '@mentra/engine/bluetooth-sdk';
import {createAudioPlayer} from 'expo-audio';
import {File, Paths} from 'expo-file-system';

import {msg, usesMonoTone, type CheckResult} from './checks';
import {LISTEN_MS, TEST_MS, testPattern, toneWav, type Measurement, type Tone} from './speakerPattern';
import {decodeAudio} from '../../modules/video-sound';
import {atMaxMediaVolume, setListeningVolume} from '../../modules/media-volume';

/** The unit reports its serial number and both MAC addresses. */
export async function checkIdentity(): Promise<CheckResult> {
  const {serialNumber, bluetoothMacAddress, wifiMacAddress} = await BluetoothSdk.getGlassesStatus();
  const missing = [!serialNumber && 'serial', !bluetoothMacAddress && 'Bluetooth MAC', !wifiMacAddress && 'Wi-Fi MAC'].filter(
    Boolean,
  );
  return missing.length
    ? {pass: false, detail: msg('Missing: {missing}', {missing: missing.join(', ')})}
    : {pass: true, detail: msg('{serial}', {serial: serialNumber})};
}

/** The battery reports a plausible level. */
export async function checkBattery(): Promise<CheckResult> {
  const {batteryLevel, charging} = await BluetoothSdk.getGlassesStatus();
  const plausible = batteryLevel >= 1 && batteryLevel <= 100;
  return {
    pass: plausible,
    detail: msg(charging ? '{level}% · charging' : '{level}%', {level: Math.round(batteryLevel)}),
  };
}

const LED_COLORS: RgbLedColor[] = ['red', 'green', 'blue', 'white'];

/** The RGB LED takes each color: the glasses acknowledge every command. */
export async function checkLed(): Promise<CheckResult> {
  for (const color of LED_COLORS) {
    await BluetoothSdk.rgbLedControl(`qc-led-${color}-${Date.now()}`, null, 'on', color, 400, 0, 1);
  }
  await BluetoothSdk.rgbLedControl(`qc-led-off-${Date.now()}`, null, 'off', null, 0, 0, 0);
  return {pass: true, detail: msg('{count} colors', {count: LED_COLORS.length})};
}

/** The glasses' Wi-Fi radio scans and finds networks. */
export async function checkWifiScan(): Promise<CheckResult> {
  const networks = await BluetoothSdk.requestWifiScan();
  return networks.length > 0
    ? {pass: true, detail: msg('{count} networks', {count: networks.length})}
    : {pass: false, detail: msg('The scan found no networks')};
}

const MIC_LISTEN_MS = 3_000;

/** A `mic_pcm` buffer as samples: it carries 16-bit little-endian PCM as bytes (a Uint8Array on Android), copied here. */
export function pcmSamples(pcm: ArrayBuffer | Uint8Array): Int16Array {
  return new Int16Array(new Uint8Array(pcm).slice().buffer);
}

/** The glasses' microphone streams 3 s of sound to the phone with no transport or decode faults. */
export async function checkMic(): Promise<CheckResult> {
  let samples = 0;
  let sumSquares = 0;
  let fault: string | null = null;
  const pcm = BluetoothSdk.addListener('mic_pcm', event => {
    if (event.source !== 'glasses') return;
    const frame = pcmSamples(event.pcm);
    samples += frame.length;
    for (const sample of frame) sumSquares += sample * sample;
  });
  const health = BluetoothSdk.addListener('mic_health', event => {
    fault = event.reason;
  });
  try {
    // The loudness gate (on by default) sends silence below speech level: QC listens to the room, so it's off meanwhile.
    await BluetoothSdk.setLoudnessGateEnabled(false);
    await BluetoothSdk.setMicState(true, true);
    await new Promise(resolve => setTimeout(resolve, MIC_LISTEN_MS));
  } finally {
    await Promise.resolve(BluetoothSdk.setMicState(false)).catch(() => undefined);
    await Promise.resolve(BluetoothSdk.setLoudnessGateEnabled(true)).catch(() => undefined);
    pcm.remove();
    health.remove();
  }
  const seconds = samples / 16_000;
  if (fault) return {pass: false, detail: msg('Mic fault: {reason}', {reason: fault})};
  if (seconds < (MIC_LISTEN_MS / 1000) * 0.8) {
    return {pass: false, detail: msg('Only {seconds} s of sound arrived', {seconds: seconds.toFixed(1)})};
  }
  const rms = Math.sqrt(sumSquares / samples);
  const dbfs = rms > 0 ? Math.round(20 * Math.log10(rms / 32768)) : -Infinity;
  // All-zero audio means a dead microphone, even when frames arrive.
  return rms > 0
    ? {pass: true, detail: msg('{db} dB', {db: dbfs})}
    : {pass: false, detail: msg('Silent: every sample is zero')};
}

/** Records the glasses' microphone while `during` runs. */
async function recordGlassesMic(during: () => Promise<void>): Promise<Int16Array> {
  const frames: Int16Array[] = [];
  const pcm = BluetoothSdk.addListener('mic_pcm', event => {
    if (event.source === 'glasses') frames.push(pcmSamples(event.pcm));
  });
  try {
    await during();
  } finally {
    pcm.remove();
  }
  const all = new Int16Array(frames.reduce((sum, frame) => sum + frame.length, 0));
  frames.reduce((at, frame) => (all.set(frame, at), at + frame.length), 0);
  return all;
}

function wait(ms: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal.addEventListener('abort', abort, {once: true});
  });
}

type SpeakerLevels = {mono: Measurement} | {left: Measurement; right: Measurement};

/** Keep hardware faults visible even when the microphone could not distinguish the sample. */
export function speakerVerdict(levels: SpeakerLevels, boardFaults: string[] | undefined): CheckResult {
  const faults = [];
  if (boardFaults?.includes('amplifier_left')) faults.push(msg('Left amplifier not detected'));
  if (boardFaults?.includes('amplifier_right')) faults.push(msg('Right amplifier not detected'));
  const db = (measurement: Measurement) => Number.isFinite(measurement.level) ? Math.round(measurement.level) : '–';
  if ('mono' in levels) {
    if (levels.mono.matched < 4) faults.push(msg('Speaker pattern incomplete'));
  } else {
    if (levels.left.matched < 4) faults.push(msg('Left speaker not heard'));
    if (levels.right.matched < 4) faults.push(msg('Right speaker not heard'));
  }
  const fault = faults.length ? faults.reduce((first, second) => msg('{first} · {second}', {first, second})) : undefined;
  const reading = 'mono' in levels
    ? msg('{count}/4 notes · {level} dB', {count: levels.mono.matched, level: db(levels.mono)})
    : msg('L {left}/4 · R {right}/4', {left: levels.left.matched, right: levels.right.matched});
  return fault ? {pass: false, detail: msg('{fault} ({reading})', {fault, reading})} : {pass: true, detail: reading};
}

/** One bounded sample per listen. Replay and leaving the question both stop the previous player first. */
export function playOperatorTone(side: Tone, failed: () => void): () => void {
  let player: ReturnType<typeof createAudioPlayer> | undefined;
  let restore: (() => void) | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timeout);
    try {
      player?.remove();
    } finally {
      restore?.();
    }
  };
  void BluetoothSdk.getGlassesStatus().then(status => {
    if (stopped) return;
    if (!status.bluetoothAudioRouted) throw new Error('Glasses audio not routed');
    const file = new File(Paths.cache, `qc-listen-${side}.wav`);
    file.write(toneWav(side, true));
    player = createAudioPlayer(file.uri);
    restore = setListeningVolume();
    player.addListener('playbackStatusUpdate', status => {
      if (stopped) return;
      if (status.error) {
        stop();
        failed();
      } else if (status.didJustFinish) stop();
    });
    timeout = setTimeout(() => {
      stop();
      failed();
    }, LISTEN_MS + 1500);
    player.play();
  }).catch(() => {
    if (stopped) return;
    stop();
    failed();
  });
  return stop;
}

/**
 * A video's sound over the whole clip, both 0 to 1: its typical level, the median RMS of short windows, so a click
 * lifts one window and not the level; and the share of its samples at full scale.
 */
export type VideoSound = {level: number; clipped: number};

/** Below this level a video's sound counts as silent: a working microphone always hears the room above it. */
export const SILENT_LEVEL = 0.0003;
/** Samples per window: about 20 ms of sound. */
const WINDOW = 1024;
/** A sample this close to full scale is clipped. */
const CLIP_LEVEL = 0.99;
/** More than this share of clipped samples: the microphone saturates, so the clip is noise, not sound. */
const MOSTLY_CLIPPED = 0.5;

/** Measures a sound track's samples (-1 to 1); undefined: there were none. */
export function measureVideoSound(frames: readonly number[]): VideoSound | undefined {
  if (!frames.length) return undefined;
  const windows: number[] = [];
  let clipped = 0;
  for (let start = 0; start < frames.length; start += WINDOW) {
    const window = frames.slice(start, start + WINDOW);
    windows.push(Math.sqrt(window.reduce((sum, frame) => sum + frame * frame, 0) / window.length));
    clipped += window.filter(frame => Math.abs(frame) >= CLIP_LEVEL).length;
  }
  windows.sort((a, b) => a - b);
  return {level: windows[Math.floor(windows.length / 2)], clipped: clipped / frames.length};
}

/**
 * A video's sound over the clip, not its loudest sample: one click passes a peak check whatever the microphone hears
 * the rest of the time.
 */
export function videoSoundVerdict(sound: VideoSound | undefined): CheckResult {
  if (!sound) return {pass: false, detail: msg('No sound track')};
  const db = sound.level > 0 ? Math.round(20 * Math.log10(sound.level)) : -Infinity;
  if (sound.clipped > MOSTLY_CLIPPED) {
    return {pass: false, detail: msg('Clipped ({percent}% of the clip)', {percent: Math.round(sound.clipped * 100)})};
  }
  return sound.level < SILENT_LEVEL ? {pass: false, detail: msg('Silent ({db} dB)', {db})} : {pass: true, detail: msg('Loudness {db} dB', {db})};
}

/** Measures a video's sound track as the file holds it, or undefined when it has none. */
export async function videoSound(uri: string): Promise<VideoSound | undefined> {
  return measureVideoSound((await decodeAudio(uri)) ?? []);
}

async function measureSide(side: Tone, signal: AbortSignal): Promise<Measurement> {
  signal.throwIfAborted();
  const file = new File(Paths.cache, `qc-test-${side}.wav`);
  file.write(toneWav(side));
  return testPattern(async () => {
    signal.throwIfAborted();
    if (!(await BluetoothSdk.getGlassesStatus()).bluetoothAudioRouted) {
      throw new Error("The phone's audio doesn't go to the glasses");
    }
    signal.throwIfAborted();
    const player = createAudioPlayer(file.uri);
    try {
      return await atMaxMediaVolume(() => recordGlassesMic(async () => {
        player.play();
        await wait(TEST_MS + 1500, signal); // Allow for latency through Bluetooth and back through the mic.
      }));
    } finally {
      player.remove();
    }
  });
}

export async function checkSpeakers(signal = new AbortController().signal): Promise<CheckResult> {
  signal.throwIfAborted();
  const {boardFaults, mtkFirmwareVersion} = await BluetoothSdk.requestVersionInfo();
  signal.throwIfAborted();
  try {
    await BluetoothSdk.setLoudnessGateEnabled(false);
    signal.throwIfAborted();
    await BluetoothSdk.setMicState(true, true);
    await wait(800, signal);
    const levels = usesMonoTone(mtkFirmwareVersion)
      ? {mono: await measureSide('mono', signal)}
      : {left: await measureSide('left', signal), right: await measureSide('right', signal)};
    return speakerVerdict(levels, boardFaults);
  } finally {
    await Promise.resolve(BluetoothSdk.setMicState(false)).catch(() => undefined);
    await Promise.resolve(BluetoothSdk.setLoudnessGateEnabled(true)).catch(() => undefined);
  }
}
