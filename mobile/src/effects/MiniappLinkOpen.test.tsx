import {act, fireEvent, render, screen} from "@testing-library/react-native"
import {useRef} from "react"
import {BackHandler} from "react-native"

import {beginMiniappLinkOpen, cancelMiniappLinkOpens, useMiniappLinkOpenStore} from "@/stores/miniappLinkOpen"
import {useMiniappZoomStore, zoomOwner, zoomPhase} from "@/stores/miniappZoom"

import {MiniappLinkOpen} from "./MiniappLinkOpen"

jest.mock("@/components/miniapp/PageLoadBar", () => () => null)
jest.mock("@/components/ignite", () => {
  const {Text} = require("react-native")
  return {Text: ({text, testID}: {text: string; testID?: string}) => <Text testID={testID}>{text}</Text>}
})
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

afterEach(() => {
  act(() => cancelMiniappLinkOpens())
  jest.useRealTimers()
})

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

test("takes its zoom's surface with it when the link ends before the zoom has: nothing is left over where the person was", () => {
  jest.useFakeTimers()
  render(<MiniappLinkOpen />)
  let opening!: ReturnType<typeof beginMiniappLinkOpen>
  act(() => {
    opening = beginMiniappLinkOpen()
  })
  expect(screen.getByTestId("miniapp-link-open")).toBeTruthy()
  expect(zoomOwner.value).toBe("link")
  expect(zoomPhase.value).toBe("pending")
  // The surface has the zoom's start in hand when the link turns out to be one that can't be opened.
  const {started} = useMiniappZoomStore.getState()
  act(() => opening.end())
  expect(screen.queryByTestId("miniapp-link-open")).toBeNull()
  expect(zoomPhase.value).toBe("idle")
  act(() => {
    started!()
    jest.advanceTimersByTime(1000)
  })
  expect(zoomPhase.value).toBe("idle")
  expect(useMiniappLinkOpenStore.getState().zooming).toBe(false)
})

test("takes down a surface that filled the screen just as the link ended", () => {
  jest.useFakeTimers()
  render(<MiniappLinkOpen />)
  let opening!: ReturnType<typeof beginMiniappLinkOpen>
  act(() => {
    opening = beginMiniappLinkOpen()
  })
  // The zoom ends on the UI thread; its end reaches this thread after the screen has gone.
  act(() => useMiniappZoomStore.getState().started!())
  act(() => opening.end())
  act(() => jest.advanceTimersByTime(1000))
  expect(screen.queryByTestId("miniapp-link-open")).toBeNull()
  expect(zoomPhase.value).toBe("idle")
})

test("stays up once its zoom is over, while the link is still being opened", () => {
  jest.useFakeTimers()
  render(<MiniappLinkOpen />)
  act(() => {
    beginMiniappLinkOpen()
  })
  act(() => {
    useMiniappZoomStore.getState().started!()
    jest.advanceTimersByTime(1000)
  })
  expect(screen.getByTestId("miniapp-link-open")).toBeTruthy()
  // The surface went once this screen had taken its place.
  expect(zoomPhase.value).toBe("idle")
  expect(useMiniappLinkOpenStore.getState().zooming).toBe(false)
})

test("says in one line why a dev link couldn't open, in place of the page", () => {
  render(<MiniappLinkOpen />)
  let opening!: ReturnType<typeof beginMiniappLinkOpen>
  act(() => {
    opening = beginMiniappLinkOpen()
  })
  expect(screen.queryByTestId("miniapp-link-open-error")).toBeNull()
  act(() => opening.fail("This miniapp's name doesn't match its website."))
  expect(screen.getByTestId("miniapp-link-open-error").props.children).toBe(
    "This miniapp's name doesn't match its website.",
  )
})
