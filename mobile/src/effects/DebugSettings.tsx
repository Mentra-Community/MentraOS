import CrustModule, {type DebugSettingsEvent} from "@mentra/crust"
import {DEBUG_SETTING_KEYS, engine} from "@mentra/engine"
import {useEffect} from "react"
import {Platform} from "react-native"

/** The debug settings this app holds now. */
export function heldDebugSettings(): Record<string, unknown> {
  return Object.fromEntries(DEBUG_SETTING_KEYS.map((key) => [key, engine.settings.get(key) ?? null]))
}

/**
 * Makes the app's debug settings exactly `json`, a document of debug setting keys to values: a key it leaves out goes
 * back to its default. A document naming any other key changes nothing. Returns the debug settings now held, or why not.
 */
export async function provideDebugSettings(json: string): Promise<{held: Record<string, unknown>} | {error: string}> {
  let document: unknown
  try {
    document = JSON.parse(json)
  } catch {
    return {error: "the json extra is not JSON"}
  }
  if (!document || typeof document !== "object" || Array.isArray(document)) {
    return {error: "the json extra is not an object"}
  }
  const values = document as Record<string, unknown>
  const others = Object.keys(values).filter((key) => !DEBUG_SETTING_KEYS.includes(key))
  if (others.length) return {error: `not debug settings: ${others.join(", ")}`}
  for (const key of DEBUG_SETTING_KEYS) {
    const value = key in values ? values[key] : engine.settings.descriptor(key)!.defaultValue()
    const saved = await engine.settings.set(key, value, false)
    if (saved.is_error()) return {error: `${key}: ${saved.error.message}`}
  }
  return {held: heldDebugSettings()}
}

/** Android: the debug settings a test run provides over adb (Crust's DebugSettingsReceiver), held without the screens. */
export function DebugSettings() {
  useEffect(() => {
    if (Platform.OS !== "android") return
    const subscription = CrustModule.addListener("debug_settings", (event: DebugSettingsEvent) => {
      void provideDebugSettings(event.json)
        .catch((error: unknown) => ({error: String(error)}))
        .then((result) => {
          const held = "held" in result ? JSON.stringify(result.held) : null
          console.log(`DEBUG_SETTINGS: ${held ?? ("error" in result ? result.error : "")}`)
          CrustModule.answerDebugSettings(event.id, held, "error" in result ? result.error : null)
        })
    })
    return () => subscription.remove()
  }, [])
  return null
}
