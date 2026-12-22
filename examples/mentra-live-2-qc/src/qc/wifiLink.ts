import {createLink} from '@mentra/bluetooth-sdk/glasses-wifi';

import {msg, type CheckResult} from './checks';

/** QC keeps its own fast link from the Wi-Fi row through Photo and Gallery sync. */
const link = createLink('qc');

/** Pass once the link is up. A failed open propagates the service's reason to the row. */
export async function openWifiLink(now = Date.now): Promise<CheckResult> {
  const start = now();
  await link.openFast();
  return {pass: true, detail: msg('Up in {seconds} s', {seconds: ((now() - start) / 1000).toFixed(1)})};
}

/** The SDK also cancels an open still in progress and handles repeated closes. */
export function releaseWifiLink(): Promise<void> {
  return link.closeFast();
}
