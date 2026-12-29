import {expect, test} from 'bun:test';
import {measurePattern, testPattern, toneWav} from './speakerPattern';

const notes = [850, 1250, 1000, 1500];
function recording(order = notes, amplitude = 2500, noise = 0, delay = 0, whine = 0) {
  let seed = 925;
  return Int16Array.from({length: 48_000}, (_, i) => {
    seed = (1664525 * seed + 1013904223) >>> 0;
    const hz = order[Math.floor((i - delay) / 6400)] ?? 0;
    const phase = (2 * Math.PI * i) / 16_000;
    return Math.round(amplitude * Math.sin(hz * phase) + noise * (seed / 2 ** 31 - 1) + whine * Math.sin(phase * 1000));
  });
}

test('the generated WAV reaches the microphone detector after resampling and preserves channel separation', () => {
  for (const side of ['mono', 'left', 'right'] as const) {
    const wav = toneWav(side);
    const header = new DataView(wav.buffer);
    const channels = side === 'mono' ? 1 : 2;
    expect(header.getUint16(22, true)).toBe(channels);
    expect(header.getUint32(40, true)).toBe(44_100 * 1.6 * channels * 2);
    expect(toneWav(side, true).length).toBe(44 + 44_100 * 4 * channels * 2);
    const channel = (index: number) => Int16Array.from({length: 25_600}, (_, i) =>
      header.getInt16(44 + 2 * (channels * Math.floor(i * 44100 / 16000) + index), true));
    expect(measurePattern(channel(side === 'right' ? 1 : 0)).matched).toBe(4);
    if (channels === 2) expect(channel(side === 'right' ? 0 : 1).every(n => n === 0)).toBe(true);
  }
});

test('recognizes a delayed pattern in broadband noise with one loud transient', () => {
  const pcm = recording(notes, 2500, 4700, 7270);
  pcm.fill(30000, 16000, 16800);
  expect(measurePattern(pcm).matched).toBe(4);
});

test('silence, weak leakage, noise, machinery, partial signals and wrong order do not pass', () => {
  for (const pcm of [new Int16Array(), new Int16Array(48000), recording(notes, 50), recording([], 0, 28000),
    recording([], 0, 0, 12000), recording([1000, 1250, 850, 1500]), recording(notes.slice(0, 3)),
    recording([850, 1250, 0, 1500], 9000, 0, 1000), recording().subarray(0, 22000)]) {
    expect(measurePattern(pcm).matched).toBeLessThan(4);
  }
});

test('one retry requires an entire valid recording, with no retry after success', async () => {
  const bad = recording(notes.slice(0, 3));
  const good = recording();
  for (const [attempts, expected, calls] of [[[good], 4, 1], [[bad, good], 4, 2], [[bad, bad, good], 3, 2]] as const) {
    let count = 0;
    const result = await testPattern(async () => attempts[count++]);
    expect(result.matched).toBe(expected);
    expect(count).toBe(calls);
  }
});
