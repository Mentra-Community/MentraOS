/**
 * The person's preferred language: one answer for the Mentra App, its speech and every miniapp (OS-2239).
 *
 * The `preferred_language` setting holds a registry tag, or is empty to follow the phone's language. It always
 * resolves to a tag of the platform's language registry, so miniapps and the cloud only ever see valid values.
 */

import {toTranscriptionLanguage, type TranscriptionLanguage} from "@mentra/cloud-protocol/languages"

import {SETTINGS, useSettingsStore} from "../stores/settings"

export const FALLBACK_LANGUAGE: TranscriptionLanguage = "en-US"

/** The registry tag for a BCP-47 locale ("es-MX", "uk-UA", "zh-Hans-CN"), or null when the registry lacks it. */
export function registryLanguage(tag: string | null | undefined): TranscriptionLanguage | null {
  if (!tag) return null
  return toTranscriptionLanguage(tag) ?? toTranscriptionLanguage(tag.split(/[-_]/)[0])
}

/** The phone's language as the system reports it to JavaScript (Hermes reads the device locale). */
export function phoneLanguage(): TranscriptionLanguage {
  let locale = ""
  try {
    locale = Intl.DateTimeFormat().resolvedOptions().locale
  } catch {
    // No Intl: the fallback below.
  }
  return registryLanguage(locale) ?? FALLBACK_LANGUAGE
}

/** The person's language: the setting when it names one, otherwise the phone's. */
export function preferredLanguage(): TranscriptionLanguage {
  return registryLanguage(useSettingsStore.getState().getSetting(SETTINGS.preferred_language.key)) ?? phoneLanguage()
}

/** Call `listener` with the new language whenever the person's language changes. */
export function onPreferredLanguageChange(listener: (language: TranscriptionLanguage) => void): () => void {
  let last = preferredLanguage()
  return useSettingsStore.subscribe(
    (state) => state.getSetting(SETTINGS.preferred_language.key),
    () => {
      const next = preferredLanguage()
      if (next === last) return
      last = next
      listener(next)
    },
  )
}
