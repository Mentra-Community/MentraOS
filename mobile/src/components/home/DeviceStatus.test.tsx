import {act, fireEvent, render, waitFor} from "@testing-library/react-native"
import {engine, SETTINGS} from "@mentra/engine"
import {useSettingsStore} from "@mentra/engine-host-internal"
import type {ReactNode} from "react"

import {batteryColor, batteryFillWidth, GlassesStatus} from "./DeviceStatus"
import {useNavigationStore} from "@/stores/navigation"
import {cancelPairingModeConnect} from "@/stores/pairingModeConnect"
import {showAlert} from "@/utils/AlertUtils"
import {checkConnectivityRequirementsUI} from "@/utils/PermissionsUtils"
import en from "@/i18n/en"
import {unpairSavedGlasses} from "@/utils/pairing/unpairSavedGlasses"

jest.mock("@/stores/navigation", () => ({useNavigationStore: {getState: jest.fn()}}))
jest.mock("@/utils/AlertUtils", () => ({showAlert: jest.fn()}))
jest.mock("@/utils/pairing/unpairSavedGlasses", () => ({unpairSavedGlasses: jest.fn(() => Promise.resolve())}))
jest.mock("@/utils/PermissionsUtils", () => ({checkConnectivityRequirementsUI: jest.fn()}))
jest.mock("@/i18n", () => ({translate: (key: string) => key}))
jest.mock("expo-battery", () => ({
  useBatteryLevel: () => 0.8,
  useBatteryState: () => 1,
  usePowerState: () => ({batteryLevel: 0.8, batteryState: 1, lowPowerMode: false}),
  BatteryState: {UNKNOWN: 0, UNPLUGGED: 1, CHARGING: 2, FULL: 3},
}))
jest.mock("@/contexts/ThemeContext", () => ({
  useAppTheme: () => ({theme: {colors: {foreground: "#111", background: "#fff"}}}),
}))
jest.mock("@/components/ignite", () => {
  const {Pressable, Text: RNText} = require("react-native")
  return {
    Button: ({
      onPress,
      tx,
      accessibilityLabel,
      disabled,
      children,
    }: {
      onPress?: () => void
      tx?: string
      accessibilityLabel?: string
      disabled?: boolean
      children?: ReactNode
    }) => (
      <Pressable accessibilityLabel={accessibilityLabel ?? tx} onPress={onPress} disabled={disabled}>
        {children}
      </Pressable>
    ),
    Text: ({text, tx}: {text?: string; tx?: string}) => <RNText>{text ?? tx}</RNText>,
    Icon: () => null,
  }
})
jest.mock("@/components/ui/GlassView", () => {
  const {View} = require("react-native")
  return function MockGlassView({children}: {children: ReactNode}) {
    return <View>{children}</View>
  }
})
jest.mock("@/components/mirror/GlassesDisplayMirror", () => () => null)
jest.mock("assets/icons/component/MicIcon", () => () => null)

