import React from "react"
import {Platform} from "react-native"
import {render} from "@testing-library/react-native"

import {MentraLiveOtaFlow} from "../../../../modules/engine/src/react/MentraLiveOtaFlow"
import * as otaHook from "../../../../modules/engine/src/react/useMentraLiveOta"

const baseState: otaHook.MentraLiveOtaState = {
  screen: "preparing_hotspot",
  connected: true,
  glassesPackageName: null,
  batteryLevel: 80,
  transport: "hotspot",
  updateRequired: true,
  versionChange: false,
  versionChangeConverged: false,
  versionChangePhase: null,
  wifiConnected: false,
  wifiStatusKnown: true,
  hotspotSupported: true,
  hotspotPhase: "downloading",
  hotspotArtifactPercent: 100,
  phase: null,
  step: null,
  currentStep: null,
  totalSteps: null,
  progress: null,
  installingApkOnly: false,
  firmwareRestarting: false,
  error: null,
  canInstall: false,
  canRetry: false,
  canFinish: false,
  canDismiss: false,
  canDiscard: false,
  canOpenWifiSetup: false,
  continueDisabled: false,
  completedUpdate: false,
  releaseTransition: null,
  changelogs: [],
}

let state: otaHook.MentraLiveOtaState
beforeEach(() => {
  state = {...baseState}
  jest.spyOn(otaHook, "useMentraLiveOta").mockImplementation(() => ({
    state,
    check: jest.fn(),
    retryCheck: jest.fn(),
    install: jest.fn(),
    retryInstall: jest.fn(),
    finish: jest.fn(),
    dismiss: jest.fn(),
    discard: jest.fn(),
    openWifiSetup: jest.fn(),
  }))
})
afterEach(() => jest.restoreAllMocks())
const flow = () => <MentraLiveOtaFlow onFinished={jest.fn()} onOpenWifiSetup={jest.fn()} />

test.each([
  ["ota:errorPhoneInternet", "Your phone could not connect to the internet. Check its connection and try again."],
  ["ota:errorPhoneDownload", "The update could not be downloaded to your phone. Please try again."],
  ["ota:errorPhoneStorage", "There is not enough space on your phone for the update. Free up space and try again."],
  ["ota:errorInstallFailed", "The update could not be installed on your glasses. Please try again."],
  ["ota:errorGeneric", "Something went wrong. Please try again."],
])("renders plain failure copy for %s without a technical code", (copyKey, message) => {
  state = {
    ...baseState,
    screen: "failed",
    canRetry: true,
    error: {code: "install_failed", message, copyKey, glassesCode: "private_native_code"},
  }
  const screen = render(flow())
  expect(screen.getByText(message)).toBeDefined()
  expect(screen.queryByTestId("ota-error-code")).toBeNull()
  expect(screen.queryByText("private_native_code")).toBeNull()
})

test("uses the host translation for a classified phone failure", () => {
  state = {
    ...baseState,
    screen: "failed",
    error: {code: "install_failed", message: "English fallback", copyKey: "ota:errorPhoneDownload"},
  }
  const screen = render(
    <MentraLiveOtaFlow
      onFinished={jest.fn()}
      onOpenWifiSetup={jest.fn()}
      translate={(key) => (key === "ota:errorPhoneDownload" ? "Translated download failure" : key)}
    />,
  )
  expect(screen.getByText("Translated download failure")).toBeDefined()
  expect(screen.queryByText("English fallback")).toBeNull()
})

test("identifies each phone download when its percentage starts over", () => {
  state.hotspotArtifact = {kind: "apk", index: 0, totalCount: 3}
  const screen = render(flow())
  expect(screen.getByText("Downloading update to phone…")).toBeDefined()
  expect(screen.getByText("File 1 of 3 · Glasses software")).toBeDefined()
  expect(screen.getByText("100%")).toBeDefined()

  state = {...state, hotspotArtifact: {kind: "mtk", index: 1, totalCount: 3}, hotspotArtifactPercent: null}
  screen.rerender(flow())
  expect(screen.getByText("File 2 of 3 · System firmware")).toBeDefined()
  expect(screen.queryByText("100%")).toBeNull()
  expect(screen.queryByText("0%")).toBeNull()

  state = {...state, hotspotArtifact: {kind: "bes", index: 2, totalCount: 3}, hotspotArtifactPercent: 5}
  screen.rerender(flow())
  expect(screen.getByText("File 3 of 3 · Bluetooth firmware")).toBeDefined()
  expect(screen.getByText("5%")).toBeDefined()
})

test.each([
  ["starting_hotspot", "Starting glasses hotspot…"],
  ["joining_hotspot", "Connecting phone to glasses…"],
  ["serving", "Starting update…"],
] as const)("labels %s and hides the previous download's progress", (phase, title) => {
  state.hotspotPhase = phase
  state.hotspotArtifact = {kind: "apk", index: 0, totalCount: 1}
  const screen = render(flow())
  expect(screen.getByText(title)).toBeDefined()
  expect(screen.queryByText("100%")).toBeNull()
  expect(screen.queryByText("File 1 of 1 · Glasses software")).toBeNull()
})

test("asks iOS users to check phone Wi-Fi while joining, which Android checks before the update", () => {
  const os = Object.getOwnPropertyDescriptor(Platform, "OS")!
  state.hotspotPhase = "joining_hotspot"
  try {
    Object.defineProperty(Platform, "OS", {configurable: true, get: () => "ios"})
    const screen = render(flow())
    expect(screen.getByText("Make sure your phone’s Wi-Fi is on.")).toBeDefined()

    Object.defineProperty(Platform, "OS", {configurable: true, get: () => "android"})
    screen.rerender(flow())
    expect(screen.queryByText("Make sure your phone’s Wi-Fi is on.")).toBeNull()
  } finally {
    Object.defineProperty(Platform, "OS", os)
  }
})

