/**
 * The miniapp `glasses_wear` stream (`session.glasses.onWearState`): whether the glasses are worn
 * and their wear settings, read from the glasses store, which the Bluetooth SDK fills
 * (`glasses_status.wearState`, the `wear_settings` event). One derivation for the change forward
 * (DeviceEventRouter) and the snapshot on subscribe (LocalMiniappRuntime), so the two never differ.
 */
import type {WearData} from "@mentra/miniapp"

import {isGlassesConnected} from "./GlassesReadiness"
import type {GlassesState} from "../stores/glasses"

/** What the Bluetooth SDK starts with, until its first `wear_settings` reaches the store. */
const DEFAULT_SETTINGS = {wearDetectionEnabled: true, unwornPowerOffEnabled: false, unwornPowerOffTimeoutMs: null}

export function miniappWearData(
  s: Pick<GlassesState, "connection" | "wearState" | "wearSettings">,
): Omit<WearData, "timestamp"> {
  const settings = s.wearSettings ?? DEFAULT_SETTINGS
  return {
    // The SDK clears it on disconnect; a stale value never outlives the link here either.
    state: isGlassesConnected(s.connection) ? (s.wearState ?? "unknown") : "unknown",
    wearDetectionEnabled: settings.wearDetectionEnabled,
    unwornPowerOffEnabled: settings.unwornPowerOffEnabled,
    unwornPowerOffTimeoutMs: settings.unwornPowerOffTimeoutMs,
  }
}
