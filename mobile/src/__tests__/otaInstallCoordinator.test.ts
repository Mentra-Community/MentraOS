/**
 * Characterization tests for the island OtaInstallCoordinator (WP 8B) — the OTA
 * install state machine moved verbatim out of mobile/src/app/ota/progress.tsx.
 *
 * Imports the real island sources by path (not via "@mentra/engine", which jest
 * mocks) so the actual watchdog/retry/arbitration logic runs under the mobile
 * jest runner; the bluetooth SDK stays the shared jest.setup mock. Inputs are
 * driven by mutating the real island glasses store and emitting on island's
 * GlobalEventEmitter (what OtaService does with the BLE events).
 */
import {Platform} from "react-native"

import type {OtaStatus} from "@mentra/bluetooth-sdk-internal"

import {OtaArtifactError} from "../../modules/engine/src/services/OtaArtifactDownloader"
import {otaArtifactFailure} from "../../modules/engine/src/services/OtaArtifactFailure"
import {OTA_ERROR_BES_DID_NOT_COME_BACK_COPY_KEY} from "../../modules/engine/src/services/OtaErrorMapping"
import {otaInstallCoordinator, sequentialInstallParts} from "../../modules/engine/src/services/OtaInstallCoordinator"
import type {OtaCheckCurrentGlassesResult} from "../../modules/engine/src/services/OtaUpdateCheckService"
import {
  BES_CONTINUE_LOCKOUT_MS,
  BES_RESTART_TIMEOUT_MS,
  DOWNLOAD_STUCK_TIMEOUT_MS,
  GLOBAL_OTA_TIMEOUT_MS,
  LEGACY_GLOBAL_OTA_TIMEOUT_MS,
  LEGACY_APK_COMPLETION_SETTLE_MS,
  LEGACY_EXTRA_TIMEOUT_MS,
  LEGACY_MTK_SIM_TICK_MS,
  LEGACY_MTK_STALL_DETECT_MS,
  LEGACY_RETRY_INTERVAL_MS,
  MAX_RETRIES,
  MTK_INSTALL_TIMEOUT_MS,
  OtaProgressMessages,
  PING_INTERVAL_MS,
  PROGRESS_TIMEOUT_MS,
  QUERY_REPLY_TIMEOUT_MS,
  RETRY_INTERVAL_MS,
  VERSION_CHANGE_VERSION_POLL_MS,
} from "../../modules/engine/src/services/otaInstallPolicy"
import {OTA_ERROR_ENGLISH_COPY} from "../../modules/engine/src/services/OtaErrorMapping"
import {
  legacyOtaProgressFromOtaStatusEvent,
  normalizeOtaStatusEvent,
  otaStatusFromNormalized,
} from "../../modules/engine/src/services/otaLegacyMapping"
import {useGlassesStore} from "../../modules/engine/src/stores/glasses"
import {SETTINGS, useSettingsStore} from "../../modules/engine/src/stores/settings"
import GlobalEventEmitter from "../../modules/engine/src/utils/GlobalEventEmitter"

import {startOtaDeviceSession, stopOtaDeviceSession} from "../../modules/engine/src/services/OtaDeviceSession"
import {bluetoothSdkMock, emitBluetoothSdkEvent, mentraLocalNetworkMock} from "@/test-utils/mockBluetoothSdk"

// An install follows the check, which resolved the release pin (otaManifestUrl.ts): here the pin is a model manifest.
jest.mock("../../modules/engine/src/services/otaManifestUrl", () => {
  const actual = jest.requireActual("../../modules/engine/src/services/otaManifestUrl")
  return {
    ...actual,
    resolveOtaManifestUrl: (url?: string | null, build?: string | null) =>
      actual.resolveOtaManifestUrl(url, build) ??
      (actual.hasConfiguredModernOtaManifestPin() ? "https://ota.example/pin.json" : null),
  }
})

// The transport owns the address it serves: prepareImpl answers the join, endpoint() reads it back.
jest.mock("../../modules/engine/src/services/HotspotOtaTransport", () => {
  const state: {served: unknown; url: string | null} = {served: null, url: null}
  const prepareImpl = jest.fn()
  const teardownImpl = jest.fn()
  const restartImpl = jest.fn()
  return {
    hotspotOtaTransport: {
      state,
      prepareImpl,
      teardownImpl,
      restartImpl,
      restartLink: async (checkResult: unknown, mode: string) => {
        if (checkResult === null || state.served !== checkResult)
          throw new Error("The OTA transfer is no longer active")
        await restartImpl(mode)
      },
      prepare: async (checkResult: unknown, onProgress: unknown, onEndpoint: unknown, mode?: string) => {
        const url = await prepareImpl(checkResult, onProgress, onEndpoint, ...(mode ? [mode] : []))
        state.served = checkResult
        state.url = url
        return url
      },
      teardown: async () => {
        await teardownImpl()
        state.served = null
        state.url = null
      },
      isServing: () => state.served !== null,
      serves: (checkResult: unknown) => checkResult !== null && state.served === checkResult,
      endpoint: jest.fn(async (checkResult: unknown) =>
        checkResult !== null && state.served === checkResult ? state.url : null,
      ),
      waitForUpload: async () => {},
      artifactPath: (checkResult: unknown, sha256: string) =>
        checkResult !== null && state.served === checkResult ? `/docs/ota_artifacts/${sha256}` : null,
    },
  }
})

jest.mock("../../modules/engine/src/services/OtaFailureReportService", () => ({
  submitOtaFailureReport: jest.fn().mockResolvedValue(undefined),
}))
const mockFailureReport = jest.requireMock("../../modules/engine/src/services/OtaFailureReportService")
  .submitOtaFailureReport as jest.Mock

// Live 2 BES over phone BLE: the routing check stays real, the BLE install is a stub.
jest.mock("../../modules/engine/src/services/phoneBesBleOta", () => ({
  ...jest.requireActual("../../modules/engine/src/services/phoneBesBleOta"),
  installBesOverPhoneBle: jest.fn(),
}))
const mockPhoneBesInstall = jest.requireMock("../../modules/engine/src/services/phoneBesBleOta")
  .installBesOverPhoneBle as jest.Mock

const mockedHotspotTransport = jest.requireMock("../../modules/engine/src/services/HotspotOtaTransport")
  .hotspotOtaTransport as {
  state: {served: unknown; url: string | null}
  prepareImpl: jest.Mock
  teardownImpl: jest.Mock
  restartImpl: jest.Mock
  endpoint: jest.Mock
}
const mockHotspotPrepare = mockedHotspotTransport.prepareImpl
const mockHotspotTeardown = mockedHotspotTransport.teardownImpl
const mockHotspotEndpoint = mockedHotspotTransport.endpoint
const mockEndpointFromState = mockHotspotEndpoint.getMockImplementation()!

function setGlassesConnected() {
  useGlassesStore.getState().setGlassesInfo({connection: {state: "connected", fullyBooted: true}})
}

/** Connected old-build (< 37) glasses — the population that used /ota/progress-legacy. */
function setLegacyGlassesConnected(buildNumber = "33") {
  useGlassesStore.getState().setGlassesInfo({connection: {state: "connected", fullyBooted: true}, buildNumber})
}

/**
 * WP 8C: exactly what lands in the store when an old (< 37) ASG build sends a legacy
 * `ota_progress` BLE message. The SDK (Android MentraLive.kt / iOS MentraLive.swift) maps
 * it to a unified ota_status with sessionId "", totalSteps 1, and FAILED→failed /
 * FINISHED→complete (regardless of phase!) / else in_progress; OtaService then projects
 * that into BOTH store shapes. Runs the real island mapping code so the fixture cannot
 * drift from production.
 */
function emitLegacyOtaProgress(input: {
  stage: "download" | "install"
  status: "STARTED" | "PROGRESS" | "FINISHED" | "FAILED"
  progress: number
  currentUpdate: "apk" | "mtk" | "bes"
  errorMessage?: string
}) {
  const unified = input.status === "FAILED" ? "failed" : input.status === "FINISHED" ? "complete" : "in_progress"
  const normalized = normalizeOtaStatusEvent({
    session_id: "",
    total_steps: 1,
    current_step: 1,
    step_type: input.currentUpdate,
    phase: input.stage,
    step_percent: input.progress,
    overall_percent: input.progress,
    status: unified,
    error_message: input.errorMessage,
  })
  useGlassesStore.getState().setOtaStatus(otaStatusFromNormalized(normalized))
  useGlassesStore.getState().setOtaProgress(legacyOtaProgressFromOtaStatusEvent(normalized))
}

function inProgressStatus(overrides: Partial<OtaStatus> = {}): OtaStatus {
  return {
    sessionId: "s1",
    totalSteps: 1,
    currentStep: 1,
    stepType: "apk",
    phase: "download",
    stepPercent: 0,
    overallPercent: 0,
    status: "in_progress",
    ...overrides,
  }
}

function idleStatus(): OtaStatus {
  return {
    sessionId: "",
    totalSteps: 0,
    currentStep: 0,
    stepType: "apk",
    phase: "download",
    stepPercent: 0,
    overallPercent: 0,
    status: "idle",
  }
}

function checkResult(): OtaCheckCurrentGlassesResult {
  return {
    hasCheckCompleted: true,
    updateAvailable: true,
    latestVersionInfo: null,
    updates: ["apk"],
    mtkPatch: null,
    besVersion: null,
    isApkDowngrade: false,
    manifestBody: "{}",
    releaseVersion: null,
    updateInfo: null,
    isRequired: true,
  }
}

async function flushNativeStartPromise(): Promise<void> {
  await jest.advanceTimersByTimeAsync(0)
}

/**
 * What useMentraLiveOta does with a coordinated update: 750 ms after a connected "complete" it
 * calls finish() and goes back to the check. Returns how often that happened, and a stop function.
 */
function finishLikeTheAutoChain(): {finishes: () => number; stop: () => void} {
  let finishes = 0
  let pending: ReturnType<typeof setTimeout> | null = null
  const stop = otaInstallCoordinator.onSnapshot((snapshot) => {
    if (snapshot.displayState !== "complete" || !snapshot.connected || pending) return
    pending = setTimeout(() => {
      finishes++
      void otaInstallCoordinator.finish()
    }, 750)
  })
  return {finishes: () => finishes, stop}
}

beforeEach(() => {
  jest.useFakeTimers()
  mockFailureReport.mockClear()
  otaInstallCoordinator.detach()
  useGlassesStore.getState().reset()
  void useSettingsStore.getState().setSetting(SETTINGS.default_wearable.key, "Mentra Live", false)
  bluetoothSdkMock.startOtaUpdate.mockReset().mockResolvedValue(undefined)
  bluetoothSdkMock.queryOtaStatus.mockClear()
  bluetoothSdkMock.requestVersionInfo.mockClear()
  bluetoothSdkMock.ping.mockClear()
  mockHotspotPrepare.mockReset().mockResolvedValue("http://192.168.43.2:8791/version.json")
  mockHotspotTeardown.mockReset().mockResolvedValue(undefined)
  mockedHotspotTransport.state.served = null
  mockedHotspotTransport.state.url = null
  mockHotspotEndpoint.mockReset().mockImplementation(mockEndpointFromState)
})

afterEach(async () => {
  otaInstallCoordinator.detach()
  // Detaching the view no longer abandons an acknowledged recovery transaction.
  await otaInstallCoordinator.discard()
  useGlassesStore.getState().setGlassesInfo({
    connection: {state: "connected", fullyBooted: true},
    hotspotOtaVersion: 0,
    wifi: {state: "connected", ssid: "test"},
  })
  otaInstallCoordinator.prepare(checkResult())
  jest.useRealTimers()
})

