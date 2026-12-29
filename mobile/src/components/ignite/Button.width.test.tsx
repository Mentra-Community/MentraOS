import {fireEvent, render} from "@testing-library/react-native"

import {Button, BUTTON_MAX_WIDTH} from "./Button"

jest.mock("uniwind", () => ({withUniwind: (component: unknown) => component}))
jest.mock("@/contexts/ThemeContext", () => ({
  useAppTheme: () => {
    const {lightTheme} = require("@/theme")
    const themed = (style: unknown): unknown =>
      Array.isArray(style) ? style.map(themed) : typeof style === "function" ? style(lightTheme) : style
    return {theme: lightTheme, themed}
  },
}))
jest.mock("./Text", () => ({
  Text: ({text}: {text: string}) => {
    const {Text} = require("react-native")
    return <Text>{text}</Text>
  },
}))

const AT_START = {alignSelf: "flex-start"} as const
const layout = (width: number) => ({nativeEvent: {layout: {x: 0, y: 0, width, height: 44}}})
/** One object from a style that may be nested arrays with gaps, later entries winning, as React Native reads it. */
const flatten = (style: unknown): Record<string, unknown> =>
  Array.isArray(style)
    ? Object.assign({}, ...style.map(flatten))
    : style && typeof style === "object"
      ? (style as Record<string, unknown>)
      : {}
const styleOf = (node: {props: {style?: unknown}}) => flatten(node.props.style)

test("a button never gets wider than its widest", () => {
  const {getByTestId} = render(<Button text="Continue" testID="continue" />)
  expect(styleOf(getByTestId("continue")).maxWidth).toBe(BUTTON_MAX_WIDTH)
})

test("a button at its widest sits in the middle of its row, and goes back when the row narrows", () => {
  const {getByTestId} = render(<Button text="Continue" testID="continue" />)
  // On a phone the button fills its row and keeps the layout its parent gives it.
  fireEvent(getByTestId("continue"), "layout", layout(342))
  expect(styleOf(getByTestId("continue")).alignSelf).toBeUndefined()

  // On a wide window it stops at its widest: it moves to the middle.
  fireEvent(getByTestId("continue"), "layout", layout(BUTTON_MAX_WIDTH))
  expect(styleOf(getByTestId("continue"))).toMatchObject({alignSelf: "center", width: "100%"})

  // The window folds: the button fills its row again.
  fireEvent(getByTestId("continue"), "layout", layout(418))
  expect(styleOf(getByTestId("continue")).alignSelf).toBeUndefined()
  expect(styleOf(getByTestId("continue")).width).toBeUndefined()
})

test("the caller's own layout handler still runs, and its style wins", () => {
  const onLayout = jest.fn()
  const {getByTestId} = render(<Button text="Continue" testID="continue" onLayout={onLayout} style={AT_START} />)
  fireEvent(getByTestId("continue"), "layout", layout(BUTTON_MAX_WIDTH))
  expect(onLayout).toHaveBeenCalledTimes(1)
  expect(styleOf(getByTestId("continue")).alignSelf).toBe("flex-start")
})
