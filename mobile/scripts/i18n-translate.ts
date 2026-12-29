#!/usr/bin/env bun
/**
 * Translates the Mentra App's English text (src/i18n/en.ts) into the languages listed in
 * src/i18n/translations.lock.json, with OpenAI, and writes each language's whole file (src/i18n/<language>.ts).
 *
 * The lock records, for every key of every language, a hash of the English the translation was made from. A key is
 * translated again when it is new or its English changed; every other key keeps the text in its file, so a person's
 * fix to a translation stays until the English changes.
 *
 *   bun run i18n:translate                 Translate what is new or changed, in every language of the lock.
 *   bun run i18n:translate --check         Only list what needs translating; exit 1 if anything does. No API calls.
 *   bun run i18n:translate --lang fr       Add a language (or limit a run to one): translates all of it.
 *   bun run i18n:translate --lang uk --accept
 *                                          Take a language's current file as translated, without calling the API.
 *
 * Needs OPENAI_API_KEY (except --check and --accept). The screens show a language only once it is in
 * SCREEN_LANGUAGES (src/i18n/i18n.ts): translating one does not turn it on.
 */

import {existsSync, readFileSync, writeFileSync} from "node:fs"
import {dirname, join} from "node:path"
import {fileURLToPath} from "node:url"

import {$} from "bun"

import {flatten, hash, PLURAL, problem, requiredKeys, type Tree} from "../src/i18n/translationRules"

const MOBILE = join(dirname(fileURLToPath(import.meta.url)), "..")
const I18N = join(MOBILE, "src/i18n")
const LOCK = join(I18N, "translations.lock.json")
const GLOSSARY = join(I18N, "glossary.json")

const MODEL = process.env.I18N_TRANSLATE_MODEL || "gpt-6.1-sol"
const BATCH = 60
const PARALLEL = 4

/** The languages this script can write, by their i18next code, with the variety it writes. */
const LANGUAGE_NAMES: Record<string, string> = {
  ar: "Modern Standard Arabic",
  es: "Spanish, neutral international (not Spain-specific)",
  fr: "French",
  hi: "Hindi",
  ja: "Japanese",
  ko: "Korean",
  uk: "Ukrainian",
}

type Lock = Record<string, Record<string, string>>

// ---------------------------------------------------------------------------
// Translation
// ---------------------------------------------------------------------------

type Item = {id: string; key: string; en: string; form?: string; note?: string}

function instructions(language: string, glossary: Record<string, string>): string {
  const terms = Object.entries(glossary)
    .map(([english, translated]) => `- ${english} → ${translated}`)
    .join("\n")
  return `You translate the user interface of the Mentra App, the phone app for Mentra's smart glasses, from English into ${LANGUAGE_NAMES[language] ?? language}.

Rules:
- Write what a native speaker would see in a well-made phone app: natural, short, plain. Match the English's tone and length; buttons stay short.
- Keep every {{placeholder}}, %{placeholder} and <0></0> tag exactly as written, untranslated, the same number of times. Move them where the grammar needs them.
- Keep these names as they are: Mentra, Mentra Live, Mentra App, MentraOS, Mentra Portal, Mentra Dev, Even Realities G1, Vuzix, Wi-Fi, Bluetooth, iPhone, Android, iOS, Google, Apple, QR.
- Use the same word for the same thing everywhere. Glossary:
${terms || "- (none yet)"}
- Never add words about owning or an owner where the English has none.
- A key's path (such as "pairing.pairAgain") says where the text appears; use it for context, never translate it.
- When an item names a plural form (one, few, many, zero, two, other), write that CLDR plural form of the English plural: for "few" and "many" the English is its "other" form.
- Return one translation per item, with its id.`
}