describe("OtaInstallCoordinator hotspot transport selection", () => {
  it("does not infer an adopted install's transport from the default send policy or current Wi-Fi", () => {
    let restored!: typeof otaInstallCoordinator
    let restoredStore!: typeof useGlassesStore
    jest.isolateModules(() => {
      restored = require("../../modules/engine/src/services/OtaInstallCoordinator").otaInstallCoordinator
      restoredStore = require("../../modules/engine/src/stores/glasses").useGlassesStore
    })
    restoredStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      buildNumber: "39",
      wifi: {state: "connected", ssid: "test"},
    })
    restoredStore.getState().setOtaStatus(inProgressStatus())
    restored.attach()
    expect(restored.snapshot()).toMatchObject({displayState: "updating", transport: null})
    expect(bluetoothSdkMock.startOtaUpdate).not.toHaveBeenCalled()
    restored.detach()
  })

  it.each([false, true])("uses hotspot for a recovered start (failed session: %s)", async (failed) => {
    const checker = require("../../modules/engine/src/services/OtaUpdateCheckService")
    const checkSpy = jest.spyOn(checker, "checkCurrentGlassesForUpdate").mockResolvedValue(checkResult())
    const recovered = otaInstallCoordinator as unknown as {preparedCheckResult: OtaCheckCurrentGlassesResult | null}
    recovered.preparedCheckResult = null
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      buildNumber: "39",
      hotspotOtaVersion: 1,
      wifi: {state: "connected", ssid: "office"},
    })
    if (failed) useGlassesStore.getState().setOtaStatus(inProgressStatus({status: "failed", error: "download_failed"}))
    otaInstallCoordinator.attach()
    if (failed) otaInstallCoordinator.retry()
    await flushNativeStartPromise()
    expect(checkSpy).toHaveBeenCalledTimes(1)
    expect(mockHotspotPrepare).toHaveBeenCalledTimes(1)
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledWith("http://192.168.43.2:8791/version.json")
    expect(otaInstallCoordinator.snapshot().transport).toBe("hotspot")
    checkSpy.mockRestore()
  })

  it.each(["retry", "query-fallback"] as const)(
    "retains hotspot after reconnect before version_info on %s",
    async (action) => {
      useGlassesStore.getState().setGlassesInfo({
        connection: {state: "connected", fullyBooted: true},
        hotspotOtaVersion: 1,
        wifi: {state: "disconnected"},
      })
      expect(otaInstallCoordinator.prepare(checkResult())).toBe("hotspot")
      useGlassesStore.getState().setOtaStatus(inProgressStatus({status: "failed", error: "download_failed"}))
      otaInstallCoordinator.attach()
      useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
      useGlassesStore.getState().setGlassesInfo({connection: {state: "connected", fullyBooted: true}})
      expect(useGlassesStore.getState().hotspotOtaVersion).toBe(0)
      if (action === "retry") otaInstallCoordinator.retry()
      else {
        useGlassesStore.getState().setOtaStatus(idleStatus())
        await jest.advanceTimersByTimeAsync(QUERY_REPLY_TIMEOUT_MS)
      }
      await flushNativeStartPromise()
      expect(otaInstallCoordinator.snapshot().transport).toBe("hotspot")
      expect(mockHotspotPrepare).toHaveBeenCalledTimes(1)
      expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledWith("http://192.168.43.2:8791/version.json")
    },
  )

  it("clears a stale downgrade target when recovery selects an upgrade", async () => {
    const checker = require("../../modules/engine/src/services/OtaUpdateCheckService")
    const target = 303000500
    const checkSpy = jest.spyOn(checker, "checkCurrentGlassesForUpdate").mockResolvedValue({
      ...checkResult(),
      updateInfo: {versionCode: target, versionName: "3.3.0", isDowngrade: false, updates: ["apk"]},
    })
    ;(
      otaInstallCoordinator as unknown as {preparedCheckResult: OtaCheckCurrentGlassesResult | null}
    ).preparedCheckResult = null
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      hotspotOtaVersion: 1,
      buildNumber: "303000100",
    })
    useGlassesStore.getState().setOtaUpdateAvailable({
      available: true,
      totalSize: 0,
      versionCode: 302000100,
      versionName: "3.2.0",
      isDowngrade: true,
      updates: ["apk"],
    })
    otaInstallCoordinator.attach()
    await flushNativeStartPromise()
    expect(checkSpy).toHaveBeenCalledTimes(1)
    expect(otaInstallCoordinator.snapshot().isVersionChange).toBe(false)
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    useGlassesStore.getState().setOtaStatus(inProgressStatus({phase: "install"}))
    expect(otaInstallCoordinator.snapshot().versionChangePhase).toBeNull()
    useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
    useGlassesStore
      .getState()
      .setGlassesInfo({connection: {state: "connected", fullyBooted: true}, buildNumber: String(target)})
    expect(otaInstallCoordinator.snapshot().versionChangeConverged).toBe(false)
    expect(bluetoothSdkMock.queryOtaStatus).toHaveBeenCalled()
    checkSpy.mockRestore()
  })

  it("initializes recovered downgrade guards before staging without a prepared offer", async () => {
    const restored = otaInstallCoordinator
    const store = useGlassesStore
    const events = GlobalEventEmitter
    const target = 302010070
    const checker = require("../../modules/engine/src/services/OtaUpdateCheckService")
    const checkSpy = jest.spyOn(checker, "checkCurrentGlassesForUpdate").mockResolvedValue({
      ...checkResult(),
      updateInfo: {versionCode: target, versionName: "3.2.1-beta.70", isDowngrade: true, updates: ["apk"]},
    })
    // Simulate process recovery: no selected offer survived with the progress route.
    ;(restored as unknown as {preparedCheckResult: OtaCheckCurrentGlassesResult | null}).preparedCheckResult = null
    store.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      buildNumber: "303000001",
      hotspotOtaVersion: 1,
    })
    restored.attach()
    await flushNativeStartPromise()
    expect(restored.snapshot().isVersionChange).toBe(true)
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
    events.emit("ota_start_ack", {timestamp: Date.now()})
    store.getState().setOtaStatus(inProgressStatus({phase: "install"}))
    expect(restored.snapshot().versionChangePhase).toBe("installing")
    restored.detach()
    restored.attach()
    restored.retry()
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
    store.getState().setGlassesInfo({connection: {state: "disconnected"}})
    store.getState().setGlassesInfo({connection: {state: "connected", fullyBooted: true}, hotspotOtaVersion: 1})
    events.emit("glasses_session_changed", {sid: "new"})
    restored.retry()
    await flushNativeStartPromise()
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
    store.getState().setGlassesInfo({buildNumber: String(target)})
    expect(restored.snapshot()).toMatchObject({versionChangeConverged: true, displayState: "complete"})
    restored.detach()
    await restored.discard()
    checkSpy.mockRestore()
  })

  it.each(["wifi", "hotspot"] as const)(
    "retains the selected %s transport across a same-process remount",
    (transport) => {
      useGlassesStore.getState().setGlassesInfo({
        connection: {state: "connected", fullyBooted: true},
        buildNumber: "39",
        hotspotOtaVersion: transport === "hotspot" ? 1 : 0,
        wifi: transport === "wifi" ? {state: "connected", ssid: "test"} : {state: "disconnected"},
      })
      otaInstallCoordinator.prepare(checkResult())
      useGlassesStore.getState().setOtaStatus(inProgressStatus())
      otaInstallCoordinator.attach()
      otaInstallCoordinator.detach()
      useGlassesStore.getState().setGlassesInfo({
        wifi: transport === "wifi" ? {state: "disconnected"} : {state: "connected", ssid: "test"},
      })
      otaInstallCoordinator.attach()
      expect(otaInstallCoordinator.snapshot()).toMatchObject({displayState: "updating", transport})
      expect(bluetoothSdkMock.startOtaUpdate).not.toHaveBeenCalled()
    },
  )

  it("clears transport evidence when the install finishes", async () => {
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      wifi: {state: "connected", ssid: "test"},
    })
    otaInstallCoordinator.prepare(checkResult())
    expect(otaInstallCoordinator.snapshot().transport).toBe("wifi")
    await otaInstallCoordinator.finish()
    expect(otaInstallCoordinator.snapshot().transport).toBeNull()
  })

  it("preserves the current file context and clears percentages between files and phases", async () => {
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      hotspotOtaVersion: 1,
      wifi: {state: "disconnected"},
    })
    mockHotspotPrepare.mockImplementationOnce(async (_check, report) => {
      report({
        phase: "downloading",
        artifact: {kind: "apk", index: 0, totalCount: 3, artifactPercent: 100, bytesWritten: 100, contentLength: 100},
      })
      expect(otaInstallCoordinator.snapshot()).toMatchObject({
        hotspotArtifactPercent: 100,
        hotspotArtifact: {kind: "apk", index: 0, totalCount: 3},
      })
      report({
        phase: "downloading",
        artifact: {kind: "mtk", index: 1, totalCount: 3, artifactPercent: 0, bytesWritten: 0, contentLength: 0},
      })
      expect(otaInstallCoordinator.snapshot()).toMatchObject({
        hotspotArtifactPercent: null,
        hotspotArtifact: {kind: "mtk", index: 1, totalCount: 3},
      })
      report({phase: "joining_hotspot"})
      expect(otaInstallCoordinator.snapshot()).toMatchObject({hotspotArtifactPercent: null, hotspotArtifact: null})
      return "http://192.168.43.2:8791/version.json"
    })
    otaInstallCoordinator.prepare(checkResult())
    otaInstallCoordinator.attach()
    await flushNativeStartPromise()
    expect(mockHotspotPrepare).toHaveBeenCalledTimes(1)
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
  })

  it("starts the session cap when the phone has the update, not while it downloads it", async () => {
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      hotspotOtaVersion: 1,
      wifi: {state: "disconnected"},
    })
    let finishDownload: () => void = () => {}
    mockHotspotPrepare.mockImplementationOnce(async (_check, report) => {
      report({
        phase: "downloading",
        artifact: {kind: "mtk", index: 0, totalCount: 1, artifactPercent: 1, bytesWritten: 1, contentLength: 100},
      })
      await new Promise<void>((resolve) => {
        finishDownload = resolve
      })
      return "http://192.168.43.2:8791/version.json"
    })
    otaInstallCoordinator.prepare(checkResult())
    otaInstallCoordinator.attach()
    await flushNativeStartPromise()

    // A 418 MB system update over a slow link: the phone downloads for most of the cap.
    const download = GLOBAL_OTA_TIMEOUT_MS - 2 * 60_000
    for (let elapsed = 60_000; elapsed <= download; elapsed += 60_000) await jest.advanceTimersByTimeAsync(60_000)
    expect(bluetoothSdkMock.startOtaUpdate).not.toHaveBeenCalled()
    finishDownload()
    await flushNativeStartPromise()
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)

    // The glasses' own update keeps the whole cap, and the cap still bounds it.
    for (let minute = 1; minute * 60_000 < GLOBAL_OTA_TIMEOUT_MS; minute++) {
      useGlassesStore.getState().setOtaStatus(inProgressStatus({stepPercent: minute, overallPercent: minute}))
      await jest.advanceTimersByTimeAsync(60_000)
    }
    expect(otaInstallCoordinator.snapshot().errorMsg).toBe("")
    useGlassesStore.getState().setOtaStatus(inProgressStatus({stepPercent: 99, overallPercent: 99}))
    await jest.advanceTimersByTimeAsync(60_000)
    expect(otaInstallCoordinator.snapshot().errorMsg).toBe(OTA_ERROR_ENGLISH_COPY["ota:errorTimedOut"])
  })

  it("sends a retried start's update to the hotspot's new address when the link comes back there", async () => {
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      hotspotOtaVersion: 1,
      wifi: {state: "disconnected"},
    })
    expect(otaInstallCoordinator.prepare(checkResult())).toBe("hotspot")
    let restore!: (url: string) => void
    mockHotspotPrepare.mockImplementationOnce(
      (_result: unknown, _progress: unknown, onEndpoint: (url: string) => void) => {
        restore = onEndpoint
        return Promise.resolve("http://192.168.43.9:8791/version.json")
      },
    )
    otaInstallCoordinator.attach()
    await flushNativeStartPromise()
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenLastCalledWith("http://192.168.43.9:8791/version.json")

    // The glasses reboot and reconnect, and report no session: the coordinator starts a new
    // attempt over the same transport, with the address it last had.
    useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
    useGlassesStore.getState().setGlassesInfo({connection: {state: "connected", fullyBooted: true}})
    useGlassesStore.getState().setOtaStatus(idleStatus())
    await jest.advanceTimersByTimeAsync(QUERY_REPLY_TIMEOUT_MS)
    await flushNativeStartPromise()
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(2)
    expect(mockHotspotPrepare).toHaveBeenCalledTimes(1)
    const startsBefore = bluetoothSdkMock.startOtaUpdate.mock.calls.length

    // The link comes back at another address: the current attempt hands the glasses the new URL.
    restore("http://192.168.43.47:8791/version.json")
    await flushNativeStartPromise()
    expect(bluetoothSdkMock.startOtaUpdate.mock.calls.length).toBe(startsBefore + 1)
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenLastCalledWith("http://192.168.43.47:8791/version.json")
  })

  it.each([
    ["releases", {totalSteps: 1, currentStep: 1, stepType: "mtk" as const}, 1],
    ["keeps", {totalSteps: 2, currentStep: 1, stepType: "apk" as const}, 0],
  ])("%s the hotspot link when the glasses install step %o", async (_verb, step, teardowns) => {
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      hotspotOtaVersion: 1,
      wifi: {state: "disconnected"},
    })
    expect(otaInstallCoordinator.prepare(checkResult())).toBe("hotspot")
    mockHotspotPrepare.mockResolvedValueOnce("http://192.168.43.9:8791/version.json")
    otaInstallCoordinator.attach()
    await flushNativeStartPromise()
    mockHotspotTeardown.mockClear()

    useGlassesStore.getState().setOtaStatus(inProgressStatus({...step, phase: "install", stepPercent: 40}))
    await flushNativeStartPromise()
    expect(mockHotspotTeardown).toHaveBeenCalledTimes(teardowns)
  })

  it("waits for the hotspot link to come back before a fallback ota_start, then sends the new address once", async () => {
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      hotspotOtaVersion: 1,
      wifi: {state: "disconnected"},
    })
    expect(otaInstallCoordinator.prepare(checkResult())).toBe("hotspot")
    mockHotspotPrepare.mockResolvedValueOnce("http://192.168.43.9:8791/version.json")
    otaInstallCoordinator.attach()
    await flushNativeStartPromise()
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)

    // The glasses reboot: the link is down when they reconnect and report no session.
    let linkBack!: (url: string) => void
    mockHotspotEndpoint.mockImplementationOnce(() => new Promise<string>((resolve) => (linkBack = resolve)))
    useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
    useGlassesStore.getState().setGlassesInfo({connection: {state: "connected", fullyBooted: true}})
    useGlassesStore.getState().setOtaStatus(idleStatus())
    await jest.advanceTimersByTimeAsync(QUERY_REPLY_TIMEOUT_MS)
    await flushNativeStartPromise()
    // No ota_start with the old address while the link is down.
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)

    linkBack("http://192.168.43.47:8791/version.json")
    await flushNativeStartPromise()
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(2)
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenLastCalledWith("http://192.168.43.47:8791/version.json")
    expect(mockHotspotPrepare).toHaveBeenCalledTimes(1)
  })

  it("starts the update watchdogs on Retry only once the hotspot join is answered", async () => {
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      hotspotOtaVersion: 1,
      wifi: {state: "disconnected"},
    })
    expect(otaInstallCoordinator.prepare(checkResult())).toBe("hotspot")
    mockHotspotPrepare.mockRejectedValueOnce(new Error("Local WiFi connection cancelled"))
    otaInstallCoordinator.attach()
    await flushNativeStartPromise()
    expect(otaInstallCoordinator.snapshot().displayState).toBe("failed")

    // An unfinished session makes Retry reconcile; its idle reply falls back to a fresh start.
    useGlassesStore.getState().setOtaStatus(inProgressStatus())
    let answerJoin!: (url: string) => void
    mockHotspotPrepare.mockImplementationOnce(() => new Promise<string>((resolve) => (answerJoin = resolve)))
    otaInstallCoordinator.retry()
    useGlassesStore.getState().setOtaStatus(idleStatus())
    // The idle reply, as the SDK maps it into both store shapes, gives the stall watchdog a signature.
    useGlassesStore.getState().setOtaProgress(
      legacyOtaProgressFromOtaStatusEvent(
        normalizeOtaStatusEvent({
          session_id: "",
          total_steps: 0,
          current_step: 0,
          step_type: "apk",
          phase: "download",
          status: "idle",
          step_percent: 0,
          overall_percent: 0,
        }),
      ),
    )
    await jest.advanceTimersByTimeAsync(QUERY_REPLY_TIMEOUT_MS)
    expect(mockHotspotPrepare).toHaveBeenCalledTimes(2)

    // The person takes longer than the watchdog to answer the join prompt.
    await jest.advanceTimersByTimeAsync(PROGRESS_TIMEOUT_MS * 2)
    expect(otaInstallCoordinator.snapshot().errorMsg).toBeFalsy()

    answerJoin("http://192.168.43.2:8791/version.json")
    await flushNativeStartPromise()
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledWith("http://192.168.43.2:8791/version.json")
    await jest.advanceTimersByTimeAsync(DOWNLOAD_STUCK_TIMEOUT_MS)
    expect(otaInstallCoordinator.snapshot().errorMsg).toBe(OTA_ERROR_ENGLISH_COPY["ota:errorStalled"])
  })

  it("waits for an explicit glasses Wi-Fi status when hotspot OTA is unavailable", () => {
    useGlassesStore.getState().setGlassesInfo({hotspotOtaVersion: 0})

    expect(() => otaInstallCoordinator.prepare(checkResult())).toThrow("Wi-Fi status is not available")
  })

  it.each([
    ["releases", {totalSteps: 1, currentStep: 1, stepType: "mtk" as const}, 1],
    ["keeps", {totalSteps: 2, currentStep: 1, stepType: "apk" as const}, 0],
  ])("%s the hotspot link when the glasses install step %o", async (_verb, step, teardowns) => {
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      hotspotOtaVersion: 1,
      wifi: {state: "disconnected"},
    })
    expect(otaInstallCoordinator.prepare(checkResult())).toBe("hotspot")
    mockHotspotPrepare.mockResolvedValueOnce("http://192.168.43.9:8791/version.json")
    otaInstallCoordinator.attach()
    await flushNativeStartPromise()
    mockHotspotTeardown.mockClear()

    useGlassesStore.getState().setOtaStatus(inProgressStatus({...step, phase: "install", stepPercent: 40}))
    await flushNativeStartPromise()
    expect(mockHotspotTeardown).toHaveBeenCalledTimes(teardowns)
  })

  it("selects hotspot without waiting for glasses Wi-Fi status", () => {
    useGlassesStore
      .getState()
      .setGlassesInfo({connection: {state: "connected", fullyBooted: true}, hotspotOtaVersion: 1})
    expect(useGlassesStore.getState().wifiStatusKnown).toBe(false)
    expect(otaInstallCoordinator.prepare(checkResult())).toBe("hotspot")
  })

  it("keeps connected Wi-Fi OTA for glasses without hotspot capability", () => {
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      hotspotOtaVersion: 0,
      wifi: {state: "connected", ssid: "office"},
    })
    expect(otaInstallCoordinator.prepare(checkResult())).toBe("wifi")
  })

  it("selects hotspot when glasses have no Wi-Fi and advertise the capability", () => {
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      hotspotOtaVersion: 1,
      wifi: {state: "disconnected"},
    })

    expect(otaInstallCoordinator.prepare(checkResult())).toBe("hotspot")
  })

  it("keeps unsupported glasses on the existing Wi-Fi requirement", () => {
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      hotspotOtaVersion: 0,
      wifi: {state: "disconnected"},
    })

    expect(() => otaInstallCoordinator.prepare(checkResult())).toThrow("require Wi-Fi")
  })

  it("rejects unknown future hotspot OTA protocol versions", () => {
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      hotspotOtaVersion: 2,
      wifi: {state: "disconnected"},
    })

    expect(() => otaInstallCoordinator.prepare(checkResult())).toThrow("require Wi-Fi")
  })

  it("always selects hotspot when supported, even with glasses Wi-Fi connected", () => {
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      hotspotOtaVersion: 1,
      wifi: {state: "connected", ssid: "office"},
    })

    expect(otaInstallCoordinator.prepare(checkResult())).toBe("hotspot")
  })

  it("sends one hotspot ota_start and only queries status across an ASG SID change", async () => {
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      hotspotOtaVersion: 1,
      wifi: {state: "disconnected"},
    })
    otaInstallCoordinator.prepare(checkResult())

    otaInstallCoordinator.attach()
    await flushNativeStartPromise()

    expect(mockHotspotPrepare).toHaveBeenCalledTimes(1)
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledWith("http://192.168.43.2:8791/version.json")

    useGlassesStore
      .getState()
      .setOtaStatus(inProgressStatus({sessionId: "hotpot1", totalSteps: 3, stepPercent: 20, overallPercent: 4}))
    GlobalEventEmitter.emit("glasses_session_changed", {previousSid: "old", sid: "new"})

    expect(bluetoothSdkMock.queryOtaStatus).toHaveBeenCalledTimes(1)
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
  })

  it("keeps a hotspot start that is still joining when a reconnect query answers idle", async () => {
    let finishJoin!: (url: string) => void
    mockHotspotPrepare.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishJoin = resolve
        }),
    )
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      hotspotOtaVersion: 1,
      wifi: {state: "disconnected"},
    })
    otaInstallCoordinator.prepare(checkResult())
    otaInstallCoordinator.attach()
    await flushNativeStartPromise()

    useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
    setGlassesConnected()
    // The glasses have no session yet: nothing has been sent to them.
    useGlassesStore.getState().setOtaStatus(idleStatus())
    await jest.advanceTimersByTimeAsync(QUERY_REPLY_TIMEOUT_MS)

    expect(mockHotspotPrepare).toHaveBeenCalledTimes(1)
    expect(mockHotspotTeardown).not.toHaveBeenCalled()
    expect(otaInstallCoordinator.snapshot().errorMsg).toBe("")

    finishJoin("http://192.168.43.2:8791/version.json")
    await flushNativeStartPromise()
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
  })

  it("fails a phone preflight once without entering ota_start retry logic", async () => {
    mockHotspotPrepare.mockRejectedValueOnce({code: "artifact_verify_failed"})
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      hotspotOtaVersion: 1,
      wifi: {state: "disconnected"},
    })
    otaInstallCoordinator.prepare(checkResult())

    otaInstallCoordinator.attach()
    await flushNativeStartPromise()
    await flushNativeStartPromise()

    expect(bluetoothSdkMock.startOtaUpdate).not.toHaveBeenCalled()
    expect(otaInstallCoordinator.snapshot().errorMsg).toBe(OtaProgressMessages.hotspotArtifactVerifyFailed)
    await jest.advanceTimersByTimeAsync(RETRY_INTERVAL_MS * MAX_RETRIES)
    expect(mockHotspotPrepare).toHaveBeenCalledTimes(1)
  })
})

describe("OtaInstallCoordinator initial-mount arbitration", () => {
  it("attach with connected + no session sends ota_start and arms the global timeout once", async () => {
    setGlassesConnected()
    otaInstallCoordinator.attach()

    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
    expect(bluetoothSdkMock.queryOtaStatus).not.toHaveBeenCalled()
    expect(otaInstallCoordinator.snapshot().displayState).toBe("starting")

    // Ack + steadily-advancing progress keep every per-step watchdog quiet, so
    // only the global session cap (armed once at the first send) can fail it.
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    for (let minute = 1; minute * 60_000 <= GLOBAL_OTA_TIMEOUT_MS; minute++) {
      useGlassesStore.getState().setOtaStatus(inProgressStatus({stepPercent: minute, overallPercent: minute}))
      await jest.advanceTimersByTimeAsync(60_000)
    }

    const snap = otaInstallCoordinator.snapshot()
    expect(mockFailureReport).toHaveBeenCalledWith(expect.objectContaining({reason: "session_timeout"}))
    expect(snap.errorMsg).toBe(OTA_ERROR_ENGLISH_COPY["ota:errorTimedOut"])
    expect(snap.displayState).toBe("failed")
    // The acknowledged native request never re-sent.
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
  })

  it("attach while disconnected sends nothing", () => {
    otaInstallCoordinator.attach()
    expect(bluetoothSdkMock.startOtaUpdate).not.toHaveBeenCalled()
    expect(bluetoothSdkMock.queryOtaStatus).not.toHaveBeenCalled()
    expect(otaInstallCoordinator.snapshot().displayState).toBe("disconnected")
  })
})

describe("OtaInstallCoordinator ota_start request ownership", () => {
  it("keeps exactly one ota_start while the native request is pending", async () => {
    setGlassesConnected()
    let rejectStart!: (reason: Error) => void
    bluetoothSdkMock.startOtaUpdate.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectStart = reject
        }),
    )
    otaInstallCoordinator.attach()
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)

    await jest.advanceTimersByTimeAsync(RETRY_INTERVAL_MS * MAX_RETRIES)
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)

    rejectStart(new Error("native timeout"))
    await Promise.resolve()
    await jest.advanceTimersByTimeAsync(RETRY_INTERVAL_MS)
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(2)
  })

  it("serializes rejected native attempts and fails only after MAX_RETRIES ended requests", async () => {
    setGlassesConnected()
    bluetoothSdkMock.startOtaUpdate.mockRejectedValue(new Error("native timeout"))
    otaInstallCoordinator.attach()
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)

    await Promise.resolve()
    await jest.advanceTimersByTimeAsync(RETRY_INTERVAL_MS)
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(2)
    await Promise.resolve()
    await jest.advanceTimersByTimeAsync(RETRY_INTERVAL_MS)

    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(MAX_RETRIES)
    expect(mockFailureReport).toHaveBeenCalledWith(expect.objectContaining({reason: "start_failed"}))
    expect(otaInstallCoordinator.snapshot().errorMsg).toBe(OtaProgressMessages.sendOtaStartFailed)
    expect(otaInstallCoordinator.snapshot().displayState).toBe("failed")
  })

  it("does not retry or fail when ota_start times out after BES completion activity", async () => {
    setGlassesConnected()
    let rejectStart!: (reason: Error) => void
    bluetoothSdkMock.startOtaUpdate.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectStart = reject
        }),
    )
    otaInstallCoordinator.attach()

    useGlassesStore.getState().setOtaStatus(
      inProgressStatus({
        stepType: "bes",
        phase: "install",
        status: "step_complete",
        stepPercent: 100,
        overallPercent: 100,
      }),
    )
    expect(otaInstallCoordinator.snapshot().displayState).toBe("restarting")

    rejectStart(new Error("OTA start command timed out waiting for glasses response."))
    await Promise.resolve()
    await jest.advanceTimersByTimeAsync(RETRY_INTERVAL_MS * MAX_RETRIES)

    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
    expect(otaInstallCoordinator.snapshot().errorMsg).toBe("")
    expect(otaInstallCoordinator.snapshot().displayState).toBe("restarting")
  })

  it("defers a rejected start while disconnected and retries only after reconnect reconciliation is silent", async () => {
    setGlassesConnected()
    let rejectStart!: (reason: Error) => void
    bluetoothSdkMock.startOtaUpdate.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectStart = reject
        }),
    )
    otaInstallCoordinator.attach()
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)

    useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
    rejectStart(new Error("native request failed during disconnect"))
    await flushNativeStartPromise()
    await jest.advanceTimersByTimeAsync(RETRY_INTERVAL_MS * MAX_RETRIES)

    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
    expect(otaInstallCoordinator.snapshot().errorMsg).toBe("")

    setGlassesConnected()
    expect(bluetoothSdkMock.queryOtaStatus).toHaveBeenCalledTimes(1)
    await jest.advanceTimersByTimeAsync(QUERY_REPLY_TIMEOUT_MS - 1)
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)

    await jest.advanceTimersByTimeAsync(1)
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(2)
  })

  it("preserves an active session reported while reconciling a disconnected rejected start", async () => {
    setGlassesConnected()
    let rejectStart!: (reason: Error) => void
    bluetoothSdkMock.startOtaUpdate.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectStart = reject
        }),
    )
    otaInstallCoordinator.attach()

    useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
    rejectStart(new Error("native request failed during disconnect"))
    await flushNativeStartPromise()

    setGlassesConnected()
    expect(bluetoothSdkMock.queryOtaStatus).toHaveBeenCalledTimes(1)
    useGlassesStore.getState().setOtaStatus(inProgressStatus({stepPercent: 1, overallPercent: 1}))
    await jest.advanceTimersByTimeAsync(QUERY_REPLY_TIMEOUT_MS * 2)

    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
    expect(otaInstallCoordinator.snapshot().displayState).toBe("updating")
  })

  it("cancels a scheduled start retry on disconnect so reconnect remains query-first", async () => {
    setGlassesConnected()
    bluetoothSdkMock.startOtaUpdate.mockRejectedValueOnce(new Error("native request failed"))
    otaInstallCoordinator.attach()
    await flushNativeStartPromise()

    useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
    setGlassesConnected()
    expect(bluetoothSdkMock.queryOtaStatus).toHaveBeenCalledTimes(1)

    await jest.advanceTimersByTimeAsync(RETRY_INTERVAL_MS)
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)

    await jest.advanceTimersByTimeAsync(QUERY_REPLY_TIMEOUT_MS - RETRY_INTERVAL_MS)
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(2)
  })

  it("adopts a pending request on Retry and never queues a second ota_start after its ack", async () => {
    setGlassesConnected()
    let resolveFirst!: () => void
    bluetoothSdkMock.startOtaUpdate.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveFirst = resolve
        }),
    )
    otaInstallCoordinator.attach()

    await jest.advanceTimersByTimeAsync(DOWNLOAD_STUCK_TIMEOUT_MS)
    expect(otaInstallCoordinator.snapshot().displayState).toBe("failed")

    otaInstallCoordinator.retry()
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
    expect(otaInstallCoordinator.snapshot().displayState).toBe("starting")

    // Both public delivery surfaces refer to the same owned request. Neither
    // the listener event nor the correlated promise may create another start.
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    resolveFirst()
    await flushNativeStartPromise()
    await jest.advanceTimersByTimeAsync(RETRY_INTERVAL_MS * MAX_RETRIES)

    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
  })

  it("starts a fresh attempt after an authoritative failure and resets the 0%-stuck watchdog", async () => {
    setGlassesConnected()
    otaInstallCoordinator.attach()
    await flushNativeStartPromise()

    useGlassesStore.getState().setOtaStatus(inProgressStatus({stepPercent: 40, overallPercent: 40}))
    useGlassesStore.getState().setOtaStatus(inProgressStatus({status: "failed", stepPercent: 40, overallPercent: 40}))
    expect(otaInstallCoordinator.snapshot().displayState).toBe("failed")

    otaInstallCoordinator.retry()
    await flushNativeStartPromise()
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(2)

    await jest.advanceTimersByTimeAsync(DOWNLOAD_STUCK_TIMEOUT_MS)
    expect(otaInstallCoordinator.snapshot().errorMsg).toBe(OTA_ERROR_ENGLISH_COPY["ota:errorStalledGlassesInternet"])
  })
})

