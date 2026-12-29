import React from "react"
import {BackHandler} from "react-native"
import {render, act, fireEvent, waitFor} from "@testing-library/react-native"

import {useGlassesStore} from "../../../../modules/engine/src/stores/glasses"
import {useNavigationStore} from "@/stores/navigation"

import {useConnectionOverlayConfig} from "@/contexts/ConnectionOverlayContext"
import GlobalEventEmitter from "@/utils/GlobalEventEmitter"

import {initI18n} from "@/i18n"

import OtaProgressScreen from "@/app/ota/progress"
import {BES_RESTART_TIMEOUT_MS, MINIMUM_OTA_STATUS_BUILD, OTA_ERROR_ENGLISH_COPY, OtaProgressMessages} from "@mentra/engine"
import {BES_INSTALL_RESTART_MESSAGE} from "@/utils/otaErrorMapping"
import {beginOtaAutoChain, isOtaAutoChainActive, stopOtaAutoChain} from "@/services/otaAutoChain"

const mockReplace = jest.fn()
const AUTO_CHAIN_RELEASE_RANGE = {fromVersion: "3.0.0", toVersion: "3.1.0-dev.1"}

// super_mode is controlled through the REAL settings store — the screen's
// useSetting comes from the global @mentra/engine mock, which passes the real
// store-backed hook through.
import {useSettingsStore} from "../../../../modules/engine/src/stores/settings"
const setSuperMode = (enabled: boolean) => useSettingsStore.getState().setSetting("super_mode", enabled, false)

// The screen navigates through the real navigation store; expo-router's imperative router
// throws before a navigator has rendered, and none renders here.
jest.mock("expo-router", () => ({
  ...jest.requireActual("expo-router"),
  router: {
    back: jest.fn(),
    canGoBack: () => true,
    dismissAll: jest.fn(),
    dismissTo: jest.fn(),
    navigate: jest.fn(),
    push: jest.fn(),
    replace: jest.fn(),
  },
}))

// Change Wi-Fi pushes its screens over this one, which stays mounted but loses focus.
let mockFocused = true
jest.mock("expo-router/react-navigation", () => ({useIsFocused: () => mockFocused}))

jest.mock("@/contexts/NavigationHistoryContext", () => ({
  focusEffectLockScreen: jest.fn(),
  focusEffectPreventBack: jest.fn(),
  useNavigationHistory: () => ({replace: mockReplace}),
}))

jest.mock("@/contexts/ThemeContext", () => ({
  useAppTheme: () => ({
    theme: {
      colors: {
        primary: "#000",
        foreground: "#000",
        textDim: "#888",
        border: "#ccc",
        error: "#f00",
      },
    },
  }),
}))

jest.mock("@/components/brands/MentraLogoStandalone", () => ({
  MentraLogoStandalone: () => null,
}))

// NOTE: @/utils/GlobalEventEmitter is intentionally NOT re-mocked here — the shim
// resolves to the shared island emitter instance, which is the one the island
// OtaInstallCoordinator listens on for ota_start_ack / mtk_update_complete.

jest.mock("@/components/ignite", () => {
  const {View, Text: RNText, TouchableOpacity} = require("react-native")
  const React = require("react")
  return {
    Screen: ({children}: any) => React.createElement(View, {testID: "screen"}, children),
    Header: () => null,
    Button: ({text, onPress}: any) =>
      React.createElement(
        TouchableOpacity,
        {testID: `button-${text}`, onPress},
        React.createElement(RNText, null, text),
      ),
    Text: ({text}: any) => React.createElement(RNText, null, text),
    Icon: () => null,
  }
})

const sb = (n: number) => String(n)

const BluetoothSdk = require("@mentra/bluetooth-sdk-internal").default

function connectedGlassesInfo(values = {}) {
  return {connection: {state: "connected", fullyBooted: true} as const, ...values}
}

function setGlassesConnected() {
  useGlassesStore.getState().setGlassesInfo(connectedGlassesInfo())
}

function setGlassesDisconnected() {
  useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
}

