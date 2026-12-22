import BluetoothSdk, {type RgbLedColor} from '@mentra/engine/bluetooth-sdk';
import {createAudioPlayer} from 'expo-audio';
import {File, Paths} from 'expo-file-system';

import {msg, usesMonoTone, type CheckResult} from './checks';
import {decodeAudio} from '../../modules/video-sound';
import {atMaxMediaVolume} from '../../modules/media-volume';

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

const TONE_HZ = 1000;
const TONE_RATE = 44_100;
const TONE_MS = 1_500;

type Tone = 'left' | 'right' | 'mono';

/** A 16-bit 1 kHz WAV. Mono drives both speakers, stereo isolates one side. */
export function toneWav(side: Tone): Uint8Array {
  const channels = side === 'mono' ? 1 : 2;
  const frameBytes = channels * 2;
  const frames = Math.round((TONE_RATE * TONE_MS) / 1000);
  const bytes = new Uint8Array(44 + frames * frameBytes);
  const view = new DataView(bytes.buffer);
  const text = (at: number, value: string) => [...value].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  text(0, 'RIFF');
  view.setUint32(4, 36 + frames * frameBytes, true);
  text(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, TONE_RATE, true);
  view.setUint32(28, TONE_RATE * frameBytes, true);
  view.setUint16(32, frameBytes, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, frames * frameBytes, true);
  for (let i = 0; i < frames; i++) {
    const sample = Math.round(Math.sin((2 * Math.PI * TONE_HZ * i) / TONE_RATE) * 0.5 * 32767);
    const at = 44 + i * frameBytes;
    view.setInt16(at, side === 'right' ? 0 : sample, true);
    if (channels === 2) view.setInt16(at + 2, side === 'right' ? sample : 0, true);
  }
  return bytes;
}

/** The level of one frequency in 16 kHz samples (Goertzel), in dB relative to full scale. */
export function toneLevel(samples: Int16Array, hz: number): number {
  if (samples.length === 0) return -Infinity;
  const coefficient = 2 * Math.cos((2 * Math.PI * hz) / 16_000);
  let previous = 0;
  let beforePrevious = 0;
  for (const sample of samples) {
    const next = sample / 32768 + coefficient * previous - beforePrevious;
    beforePrevious = previous;
    previous = next;
  }
  const power = previous * previous + beforePrevious * beforePrevious - coefficient * previous * beforePrevious;
  const amplitude = (2 * Math.sqrt(Math.max(power, 0))) / samples.length;
  return amplitude > 0 ? 20 * Math.log10(amplitude) : -Infinity;
}

