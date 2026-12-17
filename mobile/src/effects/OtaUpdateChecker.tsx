import {useEffect, useRef, useState} from "react"

import {useNavigationStore} from "@/stores/navigation"
import {Capabilities, getModelCapabilities, SETTINGS, useSetting} from "@mentra/engine"
import {useEngineSnapshot} from "@/hooks/useEngineSnapshot"
import showAlert, {type AlertButton, dismissAlert} from "@/utils/AlertUtils"
import {hasAlertHost} from "@/contexts/ModalContext"
import {translate} from "@/i18n/translate"

/** The updates by what each one is ("System firmware", not the manifest key "mtk"), as on the progress screen. */
const componentKey: Record<string, "ota:componentApk" | "ota:componentMtk" | "ota:componentBes"> = {
  apk: "ota:componentApk",
  mtk: "ota:componentMtk",
  bes: "ota:componentBes",
}

export function componentList(updates: string[]): string {
  return updates.map((update) => (componentKey[update] ? translate(componentKey[update]) : update)).join(", ")
}
import {usePathname} from "expo-router"
import {BgTimer, engine} from "@mentra/engine"
import {fetchVersionInfo} from "@mentra/engine-host-internal"

export {
  fetchVersionInfo,
  checkVersionUpdateAvailable,
  getLatestVersionInfo,
  checkBesUpdate,
  checkForOtaUpdate,
} from "@mentra/engine-host-internal"

function areGlassesConnectedNow(): boolean {
  return engine.ota.snapshot().connected
}

export function getPendingUpdatePromptAction(
  returnedHome: boolean,
  wifiStatusKnown: boolean,
  wifiConnected: boolean,
  hotspotOtaSupported: boolean,
): "install" | "wifi_setup" | null {
  if (hotspotOtaSupported) return "install"
  if (!wifiStatusKnown) return null
  if (!returnedHome && !wifiConnected && !hotspotOtaSupported) return null
  return wifiConnected || hotspotOtaSupported ? "install" : "wifi_setup"
}

/**
 * Offers an update on the app's alert sheet, never as a system alert. Returns false, showing nothing,
 * when the offer can't go on the sheet: the checker that found the update has unmounted (the Android
 * activity was recreated, and the new checker runs its own check and offers it), or the sheet isn't
 * mounted. The caller keeps the update pending so the offer comes back on the sheet.
 */
export function offerUpdateOnSheet(
  checkerMounted: boolean,
  title: string,
  message: string,
  buttons: AlertButton[],
): boolean {
  if (!checkerMounted) {
    console.log("OTA: update found by an unmounted checker - not offering it")
    return false
  }
  if (!hasAlertHost()) {
    console.log("OTA: update found before the alert sheet mounted - keeping it pending")
    return false
  }
  void showAlert(title, message, buttons)
  return true
}

// How often to re-fetch the OTA manifest while glasses stay connected, so a
// server-side manifest change surfaces the update prompt without a reconnect.
const MANIFEST_POLL_INTERVAL_MS = 60_000

