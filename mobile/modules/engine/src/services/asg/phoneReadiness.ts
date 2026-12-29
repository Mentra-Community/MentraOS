/**
 * The phone settings a gallery sync needs, read in one place: the sync pre-flight blocks on them, and hosts (the
 * Mentra QC Start page) read them through `engine.gallery.phoneReadiness()` to have them fixed before a sync is due.
 */
import * as RNFS from "@dr.pogodin/react-native-fs"
import CrustModule from "@mentra/crust"
import {Platform} from "react-native"
import WifiManager from "react-native-wifi-reborn"

/** Free space a sync needs on the phone before it starts. */
export const GALLERY_SYNC_MIN_FREE_BYTES = 500 * 1024 * 1024

// Caps the native location-services check so a hung CrustModule call can't freeze the sync pre-flight.
const LOCATION_SERVICES_CHECK_TIMEOUT_MS = 5000

export interface PhoneReadiness {
  /** Android's Location Services switch, which Wi-Fi operations need; always true on iOS. */
  locationServices: boolean
  /** The phone's Wi-Fi radio (Android); always true on iOS, which can't read it. */
  wifi: boolean
  /** At least 500 MB free. */
  storage: boolean
  /** Free space in MB, or null when it can't be read (a read error never blocks a sync). */
  freeSpaceMB: number | null
}

/**
 * On a timeout assume enabled (proceed); on any other native error assume disabled.
 */
async function locationServicesEnabled(): Promise<boolean> {
  if (Platform.OS !== "android") return true
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      CrustModule.isLocationServicesEnabled(),
      new Promise<boolean>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Location services check timed out")),
          LOCATION_SERVICES_CHECK_TIMEOUT_MS,
        )
      }),
    ])
  } catch (error) {
    if (error instanceof Error && error.message.includes("timed out")) {
      console.warn("[phoneReadiness] Location services check timed out — assuming enabled")
      return true
    }
    console.error("[phoneReadiness] Error checking location services:", error)
    return false
  } finally {
    clearTimeout(timer)
  }
}

/** A probe that throws is unknown, not off: the glasses Wi-Fi join still reports its own failure. */
async function wifiEnabled(): Promise<boolean> {
  if (Platform.OS !== "android") return true
  return WifiManager.isEnabled().catch(() => true)
}

async function freeSpaceMB(): Promise<number | null> {
  try {
    return (await RNFS.getFSInfo()).freeSpace / (1024 * 1024)
  } catch (error) {
    console.warn("[phoneReadiness] Could not check disk space:", error)
    return null
  }
}

/** Reads every phone condition a gallery sync needs, in parallel. */
export async function phoneReadiness(): Promise<PhoneReadiness> {
  const [locationServices, wifi, free] = await Promise.all([locationServicesEnabled(), wifiEnabled(), freeSpaceMB()])
  return {
    locationServices,
    wifi,
    storage: free === null || free * 1024 * 1024 >= GALLERY_SYNC_MIN_FREE_BYTES,
    freeSpaceMB: free === null ? null : Math.round(free),
  }
}
