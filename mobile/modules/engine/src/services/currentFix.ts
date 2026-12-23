import type * as Location from "expo-location"
import {MiniappErrorCode} from "@mentra/miniapp"

import {withinLimit} from "../utils/withinLimit"

/** How long the phone gets for a fix. The SDK's request limit was 60 s, so no fix that came in time before is cut off. */
export const FIX_TIMEOUT_MS = 60_000

type LocationApi = Pick<typeof Location, "Accuracy" | "enableNetworkProviderAsync" | "getCurrentPositionAsync">

/**
 * A fresh fix, or a clear error when the phone finds none in time. Android may first ask to turn on location
 * accuracy; the limit starts once the person has answered, so this asks before the fix does.
 *
 * Expo can't cancel the native request. It is a single one, which the system ends by itself.
 */
export async function currentFix(location: LocationApi): Promise<Location.LocationObject> {
  await location.enableNetworkProviderAsync()
  return withinLimit(
    location.getCurrentPositionAsync({accuracy: location.Accuracy.Low, mayShowUserSettingsDialog: false}),
    FIX_TIMEOUT_MS,
    Object.assign(new Error(`The phone got no location fix within ${FIX_TIMEOUT_MS / 1000} seconds`), {
      code: MiniappErrorCode.ACTION_TIMEOUT,
    }),
  )
}
