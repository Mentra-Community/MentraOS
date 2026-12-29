import {DeviceTypes, engine, SETTINGS} from "@mentra/engine"

import {isGlassesModelAllowedByDeployment} from "@/services/deployment/glassesPolicy"

/**
 * Unpair the saved glasses natively, then clear the phone's pairing identity. Throws if the native unpair fails.
 *
 * A phone with no glasses is in Phone Mode, the same as one set up without glasses: so unless `phoneMode` is false
 * (sign-out, where the next account brings its own glasses), the phone stands in for the glasses right away and the
 * apps that run on it stay open to it. Without this, clearing the identity left no glasses at all, so every miniapp
 * failed the glasses-required check on Home.
 */
export async function unpairSavedGlasses({phoneMode = true}: {phoneMode?: boolean} = {}): Promise<void> {
  await engine.glasses.unpair()
  await engine.settings.set(SETTINGS.default_wearable.key, "", false)
  await engine.settings.set(SETTINGS.device_name.key, "", false)
  await engine.settings.set(SETTINGS.device_address.key, "", false)
  await engine.settings.set(SETTINGS.pending_wearable.key, "", false)
  await engine.settings.set(SETTINGS.mentra_live_secure_firmware.key, false, false)
  await engine.settings.set(SETTINGS.mentra_live_former_owner_keys.key, false, false)
  if (phoneMode) await enterPhoneModeIfAllowed()
}

/** Put the phone in Phone Mode, where the deployment allows it. */
export async function enterPhoneModeIfAllowed(): Promise<boolean> {
  if (!isGlassesModelAllowedByDeployment(DeviceTypes.SIMULATED)) return false
  await engine.glasses.connectSimulated()
  return true
}
