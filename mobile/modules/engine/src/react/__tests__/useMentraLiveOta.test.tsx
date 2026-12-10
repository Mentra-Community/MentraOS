/// <reference types="bun-types" />

import {createRequire} from "node:module"

import TestRenderer, {act} from "react-test-renderer"
import {beforeEach, describe, expect, mock, spyOn, test} from "bun:test"

import type {OtaInstallSnapshot} from "../../services/OtaInstallCoordinator"
import type {OtaCheckCurrentGlassesResult} from "../../services/OtaUpdateCheckService"

// Engine is a workspace member of both mobile/ and sdk/, so a bare `react`
// import here is the sdk copy while react-test-renderer binds the mobile copy.
// Load the hook against the renderer's React or every hook throws.
const rendererRequire = createRequire(require.resolve("react-test-renderer"))
mock.module("react", () => rendererRequire("react"))

const reactActEnvironment = globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT: boolean}
reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true

const checkResult: OtaCheckCurrentGlassesResult = {
  hasCheckCompleted: true,
  updateAvailable: true,
  latestVersionInfo: {
    versionCode: 40,
    versionName: "asg.40",
    downloadUrl: "https://example.com/asg.apk",
    apkSize: 1,
    sha256: "a".repeat(64),
    releaseNotes: "",
  },
  updates: ["apk"],
  mtkPatch: null,
  besVersion: null,
  isApkDowngrade: false,
  manifestBody: "{}",
  releaseVersion: "3.1.0-dev.8",
  updateInfo: {available: true, versionCode: 40, versionName: "asg.40", updates: ["apk"], totalSize: 1},
  isRequired: true,
}
let currentCheckResult = checkResult

let otaSnapshot = {
  connected: true,
  ready: true,
  buildNumber: "39",
  appVersion: "3.0.0",
  mtkFirmwareVersion: "0801",
  besFirmwareVersion: "0808",
  hotspotOtaVersion: 1,
  wifiConnected: false,
  wifiStatusKnown: true,
  manifestUrl: "https://example.com/version.json",
  updateAvailable: null,
  status: null,
  legacyProgress: null,
  inProgress: false,
  mtkUpdatedThisSession: false,
}

let installSnapshot: OtaInstallSnapshot = {
  displayState: "starting" as const,
  errorMsg: "",
  continueButtonDisabled: false,
  connected: true,
  otaStatus: null,
  otaProgress: null,
  mtkInstallStallSimulatedPercent: null,
  isVersionChange: false,
  versionChangeConverged: false,
  versionChangePhase: null,
  hotspotPhase: "downloading" as const,
  hotspotArtifactPercent: 45,
  hotspotArtifact: {kind: "mtk", index: 1, totalCount: 3, artifactPercent: 45, bytesWritten: 45, contentLength: 100},
  transport: "hotspot" as const,
}

let deviceRevision = 0
const deviceListeners = new Set<() => void>()
mock.module("../../services/OtaDeviceSession", () => ({
  otaDeviceSessionRevision: () => deviceRevision,
  subscribeOtaDeviceSession: (listener: () => void) => {
    deviceListeners.add(listener)
    return () => deviceListeners.delete(listener)
  },
}))
const otaListeners = new Set<() => void>()
const installListeners = new Set<() => void>()
const prepare = mock(() => "hotspot" as const)
const attach = mock(() => {})
const detach = mock(() => {})
const retry = mock(() => {})
let finishPromise = Promise.resolve()
const finish = mock(() => finishPromise)
const discard = mock(() => {})
const getReleaseChangelogs = mock(() => [{version: "3.1.0", markdown: "Release notes"}])
let autoChainActive = false
let completedPhoneSteps = 0
let autoChainRange: {
  fromVersion: string | null
  toVersion: string | null
  releaseVersion?: string | null
} | null = null
const beginAutoChain = mock(
  (
    _fingerprint: string,
    _approvedDowngrade: boolean,
    range: {fromVersion: string | null; toVersion: string | null; releaseVersion?: string | null},
  ) => {
    autoChainActive = true
    autoChainRange = {...range}
  },
)
const stopAutoChain = mock(() => {
  autoChainActive = false
  autoChainRange = null
})
const advanceAutoChain = mock(
  (_fingerprint: string, _isDowngrade: boolean, targetVersion: string | null, releaseVersion: string | null) => {
    if (!autoChainRange) return {advance: false as const, reason: "inactive" as const}
    if (targetVersion) autoChainRange.toVersion = targetVersion
    if (releaseVersion) autoChainRange.releaseVersion = releaseVersion
    return {advance: true as const, passCount: 2}
  },
)

