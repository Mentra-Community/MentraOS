/**
 * @fileoverview The canonical language registry (issue 021, WP1).
 *
 * Single source of truth for every language value that crosses a layer
 * boundary: miniapp SDK types, miniapp UI pickers, engine validation, cloud
 * subscription validation, and STT provider config all derive from THIS
 * module. Per-miniapp mapping tables are banned; the captions bugbash
 * (OS-1746) traced directly to two hand-maintained registries disagreeing.
 *
 * Two vocabularies exist on purpose:
 *   - `TranscriptionLanguage`: BCP-47 tags ("en-US") used in subscriptions and
 *     stream keys. What a miniapp asks for.
 *   - `LanguageHint`: bare ISO 639-1 codes ("en") — the only format the STT
 *     provider (Soniox) accepts as language hints. Passing a BCP-47 tag kills
 *     the session with "Invalid language hint." (verified live 2026-07-21).
 *
 * Design doc: docs/issues/021-typed-language-subscriptions/README.md
 */

/**
 * Bare ISO 639-1 code -> canonical default BCP-47 tag. One entry per language
 * the platform offers. The key set doubles as the supported-hints list; the
 * value set doubles as the supported-subscription-tags list.
 *
 * Seeded from the 63 languages the captions UI offers (all Soniox stt-rt-v4
 * supported); regional variants beyond the default (e.g. "en-GB", "zh-TW",
 * "pt-PT") are listed in EXTRA_REGIONAL_TAGS below.
 */
const CANONICAL_TAG_BY_CODE = {
  af: "af-ZA",
  am: "am-ET",
  ar: "ar-AE",
  az: "az-AZ",
  be: "be-BY",
  bg: "bg-BG",
  bn: "bn-IN",
  bs: "bs-BA",
  ca: "ca-ES",
  cs: "cs-CZ",
  cy: "cy-GB",
  da: "da-DK",
  de: "de-DE",
  el: "el-GR",
  en: "en-US",
  es: "es-ES",
  et: "et-EE",
  eu: "eu-ES",
  fa: "fa-IR",
  fi: "fi-FI",
  fr: "fr-FR",
  gl: "gl-ES",
  gu: "gu-IN",
  he: "he-IL",
  hi: "hi-IN",
  hr: "hr-HR",
  hu: "hu-HU",
  hy: "hy-AM",
  id: "id-ID",
  it: "it-IT",
  ja: "ja-JP",
  ka: "ka-GE",
  kk: "kk-KZ",
  kn: "kn-IN",
  ko: "ko-KR",
  lt: "lt-LT",
  lv: "lv-LV",
  mk: "mk-MK",
  ml: "ml-IN",
  mr: "mr-IN",
  ms: "ms-MY",
  nb: "nb-NO",
  ne: "ne-NP",
  nl: "nl-NL",
  no: "nb-NO",
  pa: "pa-IN",
  pl: "pl-PL",
  pt: "pt-BR",
  ro: "ro-RO",
  ru: "ru-RU",
  sk: "sk-SK",
  sl: "sl-SI",
  sq: "sq-AL",
  sr: "sr-RS",
  sv: "sv-SE",
  sw: "sw-KE",
  ta: "ta-IN",
  te: "te-IN",
  th: "th-TH",
  tl: "fil-PH",
  tr: "tr-TR",
  uk: "uk-UA",
  ur: "ur-IN",
  vi: "vi-VN",
  zh: "zh-CN",
} as const;

/**
 * Regional variants accepted IN ADDITION to the canonical defaults above.
 * A tag listed here is a valid `TranscriptionLanguage` but is never produced
 * by bare-code canonicalization.
 */
const EXTRA_REGIONAL_TAGS = [
  "ar-EG",
  "ar-SA",
  "de-AT",
  "de-CH",
  "en-AU",
  "en-CA",
  "en-GB",
  "en-IN",
  "es-419",
  "es-MX",
  "es-US",
  "fr-CA",
  "nl-BE",
  "pt-PT",
  "zh-HK",
  "zh-TW",
] as const;

type CodeMap = typeof CANONICAL_TAG_BY_CODE;

/** Bare ISO 639-1 hint codes the STT provider accepts ("en", "fr", ...). */
export type LanguageHint = keyof CodeMap;

/** BCP-47 tags valid in transcription subscriptions and stream keys. */
export type TranscriptionLanguage =
  | CodeMap[LanguageHint]
  | (typeof EXTRA_REGIONAL_TAGS)[number];