describe("OtaInstallCoordinator query-status arbitration with an existing session", () => {
  it.each([false, true])(
    "recovers an interrupted download after idle with mapped progress=%s",
    async (mapIdleProgress) => {
      setGlassesConnected()
      otaInstallCoordinator.attach()
      await flushNativeStartPromise()
      emitLegacyOtaProgress({stage: "download", status: "PROGRESS", progress: 55, currentUpdate: "apk"})

      useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
      setGlassesConnected()
      expect(bluetoothSdkMock.queryOtaStatus).toHaveBeenCalledTimes(1)

      const idle = normalizeOtaStatusEvent({
        session_id: "",
        total_steps: 0,
        current_step: 0,
        step_type: "apk",
        phase: "download",
        status: "idle",
        step_percent: 0,
        overall_percent: 0,
      })
      useGlassesStore.getState().setOtaStatus(otaStatusFromNormalized(idle))
      if (mapIdleProgress) {
        useGlassesStore.getState().setOtaProgress(legacyOtaProgressFromOtaStatusEvent(idle))
      }
      expect(otaInstallCoordinator.snapshot().displayState).toBe("starting")
      await jest.advanceTimersByTimeAsync(QUERY_REPLY_TIMEOUT_MS)
      expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(2)

      emitLegacyOtaProgress({stage: "download", status: "PROGRESS", progress: 10, currentUpdate: "apk"})
      await jest.advanceTimersByTimeAsync(QUERY_REPLY_TIMEOUT_MS * 2)
      expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(2)
      expect(otaInstallCoordinator.snapshot().displayState).toBe("updating")
    },
  )

  it("cancels idle recovery when fresh download activity arrives before the fallback", async () => {
    setGlassesConnected()
    otaInstallCoordinator.attach()
    await flushNativeStartPromise()
    emitLegacyOtaProgress({stage: "download", status: "PROGRESS", progress: 55, currentUpdate: "apk"})
    useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
    setGlassesConnected()
    useGlassesStore.getState().setOtaStatus(idleStatus())
    emitLegacyOtaProgress({stage: "download", status: "PROGRESS", progress: 56, currentUpdate: "apk"})
    await jest.advanceTimersByTimeAsync(QUERY_REPLY_TIMEOUT_MS * 2)
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
  })

  it("keeps progress-only legacy replies able to cancel recovery", async () => {
    setLegacyGlassesConnected()
    otaInstallCoordinator.attach()
    await flushNativeStartPromise()
    useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
    setLegacyGlassesConnected()
    useGlassesStore.getState().setOtaProgress({
      stage: "download",
      status: "PROGRESS",
      progress: 10,
      currentUpdate: "apk",
      bytesDownloaded: 10,
      totalBytes: 100,
    })
    await jest.advanceTimersByTimeAsync(QUERY_REPLY_TIMEOUT_MS * 2)
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
  })

  it("sends ota_query_status; an idle reply does NOT cancel the fallback, so ota_start fires after QUERY_REPLY_TIMEOUT_MS", async () => {
    setGlassesConnected()
    useGlassesStore.getState().setOtaStatus(inProgressStatus({stepPercent: 10, overallPercent: 10}))
    otaInstallCoordinator.attach()

    expect(bluetoothSdkMock.queryOtaStatus).toHaveBeenCalledTimes(1)
    expect(bluetoothSdkMock.startOtaUpdate).not.toHaveBeenCalled()

    // Glasses process restarted: the session is gone; explicit idle reply
    // (empty sessionId) must NOT satisfy the fallback.
    useGlassesStore.getState().setOtaStatus(idleStatus())
    await jest.advanceTimersByTimeAsync(QUERY_REPLY_TIMEOUT_MS)

    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
  })

  it("a non-idle ota_status reply cancels the fallback (no ota_start)", async () => {
    setGlassesConnected()
    useGlassesStore.getState().setOtaStatus(inProgressStatus({stepPercent: 10, overallPercent: 10}))
    otaInstallCoordinator.attach()
    expect(bluetoothSdkMock.queryOtaStatus).toHaveBeenCalledTimes(1)

    // The active session replies: still in progress.
    useGlassesStore.getState().setOtaStatus(inProgressStatus({stepPercent: 12, overallPercent: 12}))
    await jest.advanceTimersByTimeAsync(QUERY_REPLY_TIMEOUT_MS * 2)

    expect(bluetoothSdkMock.startOtaUpdate).not.toHaveBeenCalled()
  })

  it("does not create a unified ota_start when reconciliation gets no authoritative reply", async () => {
    setGlassesConnected()
    useGlassesStore.getState().setOtaStatus(inProgressStatus({stepPercent: 10, overallPercent: 10}))
    otaInstallCoordinator.attach()

    await jest.advanceTimersByTimeAsync(QUERY_REPLY_TIMEOUT_MS)

    expect(bluetoothSdkMock.queryOtaStatus).toHaveBeenCalledTimes(1)
    expect(bluetoothSdkMock.startOtaUpdate).not.toHaveBeenCalled()
  })
})

describe("OtaInstallCoordinator version-change detour retry gate", () => {
  const target = 49000000
  const prepareDowngrade = (versionCode = target, transport: "wifi" | "hotspot" = "wifi") => {
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      hotspotOtaVersion: transport === "hotspot" ? 1 : 0,
      wifi: transport === "wifi" ? {state: "connected", ssid: "test"} : {state: "disconnected"},
    })
    const checked = {
      ...checkResult(),
      isApkDowngrade: true,
      updateInfo: {
        available: true,
        isDowngrade: true,
        versionCode,
        versionName: "3.2.1",
        updates: ["apk"],
        totalSize: 110336896,
      },
    }
    otaInstallCoordinator.prepare(checked)
    return checked
  }

  beforeEach(() => prepareDowngrade())

  it("retains the existing offer when restoring a coordinator with no prepared check", () => {
    let restored!: typeof otaInstallCoordinator
    let restoredStore!: typeof useGlassesStore
    jest.isolateModules(() => {
      restored = require("../../modules/engine/src/services/OtaInstallCoordinator").otaInstallCoordinator
      restoredStore = require("../../modules/engine/src/stores/glasses").useGlassesStore
    })
    restoredStore.getState().setGlassesInfo({connection: {state: "connected", fullyBooted: true}})
    restoredStore.getState().setOtaUpdateAvailable({
      available: true,
      isDowngrade: true,
      versionCode: target,
      versionName: "3.2.1",
      updates: ["apk"],
      totalSize: 1,
    })
    try {
      restored.attach()
      expect(restored.snapshot().isVersionChange).toBe(true)
    } finally {
      restored.detach()
    }
  })

  it.each(["cleared", "replaced"])(
    "keeps the checked downgrade after the store offer is %s before attach",
    (change) => {
      prepareDowngrade(302010070)
      useGlassesStore.getState().setOtaUpdateAvailable(
        change === "cleared"
          ? null
          : {
              available: true,
              isDowngrade: true,
              versionCode: 302010071,
              versionName: "other",
              updates: ["apk"],
              totalSize: 1,
            },
      )
      otaInstallCoordinator.attach()
      expect(otaInstallCoordinator.snapshot().isVersionChange).toBe(true)
      GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
      useGlassesStore.getState().setOtaStatus(inProgressStatus({phase: "install", stepPercent: 100}))
      useGlassesStore.getState().setGlassesInfo({buildNumber: "302010071"})
      expect(otaInstallCoordinator.snapshot().versionChangeConverged).toBe(false)
      useGlassesStore.getState().setGlassesInfo({buildNumber: "302010070"})
      expect(otaInstallCoordinator.snapshot().versionChangeConverged).toBe(true)
      expect(otaInstallCoordinator.snapshot().displayState).toBe("complete")
    },
  )

  it("does not adopt a stale downgrade offer when the prepared check has no APK downgrade", () => {
    otaInstallCoordinator.prepare(checkResult())
    useGlassesStore.getState().setOtaUpdateAvailable({
      available: true,
      isDowngrade: true,
      versionCode: target,
      versionName: "stale",
      updates: ["apk"],
      totalSize: 1,
    })
    otaInstallCoordinator.attach()
    expect(otaInstallCoordinator.snapshot().isVersionChange).toBe(false)
  })

  it.each(["physical", "session"])(
    "waits for the exact target after an acknowledged install and %s reconnect",
    async (edge) => {
      useGlassesStore.getState().setGlassesInfo({buildNumber: "303000317"})
      prepareDowngrade(302010070)
      // A late BES completion clears the global offer before the progress screen mounts.
      useGlassesStore.getState().setOtaUpdateAvailable(null)
      otaInstallCoordinator.attach()
      await flushNativeStartPromise()
      GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
      useGlassesStore.getState().setOtaStatus(inProgressStatus({phase: "install", stepPercent: 100}))
      if (edge === "physical") {
        useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
        setGlassesConnected()
      } else {
        GlobalEventEmitter.emit("glasses_session_changed", {previousSid: "old", sid: "recovery"})
      }
      useGlassesStore.getState().setOtaStatus(idleStatus())
      useGlassesStore.getState().setGlassesInfo({buildNumber: "33"})
      await jest.advanceTimersByTimeAsync(QUERY_REPLY_TIMEOUT_MS + RETRY_INTERVAL_MS)
      expect(bluetoothSdkMock.queryOtaStatus).not.toHaveBeenCalled()
      expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
      expect(otaInstallCoordinator.snapshot().versionChangeConverged).toBe(false)
      useGlassesStore.getState().setGlassesInfo({buildNumber: "302010070"})
      expect(otaInstallCoordinator.snapshot().versionChangeConverged).toBe(true)
      expect(otaInstallCoordinator.snapshot().displayState).toBe("complete")
      await jest.advanceTimersByTimeAsync(QUERY_REPLY_TIMEOUT_MS)
      expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
    },
  )

  it("keeps the recovery wait bounded when the target never arrives", async () => {
    otaInstallCoordinator.attach()
    await flushNativeStartPromise()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    useGlassesStore.getState().setOtaStatus(inProgressStatus({phase: "install", stepPercent: 100}))
    GlobalEventEmitter.emit("glasses_session_changed", {previousSid: "old", sid: "recovery"})
    useGlassesStore.getState().setOtaStatus(idleStatus())
    await jest.advanceTimersByTimeAsync(LEGACY_GLOBAL_OTA_TIMEOUT_MS)
    expect(otaInstallCoordinator.snapshot().displayState).toBe("failed")
    expect(otaInstallCoordinator.snapshot().errorMsg).toBe(OTA_ERROR_ENGLISH_COPY["ota:errorTimedOut"])
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
  })

  it("suppresses session-change arbitration even when the checked store offer is still present", async () => {
    const checked = prepareDowngrade()
    useGlassesStore.getState().setOtaUpdateAvailable(checked.updateInfo)
    otaInstallCoordinator.attach()
    await flushNativeStartPromise()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    useGlassesStore.getState().setOtaStatus(inProgressStatus({phase: "install", stepPercent: 100}))
    GlobalEventEmitter.emit("glasses_session_changed", {previousSid: "old", sid: "recovery"})
    useGlassesStore.getState().setOtaStatus(idleStatus())
    await jest.advanceTimersByTimeAsync(QUERY_REPLY_TIMEOUT_MS)
    expect(bluetoothSdkMock.queryOtaStatus).not.toHaveBeenCalled()
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
  })

  it("keeps the APK-only detour bounded after a late BES completion during hotspot staging", async () => {
    let finishStaging!: (url: string) => void
    mockHotspotPrepare.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          finishStaging = resolve
        }),
    )
    useGlassesStore.getState().setGlassesInfo({buildNumber: "303000317"})
    prepareDowngrade(302010070, "hotspot")
    otaInstallCoordinator.attach()
    await flushNativeStartPromise()
    expect(bluetoothSdkMock.startOtaUpdate).not.toHaveBeenCalled()
    // Prior BES OTA traffic arrives while the new APK-only endpoint is being prepared.
    useGlassesStore.getState().setOtaStatus(
      inProgressStatus({
        stepType: "bes",
        phase: "install",
        status: "complete",
        stepPercent: 100,
        overallPercent: 100,
      }),
    )
    useGlassesStore.getState().setOtaUpdateAvailable(null)
    useGlassesStore.getState().setOtaProgress({
      currentUpdate: "bes",
      stage: "install",
      status: "FINISHED",
      progress: 100,
      bytesDownloaded: 0,
      totalBytes: 0,
    })
    finishStaging("http://192.168.43.2:8791/version.json")
    await flushNativeStartPromise()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    useGlassesStore.getState().setOtaStatus(inProgressStatus({phase: "install", stepPercent: 100}))
    useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
    setGlassesConnected()
    useGlassesStore.getState().setGlassesInfo({buildNumber: "33"})
    useGlassesStore.getState().setOtaStatus(idleStatus())
    await jest.advanceTimersByTimeAsync(LEGACY_GLOBAL_OTA_TIMEOUT_MS)
    expect(otaInstallCoordinator.snapshot().versionChangeConverged).toBe(false)
    expect(otaInstallCoordinator.snapshot().displayState).toBe("failed")
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
    expect(bluetoothSdkMock.queryOtaStatus).not.toHaveBeenCalled()
  })

  it.each(["repeated", "absent"])(
    "starts the checked APK when prior BES traffic is already present at mount and its reply is %s",
    async (reply) => {
      useGlassesStore.getState().setGlassesInfo({buildNumber: "303000317"})
      prepareDowngrade(302010070, "hotspot")
      const oldBes = inProgressStatus({stepType: "bes", phase: "install", status: "complete", stepPercent: 100})
      useGlassesStore.getState().setOtaStatus(oldBes)
      useGlassesStore.getState().setOtaProgress({
        currentUpdate: "bes",
        stage: "install",
        status: "FINISHED",
        progress: 100,
        bytesDownloaded: 0,
        totalBytes: 0,
      })
      otaInstallCoordinator.attach()
      await flushNativeStartPromise()
      expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
      GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
      useGlassesStore.getState().setOtaStatus(inProgressStatus({phase: "install", stepPercent: 100}))
      if (reply === "repeated") useGlassesStore.getState().setOtaStatus({...oldBes})
      await jest.advanceTimersByTimeAsync(LEGACY_GLOBAL_OTA_TIMEOUT_MS)
      expect(otaInstallCoordinator.snapshot().displayState).toBe("failed")
      expect(otaInstallCoordinator.snapshot().errorMsg).toBe(OTA_ERROR_ENGLISH_COPY["ota:errorTimedOut"])
      expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
      expect(bluetoothSdkMock.queryOtaStatus).not.toHaveBeenCalled()
    },
  )

  it("bounds reconciliation of an existing APK session without treating silence as authority to install", async () => {
    useGlassesStore.getState().setGlassesInfo({buildNumber: "303000317"})
    prepareDowngrade(302010070)
    useGlassesStore.getState().setOtaStatus(inProgressStatus({stepPercent: 10}))
    otaInstallCoordinator.attach()
    useGlassesStore.getState().setOtaStatus(null)
    await jest.advanceTimersByTimeAsync(LEGACY_GLOBAL_OTA_TIMEOUT_MS)
    expect(otaInstallCoordinator.snapshot().displayState).toBe("failed")
    expect(otaInstallCoordinator.snapshot().errorMsg).toBe(OTA_ERROR_ENGLISH_COPY["ota:errorTimedOut"])
    expect(bluetoothSdkMock.startOtaUpdate).not.toHaveBeenCalled()
  })

  it("preserves the acknowledged detour and original deadline through a progress-screen remount", async () => {
    useGlassesStore.getState().setGlassesInfo({buildNumber: "303000317"})
    prepareDowngrade(302010070)
    otaInstallCoordinator.attach()
    await flushNativeStartPromise()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    useGlassesStore.getState().setOtaStatus(inProgressStatus({phase: "install", stepPercent: 100}))
    useGlassesStore.getState().setOtaStatus(idleStatus())
    await jest.advanceTimersByTimeAsync(LEGACY_GLOBAL_OTA_TIMEOUT_MS / 2)
    otaInstallCoordinator.detach()
    await jest.advanceTimersByTimeAsync(1_000)
    otaInstallCoordinator.attach()
    await flushNativeStartPromise()
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
    expect(bluetoothSdkMock.queryOtaStatus).not.toHaveBeenCalled()
    expect(otaInstallCoordinator.snapshot().versionChangeConverged).toBe(false)
    await jest.advanceTimersByTimeAsync(LEGACY_GLOBAL_OTA_TIMEOUT_MS / 2 - 1_000)
    expect(otaInstallCoordinator.snapshot().displayState).toBe("failed")
    expect(otaInstallCoordinator.snapshot().errorMsg).toBe(OTA_ERROR_ENGLISH_COPY["ota:errorTimedOut"])
  })

  it("completes without another start when the exact target arrives while the progress screen is detached", async () => {
    useGlassesStore.getState().setGlassesInfo({buildNumber: "303000317"})
    prepareDowngrade(302010070, "hotspot")
    otaInstallCoordinator.attach()
    await flushNativeStartPromise()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    useGlassesStore.getState().setOtaStatus(inProgressStatus({phase: "install", stepPercent: 100}))
    otaInstallCoordinator.detach()
    useGlassesStore.getState().setOtaStatus(idleStatus())
    useGlassesStore.getState().setGlassesInfo({buildNumber: "302010070"})
    otaInstallCoordinator.attach()
    await flushNativeStartPromise()
    expect(otaInstallCoordinator.snapshot().displayState).toBe("complete")
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
    expect(bluetoothSdkMock.queryOtaStatus).not.toHaveBeenCalled()
    // The link went when the last step installed; completion's cleanup runs again, idempotent.
    expect(mockHotspotTeardown).toHaveBeenCalledTimes(2)
  })

  it("still recognizes a BES restart when BES belongs to the prepared offer", async () => {
    const checked = prepareDowngrade()
    otaInstallCoordinator.prepare({
      ...checked,
      isApkDowngrade: false,
      updates: ["bes"],
      updateInfo: {...checked.updateInfo, isDowngrade: false, updates: ["bes"]},
    })
    otaInstallCoordinator.attach()
    await flushNativeStartPromise()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    useGlassesStore.getState().setOtaStatus(
      inProgressStatus({
        stepType: "bes",
        phase: "install",
        status: "complete",
        stepPercent: 100,
        overallPercent: 100,
      }),
    )
    expect(otaInstallCoordinator.snapshot().displayState).toBe("restarting")
    useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
    setGlassesConnected()
    expect(otaInstallCoordinator.snapshot().displayState).toBe("complete")
  })

  it("retry during a latched detour re-enters the wait without sending ota_start", async () => {
    setGlassesConnected()
    useGlassesStore.getState().setOtaUpdateAvailable({
      updateAvailable: true,
      isDowngrade: true,
      versionCode: 49000000,
    } as never)
    otaInstallCoordinator.attach()
    expect(otaInstallCoordinator.snapshot().isVersionChange).toBe(true)
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)

    // Ack + apk/install status latch the detour: recovery now owns the transaction.
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    useGlassesStore.getState().setOtaStatus(inProgressStatus({phase: "install", stepPercent: 100}))
    expect(otaInstallCoordinator.snapshot().versionChangePhase).toBe("installing")

    // Retry must NOT re-drive the glasses (a second ota_start would start a
    // parallel install and a second handoff would REPLACE the live transaction);
    // it only clears the surfaced error and re-enters the reconcile wait.
    otaInstallCoordinator.retry()
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
    expect(otaInstallCoordinator.snapshot().errorMsg).toBe("")

    await jest.advanceTimersByTimeAsync(RETRY_INTERVAL_MS * 3)
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
  })

  it.each([
    "downgrade_not_owned",
    "downgrade_handoff_refused",
    "downgrade_handoff_failed",
    "downgrade_transaction_stalled",
  ])("non-ownership error %s releases the latch so retry can re-drive", async (errorCode) => {
    setGlassesConnected()
    useGlassesStore.getState().setOtaUpdateAvailable({
      updateAvailable: true,
      isDowngrade: true,
      versionCode: 49000000,
    } as never)
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    useGlassesStore.getState().setOtaStatus(inProgressStatus({phase: "install", stepPercent: 100}))
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)

    await flushNativeStartPromise()

    useGlassesStore.getState().setOtaStatus(inProgressStatus({phase: "install", status: "failed", error: errorCode}))
    expect(otaInstallCoordinator.snapshot().displayState).toBe("failed")
    otaInstallCoordinator.retry()
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(2)
  })

  it("a re-observed failed install status arms the latch at most once and releases it once", async () => {
    setGlassesConnected()
    useGlassesStore.getState().setOtaUpdateAvailable({
      updateAvailable: true,
      isDowngrade: true,
      versionCode: 49000000,
    } as never)
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    await flushNativeStartPromise()

    const logSpy = jest.spyOn(console, "log")
    const countLogs = (needle: string) =>
      logSpy.mock.calls.filter((call) => typeof call[0] === "string" && call[0].includes(needle)).length

    // Real handoff failure: ASG emits apk/install in_progress, then the terminal failed status.
    useGlassesStore.getState().setOtaStatus(inProgressStatus({phase: "install", stepPercent: 100}))
    expect(countLogs("entering detour wait")).toBe(1)
    const failed = inProgressStatus({phase: "install", status: "failed", error: "downgrade_handoff_failed"})
    useGlassesStore.getState().setOtaStatus(failed)
    expect(countLogs("releasing latch")).toBe(1)

    // The failed status stays in the store: the same object is re-observed on unrelated
    // store changes, and the glasses may re-send it. Neither may re-arm the latch.
    useGlassesStore.getState().setBatteryInfo(42, false, -1, false)
    useGlassesStore.getState().setOtaStatus({...failed})
    useGlassesStore.getState().setBatteryInfo(41, false, -1, false)

    expect(countLogs("entering detour wait")).toBe(1)
    expect(countLogs("releasing latch")).toBe(1)
    expect(otaInstallCoordinator.snapshot().displayState).toBe("failed")
    logSpy.mockRestore()
  })

  it.each(["install_failed", "downgrade_status_unknown"])(
    "failure %s retains recovery ownership on retry",
    async (errorCode) => {
      setGlassesConnected()
      useGlassesStore.getState().setOtaUpdateAvailable({
        updateAvailable: true,
        isDowngrade: true,
        versionCode: 49000000,
      } as never)
      otaInstallCoordinator.attach()
      GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
      useGlassesStore.getState().setOtaStatus(inProgressStatus({phase: "install", stepPercent: 100}))
      expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)

      // Some other failure (not a non-ownership code): the transaction may well be alive and
      // own the staged artifact — retry must stay in reconcile mode, not re-drive.
      useGlassesStore.getState().setOtaStatus(inProgressStatus({phase: "install", status: "failed", error: errorCode}))
      otaInstallCoordinator.retry()
      expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
      if (errorCode === "downgrade_status_unknown") {
        await flushNativeStartPromise()
        // Recovery settles while disconnected and the ordinary ASG session expires.
        // A later reconnect/query replays the independently retained terminal result.
        useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
        await jest.advanceTimersByTimeAsync(31 * 60_000)
        setGlassesConnected()
        expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
        useGlassesStore
          .getState()
          .setOtaStatus(inProgressStatus({phase: "install", status: "failed", error: "downgrade_not_owned"}))
        otaInstallCoordinator.retry()
        expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(2)
        await flushNativeStartPromise()
        GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
        useGlassesStore.getState().setOtaStatus(inProgressStatus({phase: "install"}))
        expect(otaInstallCoordinator.snapshot().versionChangePhase).toBe("installing")
        useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
        expect(otaInstallCoordinator.snapshot().versionChangePhase).toBe("restarting")
        setGlassesConnected()
        expect(otaInstallCoordinator.snapshot().versionChangePhase).toBe("verifying")
      }
    },
  )

  it("backstop: a direct (ungated) send during a latched detour is refused and logged", async () => {
    setGlassesConnected()
    useGlassesStore.getState().setOtaUpdateAvailable({
      updateAvailable: true,
      isDowngrade: true,
      versionCode: 49000000,
    } as never)
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    useGlassesStore.getState().setOtaStatus(inProgressStatus({phase: "install", stepPercent: 100}))
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)

    // Simulate a FUTURE entry point that forgot its site gate: call the sender directly.
    // The invariant backstop must refuse the send and log loudly (it firing in production
    // means a missed site gate exists — the failure degrades to cosmetic, not corrupting).
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {})
    await (
      otaInstallCoordinator as unknown as {sendOtaStartWithWatchdogs: () => Promise<void>}
    ).sendOtaStartWithWatchdogs()
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("BACKSTOP"))
    errorSpy.mockRestore()
  })

  it("retry outside a detour reconciles an acknowledged start without re-sending ota_start", async () => {
    setGlassesConnected()
    otaInstallCoordinator.attach()
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
    await flushNativeStartPromise()
    otaInstallCoordinator.retry()
    expect(bluetoothSdkMock.queryOtaStatus).toHaveBeenCalledTimes(1)
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
  })
})

