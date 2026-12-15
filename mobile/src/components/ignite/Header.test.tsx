import {fireEvent, render} from "@testing-library/react-native"

import {useSideColumnStore} from "@/stores/sideColumn"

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
jest.mock("@mentra/engine-host-internal", () => ({}))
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
  const backs = () => useSideColumnStore.getState().backs
  // iPhone Duo folded: the system draws its column on the right.
  beforeEach(() => useSideColumnStore.getState().setEdge("right"))
  afterAll(() => useSideColumnStore.getState().setEdge(null))

  test("Back goes to the column while its screen is focused, and the header draws no chevron", () => {
    const goBack = jest.fn()
    const {queryByTestId, rerender, unmount} = render(
      <ColumnBackContext.Provider value={{focused: true, over: false}}>
        <Header title="Microphone" leftIcon="chevron-left" onLeftPress={goBack} />
      </ColumnBackContext.Provider>,
    )
    expect(queryByTestId("navigation.back")).toBeNull()
    expect(backs()).toHaveLength(1)
    expect(backs()[0].value.over).toBe(false)
    backs()[0].value.onPress()
    expect(goBack).toHaveBeenCalledTimes(1)

    // Another screen pushed over it: its Back is no longer the column's.
    rerender(
      <ColumnBackContext.Provider value={{focused: false, over: false}}>
        <Header title="Microphone" leftIcon="chevron-left" onLeftPress={goBack} />
      </ColumnBackContext.Provider>,
    )
    expect(backs()).toHaveLength(0)
    expect(queryByTestId("navigation.back")).toBeNull()
    unmount()
  })

  test("a screen in a miniapp's host says so", () => {
    const {unmount} = render(
      <ColumnBackContext.Provider value={{focused: true, over: true}}>
        <Header leftIcon="chevron-left" onLeftPress={() => {}} />
      </ColumnBackContext.Provider>,
    )
    expect(backs()[0].value.over).toBe(true)
    unmount()
    expect(backs()).toHaveLength(0)
  })

  test("a header outside a Screen keeps its chevron, and so does any other left action", () => {
    const outside = render(<Header leftIcon="chevron-left" onLeftPress={() => {}} />)
    expect(outside.getByTestId("navigation.back")).toBeTruthy()
    outside.unmount()

    const close = render(
      <ColumnBackContext.Provider value={{focused: true, over: false}}>
        <Header leftIcon="x" onLeftPress={() => {}} />
      </ColumnBackContext.Provider>,
    )
    expect(close.getByTestId("header-icon")).toBeTruthy()
    expect(backs()).toHaveLength(0)
  })
})

test("on a phone no Back goes to a column: the chevron stays in the header", () => {
  const {ColumnBackContext} = require("./columnBack") as typeof import("./columnBack")
  const {getByTestId} = render(
    <ColumnBackContext.Provider value={{focused: true, over: false}}>
      <Header leftIcon="chevron-left" onLeftPress={() => {}} />
    </ColumnBackContext.Provider>,
  )
  expect(getByTestId("navigation.back")).toBeTruthy()
  expect(useSideColumnStore.getState().backs).toHaveLength(0)
})
