import {SUPPORTED_LANGUAGE_HINTS, languageCode, languageNames} from "@mentra/engine-host-internal"

export {languageCode}

/** A registry tag's or code's language, named in that language ("uk-UA" -> "Українська"); the tag itself when unknown. */
export function languageName(tag: string): string {
  return languageNames(tag)?.nativeName ?? tag
}

/** Every language the platform offers, as bare codes, sorted by name. */
export function languagesByName(): string[] {
  return [...SUPPORTED_LANGUAGE_HINTS].sort((a, b) => languageName(a).localeCompare(languageName(b)))
}