describe("OtaInstallCoordinator stuck-at-zero watchdog", () => {
  it("uses advancing bytes at 0%, but repeated or missing byte counts cannot mask a stall", async () => {
    setGlassesConnected()
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    const status = inProgressStatus({stepType: "mtk", stepPercent: 0, overallPercent: 0})
    for (let bytes = 1; bytes <= 5; bytes++) {
      useGlassesStore.getState().setOtaStatus({...status, bytesDownloaded: bytes * 8192})
      await jest.advanceTimersByTimeAsync(60_000)
      expect(otaInstallCoordinator.snapshot().errorMsg).toBe("")
    }
    // Ordinary queries need not carry bytes. Neither they nor a duplicate sample is progress.
    useGlassesStore.getState().setOtaStatus(status)
    await jest.advanceTimersByTimeAsync(30_000)
    useGlassesStore.getState().setOtaStatus({...status, bytesDownloaded: 5 * 8192})
    await jest.advanceTimersByTimeAsync(30_000)
    expect(otaInstallCoordinator.snapshot().errorMsg).toBe(OTA_ERROR_ENGLISH_COPY["ota:errorStalledGlassesInternet"])
  })

  it("fails after DOWNLOAD_STUCK_TIMEOUT_MS at 0%", async () => {
    setGlassesConnected()
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})

    await jest.advanceTimersByTimeAsync(DOWNLOAD_STUCK_TIMEOUT_MS)

    const snap = otaInstallCoordinator.snapshot()
    expect(snap.errorMsg).toBe(OTA_ERROR_ENGLISH_COPY["ota:errorStalledGlassesInternet"])
    expect(snap.displayState).toBe("failed")
  })

  it("zero-percent activity does NOT clear it (still fails)", async () => {
    setGlassesConnected()
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    // First activity, but no real progress: stepPercent stays 0.
    useGlassesStore.getState().setOtaStatus(inProgressStatus({stepPercent: 0, overallPercent: 0}))

    await jest.advanceTimersByTimeAsync(DOWNLOAD_STUCK_TIMEOUT_MS)

    expect(otaInstallCoordinator.snapshot().errorMsg).toBe(OTA_ERROR_ENGLISH_COPY["ota:errorStalledGlassesInternet"])
  })

  it("is cleared by the first NON-ZERO progress", async () => {
    setGlassesConnected()
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    useGlassesStore.getState().setOtaStatus(inProgressStatus({stepPercent: 5, overallPercent: 5}))

    await jest.advanceTimersByTimeAsync(DOWNLOAD_STUCK_TIMEOUT_MS)

    expect(otaInstallCoordinator.snapshot().errorMsg).toBe("")
    expect(otaInstallCoordinator.snapshot().displayState).toBe("updating")
  })
})

describe("OtaInstallCoordinator MTK completion", () => {
  it("mtk_update_complete queries status and marks MTK updated this session", () => {
    setGlassesConnected()
    otaInstallCoordinator.attach()
    bluetoothSdkMock.queryOtaStatus.mockClear()

    GlobalEventEmitter.emit("mtk_update_complete", {message: "done", timestamp: Date.now()})

    expect(bluetoothSdkMock.queryOtaStatus).toHaveBeenCalledTimes(1)
    expect(useGlassesStore.getState().mtkUpdatedThisSession).toBe(true)
  })
})

describe("OtaInstallCoordinator finish()", () => {
  describe("Android completion ownership", () => {
    let platform: typeof Platform.OS
    beforeEach(() => {
      platform = Platform.OS
      Platform.OS = "android"
      const absent = {present: false, capabilities: null}
      mentraLocalNetworkMock.getNetworkDiagnostics.mockReset().mockReturnValue({
        sampledAtMs: Date.now(),
        activeNetwork: absent,
        processBound: absent,
        glassesLocal: absent,
        processBoundMatchesActive: false,
        processBoundMatchesGlassesLocal: false,
        activeNetworkMatchesGlassesLocal: false,
      })
      useGlassesStore.getState().setGlassesInfo({
        connection: {state: "connected", fullyBooted: true},
        hotspotOtaVersion: 1,
        wifi: {state: "disconnected"},
      })
      otaInstallCoordinator.prepare(checkResult())
    })
    afterEach(() => {
      Platform.OS = platform
      mentraLocalNetworkMock.getNetworkDiagnostics.mockReturnValue(null)
      stopOtaDeviceSession()
    })

    it("discards offline immediately after local teardown, without querying Internet", async () => {
      let release!: () => void
      mockHotspotTeardown.mockReturnValueOnce(new Promise<void>((resolve) => (release = resolve)))
      useGlassesStore.getState().setOtaStatus(inProgressStatus())
      const done = jest.fn()
      const discarded = otaInstallCoordinator.discard().then(done)
      await jest.advanceTimersByTimeAsync(0)
      expect(done).not.toHaveBeenCalled()
      release()
      await discarded
      expect(done).toHaveBeenCalledTimes(1)
      expect(useGlassesStore.getState().otaStatus).toBeNull()
      expect(mentraLocalNetworkMock.getNetworkDiagnostics).not.toHaveBeenCalled()
      expect(jest.getTimerCount()).toBe(0)
    })

    it("shares one teardown and one deadline across concurrent finish calls", async () => {
      const first = otaInstallCoordinator.finish()
      await jest.advanceTimersByTimeAsync(10_000)
      const second = otaInstallCoordinator.finish()
      expect(second).toBe(first)
      expect(mockHotspotTeardown).toHaveBeenCalledTimes(1)
      expect(jest.getTimerCount()).toBe(1)
      const done = jest.fn()
      void second.then(done)
      await jest.advanceTimersByTimeAsync(19_999)
      expect(done).not.toHaveBeenCalled()
      await jest.advanceTimersByTimeAsync(1)
      await first
      expect(done).toHaveBeenCalledTimes(1)
      expect(jest.getTimerCount()).toBe(0)
    })

    it("cancels an existing Internet wait when the install is discarded", async () => {
      const finishing = otaInstallCoordinator.finish()
      await jest.advanceTimersByTimeAsync(1_000)
      await otaInstallCoordinator.discard()
      mentraLocalNetworkMock.getNetworkDiagnostics.mockClear()
      await jest.advanceTimersByTimeAsync(250)
      await finishing
      expect(mentraLocalNetworkMock.getNetworkDiagnostics).not.toHaveBeenCalled()
      expect(jest.getTimerCount()).toBe(0)
    })

    it("never reads native network state when the paired device changes during teardown", async () => {
      const pair = (address: string) => ({id: address, address, model: "Mentra Live", name: address})
      stopOtaDeviceSession()
      ;(bluetoothSdkMock.getDefaultDevice as jest.Mock).mockResolvedValue(pair("finish-A"))
      await startOtaDeviceSession()
      // Hydration may reset state from a previous device session.
      useGlassesStore.getState().setGlassesInfo({
        connection: {state: "connected", fullyBooted: true},
        hotspotOtaVersion: 1,
        wifi: {state: "disconnected"},
      })
      otaInstallCoordinator.prepare(checkResult())
      let release!: () => void
      mockHotspotTeardown.mockReturnValueOnce(new Promise<void>((resolve) => (release = resolve)))
      const finishing = otaInstallCoordinator.finish()
      emitBluetoothSdkEvent("default_device_changed", {device: pair("finish-B")})
      release()
      await finishing
      expect(mentraLocalNetworkMock.getNetworkDiagnostics).not.toHaveBeenCalled()
      expect(jest.getTimerCount()).toBe(0)
    })
  })

  it("keeps the real final-check boundary closed after hotspot teardown until Android has Internet", async () => {
    const platform = Platform.OS
    Platform.OS = "android"
    const absent = {present: false, capabilities: null}
    const network = {
      sampledAtMs: Date.now(),
      activeNetwork: absent,
      processBound: absent,
      glassesLocal: absent,
      processBoundMatchesActive: false,
      processBoundMatchesGlassesLocal: false,
      activeNetworkMatchesGlassesLocal: false,
    }
    mentraLocalNetworkMock.getNetworkDiagnostics.mockReturnValue(network)
    try {
      useGlassesStore.getState().setGlassesInfo({
        connection: {state: "connected", fullyBooted: true},
        hotspotOtaVersion: 1,
        wifi: {state: "disconnected"},
      })
      otaInstallCoordinator.prepare(checkResult())
      const finalCheck = jest.fn()
      const completion = otaInstallCoordinator.finish().then(finalCheck)
      await jest.advanceTimersByTimeAsync(10_000)
      expect(mockHotspotTeardown).toHaveBeenCalledTimes(1)
      expect(finalCheck).not.toHaveBeenCalled()
      mentraLocalNetworkMock.getNetworkDiagnostics.mockReturnValue({
        ...network,
        activeNetwork: {
          present: true,
          capabilities: {
            wifi: true,
            cellular: false,
            ethernet: false,
            vpn: false,
            internet: true,
            validated: true,
            captivePortal: false,
          },
        },
      })
      await jest.advanceTimersByTimeAsync(250)
      await completion
      expect(finalCheck).toHaveBeenCalledTimes(1)
      expect(mockHotspotTeardown).toHaveBeenCalledTimes(1)
    } finally {
      Platform.OS = platform
      mentraLocalNetworkMock.getNetworkDiagnostics.mockReturnValue(null)
    }
  })

  it("does not resolve until hotspot transport teardown finishes", async () => {
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      hotspotOtaVersion: 1,
      wifi: {state: "disconnected"},
    })
    otaInstallCoordinator.prepare(checkResult())
    let resolveTeardown!: () => void
    mockHotspotTeardown.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveTeardown = resolve
        }),
    )

    let finished = false
    const finishPromise = otaInstallCoordinator.finish().then(() => {
      finished = true
    })
    await Promise.resolve()

    expect(mockHotspotTeardown).toHaveBeenCalledTimes(1)
    expect(finished).toBe(false)

    resolveTeardown()
    await finishPromise
    expect(finished).toBe(true)
  })

  it("after an APK step clears the update prompt and the stale build number", () => {
    setGlassesConnected()
    useGlassesStore.getState().setGlassesInfo({buildNumber: "40"})
    useGlassesStore.getState().setOtaUpdateAvailable({
      available: true,
      versionCode: 41,
      versionName: "41.0",
      updates: ["apk"],
      totalSize: 0,
    })
    otaInstallCoordinator.attach()
    useGlassesStore.getState().setOtaStatus(inProgressStatus({stepType: "apk", stepPercent: 30, overallPercent: 30}))

    otaInstallCoordinator.finish()

    expect(useGlassesStore.getState().buildNumber).toBe("")
    expect(useGlassesStore.getState().otaUpdateAvailable).toBeNull()
  })

  it("without an APK step leaves the build number alone", () => {
    setGlassesConnected()
    useGlassesStore.getState().setGlassesInfo({buildNumber: "40"})
    otaInstallCoordinator.attach()
    useGlassesStore
      .getState()
      .setOtaStatus(inProgressStatus({stepType: "bes", phase: "install", stepPercent: 30, overallPercent: 30}))

    otaInstallCoordinator.finish()

    expect(useGlassesStore.getState().buildNumber).toBe("40")
  })
})

describe("OtaInstallCoordinator detach()", () => {
  it("keeps a native ota_start single-flight across detach and re-attach", async () => {
    setGlassesConnected()
    let rejectStart!: (reason: Error) => void
    bluetoothSdkMock.startOtaUpdate.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectStart = reject
        }),
    )
    otaInstallCoordinator.attach()
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)

    otaInstallCoordinator.detach()
    otaInstallCoordinator.attach()

    // The screen remounted while native still owns the first request. Joining
    // that request must not open a concurrent ota_start in the bridge.
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
    expect(otaInstallCoordinator.snapshot().displayState).toBe("starting")

    rejectStart(new Error("native timeout"))
    await flushNativeStartPromise()
    await jest.advanceTimersByTimeAsync(RETRY_INTERVAL_MS)

    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(2)
    expect(otaInstallCoordinator.snapshot().errorMsg).toBe("")
  })

  it("after a failure resets session state so a re-attach starts clean", async () => {
    setGlassesConnected()
    bluetoothSdkMock.startOtaUpdate.mockRejectedValue(new Error("native timeout"))
    otaInstallCoordinator.attach()
    await flushNativeStartPromise()
    await jest.advanceTimersByTimeAsync(RETRY_INTERVAL_MS * (MAX_RETRIES - 1))
    expect(otaInstallCoordinator.snapshot().displayState).toBe("failed")

    otaInstallCoordinator.detach()
    otaInstallCoordinator.attach()

    expect(otaInstallCoordinator.snapshot().errorMsg).toBe("")
    expect(otaInstallCoordinator.snapshot().displayState).toBe("starting")
  })

  it("re-arms the 0%-stuck watchdog when a remount adopts the native request", async () => {
    setGlassesConnected()
    let resolveStart!: () => void
    bluetoothSdkMock.startOtaUpdate.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveStart = resolve
        }),
    )
    otaInstallCoordinator.attach()

    otaInstallCoordinator.detach()
    otaInstallCoordinator.attach()
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)

    resolveStart()
    await flushNativeStartPromise()
    await jest.advanceTimersByTimeAsync(DOWNLOAD_STUCK_TIMEOUT_MS)

    expect(otaInstallCoordinator.snapshot().errorMsg).toBe(OTA_ERROR_ENGLISH_COPY["ota:errorStalledGlassesInternet"])
    expect(otaInstallCoordinator.snapshot().displayState).toBe("failed")
  })

  it("re-arms the global timeout when a remount adopts the native request", async () => {
    setGlassesConnected()
    let resolveStart!: () => void
    bluetoothSdkMock.startOtaUpdate.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveStart = resolve
        }),
    )
    otaInstallCoordinator.attach()

    otaInstallCoordinator.detach()
    otaInstallCoordinator.attach()
    resolveStart()
    await flushNativeStartPromise()

    // Steadily advancing progress keeps every per-step watchdog quiet; only the
    // re-armed session cap can fail this adopted request.
    for (let minute = 1; minute * 60_000 <= GLOBAL_OTA_TIMEOUT_MS; minute++) {
      useGlassesStore.getState().setOtaStatus(inProgressStatus({stepPercent: minute, overallPercent: minute}))
      await jest.advanceTimersByTimeAsync(60_000)
    }

    expect(otaInstallCoordinator.snapshot().errorMsg).toBe(OTA_ERROR_ENGLISH_COPY["ota:errorTimedOut"])
    expect(otaInstallCoordinator.snapshot().displayState).toBe("failed")
  })
})

describe("OtaInstallCoordinator snapshot subscription", () => {
  it("fires on store changes AND internal state changes, deduped on the projection", async () => {
    setGlassesConnected()
    const seen: string[] = []
    const unsubscribe = otaInstallCoordinator.onSnapshot((s) => seen.push(`${s.displayState}|${s.errorMsg}`))

    otaInstallCoordinator.attach()
    useGlassesStore.getState().setOtaStatus(inProgressStatus({stepPercent: 5, overallPercent: 5}))
    expect(seen).toContain("updating|")

    // Unrelated store change does not change the projection: no emission.
    const emissions = seen.length
    useGlassesStore.getState().setBatteryInfo(50, false, 50, false)
    expect(seen.length).toBe(emissions)

    // Progress stall sets internal errorMsg — subscribers must hear about it.
    await jest.advanceTimersByTimeAsync(PROGRESS_TIMEOUT_MS)
    expect(seen[seen.length - 1]).toBe(`failed|${OTA_ERROR_ENGLISH_COPY["ota:errorStalledGlassesInternet"]}`)

    unsubscribe()
    useGlassesStore.getState().setOtaStatus(null)
    expect(seen[seen.length - 1]).toBe(`failed|${OTA_ERROR_ENGLISH_COPY["ota:errorStalledGlassesInternet"]}`)
  })
})

// --- WP 8C: old-build (< 37) compatibility, ported from mobile/src/app/ota/progress-legacy.tsx ---

