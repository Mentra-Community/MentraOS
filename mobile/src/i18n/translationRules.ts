/**
 * The rules a translation of en.ts follows, shared by scripts/i18n-translate.ts (which writes the translations) and
 * translations.test.ts (which checks them).
 */

import {createHash} from "node:crypto"

export type Tree = {[key: string]: string | Tree}

export const flatten = (tree: Tree, prefix = ""): [string, string][] =>
  Object.entries(tree).flatMap(([key, value]) =>
    typeof value === "string" ? [[`${prefix}${key}`, value] as [string, string]] : flatten(value, `${prefix}${key}.`),
  )

export const PLURAL = /^(.*)_(zero|one|two|few|many|other)$/

/**
 * Every key a language's file needs, with the English each is translated from: every English key, and for each
 * English plural (`_one`/`_other`) the forms the language adds (Ukrainian `_few`/`_many`, Arabic `_zero`/`_two`…),
 * which translate the English `_other`.
 */
export function requiredKeys(en: [string, string][], language: string): Map<string, {source: string; form?: string}> {
  const english = new Map(en)
  const keys = new Map<string, {source: string; form?: string}>()
  const forms = new Intl.PluralRules(language).resolvedOptions().pluralCategories as string[]
  for (const [path, source] of en) {
    const plural = path.match(PLURAL)
    if (!plural) {
      keys.set(path, {source})
      continue
    }
    keys.set(path, {source, form: plural[2]})
    if (plural[2] !== "other") continue
    for (const form of forms) {
      const formPath = `${plural[1]}_${form}`
      if (!english.has(formPath)) keys.set(formPath, {source, form})
    }
  }
  return keys
}

/** The parts of a string a translation must keep as they are: `{{placeholders}}`, `%{placeholders}` and `<0>` tags. */
export const fixedParts = (text: string) =>
  [...(text.match(/\{\{[^}]+\}\}|%\{[^}]+\}|<\/?\d+\/?>/g) ?? [])].sort().join(" ")

export const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 12)

/** Why a translation can't be used, or null. A plural form may leave out `{{count}}` (Ukrainian "одна", Arabic zero). */
export function problem(source: string, text: unknown, form?: string): string | null {
  if (typeof text !== "string" || !text.trim()) return "empty"
  const want = fixedParts(source)
  const got = fixedParts(text)
  if (want === got) return null
  if (form && form !== "other" && want.replace("{{count}}", "").trim() === got.replace("{{count}}", "").trim()) {
    return null
  }
  return `keeps ${want || "nothing"} as is, not ${got || "nothing"}`
}
