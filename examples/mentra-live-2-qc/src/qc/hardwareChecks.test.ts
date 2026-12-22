import {expect, mock, spyOn, test} from 'bun:test';

const sdk: {getGlassesStatus?: () => Promise<object>} = {};
mock.module('@mentra/engine/bluetooth-sdk', () => ({default: sdk}));
const playing = new Set<object>();
mock.module('expo-audio', () => ({
  createAudioPlayer: () => {
    const player = {play: () => playing.add(player), remove: () => playing.delete(player)};
    return player;
  },
}));
mock.module('expo-file-system', () => ({File: class { write() {} }, Paths: {}}));
mock.module('../../modules/video-sound', () => ({decodeAudio: async () => null}));
mock.module('../../modules/media-volume', () => ({atMaxMediaVolume: <T>(use: () => Promise<T>) => use()}));

const {checkIdentity, heardAbove, pcmSamples, measureVideoSound, playOperatorTone, speakerVerdict, toneLevel, toneWav, videoSoundVerdict} = await import('./hardwareChecks');

test('pcmSamples reads mic bytes as 16-bit little-endian samples', () => {
  expect([...pcmSamples(Uint8Array.from([0x34, 0x12, 0xff, 0xff]))]).toEqual([0x1234, -1]);
});

test('Serial and MACs passes with all three reported and names those missing', async () => {
  sdk.getGlassesStatus = async () => ({serialNumber: 'ML2A00042', bluetoothMacAddress: '12:23:AB:CD:EF:3E', wifiMacAddress: ''});
  expect(await checkIdentity()).toEqual({pass: false, detail: {text: 'Missing: {missing}', params: {missing: 'Wi-Fi MAC'}}});
  sdk.getGlassesStatus = async () => ({serialNumber: 'ML2A00042', bluetoothMacAddress: '12:23:AB:CD:EF:3E', wifiMacAddress: '12:23:AB:CD:EF:3F'});
  expect((await checkIdentity()).pass).toBe(true);
});

test('toneLevel measures a 1 kHz tone and ignores another frequency', () => {
  const tone = Int16Array.from({length: 16_000}, (_, i) => Math.round(Math.sin((2 * Math.PI * 1000 * i) / 16_000) * 16_384));
  expect(Math.round(toneLevel(tone, 1000))).toBe(-6);
  expect(toneLevel(tone, 1500)).toBeLessThan(-60);
});

test("a side's tone stops with its question, so the other side plays alone", () => {
  const stopLeft = playOperatorTone('left');
  expect(playing.size).toBe(1);
  stopLeft();
  expect(playing.size).toBe(0);
});

test('the shared sample is a single-channel WAV and the operator hears it once', () => {
  const wav = toneWav('mono');
  const header = new DataView(wav.buffer);
  expect(header.getUint16(22, true)).toBe(1);
  expect(header.getUint16(32, true)).toBe(2);
  expect(header.getUint32(40, true)).toBe(44_100 * 1.5 * 2);
  expect(header.getInt16(46, true)).toBeGreaterThan(0);
  const timer = spyOn(globalThis, 'setInterval');
  try {
    const stop = playOperatorTone('mono');
    expect(playing.size).toBe(1);
    expect(timer).not.toHaveBeenCalled();
    stop();
    expect(playing.size).toBe(0);
  } finally {
    timer.mockRestore();
  }
});

test('a shared tone must be audible and cannot hide a fault on either amplifier', () => {
  const levels = {room: -70, mono: -30};
  expect(speakerVerdict(levels, [], false).pass).toBe(true);
  expect(speakerVerdict({...levels, mono: -60}, [], false).pass).toBe(false);
  expect(speakerVerdict(levels, [], true).pass).toBe(false);
  const combined = speakerVerdict({...levels, mono: -Infinity}, ['amplifier_right'], false);
  expect(combined.pass).toBe(false);
  expect(JSON.stringify(combined)).toContain('Right amplifier not detected');
  expect(JSON.stringify(combined)).toContain('Speaker tone not heard');
  for (const side of ['left', 'right']) {
    const failed = speakerVerdict(levels, ['amplifier_' + side], false);
    expect(failed.pass).toBe(false);
    expect(JSON.stringify(failed).toLowerCase()).toContain(side + ' amplifier not detected');
  }
});