describe("OtaInstallCoordinator legacy ota_progress normalization (WP 8C-a)", () => {
  it("renders legacy download progress as updating from the unified snapshot", () => {
    setLegacyGlassesConnected()
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})

    emitLegacyOtaProgress({stage: "download", status: "PROGRESS", progress: 40, currentUpdate: "apk"})

    const snap = otaInstallCoordinator.snapshot()
    expect(snap.displayState).toBe("updating")
    expect(snap.otaStatus?.sessionId).toBe("")
    expect(snap.otaProgress?.progress).toBe(40)
  })

  it("legacy apk download FINISHED (mapped to status complete) is NOT terminal", () => {
    setLegacyGlassesConnected()
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    emitLegacyOtaProgress({stage: "download", status: "PROGRESS", progress: 80, currentUpdate: "apk"})

    emitLegacyOtaProgress({stage: "download", status: "FINISHED", progress: 100, currentUpdate: "apk"})

    expect(otaInstallCoordinator.snapshot().displayState).toBe("updating")
  })

  it("legacy bes download FINISHED is not BES-terminal; bes install FINISHED is", () => {
    setLegacyGlassesConnected()
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})

    emitLegacyOtaProgress({stage: "download", status: "FINISHED", progress: 100, currentUpdate: "bes"})
    expect(otaInstallCoordinator.snapshot().displayState).toBe("updating")

    emitLegacyOtaProgress({stage: "install", status: "PROGRESS", progress: 50, currentUpdate: "bes"})
    emitLegacyOtaProgress({stage: "install", status: "FINISHED", progress: 100, currentUpdate: "bes"})
    expect(otaInstallCoordinator.snapshot().displayState).toBe("restarting")
  })

  it("glasses_session_changed queries status without restarting a silent unified session", async () => {
    // The BES keeps the BLE link alive across the asg restart, so no physical
    // connect edge fires; the sid change is the only restart signal.
    setGlassesConnected()
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    useGlassesStore.getState().setOtaStatus(inProgressStatus({phase: "install", stepPercent: 0, overallPercent: 100}))
    bluetoothSdkMock.queryOtaStatus.mockClear()
    bluetoothSdkMock.startOtaUpdate.mockClear()

    GlobalEventEmitter.emit("glasses_session_changed", {previousSid: "", sid: "abcd1234"})
    expect(bluetoothSdkMock.queryOtaStatus).toHaveBeenCalledTimes(1)

    // No authoritative reply is ambiguous: preserve the accepted unified session.
    useGlassesStore.getState().setOtaStatus(null)
    await jest.advanceTimersByTimeAsync(QUERY_REPLY_TIMEOUT_MS)
    expect(bluetoothSdkMock.startOtaUpdate).not.toHaveBeenCalled()
  })

  it("swallows a concurrent status-query rejection after an ASG session restart", async () => {
    setGlassesConnected()
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    useGlassesStore.getState().setOtaStatus(inProgressStatus({phase: "install", stepPercent: 0, overallPercent: 100}))
    bluetoothSdkMock.queryOtaStatus.mockClear().mockRejectedValueOnce(new Error("request_in_flight"))

    GlobalEventEmitter.emit("glasses_session_changed", {previousSid: "old", sid: "new"})
    await jest.advanceTimersByTimeAsync(0)

    expect(bluetoothSdkMock.queryOtaStatus).toHaveBeenCalledTimes(1)
  })

  it("glasses_session_changed after APK completion queries the ASG-owned session without sending ota_start", async () => {
    // The ASG persists and auto-resumes a unified multi-step session after its APK
    // process restart. The phone observes that session; it must not start a second
    // version-check pipeline in parallel.
    setGlassesConnected()
    useGlassesStore
      .getState()
      .setOtaStatus(
        inProgressStatus({stepType: "apk", status: "step_complete", totalSteps: 2, currentStep: 1, stepPercent: 100}),
      )
    otaInstallCoordinator.attach()
    expect(bluetoothSdkMock.queryOtaStatus).toHaveBeenCalledTimes(1)
    bluetoothSdkMock.startOtaUpdate.mockClear()

    GlobalEventEmitter.emit("glasses_session_changed", {previousSid: "old0", sid: "new1"})
    expect(bluetoothSdkMock.queryOtaStatus).toHaveBeenCalledTimes(2)
    await jest.advanceTimersByTimeAsync(QUERY_REPLY_TIMEOUT_MS + 1000)
    expect(bluetoothSdkMock.startOtaUpdate).not.toHaveBeenCalled()
  })

  it("glasses_session_changed after APK completion restarts only when the ASG reports that its session was lost", async () => {
    setGlassesConnected()
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    // APK step finished as part of a 2-step session, but the restarted ASG replies
    // idle because its persisted session was lost. The normal query fallback may
    // then restart OTA from the manifest.
    useGlassesStore
      .getState()
      .setOtaStatus(
        inProgressStatus({stepType: "apk", status: "step_complete", totalSteps: 2, currentStep: 1, stepPercent: 100}),
      )
    bluetoothSdkMock.startOtaUpdate.mockClear()

    GlobalEventEmitter.emit("glasses_session_changed", {previousSid: "old0", sid: "new1"})
    expect(bluetoothSdkMock.queryOtaStatus).toHaveBeenCalledTimes(1)
    expect(bluetoothSdkMock.startOtaUpdate).not.toHaveBeenCalled()
    useGlassesStore.getState().setOtaStatus(idleStatus())
    await jest.advanceTimersByTimeAsync(QUERY_REPLY_TIMEOUT_MS)
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
  })

  it("legacy bes install FINISHED then disconnect/reconnect edge completes", () => {
    setLegacyGlassesConnected()
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    emitLegacyOtaProgress({stage: "install", status: "PROGRESS", progress: 50, currentUpdate: "bes"})
    emitLegacyOtaProgress({stage: "install", status: "FINISHED", progress: 100, currentUpdate: "bes"})
    expect(otaInstallCoordinator.snapshot().displayState).toBe("restarting")

    useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
    expect(otaInstallCoordinator.snapshot().displayState).toBe("restarting")
    setLegacyGlassesConnected()

    expect(otaInstallCoordinator.snapshot().displayState).toBe("complete")
  })

  it("keeps the pre-37 BES install disconnect fallback when FINISHED is lost", () => {
    setLegacyGlassesConnected()
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    emitLegacyOtaProgress({stage: "install", status: "PROGRESS", progress: 50, currentUpdate: "bes"})

    useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
    expect(otaInstallCoordinator.snapshot().displayState).toBe("restarting")
    setLegacyGlassesConnected()

    expect(otaInstallCoordinator.snapshot().displayState).toBe("complete")
  })

  it("legacy mtk install FINISHED completes and marks MTK updated this session", () => {
    setLegacyGlassesConnected()
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    emitLegacyOtaProgress({stage: "install", status: "PROGRESS", progress: 30, currentUpdate: "mtk"})
    expect(useGlassesStore.getState().mtkUpdatedThisSession).toBe(false)

    emitLegacyOtaProgress({stage: "install", status: "FINISHED", progress: 100, currentUpdate: "mtk"})

    expect(otaInstallCoordinator.snapshot().displayState).toBe("complete")
    expect(useGlassesStore.getState().mtkUpdatedThisSession).toBe(true)
  })
})

describe("OtaInstallCoordinator legacy query-status fallback (WP 8C-b)", () => {
  it("attach with a stale legacy-shaped session sends ota_start immediately (legacy screens never queried)", () => {
    setLegacyGlassesConnected()
    emitLegacyOtaProgress({stage: "download", status: "PROGRESS", progress: 50, currentUpdate: "apk"})

    otaInstallCoordinator.attach()

    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
    expect(bluetoothSdkMock.queryOtaStatus).not.toHaveBeenCalled()
  })

  it("reconnect query ignored by old glasses: stale legacy events do NOT suppress the ota_start fallback", async () => {
    setLegacyGlassesConnected()
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    emitLegacyOtaProgress({stage: "download", status: "PROGRESS", progress: 50, currentUpdate: "apk"})
    bluetoothSdkMock.startOtaUpdate.mockClear()

    useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
    setLegacyGlassesConnected()
    expect(bluetoothSdkMock.queryOtaStatus).toHaveBeenCalledTimes(1)

    // Old builds ignore ota_query_status: nothing new arrives. The pre-query
    // legacy-shaped otaStatus/otaProgress must not count as a reply.
    await jest.advanceTimersByTimeAsync(QUERY_REPLY_TIMEOUT_MS)
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
  })

  it("reconnect query with a stale unified-session status keeps the fallback suppressed (>= 37 unchanged)", async () => {
    setGlassesConnected()
    useGlassesStore.getState().setOtaStatus(inProgressStatus({stepPercent: 10, overallPercent: 10}))
    otaInstallCoordinator.attach()
    bluetoothSdkMock.startOtaUpdate.mockClear()

    useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
    setGlassesConnected()
    expect(bluetoothSdkMock.queryOtaStatus).toHaveBeenCalledTimes(2)

    await jest.advanceTimersByTimeAsync(QUERY_REPLY_TIMEOUT_MS * 2)
    expect(bluetoothSdkMock.startOtaUpdate).not.toHaveBeenCalled()
  })
})

describe("OtaInstallCoordinator downgrade handed off after the firmware reboot", () => {
  const target = 302010070

  async function startCombinedDowngrade(updates: string[]) {
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      hotspotOtaVersion: 0,
      wifi: {state: "connected", ssid: "test"},
      buildNumber: "303000317",
    })
    otaInstallCoordinator.prepare({
      ...checkResult(),
      isApkDowngrade: true,
      updates,
      updateInfo: {
        available: true,
        isDowngrade: true,
        versionCode: target,
        versionName: "3.2.1",
        updates,
        totalSize: 1,
      },
    })
    otaInstallCoordinator.attach()
    await flushNativeStartPromise()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    const totalSteps = updates.length
    // The pin downloads first, next to the firmware steps.
    useGlassesStore.getState().setOtaStatus(inProgressStatus({totalSteps, stepPercent: 100, overallPercent: 30}))
  }

  it("waits across the BES reboot for the glasses' own handoff and completes on the pinned build", async () => {
    await startCombinedDowngrade(["apk", "mtk", "bes"])
    useGlassesStore
      .getState()
      .setOtaStatus(
        inProgressStatus({totalSteps: 3, currentStep: 2, stepType: "mtk", phase: "install", status: "step_complete"}),
      )
    expect(otaInstallCoordinator.snapshot().displayState).toBe("updating")
    useGlassesStore
      .getState()
      .setOtaStatus(
        inProgressStatus({totalSteps: 3, currentStep: 3, stepType: "bes", phase: "install", status: "step_complete"}),
      )
    bluetoothSdkMock.queryOtaStatus.mockClear()

    useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
    expect(otaInstallCoordinator.snapshot().displayState).toBe("restarting")
    setGlassesConnected()
    // The newest ASG boots on the new slot first; the BES reboot edge does not end the pass.
    expect(otaInstallCoordinator.snapshot().displayState).toBe("updating")
    expect(otaInstallCoordinator.snapshot().versionChangeConverged).toBe(false)
    await jest.advanceTimersByTimeAsync(QUERY_REPLY_TIMEOUT_MS + RETRY_INTERVAL_MS)
    expect(bluetoothSdkMock.queryOtaStatus).not.toHaveBeenCalled()
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)

    useGlassesStore.getState().setOtaStatus(inProgressStatus({phase: "install"}))
    useGlassesStore.getState().setGlassesInfo({buildNumber: String(target)})
    expect(otaInstallCoordinator.snapshot().versionChangeConverged).toBe(true)
    expect(otaInstallCoordinator.snapshot().displayState).toBe("complete")
  })

  it("keeps waiting across a firmware reboot that takes longer than a BES restart", async () => {
    await startCombinedDowngrade(["apk", "mtk", "bes"])
    useGlassesStore
      .getState()
      .setOtaStatus(
        inProgressStatus({totalSteps: 3, currentStep: 3, stepType: "bes", phase: "install", status: "step_complete"}),
      )
    useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
    expect(otaInstallCoordinator.snapshot().displayState).toBe("restarting")

    await jest.advanceTimersByTimeAsync(BES_RESTART_TIMEOUT_MS + 10_000)
    expect(otaInstallCoordinator.snapshot().displayState).toBe("restarting")

    setGlassesConnected()
    useGlassesStore.getState().setOtaStatus(inProgressStatus({phase: "install"}))
    useGlassesStore.getState().setGlassesInfo({buildNumber: String(target)})
    expect(otaInstallCoordinator.snapshot().displayState).toBe("complete")
  })

  it("asks for the version while the pin starts behind a link that never drops", async () => {
    await startCombinedDowngrade(["apk", "mtk", "bes"])
    useGlassesStore
      .getState()
      .setOtaStatus(
        inProgressStatus({totalSteps: 3, currentStep: 3, stepType: "bes", phase: "install", status: "step_complete"}),
      )
    useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
    await jest.advanceTimersByTimeAsync(VERSION_CHANGE_VERSION_POLL_MS * 2)
    expect(bluetoothSdkMock.requestVersionInfo).not.toHaveBeenCalled()

    // The phone reconnects while the outgoing build still runs; recovery then installs the
    // pin behind the BES-held link, so no connect edge or session change follows.
    setGlassesConnected()
    useGlassesStore.getState().setGlassesInfo({buildNumber: "305000131"})
    bluetoothSdkMock.requestVersionInfo.mockImplementationOnce(async () => {
      useGlassesStore.getState().setGlassesInfo({buildNumber: String(target)})
      return {} as never
    })
    await jest.advanceTimersByTimeAsync(VERSION_CHANGE_VERSION_POLL_MS)

    expect(bluetoothSdkMock.requestVersionInfo).toHaveBeenCalledTimes(1)
    expect(otaInstallCoordinator.snapshot().versionChangeConverged).toBe(true)
    expect(otaInstallCoordinator.snapshot().displayState).toBe("complete")
    await jest.advanceTimersByTimeAsync(VERSION_CHANGE_VERSION_POLL_MS * 2)
    expect(bluetoothSdkMock.requestVersionInfo).toHaveBeenCalledTimes(1)
  })

  it("treats a final MTK step's completion as the handoff point", async () => {
    await startCombinedDowngrade(["apk", "mtk"])
    useGlassesStore
      .getState()
      .setOtaStatus(
        inProgressStatus({totalSteps: 2, currentStep: 2, stepType: "mtk", phase: "install", status: "complete"}),
      )
    expect(otaInstallCoordinator.snapshot().displayState).toBe("updating")
    useGlassesStore.getState().setGlassesInfo({buildNumber: String(target)})
    expect(otaInstallCoordinator.snapshot().displayState).toBe("complete")
  })

  it("converges on a build above the pin that the pinned service app updated itself to", async () => {
    await startCombinedDowngrade(["apk", "bes"])
    useGlassesStore
      .getState()
      .setOtaStatus(
        inProgressStatus({totalSteps: 2, currentStep: 2, stepType: "bes", phase: "install", status: "step_complete"}),
      )
    useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
    setGlassesConnected()
    // The factory floor, below the pin, is not the end.
    useGlassesStore.getState().setGlassesInfo({buildNumber: "30"})
    expect(otaInstallCoordinator.snapshot().versionChangeConverged).toBe(false)
    useGlassesStore.getState().setGlassesInfo({buildNumber: String(target + 1)})
    expect(otaInstallCoordinator.snapshot().versionChangeConverged).toBe(true)
    expect(otaInstallCoordinator.snapshot().displayState).toBe("complete")
  })

  it("fails the pass when the glasses refuse the handoff after the reboot", async () => {
    await startCombinedDowngrade(["apk", "bes"])
    useGlassesStore
      .getState()
      .setOtaStatus(
        inProgressStatus({totalSteps: 2, currentStep: 2, stepType: "bes", phase: "install", status: "step_complete"}),
      )
    useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
    setGlassesConnected()
    useGlassesStore
      .getState()
      .setOtaStatus(inProgressStatus({phase: "install", status: "failed", error: "downgrade_handoff_refused"}))
    expect(otaInstallCoordinator.snapshot().displayState).toBe("failed")
    expect(otaInstallCoordinator.snapshot().versionChangePhase).toBe("installing")
  })

  it("keeps today's BES reboot completion for glasses that plan no apk step next to firmware", async () => {
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      wifi: {state: "connected", ssid: "test"},
    })
    otaInstallCoordinator.prepare({
      ...checkResult(),
      isApkDowngrade: true,
      updates: ["apk", "bes"],
      updateInfo: {
        available: true,
        isDowngrade: true,
        versionCode: target,
        versionName: "3.2.1",
        updates: ["apk", "bes"],
        totalSize: 1,
      },
    })
    otaInstallCoordinator.attach()
    await flushNativeStartPromise()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    useGlassesStore
      .getState()
      .setOtaStatus(inProgressStatus({stepType: "bes", phase: "install", status: "step_complete"}))
    useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
    setGlassesConnected()
    expect(otaInstallCoordinator.snapshot().displayState).toBe("complete")
  })
})

describe("OtaInstallCoordinator BES reboot recovery", () => {
  function seedBesUpdate(besVersion?: string) {
    useGlassesStore.getState().setOtaUpdateAvailable({
      available: true,
      versionCode: 39,
      versionName: "39.0",
      updates: ["apk", "bes"],
      totalSize: 0,
      ...(besVersion ? {besVersion} : {}),
    })
  }

  function emitUnifiedBesSuccess() {
    useGlassesStore.getState().setOtaStatus(
      inProgressStatus({
        sessionId: "modern-after-apk",
        totalSteps: 2,
        currentStep: 2,
        stepType: "bes",
        phase: "install",
        stepPercent: 100,
        overallPercent: 100,
        status: "step_complete",
      }),
    )
  }

  it("keeps the day-one legacy policy sticky after ASG upgrades and completes the BES reboot edge", () => {
    setLegacyGlassesConnected("27")
    seedBesUpdate()
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})

    // The same mounted flow has now upgraded ASG and receives unified-shaped
    // events. The old split route would still be progress-legacy.tsx.
    useGlassesStore.getState().setGlassesInfo({buildNumber: "39"})
    emitUnifiedBesSuccess()
    bluetoothSdkMock.queryOtaStatus.mockClear()

    useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
    expect(otaInstallCoordinator.snapshot().displayState).toBe("restarting")
    setGlassesConnected()

    expect(otaInstallCoordinator.snapshot().displayState).toBe("complete")
    expect(bluetoothSdkMock.queryOtaStatus).not.toHaveBeenCalled()
    expect(bluetoothSdkMock.requestVersionInfo).not.toHaveBeenCalled()
  })

  it("does not reuse the APK reconnect edge to complete BES before its own reboot", () => {
    setGlassesConnected()
    seedBesUpdate()
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    useGlassesStore
      .getState()
      .setOtaStatus(
        inProgressStatus({stepType: "apk", phase: "install", status: "step_complete", totalSteps: 2, currentStep: 1}),
      )

    // APK restarts the ASG process without a physical BLE disconnect. This is
    // a session reconnect, but it is not the later BES power-cycle edge.
    GlobalEventEmitter.emit("glasses_session_changed", {previousSid: "apk-old", sid: "apk-new"})
    emitUnifiedBesSuccess()

    expect(otaInstallCoordinator.snapshot().displayState).toBe("restarting")
    expect(otaInstallCoordinator.snapshot().continueButtonDisabled).toBe(true)

    useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
    setGlassesConnected()
    expect(otaInstallCoordinator.snapshot().displayState).toBe("complete")
  })

  it("completes immediately on the reboot edge without gating on BES version metadata", async () => {
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      buildNumber: "39",
      besFirmwareVersion: "17.26.1.1",
    })
    seedBesUpdate("17.26.07.09")
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    emitUnifiedBesSuccess()
    bluetoothSdkMock.queryOtaStatus.mockClear()

    useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
    // Old ASG builds either retain the stale pre-update value or publish an
    // empty BES version after reboot. Neither is a reliable completion gate.
    useGlassesStore.getState().setGlassesInfo({besFirmwareVersion: ""})
    setGlassesConnected()

    expect(otaInstallCoordinator.snapshot().displayState).toBe("complete")
    expect(otaInstallCoordinator.snapshot().continueButtonDisabled).toBe(true)
    expect(bluetoothSdkMock.queryOtaStatus).not.toHaveBeenCalled()
    expect(bluetoothSdkMock.requestVersionInfo).not.toHaveBeenCalled()

    await jest.advanceTimersByTimeAsync(BES_CONTINUE_LOCKOUT_MS)
    expect(otaInstallCoordinator.snapshot().continueButtonDisabled).toBe(false)
  })

  it("does not fail a completed reboot edge when a stale non-empty BES version remains", async () => {
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      buildNumber: "39",
      besFirmwareVersion: "17.26.1.1",
    })
    seedBesUpdate("17.26.07.09")
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    emitUnifiedBesSuccess()

    useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
    setGlassesConnected()

    expect(otaInstallCoordinator.snapshot().displayState).toBe("complete")
    expect(otaInstallCoordinator.snapshot().errorMsg).toBe("")
    expect(bluetoothSdkMock.requestVersionInfo).not.toHaveBeenCalled()

    await jest.advanceTimersByTimeAsync(PROGRESS_TIMEOUT_MS * 2)
    expect(otaInstallCoordinator.snapshot().displayState).toBe("complete")
  })

  it("retry clears stale BES reboot latches before a new install attempt", () => {
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      buildNumber: "39",
      besFirmwareVersion: "17.26.1.1",
    })
    seedBesUpdate("17.26.07.09")
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    emitUnifiedBesSuccess()

    // An explicit failure supersedes the terminal event before the expected
    // reboot edge. Retrying must clear the success/reboot latch.
    useGlassesStore
      .getState()
      .setOtaStatus(inProgressStatus({stepType: "bes", phase: "install", status: "failed", error: "apply_failed"}))
    expect(otaInstallCoordinator.snapshot().displayState).toBe("failed")
    otaInstallCoordinator.retry()
    expect(otaInstallCoordinator.snapshot().displayState).toBe("starting")

    bluetoothSdkMock.queryOtaStatus.mockClear()
    bluetoothSdkMock.requestVersionInfo.mockClear()
    useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
    setGlassesConnected()

    // This link edge happened before the retried attempt received BES success,
    // so it follows ordinary reconnect arbitration.
    expect(otaInstallCoordinator.snapshot().displayState).toBe("starting")
    expect(bluetoothSdkMock.queryOtaStatus).toHaveBeenCalledTimes(1)
    expect(bluetoothSdkMock.requestVersionInfo).not.toHaveBeenCalled()
  })

  it("keeps completed reboot recovery complete across later link noise", () => {
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      buildNumber: "39",
      besFirmwareVersion: "17.26.1.1",
    })
    seedBesUpdate("17.26.7.9")
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    emitUnifiedBesSuccess()

    useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
    useGlassesStore.getState().setGlassesInfo({besFirmwareVersion: "17.26.7.9"})
    setGlassesConnected()

    expect(otaInstallCoordinator.snapshot().displayState).toBe("complete")

    // Later link noise on the completed screen cannot reopen recovery or issue
    // another version request.
    bluetoothSdkMock.requestVersionInfo.mockClear()
    useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
    setGlassesConnected()
    expect(otaInstallCoordinator.snapshot().displayState).toBe("complete")
    expect(bluetoothSdkMock.requestVersionInfo).not.toHaveBeenCalled()
  })

  it("does not treat rounded or raw 100% in-progress as the expected reboot", () => {
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      buildNumber: "39",
      besFirmwareVersion: "17.26.1.1",
    })
    seedBesUpdate("17.26.7.9")
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    useGlassesStore.getState().setOtaStatus(
      inProgressStatus({
        sessionId: "bes-before-reboot",
        stepType: "bes",
        phase: "install",
        // Native used to round raw 98-99 to this shape; raw update:100 has the
        // same nonterminal protocol meaning because CRC/apply happen afterward.
        stepPercent: 100,
        overallPercent: 100,
      }),
    )
    bluetoothSdkMock.queryOtaStatus.mockClear()

    useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
    setGlassesConnected()

    expect(otaInstallCoordinator.snapshot().displayState).toBe("updating")
    expect(bluetoothSdkMock.queryOtaStatus).toHaveBeenCalledTimes(1)
    expect(bluetoothSdkMock.requestVersionInfo).not.toHaveBeenCalled()
  })

  it("does not authorize a modern BES reboot from stale legacy FINISHED progress", () => {
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      buildNumber: "39",
    })
    seedBesUpdate("17.26.7.9")
    useGlassesStore.getState().setOtaStatus(
      inProgressStatus({
        sessionId: "modern-bes-in-progress",
        stepType: "bes",
        phase: "install",
        stepPercent: 95,
        overallPercent: 97,
      }),
    )
    // otaProgress is only a compatibility projection in a unified session. A
    // stale terminal value must not outrank the current nonterminal ota_status.
    useGlassesStore.getState().setOtaProgress({
      stage: "install",
      status: "FINISHED",
      progress: 100,
      bytesDownloaded: 0,
      totalBytes: 0,
      currentUpdate: "bes",
    })
    otaInstallCoordinator.attach()
    bluetoothSdkMock.queryOtaStatus.mockClear()

    useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
    setGlassesConnected()

    expect(otaInstallCoordinator.snapshot().displayState).not.toBe("complete")
    expect(bluetoothSdkMock.queryOtaStatus).toHaveBeenCalledTimes(1)
  })
})