async function translateBatch(
  language: string,
  items: Item[],
  glossary: Record<string, string>,
): Promise<Map<string, string>> {
  const input = items.map(({id, key, en, form, note}) => ({
    id,
    key,
    en,
    ...(form ? {pluralForm: form} : {}),
    ...(note ? {note} : {}),
  }))
  for (let attempt = 1; ; attempt++) {
    const response = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: {"Authorization": `Bearer ${process.env.OPENAI_API_KEY}`, "Content-Type": "application/json"},
      body: JSON.stringify({
        model: MODEL,
        input: [
          {role: "system", content: instructions(language, glossary)},
          {role: "user", content: JSON.stringify(input)},
        ],
        text: {
          format: {
            type: "json_schema",
            name: "translations",
            strict: true,
            schema: {
              type: "object",
              additionalProperties: false,
              required: ["translations"],
              properties: {
                translations: {
                  type: "array",
                  items: {
                    type: "object",
                    additionalProperties: false,
                    required: ["id", "text"],
                    properties: {id: {type: "string"}, text: {type: "string"}},
                  },
                },
              },
            },
          },
        },
      }),
    })
    if (response.ok) {
      const body = (await response.json()) as {output: {type: string; content?: {type: string; text?: string}[]}[]}
      const text = body.output
        .filter((part) => part.type === "message")
        .flatMap((part) => part.content ?? [])
        .find((part) => part.type === "output_text")?.text
      const parsed = JSON.parse(text ?? "{}") as {translations?: {id: string; text: string}[]}
      return new Map((parsed.translations ?? []).map(({id, text}) => [id, text]))
    }
    const retry = response.status === 429 || response.status >= 500
    if (!retry || attempt === 4) throw new Error(`OpenAI ${response.status}: ${await response.text()}`)
    await Bun.sleep(attempt * 5000)
  }
}

