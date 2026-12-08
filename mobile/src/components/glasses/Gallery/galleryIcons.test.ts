import {readdirSync, readFileSync} from "node:fs"
import {join} from "node:path"

import materialCommunityGlyphs from "@expo/vector-icons/build/vendor/react-native-vector-icons/glyphmaps/MaterialCommunityIcons.json"

// MaterialCommunityIcons takes any string as a name: one its set does not have compiles, and draws nothing. (The app's
// own Icon types its names, so the compiler checks those.)
const sets = {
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
  expect(sets.MaterialCommunityIcons("image-outline")).toBe(true)
  expect(sets.MaterialCommunityIcons("photo")).toBe(false)
  expect(namesOf('<Icon size={2} name={video ? "video" : "photo"} />', "Icon")).toEqual(["video", "photo"])
})
