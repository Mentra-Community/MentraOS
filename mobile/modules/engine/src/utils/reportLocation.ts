import * as Location from "expo-location"

import {BgTimer} from "./timers"

/**
 * How long a report waits for the phone's location. The location is optional
 * context: a report goes without it rather than wait for it.
 */
export const REPORT_LOCATION_TIMEOUT_MS = 3000

export type ReportLocation = {
  latitude: number
  longitude: number
  place?: string
}

type LocationApi = Pick<
  typeof Location,
  "getForegroundPermissionsAsync" | "getLastKnownPositionAsync" | "reverseGeocodeAsync"
>

/**
 * The phone's last known position, rounded, and the place it names, for a
 * report's context: whatever is known by the deadline, or nothing.
 *
 * Android's geocoder can fail without ever answering expo-location's
 * `reverseGeocodeAsync` (GmsGeocoder logs a network failure and the promise
 * stays pending), which held every bug report on "submitting" for good.
 */
export async function reportLocation(
  location: LocationApi = Location,
  timeoutMs = REPORT_LOCATION_TIMEOUT_MS,
): Promise<ReportLocation | undefined> {
  let found: ReportLocation | undefined
  const lookUp = async () => {
    try {
      const {status} = await location.getForegroundPermissionsAsync()
      if (status !== "granted") return
      const position = await location.getLastKnownPositionAsync()
      if (!position) return
      found = {
        latitude: Number(position.coords.latitude.toFixed(4)),
        longitude: Number(position.coords.longitude.toFixed(4)),
      }
      try {
        const [place] = await location.reverseGeocodeAsync({
          latitude: position.coords.latitude,
          longitude: position.coords.longitude,
        })
        const name = place && [place.city, place.region, place.country].filter(Boolean).join(", ")
        if (name && found) found = {...found, place: name}
      } catch (error) {
        console.log("diagnosticContext: failed to reverse geocode:", error)
      }
    } catch (error) {
      console.log("diagnosticContext: failed to get location:", error)
    }
  }

  let timer: number | undefined
  const deadline = new Promise<"expired">((resolve) => {
    timer = BgTimer.setTimeout(() => resolve("expired"), timeoutMs)
  })
  try {
    if ((await Promise.race([lookUp(), deadline])) === "expired") {
      console.log(`diagnosticContext: location not known within ${timeoutMs} ms`)
    }
  } finally {
    if (timer !== undefined) BgTimer.clearTimeout(timer)
  }
  return found
}
