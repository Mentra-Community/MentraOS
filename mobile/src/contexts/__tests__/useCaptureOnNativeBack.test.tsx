import {render} from "@testing-library/react-native"
import {Platform} from "react-native"

import {useCaptureOnNativeBack} from "@/contexts/NavigationHistoryContext"

type TransitionListener = (event: {data: {closing: boolean}}) => void

const mockListeners = new Map<string, TransitionListener>()
const mockNavigation = {
  focused: true,
  isFocused() {
    return this.focused
  },
  addListener: jest.fn((type: string, listener: TransitionListener) => {
    mockListeners.set(type, listener)
    return () => mockListeners.delete(type)
  }),
}

jest.mock("expo-router", () => ({
  useFocusEffect: jest.fn(),
  useNavigation: () => mockNavigation,
  usePreventRemove: jest.fn(),
}))

function Screen({capture}: {capture: () => void}) {
  useCaptureOnNativeBack(capture)
  return null
}

/** The native stack starting to hide or show this screen, as it reports a swipe or a push. */
function transitionStart(closing: boolean) {
  mockListeners.get("transitionStart")?.({data: {closing}})
}

describe("useCaptureOnNativeBack", () => {
  const originalOS = Platform.OS

  beforeEach(() => {
    mockListeners.clear()
    mockNavigation.focused = true
    jest.clearAllMocks()
  })

  afterEach(() => {
    Platform.OS = originalOS
  })

  it("captures on iOS as the focused screen starts to leave, while it is still mounted", () => {
    Platform.OS = "ios"
    const capture = jest.fn()
    render(<Screen capture={capture} />)

    transitionStart(true)

    expect(capture).toHaveBeenCalledTimes(1)
  })

  it("doesn't capture when the screen is covered by a push or appears", () => {
    Platform.OS = "ios"
    const capture = jest.fn()
    render(<Screen capture={capture} />)

    transitionStart(false)
    mockNavigation.focused = false
    transitionStart(true)

    expect(capture).not.toHaveBeenCalled()
  })

  it("stops listening once the screen unmounts", () => {
    Platform.OS = "ios"
    const capture = jest.fn()
    const screen = render(<Screen capture={capture} />)

    screen.unmount()
    transitionStart(true)

    expect(capture).not.toHaveBeenCalled()
  })

  it("does nothing on Android, whose back handler runs before the screen goes", () => {
    Platform.OS = "android"
    render(<Screen capture={jest.fn()} />)

    expect(mockNavigation.addListener).not.toHaveBeenCalled()
  })
})