beforeAll(async () => {
  await initI18n()
})

const realFetch = global.fetch
afterAll(() => {
  global.fetch = realFetch
})

beforeEach(() => {
  jest.useFakeTimers()
  // The release pin is a Mentra Live manifest, not an index: the update starts from the pin itself.
  global.fetch = jest.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({versionCode: 1}),
  })) as unknown as typeof fetch
  setSuperMode(false)
  useGlassesStore.getState().reset()
  void useSettingsStore.getState().setSetting("default_wearable", "Mentra Live", false)
  useConnectionOverlayConfig.getState().clearConfig()
  mockReplace.mockClear()
  BluetoothSdk.queryOtaStatus.mockClear()
  BluetoothSdk.startOtaUpdate.mockReset().mockResolvedValue(undefined)
  stopOtaAutoChain()
})

afterEach(() => {
  stopOtaAutoChain()
  jest.useRealTimers()
})

describe("progress.tsx display states", () => {
  it("starts in starting state", () => {
    setGlassesConnected()
    const {getByText} = render(<OtaProgressScreen />)
    expect(getByText("Starting update…")).toBeDefined()
  })

  it("transitions to updating on in_progress ota_status", () => {
    setGlassesConnected()
    const {getByText, getAllByText} = render(<OtaProgressScreen />)

    act(() => {
      useGlassesStore.getState().setOtaStatus({
        sessionId: "s1",
        totalSteps: 2,
        currentStep: 1,
        stepType: "apk",
        phase: "download",
        stepPercent: 25,
        overallPercent: 12,
        status: "in_progress",
      })
    })

    expect(getByText("Downloading…")).toBeDefined()
    // The transfer is the first half of the part's work: its row reads 12%.
    expect(getAllByText("12%")).toHaveLength(1)
  })

  it("stays below 100% until the update completes, whatever the glasses report", () => {
    setGlassesConnected()
    const {getByText, getAllByText} = render(<OtaProgressScreen />)

    act(() => {
      useGlassesStore.getState().setOtaStatus({
        sessionId: "s1",
        totalSteps: 2,
        currentStep: 2,
        stepType: "bes",
        phase: "install",
        stepPercent: 100,
        overallPercent: 140,
        status: "in_progress",
      })
    })

    expect(getAllByText("99%")).toHaveLength(1)
  })

  it("transitions to complete on complete ota_status even when a target build is known in store", () => {
    const nextBuild = MINIMUM_OTA_STATUS_BUILD + 1
    useGlassesStore.getState().setGlassesInfo(connectedGlassesInfo({buildNumber: sb(MINIMUM_OTA_STATUS_BUILD)}))
    useGlassesStore.getState().setOtaUpdateAvailable({
      available: true,
      versionCode: nextBuild,
      versionName: `${nextBuild}.0`,
      updates: ["apk"],
      totalSize: 0,
    })
    const {getByText} = render(<OtaProgressScreen />)

    act(() => {
      useGlassesStore.getState().setOtaStatus({
        sessionId: "s1",
        totalSteps: 1,
        currentStep: 1,
        stepType: "apk",
        phase: "install",
        stepPercent: 100,
        overallPercent: 100,
        status: "complete",
      })
    })

    expect(getByText("Update complete!")).toBeDefined()
    expect(getByText("Done")).toBeDefined()
  })

  it("transitions to complete on complete ota_status when no target build is set", () => {
    setGlassesConnected()
    const {getByText} = render(<OtaProgressScreen />)

    act(() => {
      useGlassesStore.getState().setOtaStatus({
        sessionId: "s1",
        totalSteps: 1,
        currentStep: 1,
        stepType: "apk",
        phase: "install",
        stepPercent: 100,
        overallPercent: 100,
        status: "complete",
      })
    })

    expect(getByText("Update complete!")).toBeDefined()
    expect(getByText("Done")).toBeDefined()
  })

  it("automatically returns to update checking after a chained pass completes", async () => {
    setGlassesConnected()
    beginOtaAutoChain("initial-offer", false, AUTO_CHAIN_RELEASE_RANGE)
    const replaceSpy = jest.spyOn(useNavigationStore.getState(), "replace")
    try {
      const {getByText, queryByText} = render(<OtaProgressScreen />)

      act(() => {
        useGlassesStore.getState().setOtaStatus({
          sessionId: "s1",
          totalSteps: 1,
          currentStep: 1,
          stepType: "apk",
          phase: "install",
          stepPercent: 100,
          overallPercent: 100,
          status: "complete",
        })
      })

      expect(getByText("Finishing your update")).toBeDefined()
      expect(queryByText("Update complete!")).toBeNull()
      expect(replaceSpy).not.toHaveBeenCalledWith("/ota/check-for-updates")
      await act(async () => {
        await jest.advanceTimersByTimeAsync(750)
      })
      expect(getByText("Finishing your update")).toBeDefined()
      expect(useConnectionOverlayConfig.getState().suppressOverlay).toBe(false)
      expect(replaceSpy).not.toHaveBeenCalledWith("/ota/check-for-updates")
    } finally {
      replaceSpy.mockRestore()
    }
  })

  it("waits for a rebooting chained pass to reconnect before checking again", async () => {
    setGlassesDisconnected()
    beginOtaAutoChain("initial-offer", false, AUTO_CHAIN_RELEASE_RANGE)
    useGlassesStore.getState().setOtaStatus({
      sessionId: "s1",
      totalSteps: 1,
      currentStep: 1,
      stepType: "apk",
      phase: "install",
      stepPercent: 100,
      overallPercent: 100,
      status: "complete",
    })
    const replaceSpy = jest.spyOn(useNavigationStore.getState(), "replace")
    try {
      const {getByText} = render(<OtaProgressScreen />)

      await act(async () => {
        await jest.advanceTimersByTimeAsync(750)
      })
      expect(replaceSpy).not.toHaveBeenCalledWith("/ota/check-for-updates")

      act(() => {
        setGlassesConnected()
      })
      await act(async () => {
        await jest.advanceTimersByTimeAsync(750)
      })
      expect(getByText("Finishing your update")).toBeDefined()
      expect(replaceSpy).not.toHaveBeenCalledWith("/ota/check-for-updates")
    } finally {
      replaceSpy.mockRestore()
    }
  })

  it("reschedules chained navigation when a reboot starts during the success delay", async () => {
    setGlassesConnected()
    beginOtaAutoChain("initial-offer", false, AUTO_CHAIN_RELEASE_RANGE)
    const replaceSpy = jest.spyOn(useNavigationStore.getState(), "replace")
    try {
      const {getByText} = render(<OtaProgressScreen />)
      act(() => {
        useGlassesStore.getState().setOtaStatus({
          sessionId: "s1",
          totalSteps: 1,
          currentStep: 1,
          stepType: "apk",
          phase: "install",
          stepPercent: 100,
          overallPercent: 100,
          status: "complete",
        })
      })

      await act(async () => {
        await jest.advanceTimersByTimeAsync(300)
      })
      act(() => {
        setGlassesDisconnected()
      })
      await act(async () => {
        await jest.advanceTimersByTimeAsync(750)
      })
      expect(replaceSpy).not.toHaveBeenCalledWith("/ota/check-for-updates")

      act(() => {
        setGlassesConnected()
      })
      await act(async () => {
        await jest.advanceTimersByTimeAsync(750)
      })
      expect(getByText("Finishing your update")).toBeDefined()
      expect(replaceSpy).not.toHaveBeenCalledWith("/ota/check-for-updates")
    } finally {
      replaceSpy.mockRestore()
    }
  })

  it("keeps a chained BES reboot non-actionable until the glasses reconnect", async () => {
    setGlassesConnected()
    beginOtaAutoChain("initial-offer", false, AUTO_CHAIN_RELEASE_RANGE)
    const {getByText, queryByTestId} = render(<OtaProgressScreen />)

    act(() => {
      useGlassesStore.getState().setOtaStatus({
        sessionId: "s1",
        totalSteps: 1,
        currentStep: 1,
        stepType: "bes",
        phase: "install",
        stepPercent: 100,
        overallPercent: 100,
        status: "step_complete",
      })
    })

    expect(getByText(/^Restarting .+…$/)).toBeDefined()
    expect(
      getByText(
        "The update is installed. Keep your glasses nearby and leave this screen open while they finish starting.",
      ),
    ).toBeDefined()
    expect(getByText("We'll continue automatically when they're ready.")).toBeDefined()
    expect(queryByTestId("button-Continue")).toBeNull()

    await act(async () => {
      await jest.advanceTimersByTimeAsync(35_000)
    })
    expect(queryByTestId("button-Continue")).toBeNull()
    expect(isOtaAutoChainActive()).toBe(true)

    await act(async () => {
      await jest.advanceTimersByTimeAsync(BES_RESTART_TIMEOUT_MS - 35_000)
    })
    expect(getByText("Update Failed")).toBeDefined()
    expect(getByText(BES_INSTALL_RESTART_MESSAGE)).toBeDefined()
  })

  it("transitions to failed on failed ota_status with error", () => {
    setGlassesConnected()
    const {getByText} = render(<OtaProgressScreen />)

    act(() => {
      useGlassesStore.getState().setOtaStatus({
        sessionId: "s1",
        totalSteps: 1,
        currentStep: 1,
        stepType: "apk",
        phase: "download",
        stepPercent: 0,
        overallPercent: 0,
        status: "failed",
        error: "no_internet",
      })
    })

    expect(getByText("Update Failed")).toBeDefined()
    expect(getByText("Glasses Wi-Fi has no internet connection")).toBeDefined()
    expect(getByText("Retry")).toBeDefined()
  })

  it("in a developer build, leaves a failed update for Home on Back, but not from the Wi-Fi screens Change Wi-Fi opens", async () => {
    setGlassesConnected()
    const handlers = new Set<Parameters<typeof BackHandler.addEventListener>[1]>()
    const addListener = jest.spyOn(BackHandler, "addEventListener").mockImplementation((_event, handler) => {
      handlers.add(handler)
      return {remove: () => handlers.delete(handler)}
    })
    const pushSpy = jest.spyOn(useNavigationStore.getState(), "push")
    const homeSpy = jest.spyOn(useNavigationStore.getState(), "clearHistoryAndGoHome")
    // Home, or the next onboarding page while onboarding lasts.
    const replaceSpy = jest.spyOn(useNavigationStore.getState(), "replace")
    const left = () => homeSpy.mock.calls.length + replaceSpy.mock.calls.length > 0
    const pressBack = () => [...handlers].reverse().some((handler) => handler({} as never))
    try {
      mockFocused = true
      const {getByText, rerender} = render(<OtaProgressScreen />)
      act(() => {
        useGlassesStore.getState().setOtaStatus({
          sessionId: "s1",
          totalSteps: 1,
          currentStep: 1,
          stepType: "apk",
          phase: "download",
          stepPercent: 0,
          overallPercent: 0,
          status: "failed",
          error: "no_internet",
        })
      })

      fireEvent.press(getByText("Change Wi-Fi"))
      expect(pushSpy).toHaveBeenCalledWith("/wifi/scan")
      mockFocused = false
      rerender(<OtaProgressScreen />)
      pressBack()
      await act(async () => {})
      expect(left()).toBe(false)
      expect(getByText("Update Failed")).toBeDefined()

      mockFocused = true
      rerender(<OtaProgressScreen />)
      expect(pressBack()).toBe(true)
      await waitFor(() => expect(left()).toBe(true))
    } finally {
      mockFocused = true
      addListener.mockRestore()
      pushSpy.mockRestore()
      homeSpy.mockRestore()
      replaceSpy.mockRestore()
    }
  })

  it("stops automatic chaining when leaving a failed pass to change WiFi", () => {
    setGlassesConnected()
    beginOtaAutoChain("initial-offer", false, AUTO_CHAIN_RELEASE_RANGE)
    const pushSpy = jest.spyOn(useNavigationStore.getState(), "push")
    try {
      const {getByText} = render(<OtaProgressScreen />)

      act(() => {
        useGlassesStore.getState().setOtaStatus({
          sessionId: "s1",
          totalSteps: 1,
          currentStep: 1,
          stepType: "apk",
          phase: "download",
          stepPercent: 0,
          overallPercent: 0,
          status: "failed",
          error: "no_internet",
        })
      })

      fireEvent.press(getByText("Change Wi-Fi"))

      expect(isOtaAutoChainActive()).toBe(false)
      expect(useConnectionOverlayConfig.getState().suppressOverlay).toBe(false)
      expect(pushSpy).toHaveBeenCalledWith("/wifi/scan")
    } finally {
      pushSpy.mockRestore()
    }
  })

  const failRequiredUpdate = () => {
    setGlassesConnected()
    const {getByText, queryByText} = render(<OtaProgressScreen />)

    act(() => {
      useGlassesStore.getState().setOtaStatus({
        sessionId: "s1",
        totalSteps: 1,
        currentStep: 1,
        stepType: "apk",
        phase: "install",
        stepPercent: 0,
        overallPercent: 0,
        status: "failed",
        error: "downgrade_handoff_failed",
      })
    })

    expect(getByText("Update Failed")).toBeDefined()
    expect(getByText("Retry")).toBeDefined()
    expect(queryByText("Done")).toBeNull()
    return queryByText
  }

  it("offers only Retry when a required update fails in production", () => {
    const dev = (global as {__DEV__?: boolean}).__DEV__
    ;(global as {__DEV__?: boolean}).__DEV__ = false
    try {
      expect(failRequiredUpdate()("Later")).toBeNull()
    } finally {
      ;(global as {__DEV__?: boolean}).__DEV__ = dev
    }
  })

  it("offers Later, which leaves for Home, when a required update fails in a developer build", () => {
    expect(failRequiredUpdate()("Later")).not.toBeNull()
  })

  it("restores overlay suppression when retrying after WiFi setup", () => {
    setGlassesConnected()
    const {getByText} = render(<OtaProgressScreen />)

    act(() => {
      useGlassesStore.getState().setOtaStatus({
        sessionId: "s1",
        totalSteps: 1,
        currentStep: 1,
        stepType: "apk",
        phase: "download",
        stepPercent: 0,
        overallPercent: 0,
        status: "failed",
        error: "no_internet",
      })
    })

    fireEvent.press(getByText("Change Wi-Fi"))
    expect(useConnectionOverlayConfig.getState().suppressOverlay).toBe(false)

    fireEvent.press(getByText("Retry"))
    expect(useConnectionOverlayConfig.getState().suppressOverlay).toBe(true)
  })

  it("requires a glasses restart for the existing generic BES install failure", () => {
    setGlassesConnected()
    const {getByText, queryByText} = render(<OtaProgressScreen />)

    act(() => {
      useGlassesStore.getState().setOtaStatus({
        sessionId: "s1",
        totalSteps: 1,
        currentStep: 1,
        stepType: "bes",
        phase: "install",
        stepPercent: 0,
        overallPercent: 0,
        status: "failed",
        error: "install_failed",
      })
    })

    expect(getByText(BES_INSTALL_RESTART_MESSAGE)).toBeDefined()
    expect(getByText("Done")).toBeDefined()
    expect(queryByText("Retry")).toBeNull()
  })

  it("explains a failed downgrade handoff instead of echoing the glasses code", () => {
    setGlassesConnected()
    const {getByText, queryByTestId, queryByText} = render(<OtaProgressScreen />)

    act(() => {
      useGlassesStore.getState().setOtaStatus({
        sessionId: "s1",
        totalSteps: 1,
        currentStep: 1,
        stepType: "apk",
        phase: "install",
        stepPercent: 0,
        overallPercent: 0,
        status: "failed",
        error: "downgrade_handoff_failed",
      })
    })

    expect(getByText("Update Failed")).toBeDefined()
    expect(
      getByText("The recovery service on your glasses did not respond. Restart your glasses and try again."),
    ).toBeDefined()
    // Technical codes stay in private incident evidence.
    expect(queryByTestId("ota-error-code")).toBeNull()
    expect(queryByText("downgrade_handoff_failed")).toBeNull()
    expect(getByText("Retry")).toBeDefined()
  })

  it("falls back to plain unknown-error copy without exposing the technical code", () => {
    setGlassesConnected()
    const {getByText, queryByTestId} = render(<OtaProgressScreen />)

    act(() => {
      useGlassesStore.getState().setOtaStatus({
        sessionId: "s1",
        totalSteps: 1,
        currentStep: 1,
        stepType: "apk",
        phase: "install",
        stepPercent: 0,
        overallPercent: 0,
        status: "failed",
        error: "brand_new_code",
      })
    })

    expect(getByText("Something went wrong. Please try again.")).toBeDefined()
    expect(queryByTestId("ota-error-code")).toBeNull()
  })

  it("shows disconnected state when not connected and not terminal", () => {
    setGlassesDisconnected()
    const {getByText} = render(<OtaProgressScreen />)
    expect(getByText("Glasses disconnected")).toBeDefined()
  })

  it("shows Skip (super) when disconnected in super mode", async () => {
    setSuperMode(true)
    setGlassesDisconnected()
    useGlassesStore.getState().setOtaStatus({
      sessionId: "s1",
      totalSteps: 1,
      currentStep: 1,
      stepType: "apk",
      phase: "download",
      stepPercent: 10,
      overallPercent: 10,
      status: "in_progress",
    })
    const replaceSpy = jest.spyOn(useNavigationStore.getState(), "replace")
    const {getByText, getByTestId} = render(<OtaProgressScreen />)
    expect(getByText("Skip (super)")).toBeDefined()
    fireEvent.press(getByTestId("button-Skip (super)"))
    await waitFor(() => expect(replaceSpy).toHaveBeenCalled())
    replaceSpy.mockRestore()
  })

  it("hides Skip (super) when disconnected without super mode", () => {
    setGlassesDisconnected()
    useGlassesStore.getState().setOtaStatus({
      sessionId: "s1",
      totalSteps: 1,
      currentStep: 1,
      stepType: "apk",
      phase: "download",
      stepPercent: 10,
      overallPercent: 10,
      status: "in_progress",
    })
    const {queryByText} = render(<OtaProgressScreen />)
    expect(queryByText("Skip (super)")).toBeNull()
  })

  it("does NOT override complete state on disconnect", () => {
    const nextBuild = MINIMUM_OTA_STATUS_BUILD + 1
    useGlassesStore.getState().setGlassesInfo(connectedGlassesInfo({buildNumber: sb(MINIMUM_OTA_STATUS_BUILD)}))
    useGlassesStore.getState().setOtaUpdateAvailable({
      available: true,
      versionCode: nextBuild,
      versionName: `${nextBuild}.0`,
      updates: ["apk"],
      totalSize: 0,
    })
    const {getByText, rerender} = render(<OtaProgressScreen />)

    act(() => {
      useGlassesStore.getState().setOtaStatus({
        sessionId: "s1",
        totalSteps: 1,
        currentStep: 1,
        stepType: "apk",
        phase: "install",
        stepPercent: 100,
        overallPercent: 100,
        status: "complete",
      })
    })

    act(() => {
      useGlassesStore.getState().setGlassesInfo(connectedGlassesInfo({buildNumber: sb(nextBuild)}))
    })

    expect(getByText("Update complete!")).toBeDefined()

    act(() => {
      setGlassesDisconnected()
    })

    rerender(<OtaProgressScreen />)
    expect(getByText("Update complete!")).toBeDefined()
  })

  it("does NOT override failed state on disconnect", () => {
    setGlassesConnected()
    const {getByText, rerender} = render(<OtaProgressScreen />)

    act(() => {
      useGlassesStore.getState().setOtaStatus({
        sessionId: "s1",
        totalSteps: 1,
        currentStep: 1,
        stepType: "apk",
        phase: "download",
        stepPercent: 0,
        overallPercent: 0,
        status: "failed",
        error: "download_failed",
      })
    })

    expect(getByText("Update Failed")).toBeDefined()

    act(() => {
      setGlassesDisconnected()
    })

    rerender(<OtaProgressScreen />)
    expect(getByText("Update Failed")).toBeDefined()
  })
})