describe("OtaInstallCoordinator APK completion by build-number increase (WP 8C-c)", () => {
  function seedLegacyApkUpdateAvailable() {
    useGlassesStore.getState().setOtaUpdateAvailable({
      available: true,
      versionCode: 45,
      versionName: "45.0",
      updates: ["apk"],
      totalSize: 0,
    })
  }

  it("legacy apk session completes on build-number increase when no explicit status arrives", () => {
    setLegacyGlassesConnected("33")
    seedLegacyApkUpdateAvailable()
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    emitLegacyOtaProgress({stage: "install", status: "PROGRESS", progress: 80, currentUpdate: "apk"})
    expect(otaInstallCoordinator.snapshot().displayState).toBe("updating")

    // Glasses reboot into the new build; the only signal is version_info.
    useGlassesStore.getState().setGlassesInfo({buildNumber: "45"})

    const snap = otaInstallCoordinator.snapshot()
    expect(snap.displayState).toBe("complete")
    expect(useGlassesStore.getState().otaUpdateAvailable).toBeNull()

    // finish() must clear the stale build number exactly like an explicit APK step.
    otaInstallCoordinator.finish()
    expect(useGlassesStore.getState().buildNumber).toBe("")
  })

  it("build-number increase recovers a legacy session even from a watchdog failure", async () => {
    setLegacyGlassesConnected("33")
    seedLegacyApkUpdateAvailable()
    bluetoothSdkMock.startOtaUpdate.mockRejectedValue(new Error("native timeout"))
    otaInstallCoordinator.attach()

    // Old-build request failures retry serially on the padded legacy interval.
    await flushNativeStartPromise()
    await jest.advanceTimersByTimeAsync(LEGACY_RETRY_INTERVAL_MS * (MAX_RETRIES - 1))
    expect(otaInstallCoordinator.snapshot().displayState).toBe("failed")
    expect(otaInstallCoordinator.snapshot().errorMsg).toBe(OtaProgressMessages.sendOtaStartFailed)

    useGlassesStore.getState().setGlassesInfo({buildNumber: "45"})

    const snap = otaInstallCoordinator.snapshot()
    expect(snap.displayState).toBe("complete")
    expect(snap.errorMsg).toBe("")
  })

  it("does not retry when a late native rejection follows exact build-number completion", async () => {
    setLegacyGlassesConnected("33")
    seedLegacyApkUpdateAvailable()
    let rejectStart!: (reason: Error) => void
    bluetoothSdkMock.startOtaUpdate.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectStart = reject
        }),
    )
    otaInstallCoordinator.attach()

    // Legacy version_info is the only completion signal; no ota_start_ack or
    // ota_status/progress event arrives before the native promise rejects.
    useGlassesStore.getState().setGlassesInfo({buildNumber: "45"})
    expect(otaInstallCoordinator.snapshot().displayState).toBe("complete")

    rejectStart(new Error("late native timeout"))
    await flushNativeStartPromise()
    await jest.advanceTimersByTimeAsync(LEGACY_RETRY_INTERVAL_MS * MAX_RETRIES)

    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
    expect(otaInstallCoordinator.snapshot().displayState).toBe("complete")
    expect(otaInstallCoordinator.snapshot().errorMsg).toBe("")
  })

  it("does not carry build-number completion proof into a fresh rejected attempt", async () => {
    setLegacyGlassesConnected("33")
    seedLegacyApkUpdateAvailable()
    otaInstallCoordinator.attach()
    await flushNativeStartPromise()

    useGlassesStore.getState().setGlassesInfo({buildNumber: "45"})
    expect(otaInstallCoordinator.snapshot().displayState).toBe("complete")
    otaInstallCoordinator.finish()

    bluetoothSdkMock.startOtaUpdate.mockRejectedValue(new Error("fresh native rejection"))
    otaInstallCoordinator.retry()
    expect(otaInstallCoordinator.snapshot().displayState).toBe("starting")
    await flushNativeStartPromise()
    await jest.advanceTimersByTimeAsync(LEGACY_RETRY_INTERVAL_MS)

    // One completed request plus the fresh request and its first serialized retry.
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(3)
  })

  it("does not fire without an apk step in the selected update", () => {
    setLegacyGlassesConnected("33")
    useGlassesStore.getState().setOtaUpdateAvailable({
      available: true,
      versionCode: 45,
      versionName: "45.0",
      updates: ["bes"],
      totalSize: 0,
    })
    otaInstallCoordinator.attach()

    useGlassesStore.getState().setGlassesInfo({buildNumber: "45"})

    expect(otaInstallCoordinator.snapshot().displayState).toBe("starting")
  })

  it("unified multi-step session ignores build-number increase (>= 37 unchanged)", () => {
    useGlassesStore.getState().setGlassesInfo({connection: {state: "connected", fullyBooted: true}, buildNumber: "40"})
    useGlassesStore.getState().setOtaUpdateAvailable({
      available: true,
      versionCode: 45,
      versionName: "45.0",
      updates: ["apk", "bes"],
      totalSize: 0,
    })
    otaInstallCoordinator.attach()
    useGlassesStore
      .getState()
      .setOtaStatus(inProgressStatus({totalSteps: 2, stepType: "apk", phase: "install", status: "step_complete"}))

    useGlassesStore.getState().setGlassesInfo({buildNumber: "45"})

    // The unified session still has a BES step to run: not complete.
    expect(otaInstallCoordinator.snapshot().displayState).toBe("updating")
  })
})

describe("OtaInstallCoordinator legacy manifest URL fallback (WP 8C-d)", () => {
  it("legacy build sends ota_start with the glasses-reported manifest URL (dev override ignored)", () => {
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      buildNumber: "33",
      otaVersionUrl: "https://glasses.example/version.json",
    })

    otaInstallCoordinator.attach()

    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledWith("https://glasses.example/version.json")
  })

  it("legacy build with no reported URL falls back to the prod manifest", () => {
    setLegacyGlassesConnected("33")

    otaInstallCoordinator.attach()

    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledWith("https://ota.mentraglass.com/prod_live_version.json")
  })
})

describe("OtaInstallCoordinator legacy MTK install stall simulation (WP 8C-e)", () => {
  it("simulates display-only progress after a stall in the 45-55% zone, capped at 60, cleared by real progress", async () => {
    setLegacyGlassesConnected()
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})

    emitLegacyOtaProgress({stage: "install", status: "PROGRESS", progress: 49, currentUpdate: "mtk"})
    expect(otaInstallCoordinator.snapshot().mtkInstallStallSimulatedPercent).toBeNull()

    await jest.advanceTimersByTimeAsync(LEGACY_MTK_STALL_DETECT_MS)
    expect(otaInstallCoordinator.snapshot().mtkInstallStallSimulatedPercent).toBe(51)

    await jest.advanceTimersByTimeAsync(LEGACY_MTK_SIM_TICK_MS)
    expect(otaInstallCoordinator.snapshot().mtkInstallStallSimulatedPercent).toBe(52)

    // Cap at 60 and stop ticking.
    await jest.advanceTimersByTimeAsync(LEGACY_MTK_SIM_TICK_MS * 20)
    expect(otaInstallCoordinator.snapshot().mtkInstallStallSimulatedPercent).toBe(60)

    // Real progress beyond the simulated value clears the simulation.
    emitLegacyOtaProgress({stage: "install", status: "PROGRESS", progress: 70, currentUpdate: "mtk"})
    expect(otaInstallCoordinator.snapshot().mtkInstallStallSimulatedPercent).toBeNull()
  })

  it("never simulates for unified (>= 37) MTK install sessions", async () => {
    setGlassesConnected()
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    useGlassesStore
      .getState()
      .setOtaStatus(inProgressStatus({stepType: "mtk", phase: "install", stepPercent: 49, overallPercent: 49}))

    await jest.advanceTimersByTimeAsync(LEGACY_MTK_STALL_DETECT_MS + LEGACY_MTK_SIM_TICK_MS)

    expect(otaInstallCoordinator.snapshot().mtkInstallStallSimulatedPercent).toBeNull()
  })

  it("simulation does not silence the padded MTK install stall watchdog", async () => {
    setLegacyGlassesConnected()
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    emitLegacyOtaProgress({stage: "install", status: "PROGRESS", progress: 49, currentUpdate: "mtk"})

    await jest.advanceTimersByTimeAsync(MTK_INSTALL_TIMEOUT_MS)
    expect(otaInstallCoordinator.snapshot().errorMsg).toBe("")

    await jest.advanceTimersByTimeAsync(LEGACY_EXTRA_TIMEOUT_MS)
    const snap = otaInstallCoordinator.snapshot()
    expect(snap.errorMsg).toBe(OTA_ERROR_ENGLISH_COPY["ota:errorStalledGlassesInternet"])
    expect(snap.displayState).toBe("failed")
  })
})

describe("OtaInstallCoordinator BES restart continue lockout (WP 8C-f)", () => {
  it("legacy BES restart holds the Continue button for the padded 35s", async () => {
    setLegacyGlassesConnected()
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    emitLegacyOtaProgress({stage: "install", status: "PROGRESS", progress: 50, currentUpdate: "bes"})
    emitLegacyOtaProgress({stage: "install", status: "FINISHED", progress: 100, currentUpdate: "bes"})
    expect(otaInstallCoordinator.snapshot().displayState).toBe("restarting")
    expect(otaInstallCoordinator.snapshot().continueButtonDisabled).toBe(true)

    await jest.advanceTimersByTimeAsync(BES_CONTINUE_LOCKOUT_MS)
    expect(otaInstallCoordinator.snapshot().continueButtonDisabled).toBe(true)

    await jest.advanceTimersByTimeAsync(LEGACY_EXTRA_TIMEOUT_MS)
    expect(otaInstallCoordinator.snapshot().continueButtonDisabled).toBe(false)
  })

  it("unified BES restart keeps the 15s lockout (>= 37 unchanged)", async () => {
    setGlassesConnected()
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    useGlassesStore
      .getState()
      .setOtaStatus(inProgressStatus({stepType: "bes", phase: "install", status: "step_complete", stepPercent: 100}))
    expect(otaInstallCoordinator.snapshot().displayState).toBe("restarting")
    expect(otaInstallCoordinator.snapshot().continueButtonDisabled).toBe(true)

    await jest.advanceTimersByTimeAsync(BES_CONTINUE_LOCKOUT_MS)
    expect(otaInstallCoordinator.snapshot().continueButtonDisabled).toBe(false)
  })
})

describe("OtaInstallCoordinator legacy padded watchdogs (WP 8C-g)", () => {
  it("legacy stuck-at-zero watchdog uses the padded duration", async () => {
    setLegacyGlassesConnected()
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})

    await jest.advanceTimersByTimeAsync(DOWNLOAD_STUCK_TIMEOUT_MS)
    expect(otaInstallCoordinator.snapshot().errorMsg).toBe("")

    await jest.advanceTimersByTimeAsync(LEGACY_EXTRA_TIMEOUT_MS)
    expect(otaInstallCoordinator.snapshot().errorMsg).toBe(OTA_ERROR_ENGLISH_COPY["ota:errorStalledGlassesInternet"])
  })

  it("legacy progress-stall watchdog uses the padded duration", async () => {
    setLegacyGlassesConnected()
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    emitLegacyOtaProgress({stage: "download", status: "PROGRESS", progress: 10, currentUpdate: "apk"})

    await jest.advanceTimersByTimeAsync(PROGRESS_TIMEOUT_MS)
    expect(otaInstallCoordinator.snapshot().errorMsg).toBe("")

    await jest.advanceTimersByTimeAsync(LEGACY_EXTRA_TIMEOUT_MS)
    expect(otaInstallCoordinator.snapshot().errorMsg).toBe(OTA_ERROR_ENGLISH_COPY["ota:errorStalledGlassesInternet"])
  })

  it("legacy global timeout uses the padded cap", async () => {
    setLegacyGlassesConnected()
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})

    // Steadily-advancing legacy progress keeps the per-step watchdogs quiet.
    let pct = 1
    for (let elapsed = 60_000; elapsed <= GLOBAL_OTA_TIMEOUT_MS; elapsed += 60_000) {
      emitLegacyOtaProgress({stage: "download", status: "PROGRESS", progress: pct++, currentUpdate: "apk"})
      await jest.advanceTimersByTimeAsync(60_000)
    }
    expect(otaInstallCoordinator.snapshot().errorMsg).toBe("")

    emitLegacyOtaProgress({stage: "download", status: "PROGRESS", progress: pct, currentUpdate: "apk"})
    await jest.advanceTimersByTimeAsync(LEGACY_EXTRA_TIMEOUT_MS)
    expect(otaInstallCoordinator.snapshot().errorMsg).toBe(OTA_ERROR_ENGLISH_COPY["ota:errorTimedOut"])
  })

  it("legacy ping keepalive uses the padded interval", async () => {
    setLegacyGlassesConnected()
    otaInstallCoordinator.attach()
    expect(bluetoothSdkMock.ping).toHaveBeenCalledTimes(1)

    await jest.advanceTimersByTimeAsync(PING_INTERVAL_MS)
    expect(bluetoothSdkMock.ping).toHaveBeenCalledTimes(1)

    await jest.advanceTimersByTimeAsync(LEGACY_EXTRA_TIMEOUT_MS)
    expect(bluetoothSdkMock.ping).toHaveBeenCalledTimes(2)
  })
})

describe("OtaInstallCoordinator apk install-phase status poll", () => {
  it("polls ota_query_status on each keepalive tick while an apk step is installing", async () => {
    setGlassesConnected()
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    useGlassesStore.getState().setOtaStatus(inProgressStatus({phase: "install", stepPercent: 0, overallPercent: 100}))
    bluetoothSdkMock.queryOtaStatus.mockClear()

    await jest.advanceTimersByTimeAsync(PING_INTERVAL_MS)
    expect(bluetoothSdkMock.queryOtaStatus).toHaveBeenCalledTimes(1)
    await jest.advanceTimersByTimeAsync(PING_INTERVAL_MS)
    expect(bluetoothSdkMock.queryOtaStatus).toHaveBeenCalledTimes(2)
  })

  it("keeps one poll in flight and swallows its rejection", async () => {
    // The native query pends up to 15s (longer than the 10s tick) and rejects a
    // concurrent call with request_in_flight; a slow glasses restart must not
    // stack queries or surface an unhandled rejection.
    setGlassesConnected()
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    useGlassesStore.getState().setOtaStatus(inProgressStatus({phase: "install", stepPercent: 0, overallPercent: 100}))
    bluetoothSdkMock.queryOtaStatus.mockClear()
    let rejectPending!: (err: Error) => void
    bluetoothSdkMock.queryOtaStatus.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectPending = reject
        }),
    )

    await jest.advanceTimersByTimeAsync(PING_INTERVAL_MS)
    expect(bluetoothSdkMock.queryOtaStatus).toHaveBeenCalledTimes(1)

    // First query still pending: the next tick must not fire a concurrent one.
    await jest.advanceTimersByTimeAsync(PING_INTERVAL_MS)
    expect(bluetoothSdkMock.queryOtaStatus).toHaveBeenCalledTimes(1)

    // Rejection (e.g. request_timeout) is swallowed and polling resumes.
    rejectPending(new Error("request_timeout"))
    await jest.advanceTimersByTimeAsync(PING_INTERVAL_MS)
    expect(bluetoothSdkMock.queryOtaStatus).toHaveBeenCalledTimes(2)
  })

  it("does not poll during the download phase", async () => {
    setGlassesConnected()
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    useGlassesStore.getState().setOtaStatus(inProgressStatus({stepPercent: 40, overallPercent: 40}))
    bluetoothSdkMock.queryOtaStatus.mockClear()

    await jest.advanceTimersByTimeAsync(PING_INTERVAL_MS * 3)
    expect(bluetoothSdkMock.queryOtaStatus).not.toHaveBeenCalled()
  })

  it("a polled complete reply lands the session on complete instead of the stall failure", async () => {
    // The incident shape (rep_01KY31HEMTSBSMK8DVMNXJ5XGG): the apk install starts,
    // the glasses process restarts, and no further push arrives. The poll's reply
    // must complete the session before the PROGRESS_TIMEOUT_MS stall watchdog fails it.
    setGlassesConnected()
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    useGlassesStore.getState().setOtaStatus(inProgressStatus({phase: "install", stepPercent: 0, overallPercent: 100}))

    await jest.advanceTimersByTimeAsync(PING_INTERVAL_MS)
    expect(bluetoothSdkMock.queryOtaStatus).toHaveBeenCalled()

    // Glasses answer the query from their persisted session: install complete.
    useGlassesStore
      .getState()
      .setOtaStatus(inProgressStatus({phase: "install", status: "complete", stepPercent: 100, overallPercent: 100}))

    await jest.advanceTimersByTimeAsync(PROGRESS_TIMEOUT_MS)
    const snap = otaInstallCoordinator.snapshot()
    expect(snap.errorMsg).toBe("")
    expect(snap.displayState).toBe("complete")
  })
})

describe("OtaInstallCoordinator legacy APK completion settle hold (WP 8C-g)", () => {
  it("holds the complete state for the 32s settle window after an in-flight apk install FINISHED", async () => {
    setLegacyGlassesConnected("33")
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    emitLegacyOtaProgress({stage: "install", status: "PROGRESS", progress: 90, currentUpdate: "apk"})
    expect(otaInstallCoordinator.snapshot().displayState).toBe("updating")

    emitLegacyOtaProgress({stage: "install", status: "FINISHED", progress: 100, currentUpdate: "apk"})
    expect(otaInstallCoordinator.snapshot().displayState).toBe("updating")

    await jest.advanceTimersByTimeAsync(LEGACY_APK_COMPLETION_SETTLE_MS - 1)
    expect(otaInstallCoordinator.snapshot().displayState).toBe("updating")

    await jest.advanceTimersByTimeAsync(1)
    expect(otaInstallCoordinator.snapshot().displayState).toBe("complete")
  })

  it("build-number increase during the settle hold completes immediately", async () => {
    setLegacyGlassesConnected("33")
    useGlassesStore.getState().setOtaUpdateAvailable({
      available: true,
      versionCode: 45,
      versionName: "45.0",
      updates: ["apk"],
      totalSize: 0,
    })
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    emitLegacyOtaProgress({stage: "install", status: "PROGRESS", progress: 90, currentUpdate: "apk"})
    emitLegacyOtaProgress({stage: "install", status: "FINISHED", progress: 100, currentUpdate: "apk"})
    expect(otaInstallCoordinator.snapshot().displayState).toBe("updating")

    useGlassesStore.getState().setGlassesInfo({buildNumber: "45"})

    expect(otaInstallCoordinator.snapshot().displayState).toBe("complete")
  })

  it("apk install FINISHED arriving without an observed in-flight install completes immediately (post-reboot signal)", () => {
    setLegacyGlassesConnected("33")
    otaInstallCoordinator.attach()

    emitLegacyOtaProgress({stage: "install", status: "FINISHED", progress: 100, currentUpdate: "apk"})

    expect(otaInstallCoordinator.snapshot().displayState).toBe("complete")
  })

  it("legacy install FINISHED after a watchdog failure overrides the failure (legacy last-write-wins)", async () => {
    setLegacyGlassesConnected("33")
    otaInstallCoordinator.attach()
    GlobalEventEmitter.emit("ota_start_ack", {timestamp: Date.now()})
    emitLegacyOtaProgress({stage: "install", status: "PROGRESS", progress: 40, currentUpdate: "apk"})
    await jest.advanceTimersByTimeAsync(PROGRESS_TIMEOUT_MS + LEGACY_EXTRA_TIMEOUT_MS)
    expect(otaInstallCoordinator.snapshot().displayState).toBe("failed")

    emitLegacyOtaProgress({stage: "install", status: "FINISHED", progress: 100, currentUpdate: "apk"})

    expect(otaInstallCoordinator.snapshot().displayState).toBe("complete")
  })
})

