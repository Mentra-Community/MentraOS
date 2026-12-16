import Crust from "@mentra/crust"
import type {PhoneWifiEnableResult} from "@mentra/miniapp"
import NetInfo from "@react-native-community/netinfo"
import {AppState, Linking, Platform} from "react-native"
import WifiManager from "react-native-wifi-reborn"

import {translate} from "@/i18n"
import {completePhoneWifiPrompt, getPhoneWifiPrompt, requestPhoneWifiPrompt} from "./phoneWifiPrompt"

/** Read the radio directly on Android; NetInfo's cached isWifiEnabled can be stale. */
export async function isPhoneWifiEnabled(): Promise<boolean | null> {
  if (Platform.OS === "android") return WifiManager.isEnabled()
  if (Platform.OS === "ios") {
    const state = await NetInfo.refresh()
    return state.type === "wifi" && state.isConnected === true ? true : null
  }
  return null
}

type WifiSettingsTarget = "panel" | "settings"

/**
 * How "Turn on Wi-Fi" works on this phone. Below Android 10 (API 29) apps may switch Wi-Fi on with
 * no UI. From 10 on that is refused, and the Wi-Fi panel is the only sanctioned way: Mentra opens
 * it and closes it the moment the radio reads on. iOS has no API either, so Settings it is.
 */
export function phoneWifiEnableStrategy(
  os: string = Platform.OS,
  apiLevel: number = Number(Platform.Version),
): "silent" | "panel" | "settings" {
  if (os !== "android") return "settings"
  return apiLevel < 29 ? "silent" : "panel"
}

/** How often the radio is read while the sheet or the Wi-Fi panel is open. */
const WIFI_POLL_MS = 500

/** Calls [onWifiOn] once the radio reads on (Wi-Fi turned on from the quick settings or the panel). */
function watchWifiOn(onWifiOn: () => void): () => void {
  let stopped = false
  const timer = setInterval(() => {
    void isPhoneWifiEnabled().then(
      (enabled) => {
        if (stopped || enabled !== true) return
        stop()
        onWifiOn()
      },
      () => {},
    )
  }, WIFI_POLL_MS)
  const stop = () => {
    stopped = true
    clearInterval(timer)
  }
  return stop
}

/** After a silent enable: the radio takes a moment to come up. */
async function waitForWifiOn(timeoutMs: number): Promise<boolean> {
  for (let waited = 0; ; waited += WIFI_POLL_MS) {
    if ((await isPhoneWifiEnabled().catch(() => null)) === true) return true
    if (waited >= timeoutMs) return false
    await new Promise((resolve) => setTimeout(resolve, WIFI_POLL_MS))
  }
}

async function openPhoneWifiSettings(): Promise<WifiSettingsTarget> {
  if (Platform.OS === "android") {
    if (phoneWifiEnableStrategy() === "panel") {
      try {
        await Crust.openWifiPanel()
        return "panel"
      } catch {
        // Some OEMs don't implement the panel. The full settings page is the fallback.
      }
    }
    await Linking.sendIntent("android.settings.WIFI_SETTINGS")
  } else {
    // iOS has no public URL for Wi-Fi settings. The prompt explains how to get
    // there from the app's Settings page. Avoid private App-prefs URLs.
    await Linking.openSettings()
  }
  return "settings"
}