/** Each language's English name and its name in that language ("uk": Ukrainian, Українська). */
const LANGUAGE_NAMES: Record<
  LanguageHint,
  { name: string; nativeName: string }
> = {
  af: { name: "Afrikaans", nativeName: "Afrikaans" },
  am: { name: "Amharic", nativeName: "አማርኛ" },
  ar: { name: "Arabic", nativeName: "العربية" },
  az: { name: "Azerbaijani", nativeName: "Azərbaycan" },
  be: { name: "Belarusian", nativeName: "Беларуская" },
  bg: { name: "Bulgarian", nativeName: "Български" },
  bn: { name: "Bengali", nativeName: "বাংলা" },
  bs: { name: "Bosnian", nativeName: "Bosanski" },
  ca: { name: "Catalan", nativeName: "Català" },
  cs: { name: "Czech", nativeName: "Čeština" },
  cy: { name: "Welsh", nativeName: "Cymraeg" },
  da: { name: "Danish", nativeName: "Dansk" },
  de: { name: "German", nativeName: "Deutsch" },
  el: { name: "Greek", nativeName: "Ελληνικά" },
  en: { name: "English", nativeName: "English" },
  es: { name: "Spanish", nativeName: "Español" },
  et: { name: "Estonian", nativeName: "Eesti" },
  eu: { name: "Basque", nativeName: "Euskara" },
  fa: { name: "Persian", nativeName: "فارسی" },
  fi: { name: "Finnish", nativeName: "Suomi" },
  fr: { name: "French", nativeName: "Français" },
  gl: { name: "Galician", nativeName: "Galego" },
  gu: { name: "Gujarati", nativeName: "ગુજરાતી" },
  he: { name: "Hebrew", nativeName: "עברית" },
  hi: { name: "Hindi", nativeName: "हिन्दी" },
  hr: { name: "Croatian", nativeName: "Hrvatski" },
  hu: { name: "Hungarian", nativeName: "Magyar" },
  hy: { name: "Armenian", nativeName: "Հայերեն" },
  id: { name: "Indonesian", nativeName: "Bahasa Indonesia" },
  it: { name: "Italian", nativeName: "Italiano" },
  ja: { name: "Japanese", nativeName: "日本語" },
  ka: { name: "Georgian", nativeName: "ქართული" },
  kk: { name: "Kazakh", nativeName: "Қазақ" },
  kn: { name: "Kannada", nativeName: "ಕನ್ನಡ" },
  ko: { name: "Korean", nativeName: "한국어" },
  lt: { name: "Lithuanian", nativeName: "Lietuvių" },
  lv: { name: "Latvian", nativeName: "Latviešu" },
  mk: { name: "Macedonian", nativeName: "Македонски" },
  ml: { name: "Malayalam", nativeName: "മലയാളം" },
  mr: { name: "Marathi", nativeName: "मराठी" },
  ms: { name: "Malay", nativeName: "Bahasa Melayu" },
  nb: { name: "Norwegian Bokmål", nativeName: "Norsk bokmål" },
  ne: { name: "Nepali", nativeName: "नेपाली" },
  nl: { name: "Dutch", nativeName: "Nederlands" },
  no: { name: "Norwegian", nativeName: "Norsk" },
  pa: { name: "Punjabi", nativeName: "ਪੰਜਾਬੀ" },
  pl: { name: "Polish", nativeName: "Polski" },
  pt: { name: "Portuguese", nativeName: "Português" },
  ro: { name: "Romanian", nativeName: "Română" },
  ru: { name: "Russian", nativeName: "Русский" },
  sk: { name: "Slovak", nativeName: "Slovenčina" },
  sl: { name: "Slovenian", nativeName: "Slovenščina" },
  sq: { name: "Albanian", nativeName: "Shqip" },
  sr: { name: "Serbian", nativeName: "Српски" },
  sv: { name: "Swedish", nativeName: "Svenska" },
  sw: { name: "Swahili", nativeName: "Kiswahili" },
  ta: { name: "Tamil", nativeName: "தமிழ்" },
  te: { name: "Telugu", nativeName: "తెలుగు" },
  th: { name: "Thai", nativeName: "ไทย" },
  tl: { name: "Tagalog", nativeName: "Tagalog" },
  tr: { name: "Turkish", nativeName: "Türkçe" },
  uk: { name: "Ukrainian", nativeName: "Українська" },
  ur: { name: "Urdu", nativeName: "اردو" },
  vi: { name: "Vietnamese", nativeName: "Tiếng Việt" },
  zh: { name: "Chinese", nativeName: "中文" },
};

