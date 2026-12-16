import {act, fireEvent, render} from "@testing-library/react-native"
import type {ClientApp} from "@mentra/engine"
import {useRef} from "react"

import Compositor from "./Compositor"
import {useMiniappPresentationStore} from "@/stores/miniappLaunch"
import {captureScreenshotForLater} from "@/effects/CapsuleMenu"
import * as miniappZoom from "@/stores/miniappZoom"

let mockForegroundApp: ClientApp | null = null
/** The miniapps whose start still waits for its update check, as the engine reports it. */
let mockStartWaits: Record<string, "check" | "update"> = {}
const mockStop = jest.fn()
const mockMount = jest.fn()
/** The miniapps whose screen is mounted, in the order they mounted. */
const mockSurfaces: string[] = []
jest.mock("@mentra/engine", () => ({
  SETTINGS: {ios_app_switcher_bottom_swipe: {key: "bottomSwipe"}},
  useSetting: () => [false],
  useForegroundApp: () => mockForegroundApp,
  engine: {
    miniapps: {
      list: () => (mockForegroundApp ? [mockForegroundApp] : []),
      clearForeground: () => {
        mockForegroundApp = null
      },
      stop: (...args: unknown[]) => mockStop(...args),
      startWait: (packageName: string) => mockStartWaits[packageName] ?? null,
    },
  },
}))
jest.mock("@/components/miniapp/LocalMiniappView", () => {
  const {Pressable} = require("react-native")
  const {useEffect} = require("react")
  return ({
    onClose,
    onMinimize,
    onExit,
    onPageShown,
    packageName,
    version,
  }: {
    onClose: () => void
    onMinimize: () => void
    onExit: () => void
    onPageShown?: () => void
    packageName: string
    version?: string
  }) => {
    useEffect(() => {
      mockMount(version)
      mockSurfaces.push(packageName)
      return () => {
        mockSurfaces.splice(mockSurfaces.indexOf(packageName), 1)
      }
    }, [])
    return (
      <>
        <Pressable testID="close-miniapp" onPress={onClose} />
        <Pressable testID="minimize-miniapp" onPress={onMinimize} />
        <Pressable testID="back-miniapp" onPress={() => onExit()} />
        {onPageShown && <Pressable testID={`page-shown-${packageName}`} onPress={onPageShown} />}
      </>
    )
  }
})
jest.mock("@/components/miniapp/OfflineAppHost", () => () => null)
jest.mock("@/components/miniapp/offlineHostedPackages", () => ({isOfflineHosted: () => false}))
jest.mock("@/effects/CapsuleMenu", () => ({captureScreenshot: jest.fn(), captureScreenshotForLater: jest.fn()}))
jest.mock("@/components/ignite/Screen", () => ({Screen: require("react-native").View}))
jest.mock("@/contexts/SaferAreaContext", () => ({useSaferAreaInsets: () => ({top: 0, bottom: 0})}))
jest.mock("@/stores/navigation", () => ({useNavigationStore: () => false}))
jest.mock("@/stores/appSwitcher", () => ({appSwitcherProgress: {value: 0}}))
jest.mock("@/utils/utils", () => ({hapticBuzz: jest.fn()}))
jest.mock("react-native-gesture-handler", () => ({
  Gesture: {
    Pan: () => {
      const builder = new Proxy({}, {get: () => () => builder})
      return builder
    },
  },
  GestureDetector: ({children}: {children: React.ReactNode}) => children,
}))

const reanimated = require("react-native-reanimated")
reanimated.useSharedValue = (initial: unknown) => useRef({value: initial}).current

beforeEach(() => {
  jest.useFakeTimers()
  useMiniappPresentationStore.setState({
    closingPackageName: null,
    revealedPackageName: null,
    replacementGenerations: {},
  })
  mockMount.mockClear()
  mockSurfaces.length = 0
  mockForegroundApp = {packageName: "one", name: "One", foregrounded: true, running: true} as ClientApp
  mockStop.mockReset()
  mockStop.mockResolvedValue(undefined)
  mockStartWaits = {}
  jest.mocked(captureScreenshotForLater).mockReset()
})

afterEach(() => {
  jest.restoreAllMocks()
  jest.useRealTimers()
})

