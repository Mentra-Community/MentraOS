import {useAppStatusStore} from "@mentra/engine-host-internal"
import {AppState} from "react-native"

import {cloudClient} from "@/services/cloudClient"

/** The Mentra App came back to the foreground. Returns an unsubscribe function. */
export function subscribeAppForeground(handler: () => void): () => void {
  const subscription = AppState.addEventListener("change", (state) => {
    if (state === "active") handler()
  })
  return () => subscription.remove()
}

/** The cloud connection came back. Returns an unsubscribe function. */
export function subscribeCloudReconnect(handler: () => void): () => void {
  let wasConnected = cloudClient.isConnected()
  return cloudClient.onConnectionChange((connected) => {
    if (connected && !wasConnected) handler()
    wasConnected = connected
  })
}

/** An opened miniapp screen checks again only this long after the last time one did. */
export const MINIAPP_OPENED_CHECK_MIN_MS = 60_000

/**
 * A running miniapp's screen came to the front. A miniapp that runs in the background (Mentra AI listens for its wake
 * word) is never started again, so its start never checks for an update, and the Mentra App can stay in front for
 * longer than the 15-minute pass while its screen is open: without this, its update waited for it to be closed with X.
 * Now the check runs as the screen opens, the person is there, and a release it finds asks "Update?" right away.
 * At most once per MINIAPP_OPENED_CHECK_MIN_MS. Returns an unsubscribe function.
 */
export function subscribeRunningMiniappOpened(handler: () => void, now: () => number = Date.now): () => void {
  let foregrounded = useAppStatusStore.getState().foregroundedPackage
  let lastAt = -Infinity
  return useAppStatusStore.subscribe((state) => {
    const packageName = state.foregroundedPackage
    if (packageName === foregrounded) return
    foregrounded = packageName
    // A miniapp that isn't running checks for its update as it starts (the launcher's start wait).
    if (!packageName || !state.apps.some((app) => app.packageName === packageName && app.running)) return
    const at = now()
    if (at - lastAt < MINIAPP_OPENED_CHECK_MIN_MS) return
    lastAt = at
    handler()
  })
}