describe("Mentra Live pairing state on Home", () => {
  const push = jest.fn()
  const clearHistoryAndGoHome = jest.fn()

  const setStatus = (pairingState: unknown, overrides: Record<string, unknown> = {}) =>
    (engine.glasses.status as jest.Mock).mockReturnValue({
      state: "disconnected",
      fullyBooted: false,
      battery: 0,
      charging: false,
      case: {removed: true, battery: 0, open: false},
      pairingState,
      ...overrides,
    })

  beforeEach(async () => {
    jest.clearAllMocks()
    ;(useNavigationStore.getState as jest.Mock).mockReturnValue({push, clearHistoryAndGoHome})
    cancelPairingModeConnect()
    engine.pairing.onScanning = jest.fn(() => () => {})
    ;(engine.pairing.scanning as jest.Mock).mockReturnValue(false)
    setStatus({state: "pairing_rejected"})
    await useSettingsStore.getState().resetAllSettingsLocally()
    await useSettingsStore.getState().setSetting(SETTINGS.default_wearable.key, "Mentra Live", false)
    await useSettingsStore.getState().setSetting(SETTINGS.device_name.key, "Mentra_Live_ABCD", false)
  })

  it("uses the exact Pair Again label", () => {
    expect(en.home.pairAgain).toBe("Pair Again")
  })

  describe("pairing_rejected", () => {
    it("says another phone has the glasses and offers one Pair Again", () => {
      const screen = render(<GlassesStatus defaultOpen />)
      expect(screen.getByText("Mentra Live")).toBeTruthy()
      expect(screen.getByText("home:connectedToAnotherPhone")).toBeTruthy()
      expect(screen.getAllByLabelText("home:pairAgain")).toHaveLength(1)
      // No unpair or forget action, no Connect.
      expect(screen.queryByLabelText("settings:forgetGlasses")).toBeNull()
      expect(screen.queryByLabelText("home:connectGlasses")).toBeNull()
      expect(screen.queryByLabelText("pairing:cancelPairing")).toBeNull()
      expect(screen.queryByText(/unpaired|owner/i)).toBeNull()
    })

    it("keeps Pair Again its own element, and the card's info opens settings when activated", () => {
      const screen = render(<GlassesStatus defaultOpen />)
      // The glasses' name is the card's info button; Pair Again is a separate element.
      const [info, ...others] = screen.getAllByRole("button").filter((button) => button.props.onAccessibilityTap)
      expect(others).toHaveLength(0)
      expect(screen.getAllByLabelText("home:pairAgain")).toHaveLength(1)
      // VoiceOver and the Mac driver activate it through accessibilityTap, not a touch.
      fireEvent(info, "accessibilityTap")
      expect(push).toHaveBeenCalledWith("/miniapps/settings/main", {transition: "simple_push"})
    })

    it("opens Mentra Live pairing prep without a confirmation and never unpairs", async () => {
      const screen = render(<GlassesStatus defaultOpen />)
      fireEvent.press(screen.getByLabelText("home:pairAgain"))
      expect(push).toHaveBeenCalledTimes(1)
      expect(push).toHaveBeenCalledWith("/pairing/prep", {deviceModel: "Mentra Live"})
      expect(showAlert).not.toHaveBeenCalled()
      expect(unpairSavedGlasses).not.toHaveBeenCalled()
      expect(engine.glasses.unpair).not.toHaveBeenCalled()
      expect(engine.glasses.forget).not.toHaveBeenCalled()
      expect(clearHistoryAndGoHome).not.toHaveBeenCalled()
    })

    it("opens glasses settings from the card and does not start pairing", () => {
      const screen = render(<GlassesStatus defaultOpen />)
      fireEvent.press(screen.getByText("Mentra Live"))
      expect(push).toHaveBeenCalledTimes(1)
      expect(push).toHaveBeenCalledWith("/miniapps/settings/main", {transition: "simple_push"})
      expect(unpairSavedGlasses).not.toHaveBeenCalled()
    })

    it("does not show Pair Again while the glasses are connected", () => {
      setStatus({state: "pairing_rejected"}, {state: "connected", fullyBooted: true, battery: 80})
      const screen = render(<GlassesStatus defaultOpen />)
      expect(screen.queryByLabelText("home:pairAgain")).toBeNull()
    })

    it("does not show Pair Again for another model", async () => {
      await useSettingsStore.getState().setSetting(SETTINGS.default_wearable.key, "Even Realities G1", false)
      const screen = render(<GlassesStatus defaultOpen />)
      expect(screen.queryByLabelText("home:pairAgain")).toBeNull()
    })
  })

  describe("pairing_mode and generic disconnects", () => {
    it("offers Connect glasses right away, with no spinner and no Pair Again, while the glasses are in pairing mode", () => {
      setStatus({state: "pairing_mode", windowId: 4, endsAtMs: Date.now() + 120_000})
      const screen = render(<GlassesStatus defaultOpen />)
      expect(screen.getByLabelText("home:connectGlasses")).toBeTruthy()
      expect(screen.queryByText("common:cancel")).toBeNull()
      expect(screen.queryByLabelText("home:pairAgain")).toBeNull()
    })

    it("Connect glasses during pairing mode takes the glasses back from their window and shows Cancel", async () => {
      setStatus({state: "pairing_mode", windowId: 4, endsAtMs: Date.now() + 120_000})
      ;(checkConnectivityRequirementsUI as jest.Mock).mockResolvedValue(true)
      ;(engine.glasses.hasDefaultDevice as jest.Mock).mockResolvedValue(true)
      ;(engine.glasses.connectDefault as jest.Mock).mockClear()
      ;(engine.glasses.connectInPairingMode as jest.Mock).mockClear().mockResolvedValue(undefined)
      ;(engine.pairing.scanning as jest.Mock).mockReturnValue(false)
      const screen = render(<GlassesStatus defaultOpen />)
      fireEvent.press(screen.getByLabelText("home:connectGlasses"))
      await waitFor(() => expect(engine.glasses.connectInPairingMode).toHaveBeenCalledTimes(1))
      expect(engine.glasses.connectDefault).not.toHaveBeenCalled()
    })

    describe("while the link is connecting", () => {
      const realReadiness = (engine.pairing.readiness as jest.Mock).getMockImplementation()
      const pressConnectInPairingMode = () => {
        setStatus({state: "pairing_mode", windowId: 4, endsAtMs: Date.now() + 120_000})
        ;(checkConnectivityRequirementsUI as jest.Mock).mockResolvedValue(true)
        ;(engine.glasses.hasDefaultDevice as jest.Mock).mockResolvedValue(true)
        const screen = render(<GlassesStatus defaultOpen />)
        fireEvent.press(screen.getByLabelText("home:connectGlasses"))
        return screen
      }

      beforeEach(() => {
        ;(engine.pairing.readiness as jest.Mock).mockReturnValue({connected: false, nativeLinkBusy: true})
        ;(engine.glasses.connectInPairingMode as jest.Mock).mockClear().mockResolvedValue(undefined)
      })
      afterEach(() => {
        ;(engine.pairing.readiness as jest.Mock).mockImplementation(realReadiness)
      })

      it("still offers Connect glasses in pairing mode: only the person's press connects", () => {
        setStatus({state: "pairing_mode", windowId: 4, endsAtMs: Date.now() + 120_000})
        const screen = render(<GlassesStatus defaultOpen />)
        expect(screen.getByLabelText("home:connectGlasses")).toBeTruthy()
        expect(screen.queryByText("common:cancel")).toBeNull()
      })

      it("keeps Cancel, and never offers Connect glasses again, while the person's attempt connects", async () => {
        const screen = pressConnectInPairingMode()
        await waitFor(() => expect(engine.glasses.connectInPairingMode).toHaveBeenCalledTimes(1))
        // The scan has stopped and the link is connecting, with the glasses still in pairing mode.
        await waitFor(() => expect(screen.getByText("common:cancel")).toBeTruthy())
        expect(screen.queryByLabelText("home:connectGlasses")).toBeNull()
      })

      it("shows Cancel as soon as Connect glasses is pressed, before the SDK reports anything", async () => {
        ;(engine.pairing.readiness as jest.Mock).mockReturnValue({connected: false, nativeLinkBusy: false})
        let connected = () => {}
        ;(engine.glasses.connectInPairingMode as jest.Mock).mockReturnValue(
          new Promise<void>((resolve) => {
            connected = resolve
          }),
        )
        const screen = pressConnectInPairingMode()
        await waitFor(() => expect(screen.getByText("common:cancel")).toBeTruthy())
        expect(screen.queryByLabelText("home:connectGlasses")).toBeNull()

        // The call returned and nothing is connecting: the attempt is over.
        await act(async () => connected())
        expect(screen.getByLabelText("home:connectGlasses")).toBeTruthy()
      })

      it("Cancel ends the attempt and offers Connect glasses again for the same window", async () => {
        const screen = pressConnectInPairingMode()
        await waitFor(() => expect(screen.getByText("common:cancel")).toBeTruthy())
        fireEvent.press(screen.getByText("common:cancel"))
        await waitFor(() => expect(engine.glasses.disconnect).toHaveBeenCalledTimes(1))
        expect(screen.getByLabelText("home:connectGlasses")).toBeTruthy()
        expect(screen.queryByText("common:cancel")).toBeNull()
      })

      it("a new pairing window starts with Connect glasses, whatever happened in the last one", async () => {
        let notify = () => {}
        ;(engine.glasses.onStatus as jest.Mock).mockImplementation((listener) => {
          notify = listener
          return () => {}
        })
        const screen = pressConnectInPairingMode()
        await waitFor(() => expect(screen.getByText("common:cancel")).toBeTruthy())
        act(() => {
          setStatus({state: "pairing_mode", windowId: 5, endsAtMs: Date.now() + 120_000})
          notify()
        })
        expect(screen.getByLabelText("home:connectGlasses")).toBeTruthy()
        expect(screen.queryByText("common:cancel")).toBeNull()
      })
    })

    it("keeps the reconnecting card when pairing mode ends, until the reconnect has had time to start", () => {
      jest.useFakeTimers()
      try {
        setStatus({state: "pairing_mode", windowId: 4, endsAtMs: Date.now() + 120_000})
        let notify = () => {}
        ;(engine.glasses.onStatus as jest.Mock).mockImplementation((listener) => {
          notify = listener
          return () => {}
        })
        const screen = render(<GlassesStatus defaultOpen />)
        expect(screen.getByLabelText("home:connectGlasses")).toBeTruthy()

        act(() => {
          setStatus({state: "normal"})
          notify()
        })
        expect(screen.queryByLabelText("home:connectGlasses")).toBeNull()
        expect(screen.getByText("common:cancel")).toBeTruthy()

        act(() => {
          jest.advanceTimersByTime(3000)
        })
        expect(screen.getByLabelText("home:connectGlasses")).toBeTruthy()
      } finally {
        jest.useRealTimers()
      }
    })

    it("shows the normal Connect card after a generic disconnect", () => {
      setStatus({state: "normal"})
      const screen = render(<GlassesStatus defaultOpen />)
      expect(screen.getByLabelText("home:connectGlasses")).toBeTruthy()
      expect(screen.queryByLabelText("home:pairAgain")).toBeNull()
    })

    it("tolerates a status snapshot without a pairing state", () => {
      setStatus(undefined)
      const screen = render(<GlassesStatus defaultOpen />)
      expect(screen.getByLabelText("home:connectGlasses")).toBeTruthy()
    })
  })
})