describe("progress.tsx watchdog timers", () => {
  it("fails after max serialized native ota_start failures", async () => {
    setGlassesConnected()
    BluetoothSdk.startOtaUpdate.mockRejectedValue(new Error("native timeout"))
    const {getByText} = render(<OtaProgressScreen />)

    await act(async () => {
      await jest.advanceTimersByTimeAsync(16_000)
    })

    expect(getByText("Update Failed")).toBeDefined()
    expect(getByText(OtaProgressMessages.sendOtaStartFailed)).toBeDefined()
    expect(BluetoothSdk.startOtaUpdate).toHaveBeenCalledTimes(3)
  })

  it("does not fail or duplicate ota_start while the native request is pending", async () => {
    setGlassesConnected()
    let resolveStart!: (value: undefined) => void
    BluetoothSdk.startOtaUpdate.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStart = resolve
        }),
    )
    const {queryByText} = render(<OtaProgressScreen />)

    await act(async () => {
      await jest.advanceTimersByTimeAsync(16_000)
    })

    expect(queryByText("Update Failed")).toBeNull()
    expect(BluetoothSdk.startOtaUpdate).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveStart(undefined)
      await Promise.resolve()
    })
  })

  it("fails stuck-at-zero after DOWNLOAD_STUCK_TIMEOUT_MS in starting", async () => {
    setGlassesConnected()
    const {getByText} = render(<OtaProgressScreen />)

    act(() => {
      GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    })
    await act(async () => {
      await jest.advanceTimersByTimeAsync(70_000 + 1)
    })

    expect(getByText("Update Failed")).toBeDefined()
    expect(getByText(OTA_ERROR_ENGLISH_COPY["ota:errorStalledGlassesInternet"])).toBeDefined()
  })

  it("fails progress stall after PROGRESS_TIMEOUT_MS with frozen ota_status", async () => {
    setGlassesConnected()
    const {getByText, queryByText} = render(<OtaProgressScreen />)

    act(() => {
      useGlassesStore.getState().setOtaStatus({
        sessionId: "s1",
        totalSteps: 1,
        currentStep: 1,
        stepType: "bes",
        phase: "install",
        stepPercent: 10,
        overallPercent: 10,
        status: "in_progress",
      })
    })

    await act(async () => {
      await jest.advanceTimersByTimeAsync(120_000 + 1)
    })

    expect(getByText("Update Failed")).toBeDefined()
    expect(getByText(BES_INSTALL_RESTART_MESSAGE)).toBeDefined()
    expect(getByText("Done")).toBeDefined()
    expect(queryByText("Retry")).toBeNull()
  })

  it("queries the resumed session without starting a second OTA after a multi-step APK reconnect", async () => {
    useGlassesStore.getState().setGlassesInfo(connectedGlassesInfo({buildNumber: sb(MINIMUM_OTA_STATUS_BUILD + 3)}))
    render(<OtaProgressScreen />)
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0)
    })
    BluetoothSdk.startOtaUpdate.mockClear()

    act(() => {
      useGlassesStore.getState().setOtaStatus({
        sessionId: "s1",
        totalSteps: 2,
        currentStep: 1,
        stepType: "apk",
        phase: "install",
        stepPercent: 100,
        overallPercent: 50,
        status: "step_complete",
      })
    })
    BluetoothSdk.queryOtaStatus.mockClear()
    BluetoothSdk.startOtaUpdate.mockClear()

    act(() => {
      setGlassesDisconnected()
    })
    act(() => {
      setGlassesConnected()
    })

    expect(BluetoothSdk.queryOtaStatus).toHaveBeenCalledTimes(1)
    expect(BluetoothSdk.startOtaUpdate).not.toHaveBeenCalled()

    await act(async () => {
      await jest.advanceTimersByTimeAsync(6000)
    })

    expect(BluetoothSdk.startOtaUpdate).not.toHaveBeenCalled()
  })

  it("pings periodically while updating", async () => {
    setGlassesConnected()
    render(<OtaProgressScreen />)
    BluetoothSdk.ping.mockClear()

    act(() => {
      useGlassesStore.getState().setOtaStatus({
        sessionId: "s1",
        totalSteps: 1,
        currentStep: 1,
        stepType: "bes",
        phase: "install",
        stepPercent: 5,
        overallPercent: 5,
        status: "in_progress",
      })
    })

    expect(BluetoothSdk.ping).toHaveBeenCalled()
    BluetoothSdk.ping.mockClear()
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10_000)
    })
    expect(BluetoothSdk.ping).toHaveBeenCalled()
  })
})

