// Distinct notes in a fixed order separate the test from a steady factory whine or a brief clatter.
const NOTES = [850, 1250, 1000, 1500];
const TONE_RATE = 44_100;
const NOTE_MS = 400;
// At 16 kHz a 100 ms bin spans an integer number of cycles for all four notes.
const MIN_NOTE_DBFS = -48;
const MIN_CONTRAST_DB = 10;
export const TEST_MS = NOTES.length * NOTE_MS;
export const LISTEN_MS = 4_000;

export type Tone = 'left' | 'right' | 'mono';

/** A 16-bit four-note WAV. Mono drives both speakers, stereo isolates one side. */
export function toneWav(side: Tone, listening = false): Uint8Array {
  const channels = side === 'mono' ? 1 : 2;
  const frameBytes = channels * 2;
  const frames = (TONE_RATE * (listening ? LISTEN_MS : TEST_MS)) / 1000;
  const perNote = frames / NOTES.length;
  const ramp = TONE_RATE * 0.015;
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
    const hz = NOTES[Math.floor(i / perNote)];
    const frame = i % perNote;
    const gain = Math.min(1, frame / ramp, (perNote - 1 - frame) / ramp);
    const sample = Math.round(Math.sin((2 * Math.PI * hz * frame) / TONE_RATE) * gain * 0.5 * 32767);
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

export type Measurement = {matched: number; level: number};

/**
 * Bluetooth can delay the response. Slide the four-note template across the recording in 100 ms steps.
 * A note needs three of four windows dominated by its frequency. That leaves one window for a transition
 * or a loud transient. The absolute floor rejects a barely measurable signal even in a quiet room.
 */
export function measurePattern(samples: Int16Array): Measurement {
  const window = 1600; // 100 ms of 16 kHz microphone audio
  const windowsPerNote = NOTE_MS / 100;
  const levels: number[][] = [];
  for (let at = 0; at + window <= samples.length; at += window) {
    const frame = samples.subarray(at, at + window);
    levels.push(NOTES.map(hz => toneLevel(frame, hz)));
  }
  // A continuous machine whine at a test frequency cannot stand in for a missing note.
  const floor = NOTES.map((_, i) => levels.map(bins => bins[i]).sort((a, b) => a - b)[Math.floor(levels.length / 2)]);
  let best = {matched: 0, level: -Infinity};
  for (let start = 0; start + NOTES.length * windowsPerNote <= levels.length; start++) {
    let matched = 0;
    let weakest = Infinity;
    for (let note = 0; note < NOTES.length; note++) {
      const hits: number[] = [];
      for (let i = 0; i < windowsPerNote; i++) {
        const bins = levels[start + note * windowsPerNote + i];
        const target = bins[note];
        // One competing frequency may be a motor or another station. Require a clear lead over
        // the median background and the correct note to be strongest in this window.
        const others = bins.filter((_, index) => index !== note).sort((a, b) => a - b);
        const background = Math.max(floor[note], others[1]);
        if (target >= MIN_NOTE_DBFS && target >= background + MIN_CONTRAST_DB && target > others[2]) hits.push(target);
      }
      if (hits.length >= 3) {
        matched++;
        weakest = Math.min(weakest, hits.sort((a, b) => b - a)[2]);
      }
    }
    if (matched > best.matched || (matched > 0 && matched === best.matched && weakest > best.level)) {
      best = {matched, level: weakest};
    }
  }
  return best;
}

/** One retry can recover a note obscured by noise or lost during audio startup. */
export async function testPattern(record: () => Promise<Int16Array>): Promise<Measurement> {
  const first = measurePattern(await record());
  return first.matched === NOTES.length ? first : measurePattern(await record());
}
