import {holdGlassesWifi, type GlassesWifiHold, type GlassesWifiHoldOptions} from '@mentra/bluetooth-sdk/glasses-wifi';

import {msg, type CheckResult} from './checks';

/** The glasses Wi-Fi service's hold, the one gallery sync, hotspot OTA and photo fetches take. */
export type HoldWifi = (options: GlassesWifiHoldOptions) => Promise<GlassesWifiHold>;

/** QC's one hold on the link, from the Wi-Fi link row to the run's end. */
let held: {abort: AbortController; hold: Promise<GlassesWifiHold>} | null = null;

/**
 * The Wi-Fi link row: QC holds the glasses Wi-Fi link for the run, so Photo's full-size photo and Gallery sync's files
 * come over it. Passes once the link is up; a link that can't come up rejects with the service's reason.
 */
export async function openWifiLink(hold: HoldWifi = holdGlassesWifi, now = Date.now): Promise<CheckResult> {
  if (held) await releaseWifiLink();
  const start = now();
  const abort = new AbortController();
  const entry = {abort, hold: hold({consumer: 'qc', signal: abort.signal})};
  held = entry;
  try {
    await entry.hold;
  } catch (error) {
    if (held === entry) held = null;
    throw error;
  }
  return {pass: true, detail: msg('Up in {seconds} s', {seconds: ((now() - start) / 1000).toFixed(1)})};
}

/** Gives QC's hold back when the run ends or is aborted, or one still coming up: the link goes down once nobody else
 * holds it. Idempotent. */
export async function releaseWifiLink(): Promise<void> {
  const entry = held;
  if (!entry) return;
  held = null;
  entry.abort.abort();
  await entry.hold.then(hold => hold.release()).catch(() => undefined);
}
