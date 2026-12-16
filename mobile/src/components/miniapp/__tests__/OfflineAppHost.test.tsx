import {act, render} from "@testing-library/react-native"
import OfflineAppHost from "@/components/miniapp/OfflineAppHost"
import {useCapsuleStore} from "@/stores/capsule"
import {useNavigationStore} from "@/stores/navigation"

jest.mock("expo-router", () => ({useLocalSearchParams: () => ({})}))
jest.mock("react-native-screens", () => {
  const {View: MockView} = require("react-native")
  return {ScreenStack: MockView, Screen: MockView}
})
jest.mock("@/effects/CapsuleMenu", () => ({__esModule: true, default: () => null, captureScreenshot: jest.fn()}))
jest.mock("@/contexts/NavigationHistoryContext", () => ({
  focusEffectPreventBack: jest.fn(),
  useCaptureOnNativeBack: jest.fn(),
}))
jest.mock("@/contexts/ThemeContext", () => ({useAppTheme: () => ({theme: {colors: {background: "#fff"}}})}))
jest.mock("@/contexts/SaferAreaContext", () => ({useSaferAreaInsets: () => ({top: 0, bottom: 0, left: 0, right: 0})}))
jest.mock("@mentra/engine", () => ({
  BgTimer: {setTimeout: jest.fn(), clearTimeout: jest.fn()},
  engine: {miniapps: {clearForeground: jest.fn(), stop: jest.fn()}},
}))

const mockPress = jest.fn()
jest.mock("@/components/miniapp/offlineAppRegistry", () => {
  const {useMemo, useRef} = require("react")
  const {useRegisterCapsule} = require("@/stores/capsule")
  function First() {
    const viewShotRef = useRef(null)
    const chrome = useMemo(
      () => ({back: false, actions: [{id: "settings", label: "Settings", icon: "settings"}], tabs: null}),
      [],
    )
    useRegisterCapsule({packageName: "com.test.hosted", viewShotRef, chrome, onChromePress: mockPress})
    return null
  }
  function Second() {
    const viewShotRef = useRef(null)
    useRegisterCapsule({packageName: "com.test.hosted", viewShotRef})
    return null
  }
  return {
    offlineAppRegistry: {"com.test.hosted": {initialRoute: "/first", routes: {"/first": First, "/second": Second}}},
  }
})

function renderHost() {
  return render(
    <OfflineAppHost packageName="com.test.hosted" onExit={jest.fn()} onClose={jest.fn()} onMinimize={jest.fn()} />,
  )
}

beforeEach(() => {
  mockPress.mockReset()
  useCapsuleStore.setState({active: null})
})

describe("OfflineAppHost's capsule", () => {
  it("draws the chrome its screen in front declares, and sends that screen its presses", () => {
    renderHost()

    const active = useCapsuleStore.getState().active
    expect(active?.packageName).toBe("com.test.hosted")
    expect(active?.chrome?.actions.map((action) => action.id)).toEqual(["settings"])
    act(() => active?.onChromePress?.({type: "action", id: "settings"}))
    expect(mockPress).toHaveBeenCalledWith({type: "action", id: "settings"})
  })

  it("stays the host's own: a hosted screen's registration doesn't replace it", () => {
    const onMinimize = jest.fn()
    render(
      <OfflineAppHost packageName="com.test.hosted" onExit={jest.fn()} onClose={jest.fn()} onMinimize={onMinimize} />,
    )

    act(() => {
      void useCapsuleStore.getState().active?.handleLeftPress(true)
    })
    expect(onMinimize).toHaveBeenCalled()
    expect(useCapsuleStore.getState().active?.visibleOnRoutes).toEqual(["/intentionally-not-a-real-route"])
  })

  it("takes the chrome away while another screen is over it, and gives it back once that one has gone", () => {
    renderHost()

    act(() => useNavigationStore.getState().push("/second"))
    expect(useCapsuleStore.getState().active?.chrome).toBeUndefined()

    act(() => useNavigationStore.getState().goBack())
    expect(useCapsuleStore.getState().active?.chrome?.actions.map((action) => action.id)).toEqual(["settings"])
  })
})
