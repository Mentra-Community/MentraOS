import ar from "./ar"
import en from "./en"
import es from "./es"
import fr from "./fr"
import hi from "./hi"
import ja from "./ja"
import ko from "./ko"
import lock from "./translations.lock.json"
import {flatten, hash, problem, requiredKeys, type Tree} from "./translationRules"
import uk from "./uk"

const files: Record<string, unknown> = {ar, es, fr, hi, ja, ko, uk}
const english = flatten(en as unknown as Tree)
const languages = Object.keys(lock) as (keyof typeof lock)[]

// The languages scripts/i18n-translate.ts keeps translated: those in its lock.
describe.each(languages)("%s translation", (language) => {
  const keys = requiredKeys(english, language)
  const text = new Map(flatten(files[language] as Tree))
  const locked: Record<string, string> = lock[language]

  it("has every key, its plural forms included, with nothing left over", () => {
    expect([...keys.keys()].filter((key) => !text.has(key))).toEqual([])
    expect([...text.keys()].filter((key) => !keys.has(key))).toEqual([])
  })

  it("keeps each string's placeholders and tags", () => {
    const broken = [...keys]
      .filter(([key, {source, form}]) => source && problem(source, text.get(key), form))
      .map(([key, {source, form}]) => `${key}: ${problem(source, text.get(key), form)}`)
    expect(broken).toEqual([])
  })

  // A key whose English changed (or is new) since it was translated: run `bun run i18n:translate`.
  it("is translated from the current English", () => {
    const stale = [...keys].filter(([key, {source}]) => source && locked[key] !== hash(source)).map(([key]) => key)
    expect(stale).toEqual([])
  })
})