/** The tone's level in its loudest quarter second. */
export function loudestWindow(samples: Int16Array): number {
  let loudest = -Infinity;
  for (let at = 0; at + 4_000 <= samples.length; at += 2_000) {
    loudest = Math.max(loudest, toneLevel(samples.subarray(at, at + 4_000), TONE_HZ));
  }
  return loudest;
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

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** A speaker passes when its tone is this far above the room at the same frequency. */
const SPEAKER_MARGIN_DB = 20;

/** A tone is heard when it measured something and stands SPEAKER_MARGIN_DB above the room (a silent room counts as no floor). */
export function heardAbove(tone: number, room: number): boolean {
  return Number.isFinite(tone) && tone - (Number.isFinite(room) ? room : -Infinity) >= SPEAKER_MARGIN_DB;
}

type SpeakerLevels = {room: number} & ({mono: number} | {left: number; right: number});

/**
 * The Speakers row from what was measured: a side fails when the BES says its amplifier didn't start (a board fault),
 * else when its tone isn't SPEAKER_MARGIN_DB above the room. A room recording with no sound can't measure either side.
 */
export function speakerVerdict(
  levels: SpeakerLevels,
  boardFaults: string[] | undefined,
  roomSilent: boolean,
): CheckResult {
  const db = (level: number) => (Number.isFinite(level) ? Math.round(level) : '-∞');
  if (roomSilent) return {pass: false, detail: msg("Can't measure: the microphone recorded no sound")};
  const faults = (['left', 'right'] as const).flatMap(side => {
    if (boardFaults?.includes(`amplifier_${side}`)) {
      return [side === 'left' ? msg('Left amplifier not detected') : msg('Right amplifier not detected')];
    }
    if (!('mono' in levels) && !heardAbove(levels[side], levels.room)) {
      return [side === 'left' ? msg('Left speaker not heard') : msg('Right speaker not heard')];
    }
    return [];
  });
  if ('mono' in levels && !heardAbove(levels.mono, levels.room)) faults.push(msg('Speaker tone not heard'));
  const fault = faults.length ? faults.reduce((first, second) => msg('{first} · {second}', {first, second})) : undefined;
  if ('mono' in levels) {
    const params = {tone: db(levels.mono), room: db(levels.room)};
    return fault
      ? {pass: false, detail: msg('{fault} (tone {tone}, room {room} dB)', {...params, fault})}
      : {pass: true, detail: msg('Tone {tone} dB', params)};
  }
  const params = {left: db(levels.left), right: db(levels.right), room: db(levels.room)};
  return fault
    ? {pass: false, detail: msg('{faults} (L {left}, R {right}, room {room} dB)', {...params, faults: fault})}
    : {pass: true, detail: msg('L {left} · R {right} dB', params)};
}

// Play the shared sample once. Separate stereo questions repeat their own side until answered.
export function playOperatorTone(side: Tone): () => void {
  const file = new File(Paths.cache, `qc-tone-${side}.wav`);
  file.write(toneWav(side));
  let player: ReturnType<typeof createAudioPlayer> | undefined;
  const play = () => {
    player?.remove();
    player = createAudioPlayer(file.uri);
    player.play();
  };
  play();
  const loop = side === 'mono' ? undefined : setInterval(play, TONE_MS + 500);
  return () => {
    clearInterval(loop);
    player?.remove();
  };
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

/**
 * The phone plays a 1 kHz tone over Bluetooth audio and the glasses'
 * microphone hears it. Bluetooth audio must be up first, or the phone's own speaker would play it.
 */
export async function checkSpeakers(): Promise<CheckResult> {
  // At full volume, as on every unit: QC measures the speakers, not the phone's volume setting.
  return atMaxMediaVolume(measureSpeakers);
}

async function measureSpeakers(): Promise<CheckResult> {
  if (!(await BluetoothSdk.getGlassesStatus()).bluetoothAudioRouted) {
    return {pass: false, detail: msg("The phone's audio doesn't go to the glasses")};
  }
  const {boardFaults, mtkFirmwareVersion} = await BluetoothSdk.requestVersionInfo();
  const mono = usesMonoTone(mtkFirmwareVersion);
  const levels: Record<Tone, number> = {mono: -Infinity, left: -Infinity, right: -Infinity};
  let roomLevel = -Infinity;
  let roomSilent = true;
  try {
    await Promise.resolve(BluetoothSdk.setLoudnessGateEnabled(false));
    await BluetoothSdk.setMicState(true, true);
    await wait(800);
    const room = await recordGlassesMic(() => wait(1_500));
    roomSilent = !room.some(sample => sample !== 0);
    roomLevel = loudestWindow(room);
    const tones: Tone[] = mono ? ['mono'] : ['left', 'right'];
    for (const side of tones) {
      const file = new File(Paths.cache, `qc-tone-${side}.wav`);
      file.write(toneWav(side));
      const player = createAudioPlayer(file.uri);
      try {
        // Bluetooth delays the tone both ways: listen past its end and keep its loudest quarter second.
        const heard = await recordGlassesMic(async () => {
          player.play();
          await wait(TONE_MS + 1_500);
        });
        levels[side] = loudestWindow(heard);
      } finally {
        player.remove();
      }
      await wait(300);
    }
  } finally {
    await Promise.resolve(BluetoothSdk.setMicState(false)).catch(() => undefined);
    await Promise.resolve(BluetoothSdk.setLoudnessGateEnabled(true)).catch(() => undefined);
  }
  const measured = mono ? {room: roomLevel, mono: levels.mono} : {room: roomLevel, left: levels.left, right: levels.right};
  return speakerVerdict(measured, boardFaults, roomSilent);
}
