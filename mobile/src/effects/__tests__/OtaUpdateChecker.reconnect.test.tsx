import {act, render} from "@testing-library/react-native"
import {Alert} from "react-native"

import {OtaUpdateChecker} from "@/effects/OtaUpdateChecker"
import showAlert, {dismissAlert} from "@/utils/AlertUtils"
import {hasAlertHost} from "@/contexts/ModalContext"

type CheckResult = {
  hasCheckCompleted?: boolean
  updateAvailable: boolean
  latestVersionInfo: unknown
  updates: string[]
  isApkDowngrade: boolean
  skippedReason?: string
}

const mockSnapshot = {
  connected: true,
  buildNumber: "304000237",
  wifiConnected: false,
  wifiStatusKnown: true,
  hotspotOtaVersion: 1,
  mtkFirmwareVersion: "MentraLive_20260923.0",
  besFirmwareVersion: "26.11.7.48",
  inProgress: false,
  manifestUrl: "https://example.test/manifest.json",
  mtkUpdatedThisSession: false,
}
const mockSettings: Record<string, unknown> = {}
const mockPendingChecks: Array<(result: CheckResult) => void> = []
const mockCheckForUpdates = jest.fn(
  (_options: unknown) => new Promise<CheckResult>((resolve) => mockPendingChecks.push(resolve)),
)

jest.mock("@mentra/engine", () => ({
  SETTINGS: {default_wearable: {key: "default_wearable"}, super_mode: {key: "super_mode"}},
  OTA_MANIFEST_OVERRIDE_SETTING: {
    mentra_live: "ota_manifest_override_mentra_live",
    mentra_live_2: "ota_manifest_override_mentra_live_2",
  },
  useSetting: (key: string) => [key === "default_wearable" ? "Mentra Live" : (mockSettings[key] ?? false)],
  getModelCapabilities: () => ({hasOta: true}),
  engine: {
    ota: {
      snapshot: () => mockSnapshot,
      onSnapshot: () => () => {},
      markMtkUpdatedThisSession: jest.fn(),
      checkForUpdates: (options: unknown) => mockCheckForUpdates(options),
    },
  },
}))
jest.mock("@/hooks/useEngineSnapshot", () => ({useEngineSnapshot: (getSnapshot: () => unknown) => getSnapshot()}))
jest.mock("expo-router", () => ({usePathname: () => "/home"}))
jest.mock("@/utils/AlertUtils", () => ({__esModule: true, default: jest.fn(), dismissAlert: jest.fn()}))
jest.mock("@/contexts/ModalContext", () => ({hasAlertHost: jest.fn(() => true)}))
jest.mock("@/i18n/translate", () => ({translate: (key: string) => key}))
const mockPush = jest.fn()
jest.mock("@/stores/navigation", () => ({useNavigationStore: {getState: () => ({push: mockPush})}}))

const besUpdate: CheckResult = {
  updateAvailable: true,
  latestVersionInfo: {},
  updates: ["bes"],
  isApkDowngrade: false,
}

const upToDate: CheckResult = {
  hasCheckCompleted: true,
  updateAvailable: false,
  latestVersionInfo: null,
  updates: [],
  isApkDowngrade: false,
}

/** Lets the checks that started settle. */
async function settle() {
  await act(async () => {})
}

async function resolveCheck(index: number, result: CheckResult) {
  await act(async () => {
    mockPendingChecks[index]!(result)
  })
}

