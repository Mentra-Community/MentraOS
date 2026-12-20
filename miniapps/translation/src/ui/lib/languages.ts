import {languageNames} from "@mentra/miniapp"

export interface Language {
  code: string
  name: string
  nativeName: string
  flag: string
}

/**
 * Soniox supports transcription and translation between every pair in this
 * 60-language set. Keep the picker complete: the previous local-miniapp port
 * accidentally replaced the provider-backed list with only 11 popular
 * languages (later 12 when Vietnamese was added).
 */
const LISTED: Array<{code: string; flag: string}> = [
  {code: "en", flag: "🇺🇸"},
  {code: "de", flag: "🇩🇪"},
  {code: "fr", flag: "🇫🇷"},
  {code: "ja", flag: "🇯🇵"},
  {code: "af", flag: "🇿🇦"},
  {code: "sq", flag: "🇦🇱"},
  {code: "ar", flag: "🇸🇦"},
  {code: "az", flag: "🇦🇿"},
  {code: "eu", flag: "🇪🇸"},
  {code: "be", flag: "🇧🇾"},
  {code: "bn", flag: "🇧🇩"},
  {code: "bs", flag: "🇧🇦"},
  {code: "bg", flag: "🇧🇬"},
  {code: "ca", flag: "🇪🇸"},
  {code: "zh", flag: "🇨🇳"},
  {code: "hr", flag: "🇭🇷"},
  {code: "cs", flag: "🇨🇿"},
  {code: "da", flag: "🇩🇰"},
  {code: "nl", flag: "🇳🇱"},
  {code: "et", flag: "🇪🇪"},
  {code: "fi", flag: "🇫🇮"},
  {code: "gl", flag: "🇪🇸"},
  {code: "el", flag: "🇬🇷"},
  {code: "gu", flag: "🇮🇳"},
  {code: "he", flag: "🇮🇱"},
  {code: "hi", flag: "🇮🇳"},
  {code: "hu", flag: "🇭🇺"},
  {code: "id", flag: "🇮🇩"},
  {code: "it", flag: "🇮🇹"},
  {code: "kn", flag: "🇮🇳"},
  {code: "kk", flag: "🇰🇿"},
  {code: "ko", flag: "🇰🇷"},
  {code: "lv", flag: "🇱🇻"},
  {code: "lt", flag: "🇱🇹"},
  {code: "mk", flag: "🇲🇰"},
  {code: "ms", flag: "🇲🇾"},
  {code: "ml", flag: "🇮🇳"},
  {code: "mr", flag: "🇮🇳"},
  {code: "no", flag: "🇳🇴"},
  {code: "fa", flag: "🇮🇷"},
  {code: "pl", flag: "🇵🇱"},
  {code: "pt", flag: "🇵🇹"},
  {code: "pa", flag: "🇮🇳"},
  {code: "ro", flag: "🇷🇴"},
  {code: "ru", flag: "🇷🇺"},
  {code: "sr", flag: "🇷🇸"},
  {code: "sk", flag: "🇸🇰"},
  {code: "sl", flag: "🇸🇮"},
  {code: "es", flag: "🇪🇸"},
  {code: "sw", flag: "🇰🇪"},
  {code: "sv", flag: "🇸🇪"},
  {code: "tl", flag: "🇵🇭"},
  {code: "ta", flag: "🇮🇳"},
  {code: "te", flag: "🇮🇳"},
  {code: "th", flag: "🇹🇭"},
  {code: "tr", flag: "🇹🇷"},
  {code: "uk", flag: "🇺🇦"},
  {code: "ur", flag: "🇵🇰"},
  {code: "vi", flag: "🇻🇳"},
  {code: "cy", flag: "🏴󠁧󠁢󠁷󠁬󠁳󠁿"},
]

/** The listed languages, named from the platform's registry (`languageNames`): in English and in their own language. */
const named = LISTED.map(({code, flag}) => ({code, flag, ...(languageNames(code) ?? {name: code, nativeName: code})}))

/** The preferred targets first (English, German, French, Japanese), then the rest by name. */
export const TARGET_LANGUAGES: Language[] = [...named.slice(0, 4), ...named.slice(4).sort((a, b) => a.name.localeCompare(b.name))]

/**
 * Look up a language by code. Accepts both bare codes ("es") and BCP-47 tags
 * ("es-ES", "en-US") — the primary subtag is matched, so target languages that
 * arrive canonicalized (e.g. from the translation subscription) still resolve
 * to a flag and name instead of falling back to the raw code + white flag.
 */
function findLanguage(code: string): Language | undefined {
  const primary = (code ?? "").split("-")[0].toLowerCase()
  return TARGET_LANGUAGES.find((l) => l.code === primary)
}

export function getLanguageName(code: string): string {
  return findLanguage(code)?.name || code
}

export function getFlagEmoji(code: string): string {
  return findLanguage(code)?.flag || "🏳️"
}

/** The listed language for a BCP-47 tag ("es-ES" -> Spanish), if any. */
export function listedLanguage(tag: string | null | undefined): Language | undefined {
  if (!tag) return undefined
  return TARGET_LANGUAGES.find((l) => l.code === tag) ?? TARGET_LANGUAGES.find((l) => l.code === tag.split("-")[0])
}

/**
 * How the default target shows: the name of the person's language from the Mentra App (which follows the phone's
 * language), as the language list names it, so the default is that language's row in the list and not a separate choice.
 */
export function myLanguageChoice(myLanguage: string | null | undefined): {
  flag: string
  label: string
  detail: string
  code?: string
} {
  const mine = listedLanguage(myLanguage ?? "en")
  if (!mine) return {flag: "🏳️", label: myLanguage ?? "", detail: ""}
  return {flag: mine.flag, label: mine.name, detail: mine.nativeName ?? "", code: mine.code}
}
