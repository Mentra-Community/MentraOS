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

/** Text as a search compares it: lowercase, without accents ("Español" -> "espanol"). */
const folded = (text: string) => text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()

/** Whether a search finds any of these texts, ignoring case and accents; an empty search finds everything. */
export function searchFinds(query: string, texts: (string | undefined)[]): boolean {
  const wanted = folded(query.trim())
  return !wanted || texts.some((text) => text !== undefined && folded(text).includes(wanted))
}

/** Whether a search finds a language by its own name or its English name ("espa" and "span" both find Español). */
export function searchFindsLanguage(query: string, tag: string): boolean {
  const names = languageNames(tag)
  return searchFinds(query, [names?.nativeName, names?.name])
}
