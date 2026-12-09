import {render} from "@testing-library/react-native"

import {Icon} from "./Icon"

jest.mock("@/contexts/ThemeContext", () => ({
  useAppTheme: () => ({theme: require("@/theme").lightTheme}),
}))

// Tabler draws an icon as a character of its font, and 512 of them are CJK compatibility ideographs: Feedback's,
// message-2-star, is U+F96A, 索. A row without its own label is described by its children's text, so an icon a screen
// reader could reach would be read as that character before the row's label.
test.each(["message-2-star", "chevron-right", "glasses"] as const)("%s is hidden from screen readers", (name) => {
  const {getByTestId, queryByTestId} = render(<Icon name={name} size={24} testID="icon" />)
  // The testing library's queries, like a screen reader, don't find it.
  expect(queryByTestId("icon")).toBeNull()
  expect(getByTestId("icon", {includeHiddenElements: true}).props).toMatchObject({
    accessible: false,
    importantForAccessibility: "no-hide-descendants",
    accessibilityElementsHidden: true,
  })
})

test("an Icon with no name keeps its size, and nothing for a screen reader", () => {
  const {getByTestId} = render(<Icon icon="caretRight" size={16} testID="icon" />)
  const icon = getByTestId("icon", {includeHiddenElements: true})
  expect(icon.props.importantForAccessibility).toBe("no-hide-descendants")
  expect(icon.children[0]).toMatchObject({props: {style: {width: 16, height: 16}}})
})

test("only Icon draws an icon font, so every icon in the app is hidden from screen readers", () => {
  const {readdirSync, readFileSync} = require("node:fs")
  const {join, relative} = require("node:path")
  const root = join(__dirname, "../../..")
  const files = (readdirSync(join(root, "src"), {recursive: true}) as string[])
    .map((file) => join(root, "src", file))
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.|__tests__/.test(file))
    .filter((file) => /from ["'](@expo\/vector-icons|react-native-vector-icons)/.test(readFileSync(file, "utf8")))
    .map((file) => relative(root, file))
  expect(files).toEqual(["src/components/ignite/Icon.tsx"])
})
