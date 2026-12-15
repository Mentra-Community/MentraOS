import {fireEvent, render} from "@testing-library/react-native"

import {Header} from "./Header"

jest.mock("@/contexts/ThemeContext", () => ({
  useAppTheme: () => {
    const theme = {
      colors: {text: "white", primary_foreground: "black", secondary_foreground: "white"},
      spacing: {s10: 40},
    }
    return {theme, themed: (style: unknown) => (typeof style === "function" ? style(theme) : style)}
  },
}))
jest.mock("@/utils/useSafeAreaInsetsStyle", () => ({useSafeAreaInsetsStyle: () => ({})}))
jest.mock("@/i18n", () => ({isRTL: false, translate: (key: string) => key}))
jest.mock("./Icon", () => ({
  Icon: ({color}: {color: string}) => {
    const {View} = require("react-native")
    return <View testID="header-icon" style={{color}} />
  },
}))
jest.mock("./Text", () => ({
  Text: ({text}: {text: string}) => {
    const {Text} = require("react-native")
    return <Text>{text}</Text>
  },
}))

test("native Back activation and touch invoke the same navigation action once", () => {
  const goBack = jest.fn()
  const {getByTestId, rerender} = render(<Header leftIcon="chevron-left" onLeftPress={goBack} />)
  const back = getByTestId("navigation.back")

  expect(back.props.onAccessibilityTap).toBe(goBack)
  fireEvent(back, "accessibilityTap")
  expect(goBack).toHaveBeenCalledTimes(1)
  fireEvent.press(back)
  expect(goBack).toHaveBeenCalledTimes(2)

  rerender(<Header leftIcon="chevron-left" />)
  const disabled = getByTestId("navigation.back")
  expect(disabled.props.accessibilityState).toMatchObject({disabled: true})
  fireEvent(disabled, "accessibilityTap")
  fireEvent.press(disabled)
  expect(goBack).toHaveBeenCalledTimes(2)
})

test("Back preserves the theme foreground and explicit icon color", () => {
  const {getByTestId, rerender} = render(<Header leftIcon="chevron-left" onLeftPress={() => {}} />)
  expect(getByTestId("header-icon").props.style.color).toBe("white")

  rerender(<Header leftIcon="chevron-left" leftIconColor="red" onLeftPress={() => {}} />)
  expect(getByTestId("header-icon").props.style.color).toBe("red")
})

describe("on a screen with its status in a column at the side", () => {
  const {ColumnBackContext} = require("./columnBack") as typeof import("./columnBack")
  const insets = jest.spyOn(require("@/contexts/SaferAreaContext"), "useSaferAreaInsets")
  // iPhone Duo folded.
  beforeEach(() => insets.mockReturnValue({top: 0, bottom: 20, left: 0, right: 84}))
  afterAll(() => insets.mockRestore())

  test("Back is handed to the Screen, which draws it in the column, and the header draws no chevron", () => {
    const goBack = jest.fn()
    const setColumnBack = jest.fn()
    const {queryByTestId, unmount} = render(
      <ColumnBackContext.Provider value={setColumnBack}>
        <Header title="Microphone" leftIcon="chevron-left" onLeftPress={goBack} />
      </ColumnBackContext.Provider>,
    )
    expect(queryByTestId("navigation.back")).toBeNull()
    expect(setColumnBack).toHaveBeenCalledTimes(1)
    setColumnBack.mock.calls[0][0]()
    expect(goBack).toHaveBeenCalledTimes(1)

    unmount()
    expect(setColumnBack).toHaveBeenLastCalledWith(null)
  })

  test("a header outside a Screen keeps its chevron, and so does any other left action", () => {
    const outside = render(<Header leftIcon="chevron-left" onLeftPress={() => {}} />)
    expect(outside.getByTestId("navigation.back")).toBeTruthy()
    outside.unmount()

    const setColumnBack = jest.fn()
    const close = render(
      <ColumnBackContext.Provider value={setColumnBack}>
        <Header leftIcon="x" onLeftPress={() => {}} />
      </ColumnBackContext.Provider>,
    )
    expect(close.getByTestId("header-icon")).toBeTruthy()
    expect(setColumnBack).not.toHaveBeenCalled()
  })
})

test("on a phone the Screen is told of no Back: the chevron stays in the header", () => {
  const {ColumnBackContext} = require("./columnBack") as typeof import("./columnBack")
  const setColumnBack = jest.fn()
  const {getByTestId} = render(
    <ColumnBackContext.Provider value={setColumnBack}>
      <Header leftIcon="chevron-left" onLeftPress={() => {}} />
    </ColumnBackContext.Provider>,
  )
  expect(getByTestId("navigation.back")).toBeTruthy()
  expect(setColumnBack).not.toHaveBeenCalled()
})