describe("G2 arm progress on Home", () => {
  beforeEach(async () => {
    jest.clearAllMocks()
    ;(useNavigationStore.getState as jest.Mock).mockReturnValue({push: jest.fn()})
    engine.pairing.onScanning = jest.fn(() => () => {})
    await useSettingsStore.getState().resetAllSettingsLocally()
    await useSettingsStore.getState().setSetting(SETTINGS.default_wearable.key, "Even Realities G2", false)
    await useSettingsStore.getState().setSetting(SETTINGS.device_name.key, "test-selected-pair", false)
  })

  it.each(["left", "right"] as const)(
    "shows the native delayed %s-arm notice and clears it on the next status",
    (missingArm) => {
      const status = {state: "disconnected", fullyBooted: false, case: {}, g2MissingArm: missingArm as string | null}
      ;(engine.glasses.status as jest.Mock).mockImplementation(() => status)
      let notify = () => {}
      ;(engine.glasses.onStatus as jest.Mock).mockImplementation((listener) => {
        notify = listener
        return () => {}
      })
      const screen = render(<GlassesStatus defaultOpen />)
      const key = missingArm === "left" ? "pairing:g2WaitingForLeft" : "pairing:g2WaitingForRight"
      expect(screen.getByText(key)).toBeTruthy()
      act(() => {
        // Snapshot updates use a new object, as the real engine projection does.
        ;(engine.glasses.status as jest.Mock).mockReturnValue({...status, g2MissingArm: null})
        notify()
      })
      expect(screen.queryByText(key)).toBeNull()
    },
  )
})