test("slow teardown cannot hide a relaunch or clear a later close animation", async () => {
  let finishFirstStop!: () => void
  mockStop.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      finishFirstStop = resolve
    }),
  )
  mockStop.mockResolvedValue(undefined)
  const app = mockForegroundApp
  const view = render(<Compositor />)

  fireEvent.press(view.getByTestId("close-miniapp"))
  expect(useMiniappPresentationStore.getState().closingPackageName).toBe("one")
  expect(mockStop).not.toHaveBeenCalled()

  await act(async () => {
    jest.advanceTimersByTime(100)
  })
  expect(mockStop).toHaveBeenCalledWith("one")
  expect(useMiniappPresentationStore.getState().closingPackageName).toBeNull()

  // A relaunch is visible while the first shutdown remains pending.
  mockForegroundApp = app
  view.rerender(<Compositor />)
  fireEvent.press(view.getByTestId("close-miniapp"))
  expect(useMiniappPresentationStore.getState().closingPackageName).toBe("one")

  await act(async () => {
    finishFirstStop()
  })
  expect(useMiniappPresentationStore.getState().closingPackageName).toBe("one")
  await act(async () => {
    jest.advanceTimersByTime(100)
  })
  expect(mockStop).toHaveBeenCalledTimes(2)
  expect(useMiniappPresentationStore.getState().closingPackageName).toBeNull()
})

test("repacking the same version remounts its WebView; ordinary store refresh does not", () => {
  const view = render(<Compositor />)
  expect(mockMount).toHaveBeenCalledTimes(1)
  mockForegroundApp = {...mockForegroundApp!}
  view.rerender(<Compositor />)
  expect(mockMount).toHaveBeenCalledTimes(1)
  act(() => useMiniappPresentationStore.getState().replaceSurface("one"))
  expect(mockMount).toHaveBeenCalledTimes(2)
  act(() => useMiniappPresentationStore.getState().replaceSurface("other"))
  expect(mockMount).toHaveBeenCalledTimes(2)
  mockForegroundApp = {...mockForegroundApp!}
  view.rerender(<Compositor />)
  expect(mockMount).toHaveBeenCalledTimes(2)
})

test.each([
  ["the same version, whose new files are in the same folder", "1.0.0"],
  ["another version", "0.9.0"],
])(
  "a miniapp its update restarted before its surface finished shrinking away mounts a new surface: %s",
  (_name, updatedVersion) => {
    // The shrink never finishes: the restart brings the miniapp back to the front first.
    jest.spyOn(reanimated, "withTiming").mockImplementation((value: unknown) => value)
    mockForegroundApp = {...mockForegroundApp!, version: "1.0.0"}
    const view = render(<Compositor />)
    expect(mockMount).toHaveBeenCalledTimes(1)

    // The update stops the miniapp: it leaves the front, and its surface starts to shrink away.
    const stopped = mockForegroundApp
    mockForegroundApp = null
    view.rerender(<Compositor />)
    expect(view.queryByTestId("close-miniapp")).not.toBeNull()
    expect(mockMount).toHaveBeenCalledTimes(1)

    // The update restarts it. The surface that loaded the files it replaced does not stay.
    mockForegroundApp = {...stopped, version: updatedVersion}
    view.rerender(<Compositor />)
    expect(mockMount).toHaveBeenCalledTimes(2)
    expect(mockMount).toHaveBeenLastCalledWith(updatedVersion)

    // A store refresh while it stays in front keeps that surface.
    mockForegroundApp = {...mockForegroundApp}
    view.rerender(<Compositor />)
    expect(mockMount).toHaveBeenCalledTimes(2)
  },
)

test.each(["back-miniapp", "minimize-miniapp"])(
  "%s keeps the surface mounted until pixel capture completes",
  async (control) => {
    jest.replaceProperty(require("react-native").Platform, "OS", "android")
    let finishCapture!: (persist: () => Promise<void>) => void
    const persist = jest.fn().mockResolvedValue(undefined)
    jest.mocked(captureScreenshotForLater).mockReturnValue(
      new Promise((resolve) => {
        finishCapture = resolve
      }),
    )
    const view = render(<Compositor />)

    fireEvent.press(view.getByTestId(control))
    await act(async () => {
      jest.advanceTimersByTime(100)
    })
    expect(captureScreenshotForLater).toHaveBeenCalledTimes(1)
    expect(mockForegroundApp?.packageName).toBe("one")
    expect(persist).not.toHaveBeenCalled()

    await act(async () => {
      finishCapture(persist)
    })
    // The surface shrinks away from two frames on.
    await act(async () => {
      jest.advanceTimersByTime(100)
    })
    expect(mockForegroundApp).toBeNull()
    expect(persist).toHaveBeenCalledTimes(1)
    expect(mockStop).not.toHaveBeenCalled()
  },
)