describe("OtaUpdateChecker on reconnect", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockPendingChecks.length = 0
    for (const key of Object.keys(mockSettings)) delete mockSettings[key]
    jest.mocked(hasAlertHost).mockReturnValue(true)
    mockSnapshot.connected = true
    mockSnapshot.mtkFirmwareVersion = "MentraLive_20260923.0"
    mockSnapshot.besFirmwareVersion = "26.11.7.48"
  })

  it("asks the glasses for their complete versions as soon as they connect", async () => {
    render(<OtaUpdateChecker />)
    expect(mockCheckForUpdates).toHaveBeenCalledTimes(1)
    expect(mockCheckForUpdates).toHaveBeenCalledWith(expect.objectContaining({refreshVersionInfo: true}))
  })

  it("offers the update once when the app remounts while a check is in flight", async () => {
    const alertSpy = jest.spyOn(Alert, "alert").mockImplementation(() => {})

    // The glasses reconnect and the first checker starts its check...
    const first = render(<OtaUpdateChecker />)
    await settle()
    expect(mockPendingChecks).toHaveLength(1)

    // ...then Android recreates the activity: the root remounts on the live JS runtime.
    first.unmount()
    render(<OtaUpdateChecker />)
    await settle()
    expect(mockPendingChecks).toHaveLength(2)

    // The first checker's check finishes after it unmounted: nothing is shown for it.
    await resolveCheck(0, besUpdate)
    expect(showAlert).not.toHaveBeenCalled()

    // The live checker offers the update, once, on the sheet.
    await resolveCheck(1, besUpdate)
    expect(showAlert).toHaveBeenCalledTimes(1)
    expect(jest.mocked(showAlert).mock.calls[0]![0]).toBe("ota:updateAvailable")
    expect(alertSpy).not.toHaveBeenCalled()
    alertSpy.mockRestore()
  })

  it("checks again and offers the update when a developer's manifest override changes", async () => {
    const view = render(<OtaUpdateChecker />)
    await settle()
    await resolveCheck(0, upToDate)
    expect(showAlert).not.toHaveBeenCalled()

    // Super Mode and an override to an older manifest, as Debug settings or the lab set them.
    mockSettings.super_mode = true
    mockSettings.ota_manifest_override_mentra_live = "https://example.test/older.json"
    view.rerender(<OtaUpdateChecker />)
    await settle()
    expect(mockCheckForUpdates).toHaveBeenCalledTimes(2)
    await resolveCheck(1, besUpdate)
    expect(showAlert).toHaveBeenCalledTimes(1)
    expect(jest.mocked(showAlert).mock.calls[0]![0]).toBe("ota:updateAvailable")
  })

  it("offers a Mentra Live 2 system update whose manifest names no ASG client", async () => {
    render(<OtaUpdateChecker />)
    await settle()
    // A PR that rebuilds the system publishes it with no ASG client entry: no latestVersionInfo.
    await resolveCheck(0, {updateAvailable: true, latestVersionInfo: null, updates: ["mtk"], isApkDowngrade: false})
    expect(showAlert).toHaveBeenCalledTimes(1)
    expect(jest.mocked(showAlert).mock.calls[0]![0]).toBe("ota:updateAvailable")
  })

  it("never falls back to a system alert when the sheet isn't mounted", async () => {
    jest.mocked(hasAlertHost).mockReturnValue(false)
    const alertSpy = jest.spyOn(Alert, "alert").mockImplementation(() => {})

    render(<OtaUpdateChecker />)
    await settle()
    await resolveCheck(0, besUpdate)

    expect(showAlert).not.toHaveBeenCalled()
    expect(alertSpy).not.toHaveBeenCalled()
    alertSpy.mockRestore()
  })

  it("closes its offer when the glasses turn out to be up to date after they reconnect", async () => {
    // As in disconnect-reconnect-android, nightly 2026-11-11: the BES version came late, the check
    // assumed a BES update, and the offer stayed over Home after the next check found none.
    const view = render(<OtaUpdateChecker />)
    await settle()
    await resolveCheck(0, besUpdate)
    expect(showAlert).toHaveBeenCalledTimes(1)
    const [title, message] = jest.mocked(showAlert).mock.calls[0]!

    // The glasses report their real BES version, which runs the check again.
    mockSnapshot.besFirmwareVersion = "26.11.7.49"
    view.rerender(<OtaUpdateChecker />)
    await settle()
    await resolveCheck(1, upToDate)

    expect(dismissAlert).toHaveBeenCalledWith(title, message)
    expect(showAlert).toHaveBeenCalledTimes(1)
  })

  it("offers MTK again once the glasses run the MTK its update installed", async () => {
    // As in ota-mtk-full-down-android on air-1: the app never saw the glasses disconnect while
    // the MTK restarted, so a second MTK update in the session stayed filtered out.
    const {engine} = jest.requireMock("@mentra/engine")
    const view = render(<OtaUpdateChecker />)
    mockSnapshot.mtkFirmwareVersion = "MentraLive_20260921.0"
    view.rerender(<OtaUpdateChecker />)
    expect(engine.ota.markMtkUpdatedThisSession).toHaveBeenCalledWith(false)
  })

  it("closes nothing when a check finds no update and it offered none", async () => {
    render(<OtaUpdateChecker />)
    await settle()
    await resolveCheck(0, upToDate)
    expect(dismissAlert).not.toHaveBeenCalled()
  })

  it("keeps its offer when the next check can't fetch the manifest", async () => {
    const view = render(<OtaUpdateChecker />)
    await settle()
    await resolveCheck(0, besUpdate)
    mockSnapshot.besFirmwareVersion = "26.11.7.49"
    view.rerender(<OtaUpdateChecker />)
    await settle()
    await resolveCheck(1, {...upToDate, hasCheckCompleted: false})
    expect(dismissAlert).not.toHaveBeenCalled()
  })

  it("closes its offer when the glasses disconnect, and offers it again when they reconnect", async () => {
    // As in rep_01M97E7H2W4Q8QEX79WR58KPC6: the glasses dropped while the version change offer was
    // up, and the sheet stayed over Home with nothing to install.
    const view = render(<OtaUpdateChecker />)
    await settle()
    await resolveCheck(0, besUpdate)
    expect(showAlert).toHaveBeenCalledTimes(1)
    const [title, message] = jest.mocked(showAlert).mock.calls[0]!

    mockSnapshot.connected = false
    view.rerender(<OtaUpdateChecker />)
    expect(dismissAlert).toHaveBeenCalledTimes(1)
    expect(dismissAlert).toHaveBeenCalledWith(title, message)

    mockSnapshot.connected = true
    view.rerender(<OtaUpdateChecker />)
    await settle()
    await resolveCheck(1, besUpdate)
    expect(showAlert).toHaveBeenCalledTimes(2)
    expect(jest.mocked(showAlert).mock.calls[1]!.slice(0, 2)).toEqual([title, message])

    // The new offer is the live one: its install button opens the update screen.
    const buttons = jest.mocked(showAlert).mock.calls[1]![2]!
    buttons.find((button) => button.text === "ota:install")!.onPress!()
    expect(mockPush).toHaveBeenCalledWith("/ota/check-for-updates")
  })

  it("ignores a button pressed on an offer the disconnect closed", async () => {
    const view = render(<OtaUpdateChecker />)
    await settle()
    await resolveCheck(0, besUpdate)
    const buttons = jest.mocked(showAlert).mock.calls[0]![2]!

    mockSnapshot.connected = false
    view.rerender(<OtaUpdateChecker />)
    buttons.find((button) => button.text === "ota:install")!.onPress!()
    expect(mockPush).not.toHaveBeenCalled()
  })
})