describe("Phone Mode card on Home", () => {
  const push = jest.fn()

  beforeEach(async () => {
    jest.clearAllMocks()
    ;(useNavigationStore.getState as jest.Mock).mockReturnValue({push})
    engine.pairing.onScanning = jest.fn(() => () => {})
    ;(engine.pairing.scanning as jest.Mock).mockReturnValue(false)
    ;(engine.glasses.status as jest.Mock).mockReturnValue({
      state: "connected",
      fullyBooted: true,
      battery: -1,
      charging: false,
      case: {removed: true, battery: 0, open: false},
    })
    await useSettingsStore.getState().resetAllSettingsLocally()
    await useSettingsStore.getState().setSetting(SETTINGS.default_wearable.key, "Simulated Glasses", false)
  })

  it("opens settings from the open card's phone, as the glasses' picture does", () => {
    const screen = render(<GlassesStatus defaultOpen />)
    fireEvent.press(screen.getByTestId("home.phone"))
    expect(push).toHaveBeenCalledWith("/miniapps/settings/main", {transition: "simple_push"})
  })

  it("opens settings from the open card's Phone Mode title, by touch and by accessibility", () => {
    const screen = render(<GlassesStatus defaultOpen />)
    fireEvent.press(screen.getByText("onboarding:phoneMode"))
    expect(push).toHaveBeenCalledTimes(1)
    const [info] = screen.getAllByRole("button").filter((button) => button.props.onAccessibilityTap)
    fireEvent(info, "accessibilityTap")
    expect(push).toHaveBeenCalledTimes(2)
    expect(push).toHaveBeenLastCalledWith("/miniapps/settings/main", {transition: "simple_push"})
  })

  // Routines read "Glasses, 80%" on the closed ring as glasses connected: in Phone Mode the ring is the phone's.
  it("names the closed ring Phone mode, with the phone's battery", () => {
    const screen = render(<GlassesStatus />)
    const ring = screen.getByTestId("home.glasses.open")
    expect(ring.props.accessibilityLabel).toBe("onboarding:phoneMode")
    expect(ring.props.accessibilityValue).toMatchObject({text: "80%"})
  })

  it("the closed card's phone opens the card, not settings", () => {
    const screen = render(<GlassesStatus />)
    fireEvent.press(screen.getByTestId("home.phone"))
    expect(push).not.toHaveBeenCalled()
    expect(screen.getByTestId("home.glasses.close")).toBeTruthy()
  })
})

