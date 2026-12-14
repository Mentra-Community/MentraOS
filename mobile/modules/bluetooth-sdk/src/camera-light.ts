import type {CameraLightHold} from "./BluetoothSdk.types"
import type {BluetoothSdkInternalModule} from "./_private/BluetoothSdkModule"
import type {Wait} from "./camera-warm"

/** The glasses keep a camera-light lease 30 seconds at most: a phone that went away leaves it on no longer. */
export const CAMERA_LIGHT_LEASE_MS = 30_000
/** A held light renews its lease this often, so two lost renewals in a row still don't let it lapse. */
export const CAMERA_LIGHT_RENEW_MS = 10_000

type Sdk = Pick<BluetoothSdkInternalModule, "holdCameraLightLease" | "releaseCameraLight">

const jsWait: Wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Keep the glasses camera light on until released, as when the camera is in use, by renewing a short lease on the
 * glasses (the same request ID). A renewal that fails (the glasses away for a moment) is simply tried at the next
 * one, and the glasses restart a lapsed lease on it. Resolves once the glasses received the first one.
 */
export async function holdCameraLight(sdk: Sdk, wait: Wait = jsWait): Promise<CameraLightHold> {
  const requestId = `light-hold-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
  let released = false
  let wake = () => {}
  const arm = () => sdk.holdCameraLightLease(requestId, CAMERA_LIGHT_LEASE_MS)
  await arm()
  void (async () => {
    while (!released) {
      await Promise.race([wait(CAMERA_LIGHT_RENEW_MS), new Promise<void>((resolve) => (wake = resolve))])
      if (released) return
      await arm().catch(() => {})
    }
  })()
  return {
    requestId,
    release: async () => {
      if (released) return
      released = true
      wake()
      await sdk.releaseCameraLight(requestId)
    },
  }
}
