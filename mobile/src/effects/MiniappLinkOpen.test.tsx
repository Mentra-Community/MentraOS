import {act, fireEvent, render, screen} from "@testing-library/react-native"
import {useRef} from "react"
import {BackHandler} from "react-native"

import {beginMiniappLinkOpen, cancelMiniappLinkOpens} from "@/stores/miniappLinkOpen"

import {MiniappLinkOpen} from "./MiniappLinkOpen"

jest.mock("@/components/miniapp/SlowLoadBar", () => () => null)
jest.mock("@/effects/CapsuleMenu", () => {
  const {Pressable} = require("react-native")
  return {
    CapsuleOnly: ({onClose}: {onClose: () => void}) => <Pressable testID="link-capsule-close" onPress={onClose} />,
  }
})
jest.mock("@/contexts/SaferAreaContext", () => ({useSaferAreaInsets: () => ({top: 0, bottom: 0})}))
jest.mock("@/contexts/ThemeContext", () => ({
  useAppTheme: () => ({theme: {colors: {background: "white", text: "black"}, spacing: {s3: 12}}}),
}))

// The real shared value needs the UI runtime; a ref holds the same value here.
function useMockSharedValue(initial: unknown) {
  return useRef({value: initial}).current
}
require("react-native-reanimated").useSharedValue = useMockSharedValue

afterEach(() => cancelMiniappLinkOpens())

test("shows nothing until a link is opened", () => {
  render(<MiniappLinkOpen />)
  expect(screen.queryByTestId("miniapp-link-open")).toBeNull()
})

test("is a plain screen while the link opens, the same one whatever the link names, and closes when it ends", () => {
  render(<MiniappLinkOpen />)
  let opening!: ReturnType<typeof beginMiniappLinkOpen>
  act(() => {
    opening = beginMiniappLinkOpen()
  })
  const before = screen.getByTestId("miniapp-link-open")
  expect(before.props.children).toBeTruthy()
  // The capsule is on it from its first frame.
  expect(screen.getByTestId("link-capsule-close")).toBeTruthy()

  // The miniapp's name and icon arriving changes nothing on screen: there is no splash to fill in.
  act(() => opening.show({name: "Notes", iconUrl: "https://notes.example.com/icon.png"}))
  expect(screen.getByTestId("miniapp-link-open")).toBe(before)
  expect(screen.queryByText("Notes")).toBeNull()

  act(() => opening.end())
  expect(screen.queryByTestId("miniapp-link-open")).toBeNull()
})

test("Android back stops the link, and goes nowhere else", () => {
  const listeners: Array<Parameters<typeof BackHandler.addEventListener>[1]> = []
  const remove = jest.fn()
  const add = jest.spyOn(BackHandler, "addEventListener").mockImplementation((_event, listener) => {
    listeners.push(listener)
    return {remove}
  })
  render(<MiniappLinkOpen />)
  let opening!: ReturnType<typeof beginMiniappLinkOpen>
  act(() => {
    opening = beginMiniappLinkOpen()
  })
  let handled: boolean | null | undefined
  act(() => {
    handled = listeners.at(-1)?.({type: "hardwareBackPress", timeStamp: 0})
  })
  expect(handled).toBe(true)
  expect(opening.cancelled).toBe(true)
  expect(remove).toHaveBeenCalled()
  add.mockRestore()
})

test("its capsule's close stops the link", () => {
  render(<MiniappLinkOpen />)
  let opening!: ReturnType<typeof beginMiniappLinkOpen>
  act(() => {
    opening = beginMiniappLinkOpen()
  })
  fireEvent.press(screen.getByTestId("link-capsule-close"))
  expect(opening.cancelled).toBe(true)
  expect(screen.queryByTestId("miniapp-link-open")).toBeNull()
})