describe("the closed ring's touch target", () => {
  beforeEach(async () => {
    jest.clearAllMocks()
    ;(useNavigationStore.getState as jest.Mock).mockReturnValue({push: jest.fn()})
    engine.pairing.onScanning = jest.fn(() => () => {})
    ;(engine.pairing.scanning as jest.Mock).mockReturnValue(false)
    await useSettingsStore.getState().resetAllSettingsLocally()
    await useSettingsStore.getState().setSetting(SETTINGS.default_wearable.key, "Simulated Glasses", false)
  })

  // iPhone Duo folded: the system's column takes part of the window, so the window is wider than Home.
  it("opens to the width of the area it is drawn in, not the window's", () => {
    const screen = render(<GlassesStatus top={40} edge={24} />)
    fireEvent(screen.getByTestId("home.glasses.area"), "layout", {
      nativeEvent: {layout: {x: 0, y: 0, width: 382, height: 678}},
    })
    fireEvent.press(screen.getByTestId("home.glasses.open"))
    expect(screen.getByTestId("home.glasses.contents").props.style).toEqual(
      expect.arrayContaining([expect.objectContaining({width: 334})]),
    )
  })

  it("reaches 12 past the 54 ring on every side, around where the ring is drawn", () => {
    const screen = render(<GlassesStatus top={40} edge={24} />)
    const target = screen.getByTestId("home.glasses.open")
    expect(target.props.style).toMatchObject({right: 12, top: 28, width: 78, height: 78})
    fireEvent.press(target)
    expect(screen.getByTestId("home.glasses.close")).toBeTruthy()
    expect(screen.queryByTestId("home.glasses.open")).toBeNull()
  })
})