test.each([
  ["its update check", "check"],
  ["the update that check found", "update"],
] as const)("leaving a miniapp whose start still waits for %s cancels the open", (_name, wait) => {
  mockStartWaits = {one: wait}
  const view = render(<Compositor />)
  expect(mockStop).not.toHaveBeenCalled()

  // The person goes back from its splash, however they do: it is no longer in front.
  mockForegroundApp = null
  view.rerender(<Compositor />)
  expect(mockStop).toHaveBeenCalledTimes(1)
  expect(mockStop).toHaveBeenCalledWith("one")
})

test("another miniapp taking the front cancels it too, and leaving one that has started stops nothing", () => {
  mockStartWaits = {one: "check"}
  const view = render(<Compositor />)
  mockForegroundApp = {packageName: "two", name: "Two", foregrounded: true, running: true} as ClientApp
  view.rerender(<Compositor />)
  expect(mockStop.mock.calls).toEqual([["one"]])

  // Two runs: leaving it minimizes it.
  mockForegroundApp = null
  view.rerender(<Compositor />)
  expect(mockStop).toHaveBeenCalledTimes(1)
})

test("a miniapp opened from another one replaces it in place, and the opener stays on screen until it has drawn", () => {
  const zoomOpen = jest.spyOn(miniappZoom, "playMiniappZoomOpen")
  const view = render(<Compositor />)
  // From Home: the icon zoom.
  expect(zoomOpen).toHaveBeenCalledTimes(1)
  expect(mockSurfaces).toEqual(["one"])

  // One opens Two (`session.miniapps.open`): no zoom, and One's screen, the same instance, stays over Two's.
  mockForegroundApp = {packageName: "two", name: "Two", foregrounded: true, running: true} as ClientApp
  view.rerender(<Compositor />)
  expect(zoomOpen).toHaveBeenCalledTimes(1)
  expect(mockSurfaces).toEqual(["one", "two"])
  expect(mockMount).toHaveBeenCalledTimes(2)
  // Only Two's screen answers for the page drawn.
  expect(view.queryByTestId("page-shown-one")).toBeNull()

  // Two has drawn: One's screen goes a moment later, once Two's first frame is on screen, with nothing in between.
  fireEvent.press(view.getByTestId("page-shown-two"))
  expect(mockSurfaces).toEqual(["one", "two"])
  act(() => {
    jest.advanceTimersByTime(120)
  })
  expect(mockSurfaces).toEqual(["two"])
  expect(mockMount).toHaveBeenCalledTimes(2)
})

test("back to the opener before the one it opened has drawn keeps the opener's screen", () => {
  const view = render(<Compositor />)
  mockForegroundApp = {packageName: "two", name: "Two", foregrounded: true, running: true} as ClientApp
  view.rerender(<Compositor />)
  expect(mockSurfaces).toEqual(["one", "two"])

  mockForegroundApp = {packageName: "one", name: "One", foregrounded: true, running: true} as ClientApp
  view.rerender(<Compositor />)
  expect(mockSurfaces).toEqual(["one"])
  expect(mockMount).toHaveBeenCalledTimes(2)
})

test("the opener's screen goes after a while even if the page it opened never says it drew", () => {
  const view = render(<Compositor />)
  mockForegroundApp = {packageName: "two", name: "Two", foregrounded: true, running: true} as ClientApp
  view.rerender(<Compositor />)
  expect(mockSurfaces).toEqual(["one", "two"])
  act(() => {
    jest.advanceTimersByTime(5000)
  })
  expect(mockSurfaces).toEqual(["two"])
})

test("each screen's layer is a real view from its first frame, so becoming the opener's layer moves nothing", () => {
  // A layer only for layout gets its native view once it turns into the opener's layer (pointerEvents="none"), and
  // the opener's WebView moves into it: on Android, a moved WebView shows nothing for a frame.
  const view = render(<Compositor />)
  /** The keyed layer of each screen on show, in drawing order (the last one on top). */
  const layers = () =>
    view.getAllByTestId("close-miniapp").map((control) => {
      let node = control.parent
      while (node && !(typeof node.type === "string" && node.props.className === "absolute inset-0")) node = node.parent
      return {collapsable: node?.props.collapsable, pointerEvents: node?.props.pointerEvents}
    })
  expect(layers()).toEqual([{collapsable: false, pointerEvents: undefined}])

  // One opens Two: Two's layer, and One's, now held over it and untouchable, both stay real views.
  mockForegroundApp = {packageName: "two", name: "Two", foregrounded: true, running: true} as ClientApp
  view.rerender(<Compositor />)
  expect(layers()).toEqual([
    {collapsable: false, pointerEvents: undefined},
    {collapsable: false, pointerEvents: "none"},
  ])
})
