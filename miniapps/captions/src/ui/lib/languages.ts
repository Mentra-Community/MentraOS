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

/**
 * How "auto" shows: Auto detect, the choice that names no language, so Captions captions whichever one is spoken, and
 * follows a person who switches between languages.
 */
export const AUTO_DETECT = {flag: "🌐", label: "Auto detect", detail: "Any language spoken"} as const