describe("the closed ring's spoken value", () => {
  const status = (overrides: Record<string, unknown>) => ({
    state: "connected",
    fullyBooted: true,
    battery: 99,
    charging: false,
    case: {removed: true, battery: 0, open: false},
    pairingState: {state: "normal"},
    ...overrides,
  })

  beforeEach(async () => {
    jest.clearAllMocks()
    ;(useNavigationStore.getState as jest.Mock).mockReturnValue({push: jest.fn()})
    engine.pairing.onScanning = jest.fn(() => () => {})
    ;(engine.pairing.scanning as jest.Mock).mockReturnValue(false)
    await useSettingsStore.getState().resetAllSettingsLocally()
    await useSettingsStore.getState().setSetting(SETTINGS.default_wearable.key, "Mentra Live", false)
    await useSettingsStore.getState().setSetting(SETTINGS.device_name.key, "Mentra_Live_ABCD", false)
  })

  // Android rewrites the ring's spoken "Glasses, …" only when its value has a text, so the battery must be replaced
  // by another word when the glasses go, never just dropped.
  it("says the battery while the glasses are connected, and Disconnected once they go", () => {
    let notify = () => {}
    ;(engine.glasses.onStatus as jest.Mock).mockImplementation((listener) => {
      notify = listener
      return () => {}
    })
    ;(engine.glasses.status as jest.Mock).mockReturnValue(status({}))
    const screen = render(<GlassesStatus />)
    expect(screen.getByTestId("home.glasses.open").props.accessibilityLabel).toBe("home:glasses")
    expect(screen.getByTestId("home.glasses.open").props.accessibilityValue).toMatchObject({text: "99%"})
    act(() => {
      ;(engine.glasses.status as jest.Mock).mockReturnValue(status({state: "disconnected", fullyBooted: false}))
      notify()
    })
    expect(screen.getByTestId("home.glasses.open").props.accessibilityValue).toMatchObject({
      text: "connection:disconnected",
    })
  })

  it("says Connected while the glasses' battery is not known yet", () => {
    ;(engine.glasses.status as jest.Mock).mockReturnValue(status({battery: -1}))
    const screen = render(<GlassesStatus />)
    expect(screen.getByTestId("home.glasses.open").props.accessibilityValue).toMatchObject({
      text: "connection:connected",
    })
  })

  it("says Connecting while the phone looks for them", () => {
    ;(engine.pairing.scanning as jest.Mock).mockReturnValue(true)
    ;(engine.glasses.status as jest.Mock).mockReturnValue(status({state: "disconnected", fullyBooted: false}))
    const screen = render(<GlassesStatus />)
    expect(screen.getByTestId("home.glasses.open").props.accessibilityValue).toMatchObject({
      text: "connection:connecting",
    })
  })

  it("goes round in gray while the phone reconnects to them, and stops once they are back", async () => {
    let notify = () => {}
    ;(engine.glasses.onStatus as jest.Mock).mockImplementation((listener) => {
      notify = listener
      return () => {}
    })
    let scanned: (scanning: boolean) => void = () => {}
    engine.pairing.onScanning = jest.fn((listener) => {
      scanned = listener
      return () => {}
    })
    ;(engine.pairing.scanning as jest.Mock).mockReturnValue(true)
    ;(engine.glasses.status as jest.Mock).mockReturnValue(status({state: "disconnected", fullyBooted: false}))
    const screen = render(<GlassesStatus />)
    expect(screen.getByTestId("home.glasses.reconnecting")).toBeTruthy()
    act(() => {
      ;(engine.pairing.scanning as jest.Mock).mockReturnValue(false)
      ;(engine.glasses.status as jest.Mock).mockReturnValue(status({}))
      scanned(false)
      notify()
    })
    // The card holds "searching" a moment past the search, so Connect glasses doesn't flash before they connect.
    await act(() => new Promise((resolve) => setTimeout(resolve, 600)))
    expect(screen.queryByTestId("home.glasses.reconnecting")).toBeNull()
  })

  it("shows a bolt on the ring and the card's battery while the glasses charge, and none otherwise", () => {
    ;(engine.glasses.status as jest.Mock).mockReturnValue(status({battery: 100, charging: true}))
    const charging = render(<GlassesStatus defaultOpen />)
    expect(charging.getByTestId("home.glasses.charging")).toBeTruthy()
    expect(charging.getByTestId("home.glasses.ring.charging")).toBeTruthy()
    ;(engine.glasses.status as jest.Mock).mockReturnValue(status({battery: 100}))
    const notCharging = render(<GlassesStatus defaultOpen />)
    expect(notCharging.queryByTestId("home.glasses.charging")).toBeNull()
    expect(notCharging.queryByTestId("home.glasses.ring.charging")).toBeNull()
  })

  it("does not go round while the glasses are just disconnected", () => {
    ;(engine.glasses.status as jest.Mock).mockReturnValue(status({state: "disconnected", fullyBooted: false}))
    const screen = render(<GlassesStatus />)
    expect(screen.queryByTestId("home.glasses.reconnecting")).toBeNull()
  })
})