/** Listen before launching Settings so a fast blur/resume cannot be missed. */
function visitWifiSettings(watchWifi = false): Promise<PhoneWifiEnableResult> {
  return new Promise((resolve, reject) => {
    let target: WifiSettingsTarget | undefined
    let sawBackground = false
    let sawBlur = false
    let active = AppState.currentState === "active"
    let focused = true
    let generation = 0
    let settled = false
    let checking = false
    let recheckTimer: ReturnType<typeof setTimeout> | undefined
    const subscriptions: {remove(): void}[] = []
    const cleanup = () => {
      settled = true
      stopWatching()
      clearTimeout(deadline)
      clearTimeout(recheckTimer)
      subscriptions.forEach((subscription) => subscription.remove())
    }
    const fail = (error: unknown) => {
      if (settled) return
      cleanup()
      reject(error)
    }
    const interrupted = () => {
      generation++
      clearTimeout(recheckTimer)
      checking = false
    }
    const hasReturned = () =>
      active && focused && (target === "panel" ? sawBlur || sawBackground : target === "settings" && sawBackground)
    const returned = () => {
      if (!hasReturned() || checking || settled) return
      checking = true
      const checkGeneration = generation
      // Let the radio state catch up to closing Android's settings panel.
      recheckTimer = setTimeout(() => {
        void isPhoneWifiEnabled().then(
          (enabled) => {
            if (settled || generation !== checkGeneration || !hasReturned()) return
            cleanup()
            resolve({enabled, cancelled: false})
          },
          (error: unknown) => {
            if (generation === checkGeneration) fail(error)
          },
        )
      }, 500)
    }
    subscriptions.push(
      AppState.addEventListener("change", (state) => {
        active = state === "active"
        // iOS inactive also means Control Center or a brief system interruption.
        if (state === "background") sawBackground = true
        if (active) returned()
        else interrupted()
      }),
    )
    if (Platform.OS === "android") {
      // An inline settings panel can only blur the Activity, without backgrounding it.
      subscriptions.push(
        AppState.addEventListener("blur", () => {
          focused = false
          sawBlur = true
          interrupted()
        }),
        AppState.addEventListener("focus", () => {
          focused = true
          returned()
        }),
      )
    }
    // Wi-Fi on while the panel (or Wi-Fi settings) is still open: close it, bring Mentra back, go on.
    const stopWatching = watchWifi
      ? watchWifiOn(() => {
          if (settled) return
          cleanup()
          if (Platform.OS === "android") void Crust.closeWifiPanel().catch(() => {})
          resolve({enabled: true, cancelled: false})
        })
      : () => {}
    const deadline = setTimeout(() => {
      if (settled) return
      cleanup()
      resolve({enabled: null, cancelled: true})
    }, 5 * 60_000)
    void openPhoneWifiSettings().then((openedTarget) => {
      target = openedTarget
      returned()
    }, fail)
  })
}

let promptInFlight = false

/**
 * Host overlay only: never clear miniapp foreground or send UI_CLOSE to a live call. `purpose:
 * "glasses-photos"` is the engine asking before a camera's photos fall back to Bluetooth: its own
 * title and reason, a Turn on Wi-Fi button and Not now.
 */
export async function requestPhoneWifiEnable(
  reason?: string,
  options: {purpose?: "glasses-photos"} = {},
): Promise<PhoneWifiEnableResult> {
  if (promptInFlight || AppState.currentState !== "active") {
    throw Object.assign(new Error("Phone Wi-Fi setup requires an available foreground host"), {code: "REQUEST_ABORTED"})
  }
  promptInFlight = true
  try {
    const enabled = await isPhoneWifiEnabled()
    if (enabled === true) return {enabled, cancelled: false}
    const photos = options.purpose === "glasses-photos"
    const actionLabel = translate(
      Platform.OS === "ios" ? "phoneWifi:openSettings" : photos ? "phoneWifi:turnOn" : "phoneWifi:openWifiSettings",
    )
    const strategy = phoneWifiEnableStrategy()
    const message = reason?.trim() || translate(photos ? "phoneWifi:photosReason" : "phoneWifi:reason")
    let stillOff = false
    for (;;) {
      const prompted = requestPhoneWifiPrompt({
        title: translate(stillOff ? "phoneWifi:stillOffTitle" : photos ? "phoneWifi:photosTitle" : "phoneWifi:title"),
        message: Platform.OS === "ios" ? `${message}\n\n${translate("phoneWifi:instructionsIos")}` : message,
        actionLabel,
        ...(photos ? {cancelLabel: translate("phoneWifi:notNow")} : {}),
        tone: stillOff ? "still-off" : "ask",
      })
      // Glasses photos are waiting: Wi-Fi turned on from the quick settings closes the sheet by itself.
      const promptId = getPhoneWifiPrompt()?.id
      let cameOn = false
      const stopWatching = photos
        ? watchWifiOn(() => {
            cameOn = true
            completePhoneWifiPrompt(false, promptId)
          })
        : () => {}
      const confirmed = await prompted.finally(stopWatching)
      if (cameOn) return {enabled: true, cancelled: false}
      if (!confirmed) return {enabled: false, cancelled: true}
      // Below Android 10: switch it on, no Settings, no network list.
      if (strategy === "silent" && (await Crust.enablePhoneWifi().catch(() => false))) {
        return {enabled: await waitForWifiOn(5000), cancelled: false}
      }
      const result = await visitWifiSettings(photos)
      if (result.cancelled || result.enabled == null) return result
      if (result.enabled) {
        return {enabled: true, cancelled: false}
      }
      stillOff = true
    }
  } finally {
    promptInFlight = false
  }
}