describe("OtaInstallCoordinator paired-device ownership", () => {
  const pair = (address: string) => ({id: address, address, model: "Mentra Live", name: address})
  beforeEach(async () => {
    stopOtaDeviceSession()
    ;(bluetoothSdkMock.getDefaultDevice as jest.Mock).mockResolvedValue(pair("A"))
    await startOtaDeviceSession()
  })
  afterEach(() => stopOtaDeviceSession())

  it("does not send an old hotspot manifest to the new pair after deferred staging", async () => {
    let resolve!: (url: string) => void
    mockHotspotPrepare.mockReturnValueOnce(
      new Promise((r) => {
        resolve = r
      }),
    )
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      buildNumber: "39",
      wifi: {state: "disconnected"},
      hotspotOtaVersion: 1,
    })
    otaInstallCoordinator.prepare(checkResult())
    otaInstallCoordinator.attach()
    await flushNativeStartPromise()
    emitBluetoothSdkEvent("default_device_changed", {device: pair("B")})
    resolve("http://old-pair/version.json")
    await flushNativeStartPromise()
    expect(bluetoothSdkMock.startOtaUpdate).not.toHaveBeenCalled()
    expect(mockHotspotTeardown).toHaveBeenCalled()
    expect(otaInstallCoordinator.snapshot().hotspotPhase).toBe("idle")
  })

  it("drops retry timers and ignores the old pair's pending acknowledgement", async () => {
    let reject!: (error: Error) => void
    bluetoothSdkMock.startOtaUpdate.mockReturnValueOnce(
      new Promise((_r, j) => {
        reject = j
      }),
    )
    setGlassesConnected()
    otaInstallCoordinator.attach()
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
    emitBluetoothSdkEvent("default_device_changed", {device: pair("B")})
    reject(new Error("Old pair timed out"))
    await jest.advanceTimersByTimeAsync(RETRY_INTERVAL_MS * 2)
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
    expect(otaInstallCoordinator.snapshot().errorMsg).toBe("")
  })
})

it("BES download completion waits for install and fails as a stall rather than a restart", async () => {
  setGlassesConnected()
  otaInstallCoordinator.attach()
  await flushNativeStartPromise()
  useGlassesStore.getState().setOtaStatus(
    inProgressStatus({
      stepType: "bes",
      phase: "download",
      status: "complete",
      stepPercent: 100,
      overallPercent: 100,
    }),
  )
  expect(otaInstallCoordinator.snapshot().displayState).toBe("updating")
  await jest.advanceTimersByTimeAsync(PROGRESS_TIMEOUT_MS)
  expect(otaInstallCoordinator.snapshot().errorMsg).toBe(OTA_ERROR_ENGLISH_COPY["ota:errorStalledGlassesInternet"])
})

describe("automatic OTA failure incidents", () => {
  it("captures a BES stall with Wi-Fi transport and the owning step", async () => {
    setGlassesConnected()
    otaInstallCoordinator.attach()
    await flushNativeStartPromise()
    useGlassesStore.getState().setOtaStatus(
      inProgressStatus({
        sessionId: "bes-stall",
        totalSteps: 2,
        currentStep: 2,
        stepType: "bes",
        overallPercent: 20,
        bytesDownloaded: 0,
      }),
    )
    await jest.advanceTimersByTimeAsync(PROGRESS_TIMEOUT_MS)
    expect(mockFailureReport).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: "progress_stalled",
        transport: "wifi",
        connected: true,
        otaStatus: expect.objectContaining({sessionId: "bes-stall", currentStep: 2, bytesDownloaded: 0}),
      }),
    )
  })

  it("reports authoritative device failure even without a local error message", () => {
    setGlassesConnected()
    otaInstallCoordinator.attach()
    useGlassesStore.getState().setOtaStatus(inProgressStatus({status: "failed", error: "download_timeout"}))
    expect(mockFailureReport).toHaveBeenCalledWith(expect.objectContaining({reason: "device_failed"}))
  })

  it("preserves the native download diagnosis before cleanup and exposes translated, factual copy", async () => {
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      hotspotOtaVersion: 1,
      wifi: {state: "disconnected"},
    })
    otaInstallCoordinator.prepare(checkResult())
    const failure = otaArtifactFailure(
      Object.assign(new Error("Software caused connection abort"), {code: "ECONNABORTED"}),
      {
        artifact: "apk",
        stage: "download",
        bytesWritten: 40,
        contentLength: 100,
      },
    )
    mockHotspotPrepare.mockRejectedValueOnce(
      new OtaArtifactError("artifact_download_failed", "Preparing apk artifact failed", failure),
    )
    otaInstallCoordinator.attach()
    await flushNativeStartPromise()
    await flushNativeStartPromise()
    expect(mockFailureReport).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: "hotspot_preflight_failed",
        artifactFailure: failure,
      }),
    )
    expect(otaInstallCoordinator.snapshot()).toMatchObject({
      displayState: "failed",
      errorCopyKey: "ota:errorPhoneConnection",
      errorMsg: "Your phone could not reach the update server. Check its connection and try again.",
    })
    expect(bluetoothSdkMock.startOtaUpdate).not.toHaveBeenCalled()
    await jest.advanceTimersByTimeAsync(RETRY_INTERVAL_MS * MAX_RETRIES)
    expect(mockHotspotPrepare).toHaveBeenCalledTimes(1)
  })

  it("shows the preflight failure even when the glasses never confirm hotspot shutdown", async () => {
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      hotspotOtaVersion: 1,
      wifi: {state: "disconnected"},
    })
    otaInstallCoordinator.prepare(checkResult())
    mockHotspotPrepare.mockRejectedValueOnce(
      Object.assign(new Error("hotspot enable request timed out waiting for glasses response."), {
        code: "hotspot_start_failed",
      }),
    )
    mockHotspotTeardown.mockRejectedValueOnce(new Error("The glasses hotspot shutdown was not confirmed"))
    otaInstallCoordinator.attach()
    await flushNativeStartPromise()
    await flushNativeStartPromise()
    expect(mockFailureReport).toHaveBeenCalledWith(expect.objectContaining({reason: "hotspot_preflight_failed"}))
    expect(otaInstallCoordinator.snapshot()).toMatchObject({
      displayState: "failed",
      errorCopyKey: "ota:errorGlassesHotspotStart",
    })
  })

  it("captures hotspot preflight phase before teardown clears it", async () => {
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      hotspotOtaVersion: 1,
      wifi: {state: "disconnected"},
    })
    otaInstallCoordinator.prepare(checkResult())
    mockHotspotPrepare.mockImplementationOnce(async (_check, progress) => {
      progress({phase: "joining_hotspot"})
      throw new Error("join failed")
    })
    otaInstallCoordinator.attach()
    await flushNativeStartPromise()
    expect(mockFailureReport).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: "hotspot_preflight_failed",
        transport: "hotspot",
        hotspotPhase: "joining_hotspot",
      }),
    )
  })
})

it("reports a restart timeout with no BES reconnect edge", async () => {
  setGlassesConnected()
  otaInstallCoordinator.attach()
  await flushNativeStartPromise()
  useGlassesStore.getState().setOtaStatus(
    inProgressStatus({
      stepType: "bes",
      phase: "install",
      status: "complete",
      stepPercent: 100,
      overallPercent: 100,
    }),
  )
  await jest.advanceTimersByTimeAsync(PROGRESS_TIMEOUT_MS)
  expect(mockFailureReport).toHaveBeenCalledWith(
    expect.objectContaining({
      reason: "restart_timeout",
      besRestartExpected: true,
      besRestartDisconnectObserved: false,
    }),
  )
})

it("reports the zero-download watchdog before any device progress arrives", async () => {
  setGlassesConnected()
  otaInstallCoordinator.attach()
  await flushNativeStartPromise()
  await jest.advanceTimersByTimeAsync(DOWNLOAD_STUCK_TIMEOUT_MS)
  expect(mockFailureReport).toHaveBeenCalledWith(expect.objectContaining({reason: "download_stuck"}))
})

describe("OtaInstallCoordinator Live 2 BES over phone BLE", () => {
  const target = "3.6.0.4912"
  type PublishStatus = (status: OtaStatus) => void
  let publish: PublishStatus | null = null

  function besStatus(overrides: Partial<OtaStatus>): OtaStatus {
    return inProgressStatus({sessionId: "phone-ble-bes", stepType: "bes", phase: "install", ...overrides})
  }

  function startLive2Bes(updates: Array<"apk" | "mtk" | "bes"> = ["bes"], besVersion: string | null = target) {
    void useSettingsStore.getState().setSetting(SETTINGS.default_wearable.key, "Mentra Live 2", false)
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      deviceModel: "Mentra Live 2",
      besFirmwareVersion: "3.5.0.3036",
      wifi: {state: "connected", ssid: "test"},
    })
    otaInstallCoordinator.prepare({...checkResult(), updates, besVersion})
    otaInstallCoordinator.attach()
  }

  beforeEach(() => {
    publish = null
    mockPhoneBesInstall.mockReset().mockImplementation(async (_result: unknown, onStatus: PublishStatus) => {
      publish = onStatus
      onStatus(besStatus({phase: "download", stepPercent: 0}))
      return new Promise(() => {})
    })
  })

  it("installs BES over BLE without sending ota_start, and completes once the glasses report the new version", async () => {
    let finishInstall!: (value: {filePath: string; applyConfirmed: boolean}) => void
    mockPhoneBesInstall.mockImplementation(async (_result: unknown, onStatus: PublishStatus) => {
      publish = onStatus
      return new Promise((resolve) => (finishInstall = resolve))
    })
    startLive2Bes()
    await flushNativeStartPromise()
    expect(mockPhoneBesInstall).toHaveBeenCalledTimes(1)
    expect(bluetoothSdkMock.startOtaUpdate).not.toHaveBeenCalled()

    publish!(besStatus({stepPercent: 40, overallPercent: 52}))
    expect(otaInstallCoordinator.snapshot().displayState).toBe("updating")

    publish!(besStatus({stepPercent: 100, overallPercent: 100, status: "step_complete"}))
    finishInstall({filePath: "/docs/ota_artifacts/bes", applyConfirmed: true})
    await flushNativeStartPromise()
    useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
    expect(otaInstallCoordinator.snapshot().displayState).toBe("restarting")

    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      besFirmwareVersion: target,
    })
    await jest.advanceTimersByTimeAsync(2_000)
    expect(otaInstallCoordinator.snapshot()).toMatchObject({displayState: "complete", errorMsg: ""})
    expect(bluetoothSdkMock.startOtaUpdate).not.toHaveBeenCalled()
    expect(bluetoothSdkMock.queryOtaStatus).not.toHaveBeenCalled()
  })

  it("fails when the glasses come back still reporting the old BES", async () => {
    mockPhoneBesInstall.mockImplementation(async (_result: unknown, onStatus: PublishStatus) => {
      onStatus(besStatus({stepPercent: 100, status: "step_complete"}))
      return {filePath: "/docs/ota_artifacts/bes", applyConfirmed: true}
    })
    startLive2Bes()
    await flushNativeStartPromise()
    useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
    // The new session clears the versions it cached, then the glasses report theirs.
    useGlassesStore
      .getState()
      .setGlassesInfo({connection: {state: "connected", fullyBooted: true}, besFirmwareVersion: ""})
    useGlassesStore.getState().setGlassesInfo({besFirmwareVersion: "3.5.0.3036"})
    // Burned, but not Done until the glasses report the new version.
    expect(otaInstallCoordinator.snapshot().parts).toEqual([
      {kind: "bes", state: "active", phase: "install", percent: null},
    ])
    await jest.advanceTimersByTimeAsync(25_000)
    const snapshot = otaInstallCoordinator.snapshot()
    expect(snapshot.displayState).toBe("failed")
    expect(snapshot.errorMsg).toContain("3.5.0.3036")
    expect(snapshot.errorMsg).toContain(target)
    expect(snapshot.parts).toEqual([{kind: "bes", state: "failed", phase: null, percent: null}])
  })

  it("says the BES wasn't confirmed, not the cached version, when the glasses never report after the restart", async () => {
    mockPhoneBesInstall.mockImplementation(async (_result: unknown, onStatus: PublishStatus) => {
      onStatus(besStatus({stepPercent: 100, status: "step_complete"}))
      return {filePath: "/docs/ota_artifacts/bes", applyConfirmed: true}
    })
    startLive2Bes()
    await flushNativeStartPromise()
    useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
    useGlassesStore.getState().setGlassesInfo({connection: {state: "connected", fullyBooted: true}})
    await jest.advanceTimersByTimeAsync(25_000)
    const snapshot = otaInstallCoordinator.snapshot()
    expect(snapshot.displayState).toBe("failed")
    expect(snapshot.errorMsg).toContain("not confirmed")
    expect(snapshot.errorMsg).not.toContain("3.5.0.3036")
  })

  it("stays unfinished through the auto-chain's 750 ms finish while the glasses report the old BES, then fails", async () => {
    mockPhoneBesInstall.mockImplementation(async (_result: unknown, onStatus: PublishStatus) => {
      onStatus(besStatus({stepPercent: 100, status: "step_complete"}))
      return {filePath: "/docs/ota_artifacts/bes", applyConfirmed: true}
    })
    const consumer = finishLikeTheAutoChain()
    startLive2Bes()
    await flushNativeStartPromise()
    useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
    // The new session clears the versions it cached, then the glasses report theirs.
    useGlassesStore
      .getState()
      .setGlassesInfo({connection: {state: "connected", fullyBooted: true}, besFirmwareVersion: ""})
    useGlassesStore.getState().setGlassesInfo({besFirmwareVersion: "3.5.0.3036"})
    await jest.advanceTimersByTimeAsync(5_000)
    expect(otaInstallCoordinator.snapshot().displayState).toBe("restarting")
    expect(consumer.finishes()).toBe(0)

    await jest.advanceTimersByTimeAsync(20_000)
    const snapshot = otaInstallCoordinator.snapshot()
    expect(snapshot.displayState).toBe("failed")
    expect(snapshot.errorMsg).toContain("3.5.0.3036")
    expect(snapshot.errorMsg).toContain(target)
    expect(consumer.finishes()).toBe(0)
    consumer.stop()
  })

  it("completes, and lets the auto-chain finish, once the reconnected glasses report the new BES", async () => {
    mockPhoneBesInstall.mockImplementation(async (_result: unknown, onStatus: PublishStatus) => {
      onStatus(besStatus({stepPercent: 100, status: "step_complete"}))
      return {filePath: "/docs/ota_artifacts/bes", applyConfirmed: true}
    })
    const consumer = finishLikeTheAutoChain()
    startLive2Bes()
    await flushNativeStartPromise()
    useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
    useGlassesStore.getState().setGlassesInfo({connection: {state: "connected", fullyBooted: true}})
    await jest.advanceTimersByTimeAsync(3_000)
    expect(consumer.finishes()).toBe(0)

    useGlassesStore.getState().setGlassesInfo({besFirmwareVersion: target})
    expect(otaInstallCoordinator.snapshot()).toMatchObject({displayState: "complete", errorMsg: ""})
    await jest.advanceTimersByTimeAsync(750)
    expect(consumer.finishes()).toBe(1)
    consumer.stop()
  })

  it("records the reboot when the BES dropped the link before its Apply reply", async () => {
    let finishInstall!: (value: {filePath: string; applyConfirmed: boolean}) => void
    mockPhoneBesInstall.mockImplementation(async (_result: unknown, onStatus: PublishStatus) => {
      onStatus(besStatus({stepPercent: 99}))
      return new Promise((resolve) => (finishInstall = resolve))
    })
    startLive2Bes()
    await flushNativeStartPromise()
    useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
    finishInstall({filePath: "/docs/ota_artifacts/bes", applyConfirmed: false})
    await flushNativeStartPromise()
    expect(otaInstallCoordinator.snapshot().displayState).toBe("restarting")
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      besFirmwareVersion: target,
    })
    await jest.advanceTimersByTimeAsync(2_000)
    expect(otaInstallCoordinator.snapshot().displayState).toBe("complete")
  })

  it("shows a BLE failure and retries over BLE, never through the glasses", async () => {
    mockPhoneBesInstall.mockRejectedValueOnce(new Error("BES update over Bluetooth failed: GATT 133"))
    startLive2Bes()
    await flushNativeStartPromise()
    expect(otaInstallCoordinator.snapshot()).toMatchObject({displayState: "failed"})
    expect(otaInstallCoordinator.snapshot().errorMsg).toContain("GATT 133")

    otaInstallCoordinator.retry()
    await flushNativeStartPromise()
    expect(mockPhoneBesInstall).toHaveBeenCalledTimes(2)
    expect(otaInstallCoordinator.snapshot().displayState).toBe("updating")
    expect(bluetoothSdkMock.startOtaUpdate).not.toHaveBeenCalled()
  })

  it("fails a BES step whose update names no BES version, without installing it", async () => {
    startLive2Bes(["bes"], null)
    await flushNativeStartPromise()
    expect(mockPhoneBesInstall).not.toHaveBeenCalled()
    expect(otaInstallCoordinator.snapshot()).toMatchObject({displayState: "failed"})
    expect(otaInstallCoordinator.snapshot().errorMsg).toContain("no BES version")
  })

  it("leaves a Live 2 update without BES to the glasses", async () => {
    startLive2Bes(["mtk"])
    await flushNativeStartPromise()
    // The glasses path itself needs a developer manifest on Live 2, which this test does not set.
    expect(mockPhoneBesInstall).not.toHaveBeenCalled()
  })

  it("still sends a Live 1 BES update to the glasses", async () => {
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      wifi: {state: "connected", ssid: "test"},
    })
    otaInstallCoordinator.prepare({...checkResult(), updates: ["bes"], besVersion: target})
    otaInstallCoordinator.attach()
    await flushNativeStartPromise()
    expect(mockPhoneBesInstall).not.toHaveBeenCalled()
    expect(bluetoothSdkMock.startOtaUpdate).toHaveBeenCalledTimes(1)
  })
})

