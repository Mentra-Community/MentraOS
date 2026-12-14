import {languageNames} from "@mentra/miniapp"

export interface Language {
  code: string
  name: string
  nativeName: string
  flag: string
}

const LISTED: Array<{code: string; flag: string}> = [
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
  {code: "en", flag: "🇺🇸"},
  {code: "et", flag: "🇪🇪"},
  {code: "fi", flag: "🇫🇮"},
  {code: "fr", flag: "🇫🇷"},
  {code: "gl", flag: "🇪🇸"},
  {code: "de", flag: "🇩🇪"},
  {code: "el", flag: "🇬🇷"},
  {code: "gu", flag: "🇮🇳"},
  {code: "he", flag: "🇮🇱"},
  {code: "hi", flag: "🇮🇳"},
  {code: "hu", flag: "🇭🇺"},
  {code: "id", flag: "🇮🇩"},
  {code: "it", flag: "🇮🇹"},
  {code: "ja", flag: "🇯🇵"},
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
export const AVAILABLE_LANGUAGES: Language[] = LISTED.map(({code, flag}) => ({
  code,
  flag,
  ...(languageNames(code) ?? {name: code, nativeName: code}),
})).sort((a, b) => a.name.localeCompare(b.name))

export function getLanguageName(code: string): string {
  return AVAILABLE_LANGUAGES.find((l) => l.code === code)?.name || code
}

export function searchLanguages(query: string): Language[] {
  const lowerQuery = query.toLowerCase()
  return AVAILABLE_LANGUAGES.filter(
    (l) => l.name.toLowerCase().includes(lowerQuery) || l.code.toLowerCase().includes(lowerQuery),
  )
}

export function getAvailableHints(primaryLanguage: string): Language[] {
  // Return all languages except the primary language for use as hints
  return AVAILABLE_LANGUAGES.filter((l) => l.code !== primaryLanguage)
}

export function getFlagEmoji(code: string): string {
  return AVAILABLE_LANGUAGES.find((l) => l.code === code)?.flag || "🏳️"
}

/** The listed language for a BCP-47 tag ("es-ES" -> Spanish), if any. */
export function listedLanguage(tag: string | null | undefined): Language | undefined {
  if (!tag) return undefined
  return AVAILABLE_LANGUAGES.find((l) => l.code === tag) ?? AVAILABLE_LANGUAGES.find((l) => l.code === tag.split("-")[0])
}

/**
 * How "auto" shows: "Same as my language", with the person's language from the Mentra App as its flag and detail, named in
 * its own language as the Mentra App's Language page names it. A
 * Mentra App that sends none leaves recognition to the platform, so there is no language to name.
 */
export function myLanguageChoice(myLanguage: string | null | undefined): {flag: string; label: string; detail?: string} {
  const mine = listedLanguage(myLanguage)
  if (!myLanguage) return {flag: "🏳️", label: "Same as my language"}
  return {
    flag: mine?.flag ?? "🏳️",
    label: "Same as my language",
    detail: mine ? mine.nativeName : myLanguage,
  }
}