const fakeOta = {
  initialize: mock(() => Promise.resolve()),
  snapshot: () => otaSnapshot,
  onSnapshot: (listener: () => void) => {
    otaListeners.add(listener)
    return () => otaListeners.delete(listener)
  },
  checkForUpdates: mock(() => Promise.resolve(currentCheckResult)),
  getReleaseChangelogs,
  clearUpdateAvailable: mock(() => {}),
  clearProgress: mock(() => {}),
  installSession: {
    prepare,
    attach,
    detach,
    retry,
    finish,
    discard,
    snapshot: () => installSnapshot,
    onSnapshot: (listener: () => void) => {
      installListeners.add(listener)
      return () => installListeners.delete(listener)
    },
  },
}

mock.module("../../facades/ota", () => ({ota: fakeOta}))
mock.module("../../services/OtaAutoChain", () => ({
  OTA_AUTO_CHAIN_RECONNECT_TIMEOUT_MS: 120_000,
  beginOtaAutoChain: beginAutoChain,
  clearOtaAutoChainReconnectWait: mock(() => {}),
  isOtaAutoChainActive: () => autoChainActive,
  otaAutoChainCompletedPhoneSteps: () => completedPhoneSteps,
  otaAutoChainFingerprint: () => "fingerprint",
  otaAutoChainReleaseRange: () => (autoChainRange ? {...autoChainRange} : null),
  otaAutoChainReconnectWaitRemaining: () => null,
  stopOtaAutoChain: stopAutoChain,
  tryAdvanceOtaAutoChain: advanceAutoChain,
}))
mock.module("../../services/OtaErrorMapping", () => ({
  BES_INSTALL_RESTART_MESSAGE: "Restart the glasses",
  OTA_ERROR_BES_RESTART_REQUIRED_COPY_KEY: "ota:errorBesRestartRequired",
  getOtaErrorMessage: (error?: string | null) => (error ? `mapped:${error}` : "Install failed"),
  otaErrorCopyKey: (error?: string | null) => (error ? `ota:key:${error}` : "ota:errorGeneric"),
  shouldRequireGlassesRebootForBesFailure: () => false,
  shouldShowChangeWifiForOtaDownloadFailure: (status: {status?: string; phase?: string} | null) =>
    status?.status === "failed" && status.phase === "download",
}))

const {useMentraLiveOta} = require("../useMentraLiveOta") as typeof import("../useMentraLiveOta")

let latestController: ReturnType<typeof useMentraLiveOta>
let renderedScreens: string[] = []

const onFinished = mock(() => {})

function Probe({initialPage = "progress"}: {initialPage?: "check" | "progress"}) {
  latestController = useMentraLiveOta({initialPage, initializeRuntime: false, onFinished})
  renderedScreens.push(latestController.state.screen)
  return null
}

async function renderProbe(initialPage: "check" | "progress" = "progress") {
  let renderer: TestRenderer.ReactTestRenderer
  await act(async () => {
    renderer = TestRenderer.create(<Probe initialPage={initialPage} />)
  })
  return renderer!
}

