import en from "./en"
import uk from "./uk"

type Tree = {[key: string]: string | Tree}

const flatten = (tree: Tree, prefix = ""): [string, string][] =>
  Object.entries(tree).flatMap(([key, value]) =>
    typeof value === "string" ? [[`${prefix}${key}`, value] as [string, string]] : flatten(value, `${prefix}${key}.`),
  )

const placeholders = (value: string) => [...new Set(value.match(/\{\{[^}]+\}\}|%\{[^}]+\}/g) ?? [])].sort()

const enStrings = flatten(en as unknown as Tree)
const ukStrings = new Map(flatten(uk as unknown as Tree))

describe("Ukrainian translation", () => {
  it("translates every English key with a non-empty string", () => {
    const missing = enStrings.filter(([path, value]) => value !== "" && !ukStrings.get(path)).map(([path]) => path)
    expect(missing).toEqual([])
  })

  it("keeps the placeholders of every English string", () => {
    const mismatched = enStrings
      .filter(([path, value]) => placeholders(value).join() !== placeholders(ukStrings.get(path) ?? "").join())
      .map(([path]) => path)
    expect(mismatched).toEqual([])
  })

  it("gives the plural forms Ukrainian needs", () => {
    expect(uk.home.appsCount_few).toContain("{{count}}")
    expect(uk.home.appsCount_many).toContain("{{count}}")
  })
})
