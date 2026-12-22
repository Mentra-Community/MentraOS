import {expect, mock, test} from 'bun:test';

const sdk: {getGlassesStatus?: () => Promise<object>} = {};
mock.module('@mentra/engine/bluetooth-sdk', () => ({default: sdk}));
const playing = new Set<object>();
let volume = 3;
let finished: () => void;
mock.module('expo-audio', () => ({
  createAudioPlayer: () => {
    const player = {
      play: () => playing.add(player),
      remove: () => playing.delete(player),
      addListener: (_: string, notify: (status: {didJustFinish: boolean}) => void) => {
        finished = () => notify({didJustFinish: true});
      },
    };
    return player;
  },
}));
mock.module('expo-file-system', () => ({File: class { write() {} }, Paths: {}}));
mock.module('../../modules/video-sound', () => ({decodeAudio: async () => null}));
mock.module('../../modules/media-volume', () => ({
  atMaxMediaVolume: async <T>(use: () => Promise<T>) => {
    const before = volume;
    volume = 15;
    try {
      return await use();
    } finally {
      volume = before;
    }
  },
  setListeningVolume: () => {
    const before = volume;
    volume = 11;
    return () => { volume = before; };
  },
}));

const {checkIdentity, checkSpeakers, pcmSamples, measureVideoSound, playOperatorTone, speakerVerdict, videoSoundVerdict} = await import('./hardwareChecks');

test('pcmSamples reads mic bytes as 16-bit little-endian samples', () => {
  expect([...pcmSamples(Uint8Array.from([0x34, 0x12, 0xff, 0xff]))]).toEqual([0x1234, -1]);
});

test('Serial and MACs passes with all three reported and names those missing', async () => {
  sdk.getGlassesStatus = async () => ({serialNumber: 'ML2A00042', bluetoothMacAddress: '12:23:AB:CD:EF:3E', wifiMacAddress: ''});
  expect(await checkIdentity()).toEqual({pass: false, detail: {text: 'Missing: {missing}', params: {missing: 'Wi-Fi MAC'}}});
  sdk.getGlassesStatus = async () => ({serialNumber: 'ML2A00042', bluetoothMacAddress: '12:23:AB:CD:EF:3E', wifiMacAddress: '12:23:AB:CD:EF:3F'});
  expect((await checkIdentity()).pass).toBe(true);
});

test('each listen restores media volume on finish or interruption, and avoids the phone speaker', async () => {
  const failed = mock(() => {});
  sdk.getGlassesStatus = async () => ({bluetoothAudioRouted: true});
  const first = playOperatorTone('mono', failed);
  await Promise.resolve();
  expect(playing.size).toBe(1);
  expect(volume).toBe(11);
  finished();
  expect(volume).toBe(3);
  expect(playing.size).toBe(0);
  const replay = playOperatorTone('mono', failed);
  await Promise.resolve();
  first();
  expect(playing.size).toBe(1);
  replay();
  expect(volume).toBe(3);
  expect(playing.size).toBe(0);
  playOperatorTone('left', failed)();
  await Promise.resolve();
  expect(playing.size).toBe(0);
  expect(failed).not.toHaveBeenCalled();
  sdk.getGlassesStatus = async () => ({bluetoothAudioRouted: false});
  playOperatorTone('mono', failed);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(failed).toHaveBeenCalledTimes(1);
  expect(playing.size).toBe(0);
  expect(volume).toBe(3);
});

test('aborting an automatic sample stops playback, restores volume and unsubscribes without a retry', async () => {
  const controller = new AbortController();
  const remove = mock(() => {});
  const mic = mock(async (_enabled: boolean) => {});
  const gate = mock(async (_enabled: boolean) => {});
  Object.assign(sdk, {
    requestVersionInfo: async () => ({boardFaults: [], mtkFirmwareVersion: '306000767'}),
    getGlassesStatus: async () => ({bluetoothAudioRouted: true}),
    setLoudnessGateEnabled: gate,
    setMicState: mic,
    addListener: () => {
      queueMicrotask(() => controller.abort());
      return {remove};
    },
  });
  await expect(checkSpeakers(controller.signal)).rejects.toThrow();
  expect(playing.size).toBe(0);
  expect(volume).toBe(3);
  expect(remove).toHaveBeenCalledTimes(1);
  expect(mic).toHaveBeenLastCalledWith(false);
  expect(gate).toHaveBeenLastCalledWith(true);
});

test('every note and each amplifier matter, even with only one mono sample', () => {
  const heard = {matched: 4, level: -30};
  const missing = {matched: 3, level: -30};
  expect(speakerVerdict({mono: heard}, []).pass).toBe(true);
  expect(speakerVerdict({mono: missing}, []).pass).toBe(false);
  for (const side of ['left', 'right']) {
    const failed = speakerVerdict({mono: heard}, ['amplifier_' + side]);
    expect(failed.pass).toBe(false);
    expect(JSON.stringify(failed).toLowerCase()).toContain(side + ' amplifier not detected');
  }
  const combined = speakerVerdict({mono: missing}, ['amplifier_right']);
  expect(JSON.stringify(combined)).toContain('Right amplifier not detected');
  expect(JSON.stringify(combined)).toContain('Speaker pattern incomplete');
  expect(speakerVerdict({left: heard, right: heard}, []).pass).toBe(true);
  expect(JSON.stringify(speakerVerdict({left: heard, right: missing}, []))).toContain('Right speaker not heard');
  expect(speakerVerdict({left: heard, right: heard}, ['amplifier_left']).pass).toBe(false);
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
