import {expect, test} from 'bun:test';

import {recordTestVideo} from './video';

const noWait = async () => undefined;

test('the Video row tries a refused start once more, and says the first try failed', async () => {
  const calls: string[] = [];
  let starts = 0;
  const sdk = {
    startVideoRecording: async (id: string) => {
      calls.push(`start ${id}`);
      if (starts++ === 0) throw Object.assign(new Error('→ Caused by: Camera busy'), {code: 'video_recording_failed'});
    },
    stopVideoRecording: async (id: string) => void calls.push(`stop ${id}`),
  };
  const result = await recordTestVideo(sdk, noWait);
  expect(result.pass).toBe(true);
  expect(result.detail.text).toBe('5 s, on the second try. First try: {reason}');
  expect(calls.map(call => call.replace(/\d+/, 'N'))).toEqual(['start qc-video-N', 'stop qc-video-N', 'start qc-video-N-retry', 'stop qc-video-N-retry']);

  const refused = {startVideoRecording: async () => Promise.reject(new Error('Battery too low')), stopVideoRecording: async () => undefined};
  await expect(recordTestVideo(refused, noWait)).rejects.toThrow('Battery too low');
});
