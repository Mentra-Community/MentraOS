import {readdirSync, readFileSync} from "node:fs"
import {join} from "node:path"

import tablerGlyphs from "@assets/icons/tabler/glyph-map.json"
import materialCommunityGlyphs from "@expo/vector-icons/build/vendor/react-native-vector-icons/glyphmaps/MaterialCommunityIcons.json"

import {iconRegistry} from "@/components/ignite/Icon"

jest.mock("lucide-react-native", () => new Proxy({}, {get: () => () => null}))
jest.mock("@/components/icons", () => new Proxy({}, {get: () => () => null}))
jest.mock("@expo/vector-icons", () => ({createIconSet: () => () => null}))
jest.mock("@/contexts/ThemeContext", () => ({useAppTheme: jest.fn()}))

// An icon name is an unchecked string: a name its icon set does not have compiles, and draws nothing. Gallery uses
// two sets. The app's Icon draws a Tabler glyph or one of its own components; Icon.tsx also lists some names with a
// placeholder number, which it cannot draw unless the font has them.
const sets = {
  Icon: (name: string) => name in tablerGlyphs || typeof (iconRegistry as Record<string, unknown>)[name] === "function",
  MaterialCommunityIcons: (name: string) => name in materialCommunityGlyphs,
}
const sources = readdirSync(__dirname)
  .filter((file) => file.endsWith(".tsx") && !file.includes(".test."))
  .map((file) => ({file, text: readFileSync(join(__dirname, file), "utf8")}))

/** The literal names in every `<Tag name=…>` of a source, including both sides of a `a ? "x" : "y"`. */
function namesOf(text: string, tag: string) {
  const names: string[] = []
  for (const element of text.matchAll(new RegExp(`<${tag}\\b[^<]*?\\bname=(\\{[^{}]*\\}|"[^"]*")`, "g")))
    for (const literal of element[1].matchAll(/"([^"]+)"/g)) names.push(literal[1])
  return names
}

test.each(Object.keys(sets) as (keyof typeof sets)[])(
  "every %s name in the Gallery components is in its icon set",
  (tag) => {
    const used = sources.flatMap(({file, text}) => namesOf(text, tag).map((name) => ({file, name})))
    expect(used.length).toBeGreaterThan(0)
    expect(used.filter(({name}) => !sets[tag](name))).toEqual([])
  },
)

test("the check tells a drawable name from one the set does not have", () => {
  expect(sets.Icon("photo")).toBe(true)
  expect(sets.Icon("glasses")).toBe(true)
  expect(sets.Icon("image-outline")).toBe(false)
  expect(sets.Icon("alert")).toBe(false)
  expect(sets.MaterialCommunityIcons("image-outline")).toBe(true)
  expect(sets.MaterialCommunityIcons("photo")).toBe(false)
  expect(namesOf('<Icon size={2} name={video ? "video" : "photo"} />', "Icon")).toEqual(["video", "photo"])
})