describe("the glasses' Wi-Fi button on the open card", () => {
  beforeEach(async () => {
    jest.clearAllMocks()
    ;(useNavigationStore.getState as jest.Mock).mockReturnValue({push: jest.fn()})
    engine.pairing.onScanning = jest.fn(() => () => {})
    ;(engine.pairing.scanning as jest.Mock).mockReturnValue(false)
    ;(engine.glasses.status as jest.Mock).mockReturnValue({
      state: "connected",
      fullyBooted: true,
      battery: 99,
      charging: false,
      case: {removed: true, battery: 0, open: false},
      pairingState: {state: "normal"},
    })
    await useSettingsStore.getState().resetAllSettingsLocally()
  })

  it.each([
    ["Mentra Live", true],
    ["Mentra Live 2", false],
  ])("%s: shown %s", async (model, shown) => {
    await useSettingsStore.getState().setSetting(SETTINGS.default_wearable.key, model, false)
    await useSettingsStore.getState().setSetting(SETTINGS.device_name.key, "Mentra_Live_ABCD", false)
    const screen = render(<GlassesStatus defaultOpen />)
    expect(screen.queryByLabelText("wifi:wifi") !== null).toBe(shown)
  })
})

// PREVELA-45: Home once drew 46% as one bar of four. The battery now fills in proportion to the level.
describe("the glasses' battery on Home", () => {
  it.each([
    [0, 3.2],
    [10, 3.2],
    [25, 5.35],
    [46, 9.844],
    [50, 10.7],
    [75, 16.05],
    [100, 21.4],
  ])("fills %i%% to %f of 21.4", (level, width) => {
    expect(batteryFillWidth(level)).toBeCloseTo(width)
  })

  it.each([
    [14, "#ef4444"],
    [15, "#f97316"],
    [39, "#f97316"],
    [40, "#22c55e"],
    [46, "#22c55e"],
  ])("colors %i%% %s", (level, color) => {
    expect(batteryColor(level)).toBe(color)
  })
})
