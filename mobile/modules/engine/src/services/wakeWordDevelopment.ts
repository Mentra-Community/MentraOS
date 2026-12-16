import {SETTINGS, useSettingsStore} from "../stores/settings"

import {packageNameOfApp} from "./miniappAppId"
import {systemMiniappDevelopmentAvailable} from "./systemMiniappDevelopment"

/**
 * Wake-word developer settings, honored only by the dev app and `__DEV__` builds (the same gate as system miniapp
 * development):
 * - `wake_word_handler_package`: the one package whose miniapp alone receives `detected` events.
 * - `wake_word_keywords`: the spotter's keywords.txt, replacing the built-in list, so boost and threshold can be tuned
 *   on a phone without a rebuild.
 * - `wake_word_classic`: wake on the sherpa-onnx keyword spotter alone, without the Hey Mentra model confirming.
 */

export type WakeWordEngine = "verified" | "classic"

/**
 * The engine native runs: the spotter with the Hey Mentra model confirming ("verified"), unless the
 * `wake_word_classic` developer setting asks for the spotter alone.
 */
export function wakeWordEngine(): WakeWordEngine {
  const classic = useSettingsStore.getState().getSetting(SETTINGS.wake_word_classic.key) === true
  return classic && systemMiniappDevelopmentAvailable() ? "classic" : "verified"
}

/** Call `onChange` whenever the `wake_word_classic` setting changes. Returns the unsubscribe. */
export function onWakeWordEngineChange(onChange: () => void): () => void {
  return useSettingsStore.subscribe(
    (state) => state.getSetting(SETTINGS.wake_word_classic.key) as unknown,
    () => onChange(),
  )
}

function stringSetting(key: string): string | null {
  const value = useSettingsStore.getState().getSetting(key)
  if (typeof value !== "string" || !value.trim()) return null
  if (!systemMiniappDevelopmentAvailable()) return null
  return value.trim()
}

/** The package named by `wake_word_handler_package`, or null when detections go to every subscriber. */
export function wakeWordHandlerPackage(): string | null {
  return stringSetting(SETTINGS.wake_word_handler_package.key)
}

/** Whether `appId` (any build of a package: `<pkg>`, `<pkg>@dev`, `<pkg>@local`) belongs to `handler`. */
export function isWakeWordHandler(appId: string, handler: string): boolean {
  return packageNameOfApp(appId) === handler
}

/** The keywords.txt text the `wake_word_keywords` setting names (one keyword per line), or null for the built-in list. */
export function wakeWordKeywordsOverride(): string | null {
  const text = stringSetting(SETTINGS.wake_word_keywords.key)
  if (!text) return null
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  return lines.length > 0 ? lines.join("\n") : null
}

/** Call `onChange` whenever the `wake_word_keywords` setting changes. Returns the unsubscribe. */
export function onWakeWordKeywordsChange(onChange: () => void): () => void {
  return useSettingsStore.subscribe(
    (state) => state.getSetting(SETTINGS.wake_word_keywords.key) as unknown,
    () => onChange(),
  )
}
