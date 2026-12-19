import {expect, mock, test} from 'bun:test';

// The service's native bridge doesn't load under bun; the row is tested with its own hold.
mock.module('@mentra/bluetooth-sdk/glasses-wifi', () => ({holdGlassesWifi: () => Promise.reject(new Error('not in tests'))}));
const {errorDetail, msg} = await import('./checks');
const {openWifiLink, releaseWifiLink} = await import('./wifiLink');
type HoldWifi = import('./wifiLink').HoldWifi;

test('The Wi-Fi link row passes once the link is up, holds it as QC, and gives it back at the end of the run', async () => {
  const release = mock(async () => undefined);
  let consumer = '';
  const hold: HoldWifi = async options => {
    consumer = options.consumer;
    return {release} as never;
  };
  const times = [1_000, 3_400];
  expect(await openWifiLink(hold, () => times.shift()!)).toEqual({pass: true, detail: msg('Up in {seconds} s', {seconds: '2.4'})});
  expect(consumer).toBe('qc');
  await releaseWifiLink();
  await releaseWifiLink();
  expect(release).toHaveBeenCalledTimes(1);
});

test("A link that can't come up fails the row with the service's reason and code", async () => {
  const refused = Object.assign(new Error('The glasses hotspot did not start'), {code: 'SOFTAP_UNAVAILABLE'});
  // The row's runner shows a rejection as errorDetail does (src/App.tsx AutoStep).
  const detail = await openWifiLink(() => Promise.reject(refused)).then(() => undefined, errorDetail);
  expect(detail).toEqual(msg('{reason} ({code})', {reason: 'The glasses hotspot did not start', code: 'SOFTAP_UNAVAILABLE'}));
});

test('A run that ends while the link is still coming up aborts the hold', async () => {
  let signal: AbortSignal | undefined;
  const hold: HoldWifi = options =>
    new Promise((_, reject) => {
      signal = options.signal;
      options.signal?.addEventListener('abort', () => reject(new Error('cancelled')));
    });
  const row = openWifiLink(hold).catch(() => 'failed');
  await releaseWifiLink();
  expect(signal?.aborted).toBe(true);
  expect(await row).toBe('failed');
});