const {imageStats, jpegSize} = await import('./image');

test('jpegSize reads the frame header', () => {
  // SOI, an APP0 segment of 4 bytes, then SOF0 for 1280x960.
  const bytes = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 17, 8, 0x03, 0xc0, 0x05, 0x00, 3, 0, 0, 0]);
  expect(jpegSize(bytes)).toEqual({width: 1280, height: 960});
});

test('imageStats tells a sharp checkerboard from a flat gray', () => {
  const size = 16;
  const image = (pixel: (x: number, y: number) => number) =>
    Uint8Array.from({length: size * size * 4}, (_, i) => (i % 4 === 3 ? 255 : pixel((i >> 2) % size, Math.floor((i >> 2) / size))));
  const flat = imageStats(image(() => 128), size, size);
  const checker = imageStats(image((x, y) => ((x + y) % 2 ? 255 : 0)), size, size);
  expect(flat.contrast).toBe(0);
  expect(checker.contrast).toBeGreaterThan(100);
  expect(checker.sharpness).toBeGreaterThan(flat.sharpness + 1000);
});

test('a speaker tone needs a measured level', () => {
  expect(heardAbove(-Infinity, -Infinity)).toBe(false);
  expect(heardAbove(-Infinity, -60)).toBe(false);
});

test('a speaker tone needs the margin over the room', () => {
  expect(heardAbove(-30, -60)).toBe(true);
  expect(heardAbove(-50, -60)).toBe(false);
  expect(heardAbove(-30, -Infinity)).toBe(true);
});

test('the Speakers row names each failed side and why', () => {
  const levels = {room: -70, left: -30, right: -75};
  expect(speakerVerdict(levels, [], false)).toEqual({
    pass: false,
    detail: expect.objectContaining({text: '{faults} (L {left}, R {right}, room {room} dB)'}),
  });
  expect(JSON.stringify(speakerVerdict(levels, [], false))).toContain('Right speaker not heard');
  expect(JSON.stringify(speakerVerdict(levels, ['amplifier_right'], false))).toContain('Right amplifier not detected');
  expect(JSON.stringify(speakerVerdict(levels, ['amplifier_left', 'amplifier_right'], false))).toContain('Left amplifier not detected');
  expect(speakerVerdict({room: -70, left: -30, right: -30}, [], false).pass).toBe(true);
  expect(JSON.stringify(speakerVerdict(levels, [], true))).toContain("Can't measure");
  // Unchecked amplifiers (not started yet) or no report are no fault and no pass: the tones decide.
  for (const faults of [['amplifiers_unchecked'], undefined]) {
    expect(JSON.stringify(speakerVerdict(levels, faults, false))).toContain('Right speaker not heard');
    expect(JSON.stringify(speakerVerdict(levels, faults, false))).not.toContain('amplifier');
  }
});

test("a video's sound is judged over the clip: one click doesn't pass a silent clip, mostly clipped fails", () => {
  const clip = (level: number, clicks = 0) => [...Array(48_000)].map((_, i) => (i < clicks ? 1 : i % 2 ? level : -level));
  expect(videoSoundVerdict(measureVideoSound([]))).toEqual({pass: false, detail: {text: 'No sound track'}});
  expect(videoSoundVerdict(measureVideoSound(clip(0, 1)))).toEqual({pass: false, detail: {text: 'Silent ({db} dB)', params: {db: -Infinity}}});
  expect(videoSoundVerdict(measureVideoSound(clip(0.00001, 0))).pass).toBe(false);
  expect(videoSoundVerdict(measureVideoSound(clip(0.01, 1)))).toEqual({pass: true, detail: {text: 'Loudness {db} dB', params: {db: -40}}});
  expect(videoSoundVerdict(measureVideoSound(clip(0.01, 30_000)))).toEqual({
    pass: false,
    detail: {text: 'Clipped ({percent}% of the clip)', params: {percent: 63}},
  });
});
