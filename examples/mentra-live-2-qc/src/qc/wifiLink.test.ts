import {expect, mock, test} from 'bun:test';

const openFast = mock(async (): Promise<void> => {});
const closeFast = mock(async (): Promise<void> => {});
const createLink = mock((_consumer: string) => ({openFast, closeFast}));
mock.module('@mentra/bluetooth-sdk/glasses-wifi', () => ({createLink}));
const {errorDetail, msg} = await import('./checks');
const {openWifiLink, releaseWifiLink} = await import('./wifiLink');

test('The Wi-Fi row opens the QC link and leaves it up until the run ends', async () => {
  const times = [1_000, 3_400];
  expect(await openWifiLink(() => times.shift()!)).toEqual({pass: true, detail: msg('Up in {seconds} s', {seconds: '2.4'})});
  expect(createLink).toHaveBeenCalledWith('qc');
  expect(openFast).toHaveBeenCalledTimes(1);
  expect(closeFast).not.toHaveBeenCalled();
  await releaseWifiLink();
  expect(closeFast).toHaveBeenCalledTimes(1);
});

test("A link that can't come up fails the row with the service's reason and code", async () => {
  const refused = Object.assign(new Error('The glasses hotspot did not start'), {code: 'SOFTAP_UNAVAILABLE'});
  openFast.mockRejectedValueOnce(refused);
  const detail = await openWifiLink().then(() => undefined, errorDetail);
  expect(detail).toEqual(msg('{reason} ({code})', {reason: 'The glasses hotspot did not start', code: 'SOFTAP_UNAVAILABLE'}));
});

test('A run that ends while the link is opening closes it without waiting for the open', async () => {
  let cancel!: () => void;
  openFast.mockImplementationOnce(() => new Promise<void>((_, reject) => {
    cancel = () => reject(new Error('cancelled'));
  }));
  closeFast.mockImplementationOnce(async () => cancel());
  const row = openWifiLink().catch(() => 'failed');
  await releaseWifiLink();
  expect(await row).toBe('failed');
});
