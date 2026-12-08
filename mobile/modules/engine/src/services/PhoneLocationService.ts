/**
 * Phone location service — engine-owned. Owns the background phone-GPS task: the
 * accuracy-tier control (`setLocationTier`), the accuracy mapping, and the
 * `expo-task-manager` background task that forwards the newest fix in each batch
 * to subscribed local miniapps (`location_update`). Cloud upload was V1 (removed).
 *
 * This used to be the host-injected `locationTier` runtime hook + a MantleManager
 * `TaskManager.defineTask`. It's device/OS plumbing (no UI), so it moved into engine:
 * the runtime drives `setLocationTier` directly off miniapp demand, and any host —
 * including a bare OEM — gets phone location without wiring a hook. The host keeps
 * permission UI; permission or a saved accuracy preference alone never enables GPS.
 *
 * The task is registered at module load (the export from `index.ts` evaluates this
 * file as soon as `@mentra/engine` is imported), matching the old MantleManager
 * top-level `defineTask` timing — including on a headless background relaunch.
 */
import * as Location from "expo-location"
import * as TaskManager from "expo-task-manager"
import {AppState, Platform} from "react-native"

import localMiniappRuntime from "./LocalMiniappRuntime"

export const LOCATION_TASK_NAME = "handleLocationUpdates"

const ACTIVE_LOCATION_TIERS = new Set([
  "passive",
  "low",
  "high",
  "realtime",
  "tenMeters",
  "hundredMeters",
  "kilometer",
  "threeKilometers",
  "reduced",
])
let effectiveTier = "off"
let locationCallbackCount = 0
/** Timestamp of the last fix forwarded to miniapps; a batch with nothing newer forwards nothing. */
let lastForwardedFixAt = 0

/**
 * The fix to forward from one task batch: its newest one, if it is newer than the last
 * one forwarded. A batch lists fixes oldest first, and Android's task manager can hand
 * over batches that start with old fixes (deferred background fixes, jobs merged near
 * the JobScheduler limit, persisted jobs replayed after a restart). Forwarding the first
 * fix of each batch therefore sent miniapps a stale position on every update.
 */
export function newestFreshFix(locations: readonly Location.LocationObject[]): Location.LocationObject | null {
  let newest: Location.LocationObject | null = null
  for (const location of locations) {
    if (!newest || location.timestamp > newest.timestamp) newest = location
  }
  if (!newest || newest.timestamp <= lastForwardedFixAt) return null
  lastForwardedFixAt = newest.timestamp
  return newest
}

// Background location task — forwards the newest fix from each batch.
TaskManager.defineTask<{locations?: Location.LocationObject[]}>(LOCATION_TASK_NAME, async ({data, error}) => {
  if (error) {
    // OS-level failure (permission revoked, GPS unavailable, …) — log it so
    // background location dropouts are diagnosable.
    console.warn("ISLAND: LOCATION: background task error:", error)
    return
  }
  const locs = data?.locations ?? []
  if (locs.length === 0) {
    console.log("ISLAND: LOCATION: No locations received")
    return
  }
  locationCallbackCount += 1
  const fix = newestFreshFix(locs)
  if (!fix) return
  // Deliver directly to local miniapps. The Cloud V1 upload that used to run
  // here was removed with the V1 ripout (issue #3392).
  localMiniappRuntime.forwardEvent("location_update", {
    lat: fix.coords.latitude,
    lng: fix.coords.longitude,
    accuracy: fix.coords.accuracy ?? undefined,
    timestamp: fix.timestamp,
  })
})

/** Map a MentraOS location tier/accuracy string to an expo-location accuracy. */
export function getLocationAccuracy(accuracy: string | undefined): Location.Accuracy {
  switch (accuracy) {
    // Aggregate miniapp tiers (LocalMiniappRuntime.recomputeLocation → "passive" |
    // "low" | "high" | "realtime"). Previously only "realtime" mapped; "passive"/"low"/
    // "high" fell through to Lowest, so a miniapp asking for high-rate GPS got the
    // coarsest accuracy.
    case "realtime":
      return Location.Accuracy.BestForNavigation
    case "high":
      return Location.Accuracy.High
    case "low":
      return Location.Accuracy.Low
    case "passive":
      return Location.Accuracy.Lowest
    // Accuracy-string vocabulary (persisted location_tier setting / boot path).
    case "tenMeters":
      return Location.Accuracy.High
    case "hundredMeters":
      return Location.Accuracy.Balanced
    case "kilometer":
      return Location.Accuracy.Low
    case "threeKilometers":
      return Location.Accuracy.Lowest
    case "reduced":
      return Location.Accuracy.Lowest
    default:
      return Location.Accuracy.Lowest
  }
}