export function OtaUpdateChecker() {
  const {push} = useNavigationStore.getState()
  const pathname = usePathname()

  const otaSnapshot = useEngineSnapshot(engine.ota.snapshot, engine.ota.onSnapshot)

  // OTA check state from engine
  const [defaultWearable] = useSetting(SETTINGS.default_wearable.key)
  const [superMode] = useSetting(SETTINGS.super_mode.key)
  const glassesConnected = otaSnapshot.connected
  const buildNumber = otaSnapshot.buildNumber
  const glassesWifiConnected = otaSnapshot.wifiConnected
  const glassesWifiStatusKnown = otaSnapshot.wifiStatusKnown
  const hotspotOtaSupported = otaSnapshot.hotspotOtaVersion === 1
  const mtkFirmwareVersion = otaSnapshot.mtkFirmwareVersion
  const besFirmwareVersion = otaSnapshot.besFirmwareVersion

  // Keep a ref of the current pathname so async callbacks can check it
  const pathnameRef = useRef(pathname)
  useEffect(() => {
    pathnameRef.current = pathname
  }, [pathname])

  // Track OTA check state:
  // - hasCheckedOta: whether we've done the initial check
  // - hasPromptedOta: whether this check already surfaced an install prompt
  // - hasPromptedOtaWifiSetup: whether this check already surfaced the WiFi setup prompt
  // - pendingUpdate: cached update info to show when the user returns home
  const hasCheckedOta = useRef(false)
  const hasPromptedOta = useRef(false)
  const hasPromptedOtaWifiSetup = useRef(false)
  const pendingUpdate = useRef<{
    updates: string[]
    isDowngrade: boolean
  } | null>(null)
  // A check outlives its checker when the Root remounts on a live JS runtime (Android recreates the
  // activity). Its result must not reach the screen: the new checker offers the update itself.
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  // The offer this checker put on the sheet. A later check can find nothing to install, as when the
  // glasses reported their BES version only after the first check assumed an update: then it closes.
  // It also closes when the glasses disconnect.
  const shownOfferRef = useRef<{title: string; message: string} | null>(null)
  const offer = (title: string, message: string, buttons: AlertButton[]) => {
    const shown = {title, message}
    // A button pressed after the offer went stale (closed for a disconnect, or replaced by a newer
    // offer) does nothing: the update it offered may no longer apply to the glasses.
    const guardedButtons = buttons.map((button) => ({
      ...button,
      onPress: () => {
        if (shownOfferRef.current !== shown) {
          console.log("OTA: button pressed on a stale update offer - ignoring it")
          return
        }
        shownOfferRef.current = null
        if (!areGlassesConnectedNow()) {
          console.log("OTA: button pressed on the update offer after the glasses disconnected - ignoring it")
          return
        }
        button.onPress?.()
      },
    }))
    const offered = offerUpdateOnSheet(mountedRef.current, title, message, guardedButtons)
    if (offered) shownOfferRef.current = shown
    return offered
  }

  // Bumped when the OTA manifest changes server-side; re-arms the main check
  // effect the same way a fresh glasses connection does.
  const [manifestGeneration, setManifestGeneration] = useState(0)
  const manifestBaselineRef = useRef<{url: string; body: string} | null>(null)

  // Reset OTA check flag when glasses disconnect (allows fresh check on reconnect)
  useEffect(() => {
    if (!glassesConnected) {
      // Always clear pendingUpdate on disconnect - it may be stale after OTA completes
      if (pendingUpdate.current) {
        console.log("OTA: Glasses disconnected - clearing pendingUpdate")
        pendingUpdate.current = null
      }
      if (hasCheckedOta.current) {
        console.log("OTA: Glasses disconnected - resetting check flag for next connection")
        hasCheckedOta.current = false
      }
      hasPromptedOta.current = false
      hasPromptedOtaWifiSetup.current = false
      // The offer on the sheet was for the glasses that just left: close it. The check on the next
      // connection offers the update again if it still applies.
      const shown = shownOfferRef.current
      if (shown) {
        console.log("OTA: Glasses disconnected - closing the update offer")
        dismissAlert(shown.title, shown.message)
        shownOfferRef.current = null
      }
      // Clear MTK session flag on disconnect (glasses rebooted, new version now active)
      const mtkWasUpdated = engine.ota.snapshot().mtkUpdatedThisSession
      if (mtkWasUpdated) {
        console.log("OTA: Clearing MTK session flag - glasses disconnected (likely rebooted)")
        engine.ota.markMtkUpdatedThisSession(false)
      }
    }
  }, [glassesConnected])

  // Track build/firmware versions to clear stale pendingUpdate when an update is applied
  const lastKnownVersionsRef = useRef<{build: string | null; mtk: string | null; bes: string | null}>({
    build: null,
    mtk: null,
    bes: null,
  })
  useEffect(() => {
    const last = lastKnownVersionsRef.current
    let versionChanged = false

    // Check if any version changed from what we knew
    if (buildNumber && last.build && last.build !== buildNumber) {
      console.log(`OTA: Build number changed from ${last.build} to ${buildNumber}`)
      versionChanged = true
    }
    if (mtkFirmwareVersion && last.mtk && last.mtk !== mtkFirmwareVersion) {
      console.log(`OTA: MTK firmware changed from ${last.mtk} to ${mtkFirmwareVersion}`)
      versionChanged = true
      // The MTK update it waited for has booted, even when the app never saw the glasses
      // disconnect while they restarted: the next MTK change is offered again.
      engine.ota.markMtkUpdatedThisSession(false)
    }
    if (besFirmwareVersion && last.bes && last.bes !== besFirmwareVersion) {
      console.log(`OTA: BES firmware changed from ${last.bes} to ${besFirmwareVersion}`)
      versionChanged = true
    }

    if (versionChanged) {
      console.log("OTA: Version changed - clearing stale pendingUpdate and resetting check flag")
      pendingUpdate.current = null
      hasCheckedOta.current = false
      hasPromptedOta.current = false
      hasPromptedOtaWifiSetup.current = false
    }

    // Update tracked versions
    if (buildNumber) last.build = buildNumber
    if (mtkFirmwareVersion) last.mtk = mtkFirmwareVersion
    if (besFirmwareVersion) last.bes = besFirmwareVersion
  }, [buildNumber, mtkFirmwareVersion, besFirmwareVersion])

  // Watch the OTA manifest for server-side changes while glasses stay connected.
  // The baseline is the manifest body the last completed check actually fetched
  // (set in the main check effect below), so the watcher can never disagree with
  // what was prompted on; polls do nothing until the first check completes. A
  // later difference in content resets the per-connection check latches and
  // bumps manifestGeneration so the main check effect runs again and surfaces
  // the same prompt flow as a fresh connection.
  useEffect(() => {
    if (!glassesConnected || !buildNumber) {
      manifestBaselineRef.current = null
      return
    }
    if (otaSnapshot.inProgress) {
      // Pause polling during an install but keep the baseline: a manifest edit
      // made during the install window must still re-arm the prompt if the
      // install ends without a disconnect (failed/abandoned session).
      return
    }
    const features: Capabilities = getModelCapabilities(defaultWearable)
    if (!features?.hasOta) {
      return
    }

    let cancelled = false
    const pollManifest = async () => {
      if (!manifestBaselineRef.current) return // no completed check yet to compare against
      const url = engine.ota.snapshot().manifestUrl
      if (!url) return
      const versionJson = await fetchVersionInfo(url)
      if (cancelled || !versionJson) return
      // Re-read after the await: a check completing mid-fetch refreshes the baseline.
      const baseline = manifestBaselineRef.current
      if (!baseline) return
      const body = JSON.stringify(versionJson)
      if (baseline.url === url && baseline.body === body) return

      console.log("OTA: manifest changed on server - re-arming update check")
      manifestBaselineRef.current = {url, body}
      pendingUpdate.current = null
      hasCheckedOta.current = false
      hasPromptedOta.current = false
      hasPromptedOtaWifiSetup.current = false
      setManifestGeneration((generation) => generation + 1)
    }

    const intervalId = BgTimer.setInterval(() => void pollManifest(), MANIFEST_POLL_INTERVAL_MS)
    return () => {
      cancelled = true
      BgTimer.clearInterval(intervalId)
    }
  }, [glassesConnected, buildNumber, otaSnapshot.inProgress, defaultWearable])

  // Show pending update alert when user navigates back to /home.
  const wasAwayFromHomeRef = useRef(false)
  useEffect(() => {
    if (pathname !== "/home") {
      wasAwayFromHomeRef.current = true
      return
    }
    const pending = pendingUpdate.current
    if (!pending) return
    const returnedHome = wasAwayFromHomeRef.current

    if (!glassesConnected) return
    if (hasPromptedOta.current) return

    // Last-moment imperative check: reactive glassesConnected can be stale if
    // disconnect and navigation happen in the same render cycle.
    if (!areGlassesConnectedNow()) return
    const currentOtaSnapshot = engine.ota.snapshot()
    if (!currentOtaSnapshot.wifiStatusKnown && currentOtaSnapshot.hotspotOtaVersion !== 1) return
    wasAwayFromHomeRef.current = false
    const promptAction = getPendingUpdatePromptAction(
      returnedHome,
      currentOtaSnapshot.wifiStatusKnown,
      currentOtaSnapshot.wifiConnected,
      currentOtaSnapshot.hotspotOtaVersion === 1,
    )
    if (!promptAction) return

    const deviceName = defaultWearable || "Glasses"
    const updateCount = pending.updates.length
    const isDowngrade = pending.isDowngrade
    const updateList = componentList(pending.updates)
    const updateMessage = isDowngrade
      ? translate("ota:downgradeDescriptionShort") + (superMode ? ` (${updateList})` : "")
      : superMode
        ? `Updates available: ${updateList}`
        : updateCount === 1
          ? "1 update available"
          : `${updateCount} updates available`

    if (promptAction === "wifi_setup") {
      if (hasPromptedOtaWifiSetup.current) return
      console.log("OTA: User returned home with a pending update but no glasses WiFi - prompting WiFi setup")
      const offered = offer(
        translate(isDowngrade ? "ota:downgradeAvailable" : "ota:updateAvailable", {deviceName}),
        `${updateMessage}\n\nConnect your ${deviceName} to WiFi to install.`,
        [
          {
            text: translate("ota:updateLater"),
            style: "cancel",
            onPress: () => {
              pendingUpdate.current = null
              hasPromptedOtaWifiSetup.current = false
            },
          },
          {text: translate("ota:setupWifi"), onPress: () => push("/wifi/scan")},
        ],
      )
      if (offered) hasPromptedOtaWifiSetup.current = true
      else wasAwayFromHomeRef.current = true
      return
    }

    console.log("OTA: User returned to home with pending update - showing install alert")
    const offered = offer(
      translate(isDowngrade ? "ota:downgradeAvailable" : "ota:updateAvailable", {deviceName}),
      updateMessage,
      [
        {text: translate("ota:updateLater"), style: "cancel"},
        {text: translate("ota:install"), onPress: () => push("/ota/check-for-updates")},
      ],
    )
    if (!offered) {
      wasAwayFromHomeRef.current = true
      return
    }
    pendingUpdate.current = null
    hasPromptedOta.current = true
    hasPromptedOtaWifiSetup.current = false
  }, [
    pathname,
    glassesConnected,
    glassesWifiConnected,
    glassesWifiStatusKnown,
    hotspotOtaSupported,
    defaultWearable,
    superMode,
    push,
  ])

  // Main OTA check effect
  useEffect(() => {
    // Log every effect run with full state for debugging
    // console.log(
    //   `OTA: effect triggered - pathname: ${pathname}, hasChecked: ${hasCheckedOta.current}, connected: ${glassesConnected}, build: ${buildNumber}`,
    // )

    // only check if we're on the home screen:
    if (pathname !== "/home") {
      return
    }

    // OTA check (only for glasses supported by the ASG OTA flow)
    if (hasCheckedOta.current) {
      // console.log("OTA: check skipped - already checked this session")
      return
    }
    if (!glassesConnected || !buildNumber) {
      // console.log(`OTA: check skipped - missing data (connected: ${glassesConnected}, build: ${buildNumber})`)
      return
    }

    const features: Capabilities = getModelCapabilities(defaultWearable)
    if (!features?.hasOta) {
      // console.log("OTA: check skipped - device doesn't support ASG OTA")
      return
    }

    // Ask the glasses for their complete version report rather than reading whatever pieces
    // have arrived: the request waits for every piece, with the SDK's deadline.
    console.log(`OTA: check starting (manifest generation ${manifestGeneration})`)
    hasCheckedOta.current = true // Mark as checked to prevent duplicate checks
    engine.ota
      .checkForUpdates({
        waitForBuildNumberMs: 0,
        waitForBesVersionMs: 5000,
        waitForMtkVersionMs: 0,
        refreshVersionInfo: true,
      })
      .then(
        ({
          updateAvailable,
          updates,
          isApkDowngrade,
          skippedReason,
          manifestUrl,
          manifestBody,
          hasCheckCompleted,
        }) => {
          if (!mountedRef.current) {
            console.log("OTA: check finished after its checker unmounted - dropping the result")
            return
          }
          if (skippedReason) {
            console.log(`OTA: check skipped - ${skippedReason}`)
            return
          }
          // Baseline the manifest watcher on exactly what this check fetched,
          // so later polls only re-arm for content the check has not seen.
          if (manifestUrl && manifestBody) {
            manifestBaselineRef.current = {url: manifestUrl, body: manifestBody}
          }
          console.log(
            `OTA: check completed - updateAvailable: ${updateAvailable}, updates: ${updates?.join(", ") || "none"}`,
          )

          // The engine's verdict: a Mentra Live 2 system-only manifest (no ASG client entry, as a
          // PR that rebuilds the system publishes) is an update too.
          if (!updateAvailable) {
            console.log("OTA: check result: No updates available")
            // Only a check that compared versions shows there is nothing to install. One that couldn't
            // fetch the manifest proves nothing: its offer stays.
            const shown = shownOfferRef.current
            if (shown && hasCheckCompleted) {
              console.log("OTA: glasses are up to date - closing the earlier update offer")
              dismissAlert(shown.title, shown.message)
              shownOfferRef.current = null
            }
            return
          }

          // Verify glasses are still connected before showing alert
          const currentlyConnected = areGlassesConnectedNow()
          if (!currentlyConnected) {
            console.log("OTA: update found but glasses disconnected - skipping alert")
            return
          }
          if (hasPromptedOta.current) {
            console.log("OTA: update found but prompt already shown - skipping duplicate alert")
            return
          }

          // Only show update alert on the homepage - user may have navigated away during async check
          if (pathnameRef.current !== "/home") {
            console.log(`OTA: update found but not on homepage (${pathnameRef.current}) - caching for later`)
            pendingUpdate.current = {updates, isDowngrade: isApkDowngrade}
            return
          }

          const deviceName = defaultWearable || "Glasses"
          // Super mode shows technical details (APK, MTK, BES), normal mode shows simple count
          const updateCount = updates.length
          const updateList = componentList(updates)
          const updateMessage = isApkDowngrade
            ? translate("ota:downgradeDescriptionShort") + (superMode ? ` (${updateList})` : "")
            : superMode
              ? `Updates available: ${updateList}`
              : updateCount === 1
                ? "1 update available"
                : `${updateCount} updates available`

          pendingUpdate.current = {updates, isDowngrade: isApkDowngrade}

          const currentOtaSnapshot = engine.ota.snapshot()
          if (!currentOtaSnapshot.wifiStatusKnown && currentOtaSnapshot.hotspotOtaVersion !== 1) {
            console.log("OTA: Update available but glasses Wi-Fi status is not known yet - caching for later")
            wasAwayFromHomeRef.current = true
            return
          }
          if (currentOtaSnapshot.wifiConnected || currentOtaSnapshot.hotspotOtaVersion === 1) {
            console.log(
              `OTA: Update available and ${
                currentOtaSnapshot.wifiConnected ? "glasses are on WiFi" : "hotspot OTA is supported"
              } - prompting install`,
            )
            const offered = offer(
              translate(isApkDowngrade ? "ota:downgradeAvailable" : "ota:updateAvailable", {deviceName}),
              updateMessage,
              [
                {text: translate("ota:updateLater"), style: "cancel"},
                {text: translate("ota:install"), onPress: () => push("/ota/check-for-updates")},
              ],
            )
            if (!offered) {
              wasAwayFromHomeRef.current = true
              return
            }
            pendingUpdate.current = null
            hasPromptedOta.current = true
            hasPromptedOtaWifiSetup.current = false
            return
          }

          // No WiFi path: prompt user to connect/setup WiFi.
          if (hasPromptedOtaWifiSetup.current) {
            console.log("OTA: WiFi setup prompt already shown for pending update - skipping duplicate")
            return
          }
          console.log("OTA: Update available and glasses are not on WiFi - prompting WiFi setup")
          const wifiMessage =
            superMode && !isApkDowngrade
              ? `Updates available: ${updateList}\n\nConnect your ${deviceName} to WiFi to install.`
              : `${updateMessage}\n\nConnect your ${deviceName} to WiFi to install.`
          const offered = offer(
            translate(isApkDowngrade ? "ota:downgradeAvailable" : "ota:updateAvailable", {deviceName}),
            wifiMessage,
            [
              {
                text: translate("ota:updateLater"),
                style: "cancel",
                onPress: () => {
                  pendingUpdate.current = null // Clear pending on dismiss
                  hasPromptedOtaWifiSetup.current = false
                },
              },
              {text: translate("ota:setupWifi"), onPress: () => push("/wifi/scan")},
            ],
          )
          if (offered) hasPromptedOtaWifiSetup.current = true
          else wasAwayFromHomeRef.current = true
        },
      )
      .catch((error) => {
        console.log(`OTA: check failed with error: ${error?.message || error}`)
      })
  }, [
    glassesConnected,
    buildNumber,
    mtkFirmwareVersion,
    besFirmwareVersion,
    glassesWifiConnected,
    glassesWifiStatusKnown,
    hotspotOtaSupported,
    defaultWearable,
    pathname,
    push,
    superMode,
    manifestGeneration,
  ])

  return null
}
