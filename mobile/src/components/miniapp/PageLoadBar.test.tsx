import {act, render, screen} from "@testing-library/react-native"
import {useRef} from "react"
import {StyleSheet} from "react-native"

import PageLoadBar, {
  PAGE_LOAD_BAR_ENABLED,
  PAGE_LOAD_BAR_HEIGHT,
  PAGE_LOADED_AT,
  READY_FALLBACK_MS,
  pageLoadBarColor,
  pageLoadBarTarget,
} from "./PageLoadBar"

let mockIsDark = false
jest.mock("@/contexts/SaferAreaContext", () => ({useSaferAreaInsets: () => ({top: 0, bottom: 0})}))
jest.mock("@/contexts/ThemeContext", () => ({
  useAppTheme: () => ({theme: {isDark: mockIsDark, colors: {border: "#E5E5E5", primary: "#00AA00"}}}),
}))

// The real shared value needs the UI runtime; a ref holds the same value here.
function useMockSharedValue(initial: unknown) {
  return useRef({value: initial}).current
}
require("react-native-reanimated").useSharedValue = useMockSharedValue

function fillStyle() {
  return StyleSheet.flatten(screen.getByTestId("page-load-bar-fill").props.style)
}

beforeEach(() => jest.useFakeTimers())
afterEach(() => {
  jest.useRealTimers()
  mockIsDark = false
})

test("is switched on", () => {
  expect(PAGE_LOAD_BAR_ENABLED).toBe(true)
})

test("is a thin, flat, light grey line on a light screen", () => {
  render(<PageLoadBar progress={0.3} ready={false} />)
  const style = fillStyle()
  expect(PAGE_LOAD_BAR_HEIGHT).toBe(2)
  expect(style.height).toBe(2)
  expect(style.backgroundColor).toBe("#E5E5E5")
  expect(style.opacity).toBeUndefined()
  expect(style.shadowOpacity).toBeUndefined()
  expect(style.borderRadius).toBeUndefined()
  expect(style.experimental_backgroundImage).toBeUndefined()
})

test("is white on a dark screen", () => {
  mockIsDark = true
  render(<PageLoadBar progress={0.3} ready={false} />)
  expect(fillStyle().backgroundColor).toBe("#FFFFFF")
  expect(pageLoadBarColor({isDark: true, colors: {border: "#E5E5E5"}})).toBe("#FFFFFF")
})

test("the page's load fills only the first 90%; a loaded page holds there", () => {
  expect(pageLoadBarTarget(0.5, false)).toBeCloseTo(0.45)
  expect(pageLoadBarTarget(1, false)).toBeCloseTo(PAGE_LOADED_AT)
  expect(pageLoadBarTarget(0.2, true)).toBe(PAGE_LOADED_AT)
  expect(PAGE_LOADED_AT).toBe(0.9)
})

test("stays up at 90% after the page loads, and is gone the moment the miniapp says ready", () => {
  const onFinished = jest.fn()
  render(<PageLoadBar progress={1} pageLoaded={false} ready={false} onFinished={onFinished} />)
  screen.rerender(<PageLoadBar progress={1} pageLoaded={true} ready={false} onFinished={onFinished} />)
  act(() => jest.advanceTimersByTime(READY_FALLBACK_MS - 100))
  expect(screen.getByTestId("page-load-bar")).toBeTruthy()
  expect(onFinished).not.toHaveBeenCalled()

  screen.rerender(<PageLoadBar progress={1} pageLoaded={true} ready={true} onFinished={onFinished} />)
  expect(screen.queryByTestId("page-load-bar")).toBeNull()
  expect(onFinished).toHaveBeenCalledTimes(1)
  expect(onFinished).toHaveBeenCalledWith("ready")
})

test("with no ready from the miniapp, it goes 5 s after the page loaded", () => {
  const onFinished = jest.fn()
  render(<PageLoadBar progress={1} pageLoaded={true} ready={false} onFinished={onFinished} />)
  act(() => jest.advanceTimersByTime(READY_FALLBACK_MS - 1))
  expect(screen.getByTestId("page-load-bar")).toBeTruthy()
  act(() => jest.advanceTimersByTime(1))
  expect(screen.queryByTestId("page-load-bar")).toBeNull()
  expect(onFinished).toHaveBeenCalledWith("fallback")
})

test("no fallback while the page is still loading", () => {
  render(<PageLoadBar progress={0.4} pageLoaded={false} ready={false} />)
  act(() => jest.advanceTimersByTime(READY_FALLBACK_MS * 3))
  expect(screen.getByTestId("page-load-bar")).toBeTruthy()
})

test("a miniapp already ready shows no line", () => {
  render(<PageLoadBar progress={1} pageLoaded={true} ready={true} />)
  expect(screen.queryByTestId("page-load-bar")).toBeNull()
})