describe("progress.tsx progress heartbeat", () => {
  it("does NOT fail global timeout before PROGRESS_TIMEOUT when progress keeps updating", async () => {
    setGlassesConnected()
    const {queryByText} = render(<OtaProgressScreen />)

    act(() => {
      useGlassesStore.getState().setOtaStatus({
        sessionId: "s1",
        totalSteps: 1,
        currentStep: 1,
        stepType: "bes",
        phase: "install",
        stepPercent: 1,
        overallPercent: 1,
        status: "in_progress",
      })
    })

    await act(async () => {
      await jest.advanceTimersByTimeAsync(60_000)
    })
    act(() => {
      useGlassesStore.getState().setOtaStatus({
        sessionId: "s1",
        totalSteps: 1,
        currentStep: 1,
        stepType: "bes",
        phase: "install",
        stepPercent: 2,
        overallPercent: 2,
        status: "in_progress",
      })
    })
    await act(async () => {
      await jest.advanceTimersByTimeAsync(60_000)
    })

    expect(queryByText(OTA_ERROR_ENGLISH_COPY["ota:errorStalledGlassesInternet"])).toBeNull()
  })
})

describe("progress.tsx reconnect", () => {
  it("starts OTA on mount when connected (no session yet)", async () => {
    setGlassesConnected()
    render(<OtaProgressScreen />)
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0)
    })
    expect(BluetoothSdk.startOtaUpdate).toHaveBeenCalled()
  })

  it("retry button starts OTA after the previous native request ended", async () => {
    setGlassesConnected()
    const {getByTestId} = render(<OtaProgressScreen />)

    await act(async () => {
      await jest.advanceTimersByTimeAsync(0)
    })
    BluetoothSdk.startOtaUpdate.mockClear()

    act(() => {
      useGlassesStore.getState().setOtaStatus({
        sessionId: "s1",
        totalSteps: 1,
        currentStep: 1,
        stepType: "apk",
        phase: "download",
        stepPercent: 0,
        overallPercent: 0,
        status: "failed",
        error: "download_failed",
      })
    })

    fireEvent.press(getByTestId("button-Retry"))
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0)
    })
    expect(BluetoothSdk.startOtaUpdate).toHaveBeenCalledTimes(1)
  })
})

describe("progress.tsx overlay suppression", () => {
  it("sets suppressOverlay on mount", () => {
    setGlassesConnected()
    expect(useConnectionOverlayConfig.getState().suppressOverlay).toBe(false)
    render(<OtaProgressScreen />)
    expect(useConnectionOverlayConfig.getState().suppressOverlay).toBe(true)
  })

  it("clears config on unmount", () => {
    setGlassesConnected()
    const {unmount} = render(<OtaProgressScreen />)
    expect(useConnectionOverlayConfig.getState().suppressOverlay).toBe(true)
    unmount()
    expect(useConnectionOverlayConfig.getState().suppressOverlay).toBe(false)
  })
})