describe("OtaInstallCoordinator Live 2 over the update requests", () => {
  const systemSha = "a".repeat(64)
  const clientSha = "b".repeat(64)
  /** Three ranges of the phone's, after the package's end the glasses read first. */
  const systemSize = 40 * 1024 * 1024
  const tail = 65_557
  const manifest = {
    sw5100_full_ota: {
      end_firmware: "306000267",
      url: "https://cdn/system.zip",
      sha256: systemSha,
      size: systemSize,
      post_timestamp: 1797,
    },
    sw5100_apps: {
      "com.mentra.asg_client": {versionCode: 306000285, apkUrl: "https://cdn/asg.apk", apkSize: 300, sha256: clientSha},
    },
  }
  const transport = jest.requireMock("@mentra/bluetooth-sdk/transport").glassesTransport() as {
    request: jest.Mock
    sendFile: jest.Mock
  }
  const {GlassesError} = jest.requireMock("@mentra/bluetooth-sdk/transport") as {
    GlassesError: new (code: string, message: string) => Error
  }

  /**
   * Glasses serving the ASG client's install, state and reboot requests. A system streams:
   * they read the package's end first, then all of it in order, each range the phone sends through
   * the transport's sendFile; `slowBytes` makes the first range from the start take five minutes,
   * that many bytes a second.
   */
  function live2Glasses({
    refuseInstall,
    slowBytes,
    loseFirstReboot,
    bundledClient,
  }: {bundledClient?: number; refuseInstall?: string; slowBytes?: number; loseFirstReboot?: boolean} = {}) {
    const glasses = {
      system: "306000259",
      asg: 306000255 as unknown,
      engine: {status: 0, progress: 0, last_error: 0},
      reboots: 0,
      requests: [] as Array<{type: string; body: Record<string, unknown>}>,
      up: true,
      /** The range the stream waits for, or null. */
      streamSha: systemSha,
      need: null as {need: number; length: number} | null,
      ranges: [] as Array<[number, number]>,
      onProgress: null as ((progress: Record<string, unknown>) => void) | null,
      staged: null as (() => void) | null,
      slowed: false,
    }
    const ask = (need: number, length: number) => {
      glasses.need = {need, length}
      glasses.onProgress?.({need, length})
    }
    transport.sendFile.mockImplementation(
      async (to: string, file: {offset: number; length: number}, onProgress?: (sent: number) => void) => {
        if (to !== "asg" || !glasses.up) throw new GlassesError("unreachable", "No route")
        if (slowBytes && file.offset === 0 && !glasses.slowed) {
          glasses.slowed = true
          for (let second = 1; second < 300; second++) {
            await new Promise((resolve) => setTimeout(resolve, 1_000))
            onProgress?.(second * slowBytes)
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 1_000))
        onProgress?.(file.length)
        glasses.ranges.push([file.offset, file.length])
        const wanted = glasses.need
        if (!wanted || file.offset !== wanted.need) return {link: "wifi"}
        const end = file.offset + file.length
        glasses.need = null
        if (glasses.streamSha === clientSha) {
          goDown(3_000, () => (glasses.asg = 306000285))
        } else if (file.offset === systemSize - tail) {
          // The payload's properties read: an earlier staged system is dropped, update_engine starts.
          glasses.engine = {status: 3, progress: 0, last_error: 0}
          ask(0, systemSize)
        } else if (end < systemSize) {
          glasses.engine = {status: 3, progress: end / systemSize, last_error: 0}
          ask(end, systemSize - end)
        } else {
          glasses.engine = {status: 4, progress: 0, last_error: 0}
          glasses.onProgress?.({status: 4, percent: 0})
          setTimeout(() => {
            glasses.engine = {status: 6, progress: 1, last_error: 0}
            glasses.staged?.()
          }, 10_000)
        }
        return {link: "wifi"}
      },
    )
    const goDown = (ms: number, then: () => void) => {
      glasses.up = false
      useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
      setTimeout(() => {
        then()
        glasses.up = true
        useGlassesStore.getState().setGlassesInfo({connection: {state: "connected", fullyBooted: true}})
      }, ms)
    }
    transport.request.mockImplementation(
      async (
        to: string,
        type: string,
        body: Record<string, unknown> = {},
        options: {onProgress?: (progress: Record<string, unknown>) => void} = {},
      ) => {
        glasses.requests.push({type, body})
        if (to !== "asg" || !glasses.up) throw new GlassesError("unreachable", "No route")
        switch (type) {
          case "state":
            return {
              asg: glasses.asg,
              system: glasses.system,
              slot: "_a",
              engine: {...glasses.engine},
              ...(glasses.need ? {stream: {sha256: glasses.streamSha, ...glasses.need}} : {}),
            }
          case "download":
            options.onProgress?.({bytes: 1024 * 1024})
            return {file: systemSha}
          case "install": {
            if (refuseInstall) throw new GlassesError(refuseInstall, refuseInstall)
            if (body.file === systemSha) {
              glasses.engine = {status: 3, progress: 0.5, last_error: 0}
              await new Promise((resolve) => setTimeout(resolve, 6_000))
              glasses.engine = {status: 6, progress: 1, last_error: 0}
              return {}
            }
            glasses.streamSha = body.sha256 as string
            if (body.component === "client") {
              glasses.onProgress = options.onProgress ?? null
              ask(0, body.size as number)
              return new Promise(() => {})
            }
            // A system streams: its end first, for the payload's properties; ok once staged.
            glasses.onProgress = options.onProgress ?? null
            ask(systemSize - tail, tail)
            return new Promise((resolve) => (glasses.staged = () => resolve({})))
          }
          case "reboot":
            if (loseFirstReboot && glasses.reboots++ === 0) return {}
            // Down for a minute; the staged system runs once they're back.
            setTimeout(
              () =>
                goDown(60_000, () => {
                  if (glasses.engine.status === 6) {
                    glasses.system = "306000267"
                    if (bundledClient) glasses.asg = bundledClient
                  }
                  glasses.engine = {status: 0, progress: 0, last_error: 0}
                }),
              0,
            )
            return {}
          default:
            throw new GlassesError("unknown_type", type)
        }
      },
    )
    return glasses
  }

  const besTarget = "3.6.0.7001"

  /** The BES over BLE: Apply after `burnMs`, then the BES restarts, dropping Bluetooth for 15 s. */
  function besOverBle(glasses: {up: boolean}, burnMs = 20_000) {
    mockPhoneBesInstall
      .mockReset()
      .mockImplementation(async (_result: unknown, onStatus: (status: OtaStatus) => void) => {
        onStatus(inProgressStatus({sessionId: "phone-ble-bes", stepType: "bes", phase: "install", overallPercent: 10}))
        await new Promise((resolve) => setTimeout(resolve, burnMs))
        glasses.up = false
        useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
        setTimeout(() => {
          glasses.up = true
          useGlassesStore.getState().setGlassesInfo({
            connection: {state: "connected", fullyBooted: true},
            besFirmwareVersion: besTarget,
          })
        }, 15_000)
        return {filePath: "/docs/ota_artifacts/bes", applyConfirmed: true}
      })
  }

  function prepareLive2(planned: "mtk" | "apk" | "both", withBes = false, pinned = planned !== "mtk") {
    void useSettingsStore.getState().setSetting(SETTINGS.default_wearable.key, "Mentra Live 2", false)
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      deviceModel: "Mentra Live 2",
      hotspotOtaVersion: 1,
      wifi: {state: "disconnected"},
      mtkFirmwareVersion: "306000259",
      besFirmwareVersion: "3.6.0.6716",
    })
    mockHotspotPrepare.mockResolvedValueOnce("http://192.168.43.9:8791/version.json")
    otaInstallCoordinator.prepare({
      ...checkResult(),
      updates: planned === "both" ? ["mtk", "apk"] : withBes ? [planned, "bes"] : [planned],
      besVersion: withBes ? besTarget : null,
      mtkPatch:
        planned !== "apk"
          ? ({end_firmware: "306000267", url: "https://cdn/system.zip", sha256: systemSha} as never)
          : null,
      manifestBody: JSON.stringify(pinned ? manifest : {...manifest, sw5100_apps: undefined}),
    })
    otaInstallCoordinator.attach()
  }

  it.each([306000765, 306000767])("serves only the system ZIP to factory ASG %i", async (asg) => {
    const glasses = live2Glasses({bundledClient: 306000280})
    glasses.asg = asg
    glasses.system = "306000765"
    prepareLive2("both")
    await jest.advanceTimersByTimeAsync(180_000)
    expect(glasses.requests.filter((r) => r.type !== "state")).toEqual([
      {
        type: "download",
        body: {url: `http://192.168.43.9:8791/artifacts/${systemSha}`, sha256: systemSha, size: systemSize},
      },
      {type: "install", body: {file: systemSha}},
      {type: "reboot", body: {}},
      {type: "install", body: {component: "client", sha256: clientSha, size: 300}},
    ])
    expect(glasses.system).toBe("306000267")
    expect(glasses.asg).toBe(306000285)
    expect(glasses.ranges).toEqual([[0, 300]])
  })

  it("waits for BES verification beside a factory system install", async () => {
    const glasses = live2Glasses({bundledClient: 306000285})
    glasses.asg = 306000765
    besOverBle(glasses, 90_000)
    prepareLive2("mtk", true, true)
    await jest.advanceTimersByTimeAsync(80_000)
    expect(glasses.system).toBe("306000267")
    expect(otaInstallCoordinator.snapshot().displayState).toBe("updating")
    await jest.advanceTimersByTimeAsync(60_000)
    expect(otaInstallCoordinator.snapshot().displayState).toBe("complete")
    expect(glasses.requests.filter((r) => r.type !== "state").map((r) => r.type)).toEqual([
      "download",
      "install",
      "reboot",
    ])
  })

  it("uses ranges with a newer receiver even if the system is still the factory build", async () => {
    const glasses = live2Glasses()
    glasses.system = "306000765"
    glasses.asg = 306000845
    prepareLive2("mtk")
    await jest.advanceTimersByTimeAsync(180_000)
    expect(glasses.requests.map((r) => r.type)).not.toContain("download")
    expect(glasses.ranges.length).toBeGreaterThan(0)
    expect(glasses.system).toBe("306000267")
  })

  it.each([306000255, 306000285, 306000290])(
    "checks the bundled client %i after the system reboot before sending any APK",
    async (bundledClient) => {
      const glasses = live2Glasses({bundledClient})
      prepareLive2("both")
      await jest.advanceTimersByTimeAsync(180_000)
      expect(glasses.system).toBe("306000267")
      expect(glasses.asg).toBe(306000285)
      expect(glasses.requests.map((r) => r.type).filter((t) => t !== "state")).toEqual(
        bundledClient !== 306000285 ? ["install", "reboot", "install"] : ["install", "reboot"],
      )
    },
  )

  it("gives Live 2 its device-install deadline after the phone download and Wi-Fi join", async () => {
    const glasses = live2Glasses({slowBytes: 50_000})
    const preparation = GLOBAL_OTA_TIMEOUT_MS - 2 * 60_000
    mockHotspotPrepare.mockImplementationOnce(async (_check, report) => {
      report({phase: "downloading"})
      await new Promise((resolve) => setTimeout(resolve, preparation))
      return null
    })
    prepareLive2("mtk")
    await jest.advanceTimersByTimeAsync(preparation - 1)
    expect(glasses.requests.map((r) => r.type)).not.toContain("install")
    await jest.advanceTimersByTimeAsync(180_000)
    expect(otaInstallCoordinator.snapshot()).toMatchObject({displayState: "updating", errorMsg: ""})
    await jest.advanceTimersByTimeAsync(240_000)
    expect(otaInstallCoordinator.snapshot().displayState).toBe("complete")
  })

  it("rechecks a previously matching client pin after booting a system with another client", async () => {
    const glasses = live2Glasses({bundledClient: 306000290})
    glasses.asg = 306000285
    prepareLive2("mtk", false, true)
    await jest.advanceTimersByTimeAsync(180_000)
    expect(glasses.asg).toBe(306000285)
    expect(glasses.requests.filter((r) => r.type === "install").map((r) => r.body)).toEqual([
      {sha256: systemSha, size: systemSize},
      {component: "client", sha256: clientSha, size: 300},
    ])
  })

  it("streams the system to the glasses by the ranges they ask for, releases the link and reboots, then completes on the new build", async () => {
    const glasses = live2Glasses()
    prepareLive2("mtk")
    await jest.advanceTimersByTimeAsync(120_000)

    const types = glasses.requests.map((request) => request.type).filter((type) => type !== "state")
    expect(types).toEqual(["install", "reboot"])
    expect(glasses.requests.find((request) => request.type === "install")?.body).toEqual({
      sha256: systemSha,
      size: systemSize,
    })
    // The package's end, then all of it in order, through the transport.
    expect(glasses.ranges[0]).toEqual([systemSize - tail, tail])
    expect(glasses.ranges.slice(1).map(([offset]) => offset)).toEqual([0, 16 * 1024 * 1024, 32 * 1024 * 1024])
    expect(mockHotspotTeardown).toHaveBeenCalled()
    expect(glasses.system).toBe("306000267")
    // The step ends on the new system, booted: nothing waits for a reboot, so a later update is offered.
    expect(useGlassesStore.getState().mtkUpdatedThisSession).toBe(false)
    expect(bluetoothSdkMock.startOtaUpdate).not.toHaveBeenCalled()
    expect(bluetoothSdkMock.queryOtaStatus).not.toHaveBeenCalled()
    expect(otaInstallCoordinator.snapshot()).toMatchObject({displayState: "complete", errorMsg: ""})
  })

  it("installs a client alone with no reboot", async () => {
    const glasses = live2Glasses()
    prepareLive2("apk")
    await jest.advanceTimersByTimeAsync(30_000)

    expect(glasses.requests.map((request) => request.type)).not.toContain("reboot")
    expect(mockHotspotPrepare.mock.calls.at(-1)?.[3]).toBe("client")
    expect(glasses.requests.find((request) => request.type === "install")?.body).toEqual({
      component: "client",
      sha256: clientSha,
      size: 300,
    })
    expect(glasses.ranges).toEqual([[0, 300]])
    expect(glasses.asg).toBe(306000285)
    expect(otaInstallCoordinator.snapshot().displayState).toBe("complete")
  })

  it("keeps a slow transfer alive on its bytes after the package's end was read first", async () => {
    // Five minutes on one range, well past the 2 min stall watchdog, after the end of the package
    // was read: its offset is no measure of what arrived.
    const glasses = live2Glasses({slowBytes: 50_000})
    prepareLive2("mtk")
    await jest.advanceTimersByTimeAsync(240_000)
    expect(otaInstallCoordinator.snapshot()).toMatchObject({displayState: "updating", errorMsg: ""})
    await jest.advanceTimersByTimeAsync(180_000)
    expect(glasses.system).toBe("306000267")
    expect(otaInstallCoordinator.snapshot().displayState).toBe("complete")
  })

  it("recovers by itself when the glasses ask for nothing after a cut", async () => {
    const glasses = live2Glasses()
    const send = transport.sendFile.getMockImplementation()!
    let lost: {need: number; length: number} | null = null
    let cut = false
    transport.sendFile.mockImplementation(async (to, file, onProgress) => {
      if (file.offset === 16 * 1024 * 1024 && !cut) {
        cut = true
        lost = glasses.need
        glasses.need = null
      }
      return send(to, file, onProgress)
    })
    mockedHotspotTransport.restartImpl.mockReset().mockImplementation(async () => {
      glasses.need = lost
    })
    prepareLive2("mtk")
    await jest.advanceTimersByTimeAsync(180_000)
    expect(mockedHotspotTransport.restartImpl.mock.calls).toEqual([["system"]])
    expect(glasses.requests.filter((r) => r.type === "install")).toHaveLength(1)
    expect(glasses.system).toBe("306000267")
    expect(otaInstallCoordinator.snapshot()).toMatchObject({displayState: "complete", errorMsg: ""})
  })

  it("starts a fresh run on the first Retry after the stall watchdog failed the update", async () => {
    const glasses = live2Glasses()
    const send = transport.sendFile.getMockImplementation()!
    let cut = true
    transport.sendFile.mockImplementation(async (to, file, onProgress) => {
      // The network stays away for longer than the watchdog allows.
      if (cut && file.offset > 0 && file.offset < systemSize - tail) return new Promise(() => {})
      return send(to, file, onProgress)
    })
    prepareLive2("mtk")
    await jest.advanceTimersByTimeAsync(130_000)
    expect(otaInstallCoordinator.snapshot().displayState).toBe("failed")
    expect(glasses.requests.filter((r) => r.type === "install")).toHaveLength(1)

    cut = false
    mockHotspotPrepare.mockResolvedValueOnce(null)
    otaInstallCoordinator.retry()
    await jest.advanceTimersByTimeAsync(180_000)
    expect(glasses.requests.filter((r) => r.type === "install")).toHaveLength(2)
    expect(bluetoothSdkMock.queryOtaStatus).not.toHaveBeenCalled()
    expect(glasses.system).toBe("306000267")
    expect(otaInstallCoordinator.snapshot()).toMatchObject({displayState: "complete", errorMsg: ""})
  })

  it("asks again for a reboot the glasses never got", async () => {
    const glasses = live2Glasses({loseFirstReboot: true})
    prepareLive2("mtk")
    await jest.advanceTimersByTimeAsync(180_000)
    expect(glasses.requests.filter((request) => request.type === "reboot")).toHaveLength(2)
    expect(glasses.system).toBe("306000267")
    expect(otaInstallCoordinator.snapshot().displayState).toBe("complete")
  })

  it("updates the BES beside the system, rides out its restart, and reboots Android once", async () => {
    // A five-minute system transfer; the BES burns in 20 s and restarts while it runs.
    const glasses = live2Glasses({slowBytes: 50_000})
    besOverBle(glasses)
    prepareLive2("mtk", true)
    await jest.advanceTimersByTimeAsync(1_000)
    expect(mockPhoneBesInstall).toHaveBeenCalledTimes(1)
    expect(glasses.requests.map((request) => request.type)).toContain("install")
    // Both parts move at once, each on its own row.
    expect(otaInstallCoordinator.snapshot().parts).toEqual([
      {kind: "mtk", state: "active", phase: "download", percent: 0},
      {kind: "bes", state: "active", phase: "install", percent: 10},
    ])

    await jest.advanceTimersByTimeAsync(60_000)
    // The BES is back on its new version; the system transfer carried on through its restart.
    expect(useGlassesStore.getState().besFirmwareVersion).toBe(besTarget)
    expect(otaInstallCoordinator.snapshot()).toMatchObject({displayState: "updating", errorMsg: ""})
    // The transfer moves on its bytes.
    expect(otaInstallCoordinator.snapshot().parts).toEqual([
      {kind: "mtk", state: "active", phase: "download", percent: expect.any(Number)},
      {kind: "bes", state: "done", phase: null, percent: null},
    ])
    expect(otaInstallCoordinator.snapshot().parts[0].percent).toBeGreaterThan(0)

    await jest.advanceTimersByTimeAsync(360_000)
    expect(glasses.requests.filter((request) => request.type === "reboot")).toHaveLength(1)
    expect(glasses.system).toBe("306000267")
    expect(bluetoothSdkMock.startOtaUpdate).not.toHaveBeenCalled()
    expect(otaInstallCoordinator.snapshot().displayState).toBe("complete")
  })

  it("finishes a client beside the BES only once the glasses report the new BES", async () => {
    const glasses = live2Glasses()
    besOverBle(glasses, 30_000)
    prepareLive2("apk", true)
    await jest.advanceTimersByTimeAsync(10_000)
    // The client is in; the BES is still burning.
    expect(glasses.asg).toBe(306000285)
    expect(otaInstallCoordinator.snapshot().displayState).toBe("updating")

    await jest.advanceTimersByTimeAsync(40_000)
    expect(glasses.requests.map((request) => request.type)).not.toContain("reboot")
    expect(otaInstallCoordinator.snapshot().displayState).toBe("complete")
  })

  it("fails with the BES's reason when its leg fails", async () => {
    const glasses = live2Glasses({slowBytes: 50_000})
    mockPhoneBesInstall.mockReset().mockRejectedValueOnce(new Error("BES update over Bluetooth failed: GATT 133"))
    prepareLive2("mtk", true)
    await jest.advanceTimersByTimeAsync(10_000)

    const snapshot = otaInstallCoordinator.snapshot()
    expect(snapshot.displayState).toBe("failed")
    expect(snapshot.errorMsg).toContain("GATT 133")
    expect(snapshot.parts).toEqual([
      {kind: "mtk", state: "waiting", phase: null, percent: null},
      {kind: "bes", state: "failed", phase: null, percent: null},
    ])
    expect(glasses.requests.map((request) => request.type)).not.toContain("install")
  })

  it("tells a person to power-cycle the glasses, then Retry, when the BES stays silent after its Apply", async () => {
    const glasses = live2Glasses()
    mockPhoneBesInstall
      .mockReset()
      .mockImplementation(async (_result: unknown, onStatus: (status: OtaStatus) => void) => {
        onStatus(inProgressStatus({sessionId: "phone-ble-bes", stepType: "bes", phase: "install", overallPercent: 10}))
        await new Promise((resolve) => setTimeout(resolve, 30_000))
        // The BES confirmed Apply and dropped the link, and never comes back.
        glasses.up = false
        useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}, besFirmwareVersion: ""})
        return {filePath: "/docs/ota_artifacts/bes", applyConfirmed: true}
      })
    prepareLive2("apk", true)
    await jest.advanceTimersByTimeAsync(240_000)

    const snapshot = otaInstallCoordinator.snapshot()
    expect(snapshot.displayState).toBe("failed")
    expect(snapshot.errorCopyKey).toBe(OTA_ERROR_BES_DID_NOT_COME_BACK_COPY_KEY)
    expect(snapshot.errorMsg).toBe(
      "Your glasses didn't come back after updating. Turn them off and on again, then tap Retry.",
    )
    expect(snapshot.parts).toContainEqual({kind: "bes", state: "failed", phase: null, percent: null})
  })

  it("says the BES wasn't confirmed when the glasses come back but the BES never reports", async () => {
    const glasses = live2Glasses()
    mockPhoneBesInstall
      .mockReset()
      .mockImplementation(async (_result: unknown, onStatus: (status: OtaStatus) => void) => {
        onStatus(inProgressStatus({sessionId: "phone-ble-bes", stepType: "bes", phase: "install", overallPercent: 10}))
        await new Promise((resolve) => setTimeout(resolve, 30_000))
        glasses.up = false
        useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}, besFirmwareVersion: ""})
        setTimeout(() => {
          glasses.up = true
          useGlassesStore.getState().setGlassesInfo({connection: {state: "connected", fullyBooted: true}})
        }, 15_000)
        return {filePath: "/docs/ota_artifacts/bes", applyConfirmed: true}
      })
    prepareLive2("apk", true)
    await jest.advanceTimersByTimeAsync(240_000)

    const snapshot = otaInstallCoordinator.snapshot()
    expect(snapshot.displayState).toBe("failed")
    expect(snapshot.errorCopyKey ?? null).toBeNull()
    expect(snapshot.errorMsg).toContain("not confirmed")
    expect(snapshot.errorMsg).toContain(besTarget)
  })

  it("fails with the glasses' reason when they refuse the install", async () => {
    live2Glasses({refuseInstall: "apply_refused: vela_payload_missing"})
    prepareLive2("mtk")
    await jest.advanceTimersByTimeAsync(30_000)

    const snapshot = otaInstallCoordinator.snapshot()
    expect(snapshot.displayState).toBe("failed")
    expect(snapshot.errorMsg).toContain("apply_refused: vela_payload_missing")
    expect(bluetoothSdkMock.startOtaUpdate).not.toHaveBeenCalled()
  })
})

describe("sequentialInstallParts", () => {
  it("lists the glasses' steps in their order, done before the current one and waiting after", () => {
    const status = inProgressStatus({stepType: "mtk", phase: "install", currentStep: 2, totalSteps: 3, stepPercent: 40})
    expect(sequentialInstallParts(["apk", "mtk", "bes"], status)).toEqual([
      {kind: "apk", state: "done", phase: null, percent: null},
      {kind: "mtk", state: "active", phase: "install", percent: 70},
      {kind: "bes", state: "waiting", phase: null, percent: null},
    ])
    expect(sequentialInstallParts(["apk", "mtk", "bes"], null).map((part) => part.state)).toEqual([
      "waiting",
      "waiting",
      "waiting",
    ])
    expect(sequentialInstallParts(["mtk", "bes"], {...status, status: "failed"})[0].state).toBe("failed")
  })
})