/**
 * A tag's or code's language names, from its primary subtag ("uk-UA" -> Ukrainian, Українська); null for an unknown
 * or missing tag.
 */
export function languageNames(
  tag: string | null | undefined,
): { name: string; nativeName: string } | null {
  const code = languageCode(tag);
  return code ? LANGUAGE_NAMES[code] : null;
}

/**
 * The registry code of a tag or code: its primary subtag ("uk-UA" -> "uk"), or the code whose canonical tag shares it
 * ("fil-PH" -> "tl"); null for an unknown or missing tag.
 */
export function languageCode(
  tag: string | null | undefined,
): LanguageHint | null {
  if (!tag) return null;
  const primary = tag.split(/[-_]/)[0].toLowerCase();
  if (primary in LANGUAGE_NAMES) return primary as LanguageHint;
  const match = Object.entries(CANONICAL_TAG_BY_CODE).find(
    ([, canonical]) => canonical.split("-")[0] === primary,
  );
  return match ? (match[0] as LanguageHint) : null;
}

/** Every supported hint code, sorted, deduped. */
export const SUPPORTED_LANGUAGE_HINTS = Object.freeze(
  [...new Set(Object.keys(CANONICAL_TAG_BY_CODE))].sort(),
) as readonly LanguageHint[];

/** Every supported subscription tag, sorted, deduped. */
export const SUPPORTED_TRANSCRIPTION_LANGUAGES = Object.freeze(
  [
    ...new Set<string>([
      ...Object.values(CANONICAL_TAG_BY_CODE),
      ...EXTRA_REGIONAL_TAGS,
    ]),
  ].sort(),
) as readonly TranscriptionLanguage[];

const TAG_SET = new Set<string>(SUPPORTED_TRANSCRIPTION_LANGUAGES);
const HINT_SET = new Set<string>(SUPPORTED_LANGUAGE_HINTS);

/** Type guard: is `value` a supported subscription tag? */
export function isTranscriptionLanguage(
  value: string,
): value is TranscriptionLanguage {
  return TAG_SET.has(value);
}

/** Type guard: is `value` a supported bare hint code? */
export function isLanguageHint(value: string): value is LanguageHint {
  return HINT_SET.has(value);
}

/**
 * Canonicalize developer input to a subscription tag:
 *   - a supported tag passes through ("fr-FR" -> "fr-FR")
 *   - a bare supported code maps to its canonical default ("fr" -> "fr-FR")
 *   - anything else returns null (caller decides how loudly to fail)
 *
 * Per issue 021 open question 1, bare codes are accepted and canonicalized
 * rather than rejected: it matches user intent and the canonicalization table
 * lives HERE, nowhere else.
 */
export function toTranscriptionLanguage(
  value: string,
): TranscriptionLanguage | null {
  if (TAG_SET.has(value)) return value as TranscriptionLanguage;
  const canonical = (CANONICAL_TAG_BY_CODE as Record<string, string>)[
    value.toLowerCase()
  ];
  return (canonical as TranscriptionLanguage) ?? null;
}

/**
 * Reduce a subscription tag (or bare code) to the hint format the STT
 * provider accepts. "en-US" -> "en", "fil-PH" -> "tl" is NOT attempted (the
 * primary subtag is what providers key on), so "fil-PH" -> "fil" falls back
 * to null and the caller simply omits the hint. Null means "no valid hint";
 * never pass the raw value through on null (that is the exact Soniox
 * session-killer this registry exists to prevent).
 */
export function toLanguageHint(value: string): LanguageHint | null {
  const primary = value.split("-")[0].toLowerCase();
  return HINT_SET.has(primary) ? (primary as LanguageHint) : null;
}

/**
 * Nearest valid tag for an invalid input, for error messages
 * ("unknown language \"fr_FR\", did you mean \"fr-FR\"?"). Cheap heuristics
 * only: underscore/case fixes, then primary-subtag canonical default.
 */
export function suggestTranscriptionLanguage(
  value: string,
): TranscriptionLanguage | null {
  const normalized = value.replace(/_/g, "-");
  const parts = normalized.split("-");
  const recased =
    parts.length >= 2
      ? `${parts[0].toLowerCase()}-${parts[1].toUpperCase()}`
      : normalized.toLowerCase();
  return toTranscriptionLanguage(recased);
}