test.each([
  ["apk", "Glasses software"],
  ["mtk", "System firmware"],
  ["bes", "Bluetooth firmware"],
] as const)("distinguishes %s transfer from installation", (step, component) => {
  state = {
    ...state,
    screen: "updating",
    phase: "download",
    step,
    currentStep: 2,
    totalSteps: 3,
    parts: [{kind: step, state: "active", phase: "download", percent: 60}],
  }
  const screen = render(flow())
  expect(screen.getByText("Transferring update to glasses…")).toBeDefined()
  expect(screen.getByText(component)).toBeDefined()
  expect(screen.getByText("60%")).toBeDefined()

  state = {
    ...state,
    phase: "install",
    parts: [{kind: step, state: "active", phase: "install", percent: 20}],
  }
  screen.rerender(flow())
  expect(screen.getByText("Installing update on glasses…")).toBeDefined()
  expect(screen.getByText("20%")).toBeDefined()
  expect(screen.queryByText("Transferring update to glasses…")).toBeNull()
})

test("shows a row per part, moving together, and no overall bar", () => {
  state = {
    ...state,
    screen: "updating",
    phase: "install",
    step: "mtk",
    progress: 55,
    parts: [
      {kind: "mtk", state: "active", phase: "install", percent: 80},
      {kind: "bes", state: "active", phase: "install", percent: 30},
    ],
  }
  const screen = render(flow())
  expect(screen.queryByTestId("ota-overall-progress")).toBeNull()
  expect(screen.queryByText("55%")).toBeNull()
  expect(screen.getByText("System firmware")).toBeDefined()
  expect(screen.getByText("80%")).toBeDefined()
  expect(screen.getByText("Bluetooth firmware")).toBeDefined()
  expect(screen.getByText("30%")).toBeDefined()

  state = {
    ...state,
    parts: [
      {kind: "apk", state: "done", phase: null, percent: null},
      {kind: "mtk", state: "active", phase: "download", percent: null},
      {kind: "bes", state: "waiting", phase: null, percent: null},
    ],
  }
  screen.rerender(flow())
  expect(screen.getByText("✓ Done")).toBeDefined()
  expect(screen.getByText("Installing…")).toBeDefined()
  expect(screen.getByText("Waiting")).toBeDefined()
})

test("shows the phone's download of a part it gets ready", () => {
  state = {
    ...state,
    screen: "updating",
    phase: "download",
    step: "mtk",
    parts: [
      {
        kind: "mtk",
        state: "active",
        phase: "prepare",
        percent: 40,
        phoneDownload: {bytesWritten: 163_400_000, contentLength: 408_500_000},
      },
      {kind: "bes", state: "active", phase: "install", percent: 30},
    ],
  }
  const screen = render(flow())
  expect(screen.getByText("To phone: 163/409 MB")).toBeDefined()

  state = {...state, parts: [{kind: "mtk", state: "active", phase: "prepare", percent: null}]}
  screen.rerender(flow())
  expect(screen.getByText("Getting ready…")).toBeDefined()
})

test("names the part that failed", () => {
  state = {
    ...state,
    screen: "failed",
    error: {code: "install_failed", message: "BES update over Bluetooth failed: x", copyKey: null},
    parts: [
      {kind: "mtk", state: "active", phase: "install", percent: 40},
      {kind: "bes", state: "failed", phase: null, percent: null},
    ],
  }
  const screen = render(flow())
  expect(screen.getByText("Bluetooth firmware")).toBeDefined()
  expect(screen.getByText("Failed")).toBeDefined()
})

test("keeps APK-only installation indeterminate", () => {
  state = {...state, screen: "updating", phase: "install", step: "apk", installingApkOnly: true, progress: 0}
  const screen = render(flow())
  expect(screen.getByText("Installing update on glasses…")).toBeDefined()
  expect(screen.queryByText("0%")).toBeNull()
})

test("keeps the direct Wi-Fi download label", () => {
  state = {...state, screen: "updating", transport: "wifi", phase: "download", step: "apk", progress: 50}
  expect(render(flow()).getByText("Downloading…")).toBeDefined()
})

test.each(["starting", "preparing_hotspot", "updating", "restarting", "verifying", "complete", "failed"] as const)(
  "omits the transport header during %s for either transport",
  (screenName) => {
    state = {...state, screen: screenName, transport: "hotspot", wifiConnected: true}
    const screen = render(flow())
    expect(screen.queryByText("Using glasses hotspot")).toBeNull()
    expect(screen.queryByTestId("ota.transport.wifi")).toBeNull()

    state = {...state, transport: "wifi", wifiConnected: false}
    screen.rerender(flow())
    expect(screen.queryByText("Using Wi-Fi")).toBeNull()
    expect(screen.queryByTestId("ota.transport.hotspot")).toBeNull()
  },
)

test("does not present a predicted or unknown transport as an active installation", () => {
  state = {...state, screen: "update_available", transport: "wifi"}
  const screen = render(flow())
  expect(screen.queryByTestId("ota.transport.wifi")).toBeNull()

  state = {...state, screen: "updating", transport: null}
  screen.rerender(flow())
  expect(screen.queryByText("Using Wi-Fi")).toBeNull()
  expect(screen.queryByText("Using glasses hotspot")).toBeNull()
})
