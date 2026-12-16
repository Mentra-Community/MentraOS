import {SETTINGS, useSettingsStore} from "../stores/settings"

import {isDevelopmentApp, packageNameOfApp} from "./miniappAppId"

/** The dev app's application id (app.config.ts, `VARIANTS.dev`). */
const DEV_APP_ID = "com.mentra.mentra.dev"

const loggedApps = new Set<string>()

/** Whether this build honors system miniapp development: the dev app and `__DEV__` builds only. */
export function systemMiniappDevelopmentAvailable(): boolean {
  if ((globalThis as {__DEV__?: boolean}).__DEV__ === true) return true
  try {
    // Loaded here, not at the top: only a build that has the setting on asks.
    const Application = require("expo-application") as typeof import("expo-application")
    return Application.applicationId === DEV_APP_ID
  } catch {
    return false
  }
}

/**
 * System miniapp development, a developer setting: the dev-server build (`<pkg>@dev` or `<pkg>@local`) of the one
 * package named in `system_miniapp_dev_package` is a system caller on this phone. Only the dev app and `__DEV__`
 * builds honor it; every other build, and every other app id, is unaffected.
 */
export function isSystemDevelopmentApp(appId: string): boolean {
  if (!isDevelopmentApp(appId)) return false
  const named = useSettingsStore.getState().getSetting(SETTINGS.system_miniapp_dev_package.key)
  if (typeof named !== "string" || !named.trim() || packageNameOfApp(appId) !== named.trim()) return false
  if (!systemMiniappDevelopmentAvailable()) return false
  if (!loggedApps.has(appId)) {
    loggedApps.add(appId)
    console.log(`system development mode: treating ${appId} as a system miniapp`)
  }
  return true
}