let pendingLocationRequest: {tier: string} | null = null
let locationWork: Promise<void> = Promise.resolve()
let foregroundRetrySubscription: ReturnType<typeof AppState.addEventListener> | null = null

function queueLocationReconciliation(): Promise<void> {
  // Each job reads the latest demand, not the tier that originally queued it.
  // Native operations stay serial so an in-flight start cannot overtake off.
  locationWork = locationWork.then(reconcileLocationTier, reconcileLocationTier)
  return locationWork
}

async function reconcileLocationTier(): Promise<void> {
  try {
    const request = pendingLocationRequest
    if (!request) return
    const {tier} = request
    const isAndroid = Platform.OS === "android"

    // Expo rejects foreground-service registration while the Activity is inactive.
    // Keep any existing service running until the requested tier can be applied.
    if (isAndroid && tier !== "off" && AppState.currentState !== "active") return

    if (tier === "off" || !isAndroid) {
      const isRegistered = await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK_NAME).catch((error) => {
        if (isAndroid || tier === "off") throw error
        return false // Preserve iOS's existing start-on-query-failure behavior.
      })
      if (pendingLocationRequest !== request) return
      if (isRegistered) {
        await Location.stopLocationUpdatesAsync(LOCATION_TASK_NAME)
      }
      if (pendingLocationRequest !== request) return
    }

    if (tier === "off") {
      console.log("ISLAND: setLocationTier() stopped — no active subscribers")
    } else {
      // Android's task manager updates an existing consumer's options in place.
      // Do not unregister first: a native foreground-gate rejection must leave
      // the previously running service intact. Preserve iOS's stop/start above.
      await Location.startLocationUpdatesAsync(LOCATION_TASK_NAME, {
        accuracy: getLocationAccuracy(tier),
        pausesUpdatesAutomatically: false,
        // Android deliberately blocks ACCESS_BACKGROUND_LOCATION. Expo requires
        // its foreground-service mode even when Mentra's own service is running.
        // Keep the notification brand-only; Android supplies the location-service
        // indicator, without introducing untranslated engine-owned UI copy.
        ...(isAndroid
          ? {foregroundService: {notificationTitle: "Mentra", notificationBody: "", killServiceOnDestroy: true}}
          : {}),
      })
      console.log("ISLAND: setLocationTier() success —", tier)
    }

    if (pendingLocationRequest === request) {
      pendingLocationRequest = null
      foregroundRetrySubscription?.remove()
      foregroundRetrySubscription = null
    }
  } catch (error) {
    // Retain demand for the next active transition or explicit request, without
    // spinning on permission failures or a JS/native foreground-state race.
    console.log("ISLAND: Error setting location tier", error)
  }
}

/**
 * Apply the latest aggregate miniapp tier. "off" stops updates on any platform
 * immediately after in-flight work. Android non-off requests may remain pending
 * until the Activity is active; the returned promise does not wait for foreground.
 * Callers own the OS permission UI.
 */
export function setLocationTier(tier: "off" | "passive" | "low" | "high" | "realtime" | string): Promise<void> {
  console.log("ISLAND: setLocationTier()", tier)
  // Empty/unknown legacy settings must not turn permission into tracking demand.
  effectiveTier = ACTIVE_LOCATION_TIERS.has(tier) ? tier : "off"
  pendingLocationRequest = {tier: effectiveTier}
  try {
    if (!foregroundRetrySubscription) {
      foregroundRetrySubscription = AppState.addEventListener("change", (state) => {
        if (state === "active" && pendingLocationRequest) void queueLocationReconciliation()
      })
    }
  } catch (error) {
    // Still reconcile active/off requests; a later request can retry registration.
    console.log("ISLAND: Error observing foreground location state", error)
  }
  return queueLocationReconciliation()
}

/** On-demand resource diagnostics; no timer, location fix, or network activity. */
export async function getPhoneLocationSnapshot() {
  return {
    effectiveTier,
    pendingTier: pendingLocationRequest?.tier ?? null,
    registered: await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK_NAME),
    locationCallbackCount,
    lastForwardedFixAt,
  }
}

/** Stop the background location task (host cleanup). */
export function stopPhoneLocation(): void {
  void setLocationTier("off")
}

export const phoneLocationService = {
  LOCATION_TASK_NAME,
  getLocationAccuracy,
  getSnapshot: getPhoneLocationSnapshot,
  setLocationTier,
  stopPhoneLocation,
}