describe("useMentraLiveOta", () => {
  beforeEach(() => {
    deviceRevision = 0
    deviceListeners.clear()
    otaListeners.clear()
    installListeners.clear()
    prepare.mockClear()
    attach.mockClear()
    detach.mockClear()
    retry.mockClear()
    finish.mockClear()
    discard.mockClear()
    getReleaseChangelogs.mockClear()
    getReleaseChangelogs.mockImplementation(() => [{version: "3.1.0", markdown: "Release notes"}])
    fakeOta.checkForUpdates.mockReset().mockImplementation(() => Promise.resolve(currentCheckResult))
    beginAutoChain.mockClear()
    stopAutoChain.mockClear()
    advanceAutoChain.mockClear()
    renderedScreens = []
    autoChainActive = false
    completedPhoneSteps = 0
    autoChainRange = null
    currentCheckResult = checkResult
    otaSnapshot = {...otaSnapshot, appVersion: "3.0.0", connected: true, ready: true}
    finishPromise = Promise.resolve()
    installSnapshot = {
      displayState: "starting",
      errorMsg: "",
      continueButtonDisabled: false,
      connected: true,
      otaStatus: null,
      otaProgress: null,
      mtkInstallStallSimulatedPercent: null,
      isVersionChange: false,
      versionChangeConverged: false,
      versionChangePhase: null,
      hotspotPhase: "downloading",
      hotspotArtifactPercent: 45,
      hotspotArtifact: {
        kind: "mtk",
        index: 1,
        totalCount: 3,
        artifactPercent: 45,
        bytesWritten: 45,
        contentLength: 100,
      },
      transport: "hotspot",
    }
  })

  test("reports no artifact while runtime initialization is pending", async () => {
    fakeOta.initialize.mockImplementationOnce(() => new Promise<void>(() => {}))
    function InitializingProbe() {
      latestController = useMentraLiveOta({initializeRuntime: true})
      return null
    }
    let renderer: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(<InitializingProbe />)
    })
    expect(latestController.state.screen).toBe("initializing")
    expect(latestController.state.hotspotArtifact).toBeNull()
    await act(async () => renderer!.unmount())
  })

  test("projects hotspot staging and unified install progress without exposing stores", async () => {
    const renderer = await renderProbe()
    expect(attach).toHaveBeenCalledTimes(1)
    expect(latestController.state).toMatchObject({
      screen: "preparing_hotspot",
      transport: "hotspot",
      hotspotPhase: "downloading",
      hotspotArtifactPercent: 45,
    })
    expect(latestController.state.hotspotArtifact).toEqual({kind: "mtk", index: 1, totalCount: 3})

    installSnapshot = {
      ...installSnapshot,
      displayState: "updating",
      hotspotPhase: "serving",
      otaStatus: {
        sessionId: "session",
        totalSteps: 3,
        currentStep: 2,
        stepType: "mtk",
        phase: "install",
        stepPercent: 50,
        overallPercent: 60,
        status: "in_progress",
      },
    }
    await act(async () => {
      installListeners.forEach((listener) => listener())
    })

    expect(latestController.state).toMatchObject({
      screen: "updating",
      phase: "install",
      step: "mtk",
      currentStep: 2,
      totalSteps: 3,
      progress: 60,
    })
    await act(async () => renderer.unmount())
  })

  test("numbers the system update after a phone-run Live 2 BES as step 2 of 2", async () => {
    const renderer = await renderProbe()
    const glassesStatus = {
      sessionId: "session",
      totalSteps: 1,
      currentStep: 1,
      stepType: "mtk" as const,
      phase: "install" as const,
      stepPercent: 40,
      overallPercent: 40,
      status: "in_progress" as const,
    }
    // BES over the phone's BLE: it carries its own place (1 of 2) and is never renumbered.
    completedPhoneSteps = 1
    installSnapshot = {
      ...installSnapshot,
      displayState: "updating",
      otaStatus: {...glassesStatus, sessionId: "phone-ble-bes", stepType: "bes", totalSteps: 2, overallPercent: 30},
    }
    await act(async () => installListeners.forEach((listener) => listener()))
    expect(latestController.state).toMatchObject({currentStep: 1, totalSteps: 2, progress: 30})

    // The glasses' own session counts only itself; the phone's finished BES step comes first.
    installSnapshot = {...installSnapshot, otaStatus: glassesStatus}
    await act(async () => installListeners.forEach((listener) => listener()))
    expect(latestController.state).toMatchObject({step: "mtk", currentStep: 2, totalSteps: 2, progress: 70})

    // Without a phone step (any other glasses, or no chain) the glasses' numbering stands.
    completedPhoneSteps = 0
    installSnapshot = {...installSnapshot, otaStatus: {...glassesStatus}}
    await act(async () => installListeners.forEach((listener) => listener()))
    expect(latestController.state).toMatchObject({currentStep: 1, totalSteps: 1, progress: 40})
    await act(async () => renderer.unmount())
  })

  test("numbers the system file the phone fetches after a phone-run Live 2 BES as file 2 of 2", async () => {
    const renderer = await renderProbe()
    const systemFile = {
      kind: "mtk" as const,
      index: 0,
      totalCount: 1,
      artifactPercent: 10,
      bytesWritten: 10,
      contentLength: 100,
    }
    installSnapshot = {
      ...installSnapshot,
      displayState: "starting",
      hotspotPhase: "downloading",
      hotspotArtifactPercent: 10,
      hotspotArtifact: systemFile,
    }
    completedPhoneSteps = 1
    await act(async () => installListeners.forEach((listener) => listener()))
    expect(latestController.state.hotspotArtifact).toEqual({kind: "mtk", index: 1, totalCount: 2})

    // Without a phone step the download plan's own numbering stands.
    completedPhoneSteps = 0
    installSnapshot = {...installSnapshot, hotspotArtifact: {...systemFile}}
    await act(async () => installListeners.forEach((listener) => listener()))
    expect(latestController.state.hotspotArtifact).toEqual({kind: "mtk", index: 0, totalCount: 1})
    await act(async () => renderer.unmount())
  })

  test("routes retry through the existing install coordinator", async () => {
    const renderer = await renderProbe()
    installSnapshot = {...installSnapshot, displayState: "failed", errorMsg: "Network lost"}
    await act(async () => {
      installListeners.forEach((listener) => listener())
    })

    expect(latestController.state).toMatchObject({
      screen: "failed",
      canRetry: true,
      // Phone-side watchdog copy is English-only: no copy key, and no glasses code to show.
      error: {code: "install_failed", message: "Network lost", copyKey: null, glassesCode: null},
    })
    latestController.retryInstall()
    expect(retry).toHaveBeenCalledTimes(1)
    await act(async () => renderer.unmount())
  })

  test("offers only Retry after a required update fails", async () => {
    onFinished.mockClear()
    const renderer = await renderProbe()
    installSnapshot = {...installSnapshot, displayState: "failed", errorMsg: "Network lost"}
    await act(async () => {
      installListeners.forEach((listener) => listener())
    })

    expect(latestController.state).toMatchObject({
      screen: "failed",
      updateRequired: true,
      canRetry: true,
      canFinish: false,
      canDismiss: false,
    })
    await act(async () => latestController.dismiss())
    expect(finish).not.toHaveBeenCalled()
    expect(onFinished).not.toHaveBeenCalled()
    await act(async () => renderer.unmount())
  })

  test("lets a failed optional update be left as its offer's Later does, ending an approved chain", async () => {
    onFinished.mockClear()
    currentCheckResult = {...checkResult, isRequired: false}
    const renderer = await renderProbe("check")
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_150))
    })
    expect(latestController.state).toMatchObject({screen: "update_available", canDismiss: true})
    await act(async () => latestController.install())
    autoChainActive = true
    installSnapshot = {...installSnapshot, displayState: "failed", errorMsg: "Network lost"}
    await act(async () => {
      installListeners.forEach((listener) => listener())
    })

    expect(latestController.state).toMatchObject({
      screen: "failed",
      updateRequired: false,
      canRetry: true,
      canFinish: false,
      canDismiss: true,
    })
    stopAutoChain.mockClear()
    await act(async () => latestController.dismiss())
    expect(stopAutoChain).toHaveBeenCalledTimes(1)
    expect(finish).toHaveBeenCalledTimes(1)
    expect(onFinished).toHaveBeenCalledTimes(1)
    await act(async () => renderer.unmount())
  })

  test("a failed check offers Retry, and leaving it is for developers only", async () => {
    currentCheckResult = {...checkResult, hasCheckCompleted: false, checkFailureReason: "network"}
    const renderer = await renderProbe("check")
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_150))
    })
    expect(latestController.state).toMatchObject({screen: "check_failed", canRetry: true, canFinish: false})
    await act(async () => renderer.unmount())
  })

  test("after an update, keeps checking through a network outage and finishes once it returns", async () => {
    autoChainActive = true
    autoChainRange = {fromVersion: "3.4.0", toVersion: "3.5.0", releaseVersion: "3.5.0"}
    const offline = {...checkResult, hasCheckCompleted: false, checkFailureReason: "network" as const}
    fakeOta.checkForUpdates
      .mockImplementationOnce(() => Promise.resolve(offline))
      .mockImplementationOnce(() => Promise.resolve(offline))
      .mockImplementationOnce(() => Promise.resolve(offline))
      .mockImplementationOnce(() => Promise.resolve({...checkResult, updateAvailable: false}))
    const renderer = await renderProbe("check")
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5_300))
    })
    expect(latestController.state).toMatchObject({screen: "check_failed", canRetry: true})
    expect(stopAutoChain).not.toHaveBeenCalled()
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 11_000))
    })
    expect(fakeOta.checkForUpdates).toHaveBeenCalledTimes(4)
    expect(latestController.state.screen).toBe("up_to_date")
    await act(async () => renderer.unmount())
  }, 20_000)

  test("after an outage, an update found before the Wi-Fi status is known leaves the failure", async () => {
    autoChainActive = true
    autoChainRange = {fromVersion: "3.4.0", toVersion: "3.5.0", releaseVersion: "3.5.0"}
    otaSnapshot = {...otaSnapshot, hotspotOtaVersion: 0, wifiStatusKnown: false}
    const offline = {...checkResult, hasCheckCompleted: false, checkFailureReason: "network" as const}
    fakeOta.checkForUpdates
      .mockImplementationOnce(() => Promise.resolve(offline))
      .mockImplementationOnce(() => Promise.resolve(offline))
      .mockImplementationOnce(() => Promise.resolve(checkResult))
    const renderer = await renderProbe("check")
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5_300))
    })
    expect(latestController.state.screen).toBe("check_failed")
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5_500))
    })
    expect(fakeOta.checkForUpdates).toHaveBeenCalledTimes(3)
    expect(latestController.state.screen).not.toBe("check_failed")
    await act(async () => renderer.unmount())
    otaSnapshot = {...otaSnapshot, hotspotOtaVersion: 1, wifiStatusKnown: true}
  }, 20_000)

  test("maps a glasses failure code to copy and keeps the raw code for support", async () => {
    const renderer = await renderProbe()
    installSnapshot = {
      ...installSnapshot,
      displayState: "failed",
      errorMsg: "",
      otaStatus: {
        sessionId: "s1",
        totalSteps: 1,
        currentStep: 1,
        stepType: "apk",
        phase: "install",
        stepPercent: 0,
        overallPercent: 0,
        status: "failed",
        error: "downgrade_handoff_failed",
      },
    }
    await act(async () => {
      installListeners.forEach((listener) => listener())
    })

    expect(latestController.state).toMatchObject({
      screen: "failed",
      canRetry: true,
      error: {
        code: "install_failed",
        message: "mapped:downgrade_handoff_failed",
        copyKey: "ota:key:downgrade_handoff_failed",
        glassesCode: "downgrade_handoff_failed",
      },
    })
    await act(async () => renderer.unmount())
  })

  test("logs the glasses code the failure screen replaces with copy", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    const renderer = await renderProbe()
    installSnapshot = {
      ...installSnapshot,
      displayState: "failed",
      errorMsg: "",
      otaStatus: {
        sessionId: "s1",
        totalSteps: 2,
        currentStep: 2,
        stepType: "bes",
        phase: "install",
        stepPercent: 0,
        overallPercent: 0,
        status: "failed",
        error: "bes_not_started",
      },
    }
    await act(async () => {
      installListeners.forEach((listener) => listener())
    })

    expect(latestController.state).toMatchObject({
      screen: "failed",
      canRetry: true,
      error: {glassesCode: "bes_not_started", copyKey: "ota:key:bes_not_started"},
    })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("hides glasses code bes_not_started"))
    warn.mockRestore()
    await act(async () => renderer.unmount())
  })

  test("does not let a host finish while glasses are still restarting", async () => {
    autoChainActive = true
    autoChainRange = {
      fromVersion: "3.0.0",
      toVersion: "3.1.0-dev.8",
      releaseVersion: "3.1.0-dev.8",
    }
    installSnapshot = {...installSnapshot, connected: false, displayState: "restarting"}
    const renderer = await renderProbe()

    expect(latestController.state).toMatchObject({screen: "restarting", canFinish: false})
    await act(async () => {
      await latestController.finish()
    })

    expect(finish).not.toHaveBeenCalled()
    expect(stopAutoChain).not.toHaveBeenCalled()
    expect(latestController.state.screen).toBe("restarting")
    await act(async () => renderer.unmount())
  })

  test("treats an active pass completion as a continuation check", async () => {
    const renderer = await renderProbe("check")
    expect(latestController.state.hotspotArtifact).toBeNull()
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_150))
    })
    expect(latestController.state.screen).toBe("update_available")
    expect(latestController.state.releaseTransition).toEqual({
      fromVersion: "3.0.0",
      toVersion: "3.1.0-dev.8",
    })

    await act(async () => {
      latestController.install()
    })
    installSnapshot = {...installSnapshot, displayState: "complete"}
    await act(async () => {
      installListeners.forEach((listener) => listener())
    })

    expect(latestController.state.screen).toBe("finishing")
    expect(latestController.state.releaseTransition).toEqual({
      fromVersion: "3.0.0",
      toVersion: "3.1.0-dev.8",
    })
    expect(latestController.state.changelogs).toEqual([])
    expect(latestController.state.canFinish).toBe(false)
    expect(getReleaseChangelogs).not.toHaveBeenCalled()
    await act(async () => renderer.unmount())
  })

  test("keeps one version check in flight across connection snapshot updates", async () => {
    let resolveCheck!: (result: OtaCheckCurrentGlassesResult) => void
    fakeOta.checkForUpdates.mockImplementationOnce(
      () =>
        new Promise<OtaCheckCurrentGlassesResult>((resolve) => {
          resolveCheck = resolve
        }),
    )
    otaSnapshot = {...otaSnapshot, connected: true, ready: true, wifiStatusKnown: true}
    const renderer = await renderProbe("check")

    otaSnapshot = {...otaSnapshot, ready: false, wifiStatusKnown: false}
    await act(async () => otaListeners.forEach((listener) => listener()))
    otaSnapshot = {...otaSnapshot, ready: true, wifiStatusKnown: true}
    await act(async () => otaListeners.forEach((listener) => listener()))

    expect(fakeOta.checkForUpdates).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveCheck(checkResult)
      await new Promise((resolve) => setTimeout(resolve, 1_150))
    })

    expect(fakeOta.checkForUpdates).toHaveBeenCalledTimes(1)
    expect(latestController.state.screen).toBe("update_available")
    await act(async () => renderer.unmount())
  })

  test("keeps the release range across a progress-screen remount", async () => {
    const checkRenderer = await renderProbe("check")
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_150))
    })
    await act(async () => latestController.install())
    await act(async () => checkRenderer.unmount())

    installSnapshot = {...installSnapshot, displayState: "complete"}
    const progressRenderer = await renderProbe("progress")
    expect(latestController.state.screen).toBe("finishing")
    expect(latestController.state.releaseTransition?.toVersion).toBe("3.1.0-dev.8")
    expect(latestController.state.changelogs).toEqual([])
    await act(async () => progressRenderer.unmount())
  })

  test("retains changelogs on the final up-to-date screen", async () => {
    const renderer = await renderProbe("check")
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_150))
    })
    await act(async () => latestController.install())
    currentCheckResult = {...checkResult, updateAvailable: false, updateInfo: null, updates: []}
    installSnapshot = {...installSnapshot, displayState: "complete"}
    await act(async () => {
      installListeners.forEach((listener) => listener())
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 800))
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_150))
    })

    expect(latestController.state.screen).toBe("up_to_date")
    expect(latestController.state.completedUpdate).toBe(true)
    expect(latestController.state.releaseTransition).toEqual({
      fromVersion: "3.0.0",
      toVersion: "3.1.0-dev.8",
    })
    expect(latestController.state.changelogs).toEqual([{version: "3.1.0", markdown: "Release notes"}])
    await act(async () => renderer.unmount())
  })

  test("does not invent a coordinated target for a legacy manifest", async () => {
    currentCheckResult = {...checkResult, releaseVersion: null}
    const renderer = await renderProbe("check")
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_150))
    })

    expect(latestController.state).toMatchObject({
      screen: "update_available",
      releaseTransition: null,
    })
    await act(async () => renderer.unmount())
  })

  test("keeps one approved flow open through legacy rescue and the remaining release updates", async () => {
    currentCheckResult = {...checkResult, buildNumber: "37", releaseVersion: null, updates: ["mtk", "bes"]}
    const renderer = await renderProbe("check")
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_150))
    })
    await act(async () => latestController.install())

    let resolveHandoff!: (result: OtaCheckCurrentGlassesResult) => void
    fakeOta.checkForUpdates.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveHandoff = resolve
        }),
    )
    installSnapshot = {...installSnapshot, displayState: "complete"}
    await act(async () => installListeners.forEach((listener) => listener()))
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 800))
    })
    expect(fakeOta.checkForUpdates).toHaveBeenLastCalledWith(
      expect.objectContaining({waitForLegacyMigrationMs: 120_000}),
    )
    expect(latestController.state.screen).toBe("finishing")
    expect(latestController.state.completedUpdate).toBe(false)
    expect(latestController.state.canFinish).toBe(false)

    // The check remains pending while the legacy client hands off. ASG 39 then
    // selects the release pin, revealing the remaining APK and BES updates.
    installSnapshot = {...installSnapshot, displayState: "updating"}
    await act(async () => {
      installListeners.forEach((listener) => listener())
      resolveHandoff({...checkResult, buildNumber: "39", updates: ["apk", "bes"]})
      await new Promise((resolve) => setTimeout(resolve, 1_150))
    })
    expect(latestController.state.screen).toBe("updating")
    expect(prepare).toHaveBeenCalledTimes(2)
    expect(beginAutoChain).toHaveBeenCalledTimes(1)
    expect(stopAutoChain).not.toHaveBeenCalled()
    expect(renderedScreens).not.toContain("complete")
    expect(renderedScreens).not.toContain("up_to_date")

    currentCheckResult = {
      ...checkResult,
      buildNumber: "301010001",
      updateAvailable: false,
      updateInfo: null,
      updates: [],
    }
    installSnapshot = {...installSnapshot, displayState: "complete"}
    await act(async () => installListeners.forEach((listener) => listener()))
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 800))
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_150))
    })
    expect(latestController.state).toMatchObject({screen: "up_to_date", completedUpdate: true})
    expect(stopAutoChain).toHaveBeenCalledTimes(1)
    await act(async () => renderer.unmount())
  }, 10_000)

  test("retains release verification on Retry after a legacy handoff timeout", async () => {
    autoChainActive = true
    currentCheckResult = {...checkResult, hasCheckCompleted: false, checkFailureReason: "version_info"}
    const renderer = await renderProbe("check")
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_150))
    })
    expect(latestController.state).toMatchObject({screen: "check_failed", completedUpdate: false, canRetry: true})
    expect(latestController.state.error).toMatchObject({
      copyKey: "ota:versionInfoFailedMessage",
      message: "Couldn't read the glasses software versions. Keep the glasses connected and try again.",
    })
    expect(stopAutoChain).not.toHaveBeenCalled()
    await act(async () => latestController.retryCheck())
    expect(fakeOta.checkForUpdates).toHaveBeenLastCalledWith(
      expect.objectContaining({waitForLegacyMigrationMs: 120_000}),
    )
    await act(async () => renderer.unmount())
  })

  test("reports completed session independently of an optional release label", async () => {
    currentCheckResult = {...checkResult, releaseVersion: null}
    const renderer = await renderProbe("check")
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_150))
    })
    await act(async () => latestController.install())
    currentCheckResult = {...checkResult, updateAvailable: false, updateInfo: null, updates: [], releaseVersion: null}
    installSnapshot = {...installSnapshot, displayState: "complete"}
    await act(async () => {
      installListeners.forEach((listener) => listener())
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 800))
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_150))
    })

    expect(latestController.state).toMatchObject({
      screen: "up_to_date",
      completedUpdate: true,
      releaseTransition: null,
    })
    await act(async () => renderer.unmount())
  })

  test("falls back to target notes when legacy glasses report a numeric version", async () => {
    otaSnapshot = {...otaSnapshot, appVersion: "40"}
    getReleaseChangelogs.mockImplementation((fromVersion) => {
      if (fromVersion === "40") throw new Error("legacy version is not coordinated semver")
      return [{version: "3.1.0", markdown: "Release notes"}]
    })
    const renderer = await renderProbe("check")
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_150))
    })
    await act(async () => latestController.install())
    currentCheckResult = {...checkResult, updateAvailable: false, updateInfo: null, updates: []}
    installSnapshot = {...installSnapshot, displayState: "complete"}
    await act(async () => {
      installListeners.forEach((listener) => listener())
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 800))
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_150))
    })

    expect(getReleaseChangelogs).toHaveBeenCalledWith("40", "3.1.0-dev.8")
    expect(getReleaseChangelogs).toHaveBeenCalledWith(null, "3.1.0-dev.8")
    expect(latestController.state).toMatchObject({
      screen: "up_to_date",
      changelogs: [{version: "3.1.0", markdown: "Release notes"}],
    })
    await act(async () => renderer.unmount())
  })

  test("offers Wi-Fi setup after download failure only for glasses without hotspot OTA", async () => {
    otaSnapshot = {...otaSnapshot, hotspotOtaVersion: 1}
    installSnapshot = {
      ...installSnapshot,
      displayState: "failed",
      errorMsg: "",
      otaStatus: {
        sessionId: "s1",
        status: "failed",
        phase: "download",
        stepType: "apk",
        stepPercent: 0,
        overallPercent: 0,
        currentStep: 1,
        totalSteps: 1,
        error: "NO_INTERNET",
      },
    }
    const renderer = await renderProbe()
    expect(latestController.state.canOpenWifiSetup).toBe(false)
    otaSnapshot = {...otaSnapshot, hotspotOtaVersion: 0}
    installSnapshot = {...installSnapshot, transport: "wifi"}
    await act(async () => {
      otaListeners.forEach((listener) => listener())
    })
    expect(latestController.state.canOpenWifiSetup).toBe(true)
    await act(async () => renderer.unmount())
  })

  test("allows hotspot install before Wi-Fi status arrives", async () => {
    otaSnapshot = {...otaSnapshot, hotspotOtaVersion: 1, wifiConnected: true, wifiStatusKnown: false}
    const renderer = await renderProbe("check")
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_150))
    })
    expect(latestController.state.canInstall).toBe(true)
    expect(latestController.state.transport).toBe("hotspot")
    await act(async () => latestController.install())
    expect(prepare).toHaveBeenCalledWith(currentCheckResult)
    await act(async () => renderer.unmount())
  })

  test("clears approved continuation when explicitly leaving the check page", async () => {
    autoChainActive = true
    otaSnapshot = {...otaSnapshot, hotspotOtaVersion: 0, wifiConnected: false, wifiStatusKnown: true}
    const renderer = await renderProbe("check")
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_150))
    })
    expect(latestController.state.screen).toBe("wifi_required")
    await act(async () => latestController.finish())
    expect(stopAutoChain).toHaveBeenCalledTimes(1)
    expect(autoChainActive).toBe(false)
    await act(async () => renderer.unmount())
  })

  test("keeps finishing visible until Wi-Fi status can resume an approved session", async () => {
    autoChainActive = true
    autoChainRange = {
      fromVersion: "3.0.0",
      toVersion: "3.1.0-dev.8",
      releaseVersion: "3.1.0-dev.8",
    }
    otaSnapshot = {...otaSnapshot, hotspotOtaVersion: 0, wifiConnected: false, wifiStatusKnown: false}
    const renderer = await renderProbe("check")
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_150))
    })

    expect(latestController.state.screen).toBe("finishing")
    expect(renderedScreens).not.toContain("update_available")
    expect(stopAutoChain).not.toHaveBeenCalled()
    expect(advanceAutoChain).not.toHaveBeenCalled()

    otaSnapshot = {...otaSnapshot, wifiStatusKnown: true}
    await act(async () => {
      otaListeners.forEach((listener) => listener())
    })

    expect(latestController.state).toMatchObject({
      screen: "wifi_required",
      canDismiss: false,
      releaseTransition: {fromVersion: "3.0.0", toVersion: "3.1.0-dev.8"},
    })

    otaSnapshot = {...otaSnapshot, wifiConnected: true}
    await act(async () => {
      otaListeners.forEach((listener) => listener())
    })

    expect(advanceAutoChain).toHaveBeenCalledTimes(1)
    expect(beginAutoChain).not.toHaveBeenCalled()
    expect(fakeOta.checkForUpdates).toHaveBeenCalledTimes(1)
    expect(prepare).toHaveBeenCalledWith(currentCheckResult)
    expect(latestController.state.screen).toBe("preparing_hotspot")
    await act(async () => renderer.unmount())
  })

  test("waits for the restarted ASG client to be fully ready before checking the next pass", async () => {
    autoChainActive = true
    autoChainRange = {
      fromVersion: "3.0.0",
      toVersion: "3.1.0-dev.8",
      releaseVersion: "3.1.0-dev.8",
    }
    otaSnapshot = {...otaSnapshot, connected: true, ready: false}
    const renderer = await renderProbe("check")

    expect(latestController.state.screen).toBe("finishing")
    expect(fakeOta.checkForUpdates).not.toHaveBeenCalled()

    otaSnapshot = {...otaSnapshot, ready: true}
    await act(async () => {
      otaListeners.forEach((listener) => listener())
      await new Promise((resolve) => setTimeout(resolve, 1_150))
    })

    expect(fakeOta.checkForUpdates).toHaveBeenCalledTimes(1)
    await act(async () => renderer.unmount())
  })

  test("does not check a converged APK before its new wire session becomes ready", async () => {
    autoChainActive = true
    const renderer = await renderProbe()

    // Native reports the replacement build while retaining the BLE connection,
    // with readiness pending until the returning glasses_ready resets the wire.
    otaSnapshot = {...otaSnapshot, buildNumber: "302010070", connected: true, ready: false}
    installSnapshot = {...installSnapshot, displayState: "complete", connected: true}
    await act(async () => {
      otaListeners.forEach((listener) => listener())
      installListeners.forEach((listener) => listener())
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 800))
    })

    expect(finish).toHaveBeenCalledTimes(1)
    expect(fakeOta.checkForUpdates).not.toHaveBeenCalled()
    expect(latestController.state.connected).toBe(true)
    expect(latestController.state.screen).toBe("finishing")

    otaSnapshot = {...otaSnapshot, ready: true}
    await act(async () => {
      otaListeners.forEach((listener) => listener())
      await new Promise((resolve) => setTimeout(resolve, 1_150))
    })

    expect(fakeOta.checkForUpdates).toHaveBeenCalledTimes(1)
    expect(finish).toHaveBeenCalledTimes(1)
    await act(async () => renderer.unmount())
  })

  test("keeps continuation checking visible until hotspot teardown finishes", async () => {
    autoChainActive = true
    let resolveFinish!: () => void
    finishPromise = new Promise<void>((resolve) => {
      resolveFinish = resolve
    })
    const renderer = await renderProbe()
    installSnapshot = {...installSnapshot, displayState: "complete"}
    await act(async () => {
      installListeners.forEach((listener) => listener())
    })

    expect(latestController.state.screen).toBe("finishing")
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 800))
    })

    expect(finish).toHaveBeenCalledTimes(1)
    expect(fakeOta.checkForUpdates).not.toHaveBeenCalled()
    expect(latestController.state.screen).toBe("finishing")
    const screenCountBeforeReturn = renderedScreens.length

    await act(async () => {
      resolveFinish()
      await finishPromise
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(fakeOta.checkForUpdates).toHaveBeenCalledTimes(1)
    expect(renderedScreens.slice(screenCountBeforeReturn)).not.toContain("update_available")
    await act(async () => renderer.unmount())
  })
  test("checks the new pair without retaining the failed pair's release range or approval", async () => {
    autoChainActive = true
    autoChainRange = {fromVersion: "3.3.0", toVersion: "3.2.1", releaseVersion: "3.2.1-beta.522"}
    installSnapshot = {...installSnapshot, displayState: "failed", errorMsg: "downgrade_handoff_failed"}
    const renderer = await renderProbe()
    otaSnapshot = {...otaSnapshot, appVersion: "staging.20260625", hotspotOtaVersion: 0, wifiConnected: false}
    currentCheckResult = {...checkResult, releaseVersion: "3.2.1-beta.522"}
    await act(async () => {
      deviceRevision += 1
      // The real chain lazily drops approval when its ownership revision changes.
      autoChainActive = false
      autoChainRange = null
      deviceListeners.forEach((listener) => listener())
      otaListeners.forEach((listener) => listener())
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_150))
    })
    expect(latestController.state.screen).toBe("wifi_required")
    expect(latestController.state.releaseTransition).toEqual({
      fromVersion: "staging.20260625",
      toVersion: "3.2.1-beta.522",
    })
    expect(latestController.state.completedUpdate).toBe(false)
    expect(advanceAutoChain).not.toHaveBeenCalled()
    expect(prepare).not.toHaveBeenCalled()
    expect(detach).toHaveBeenCalled()
    await act(async () => renderer.unmount())
  })

  test("ignores an old pair's deferred check and blocks its retained install callback", async () => {
    let resolveOld!: (result: OtaCheckCurrentGlassesResult) => void
    fakeOta.checkForUpdates.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOld = resolve
        }),
    )
    const renderer = await renderProbe("check")
    const oldInstall = latestController.install
    currentCheckResult = {...checkResult, releaseVersion: "new-pin"}
    otaSnapshot = {...otaSnapshot, appVersion: "new-pair"}
    await act(async () => {
      deviceRevision += 1
      deviceListeners.forEach((listener) => listener())
      otaListeners.forEach((listener) => listener())
      oldInstall()
    })
    await act(async () => {
      resolveOld({...checkResult, releaseVersion: "old-pin"})
      await new Promise((resolve) => setTimeout(resolve, 1_150))
    })
    expect(latestController.state.releaseTransition).toEqual({fromVersion: "new-pair", toVersion: "new-pin"})
    expect(prepare).not.toHaveBeenCalled()
    await act(async () => renderer.unmount())
  })
})