/** Translate every item, checking each; an item that fails its check is tried once more, told why. */
async function translateAll(language: string, items: Item[], glossary: Record<string, string>) {
  const done = new Map<string, string>()
  const failed: string[] = []
  let pending = items
  for (let round = 1; round <= 2 && pending.length; round++) {
    const batches: Item[][] = []
    for (let i = 0; i < pending.length; i += BATCH) batches.push(pending.slice(i, i + BATCH))
    const next: Item[] = []
    let finished = 0
    const work = batches.map((batch) => async () => {
      const results = await translateBatch(language, batch, glossary)
      for (const item of batch) {
        const text = results.get(item.id)
        const why = problem(item.en, text, item.form)
        if (!why) done.set(item.key, text!)
        else if (round === 1) next.push({...item, note: `An earlier translation was rejected: it ${why}.`})
        else failed.push(`${item.key}: ${why}`)
      }
      finished++
      process.stdout.write(`\r  ${language}: ${finished}/${batches.length} batches`)
    })
    for (let i = 0; i < work.length; i += PARALLEL) await Promise.all(work.slice(i, i + PARALLEL).map((run) => run()))
    process.stdout.write("\n")
    pending = next
  }
  return {done, failed}
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

/** The language's text in English's key order, nested like en.ts, with each plural's added forms after its `_other`. */
function build(en: Tree, values: Map<string, string>, prefix = ""): Tree {
  const tree: Tree = {}
  for (const [key, value] of Object.entries(en)) {
    const path = `${prefix}${key}`
    if (typeof value !== "string") {
      tree[key] = build(value, values, `${path}.`)
      continue
    }
    tree[key] = values.get(path)!
    const plural = key.match(PLURAL)
    if (plural?.[2] !== "other") continue
    for (const [other, text] of values) {
      const extra = other.slice(prefix.length)
      if (
        other.startsWith(prefix) &&
        !extra.includes(".") &&
        !(extra in en) &&
        extra.match(PLURAL)?.[1] === plural[1]
      ) {
        tree[extra] = text
      }
    }
  }
  return tree
}

async function writeLanguage(language: string, tree: Tree) {
  const file = join(I18N, `${language}.ts`)
  writeFileSync(
    file,
    `// Written by scripts/i18n-translate.ts from en.ts: change the English there, then run \`bun run i18n:translate\`.
// A fix made here stays until the English it translates changes.
import type {LocaleTranslations} from "./en"

const ${language}: LocaleTranslations = ${JSON.stringify(tree, null, 2)}

export default ${language}
`,
  )
  // Prettier 3, as the repository formats with (public/mentraos/package.json), reading mobile/.prettierrc.
  await $`bunx prettier@3 --write ${file}`.cwd(MOBILE).quiet()
}

// ---------------------------------------------------------------------------

async function main() {
  const args = process.argv.slice(2)
  const check = args.includes("--check")
  const accept = args.includes("--accept")
  const only = args.filter((_, i) => args[i - 1] === "--lang")

  const lock: Lock = existsSync(LOCK) ? JSON.parse(readFileSync(LOCK, "utf8")) : {}
  const glossaries: Record<string, Record<string, string>> = existsSync(GLOSSARY)
    ? JSON.parse(readFileSync(GLOSSARY, "utf8"))
    : {}
  const enTree = (await import(join(I18N, "en.ts"))).default as Tree
  const en = flatten(enTree)
  const languages = only.length ? only : Object.keys(lock)
  for (const language of languages) {
    if (!LANGUAGE_NAMES[language]) throw new Error(`No language "${language}": add it to LANGUAGE_NAMES first.`)
  }

  let stale = 0
  for (const language of languages) {
    const keys = requiredKeys(en, language)
    const file = join(I18N, `${language}.ts`)
    const current = new Map(existsSync(file) ? flatten((await import(file)).default as Tree) : [])
    const locked = lock[language] ?? {}
    const keep = new Map<string, string>()
    const todo: Item[] = []
    for (const [key, {source, form}] of keys) {
      // An empty English string is empty in every language.
      if (!source) {
        keep.set(key, "")
        continue
      }
      const text = current.get(key)
      const translated = locked[key] === hash(source) || (accept && text !== undefined)
      if (translated && text && !problem(source, text, form)) keep.set(key, text)
      else todo.push({id: String(todo.length), key, en: source, form})
    }
    const unused = Object.keys(locked).filter((key) => !keys.has(key)).length
    console.log(`${language}: ${keep.size} up to date, ${todo.length} to translate, ${unused} no longer in English`)
    if (check) {
      stale += todo.length + unused
      for (const {key} of todo.slice(0, 20)) console.log(`  ${key}`)
      if (todo.length > 20) console.log(`  … and ${todo.length - 20} more`)
      continue
    }
    if (accept && todo.length) {
      throw new Error(`${language}: ${todo.length} keys have no usable text to accept (first: ${todo[0].key}).`)
    }
    if (todo.length) {
      if (!process.env.OPENAI_API_KEY) throw new Error("OPENAI_API_KEY is not set.")
      const {done, failed} = await translateAll(language, todo, glossaries[language] ?? {})
      for (const [key, text] of done) keep.set(key, text)
      if (failed.length) {
        console.error(`${language}: ${failed.length} translations failed their check:\n  ${failed.join("\n  ")}`)
        process.exitCode = 1
      }
    }
    // Only translated keys go in the lock; a key that failed falls back to English and is tried again next run.
    const values = new Map([...keys].map(([key, {source}]) => [key, keep.get(key) ?? source]))
    lock[language] = Object.fromEntries(
      [...keys].filter(([key]) => keep.has(key)).map(([key, {source}]) => [key, hash(source)]),
    )
    await writeLanguage(language, build(enTree, values))
  }

  if (check) {
    if (stale) {
      console.error(`\nThe translations are behind en.ts: run \`bun run i18n:translate\` in public/mentraos/mobile.`)
      process.exit(1)
    }
    return
  }
  const sorted = Object.fromEntries(
    Object.keys(lock)
      .sort()
      .map((language) => [
        language,
        Object.fromEntries(Object.entries(lock[language]).sort(([a], [b]) => (a < b ? -1 : 1))),
      ]),
  )
  writeFileSync(LOCK, `${JSON.stringify(sorted, null, 2)}\n`)
}

if (import.meta.main) await main()
