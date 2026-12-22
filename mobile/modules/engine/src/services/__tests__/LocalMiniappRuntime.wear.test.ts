import {expect, test} from "bun:test"
import {readFileSync} from "node:fs"

// The real SUBSCRIBE snapshot and event fan-out for session.glasses.onWearState, without the
// runtime's native imports: subscribing to glasses_wear gets the current value at once (no
// permission needed), and later changes reach the subscriber.
const source = readFileSync(new URL("../LocalMiniappRuntime.ts", import.meta.url), "utf8")
function method(name: string): string {
  const start = source.search(new RegExp(`^  (?:private|public) ${name}\\(`, "m"))
  if (start < 0) throw new Error(`Missing method ${name}`)
  const rest = source.slice(start)
  return rest.slice(0, rest.search(/^ {2}}$/m) + 3)
}
const tiers = source.slice(source.indexOf("const LOCATION_RATE_PRIORITY ="), source.indexOf("const LOG_TAG ="))
const code = new Bun.Transpiler({loader: "ts"}).transformSync(
  `${tiers}; class Host {
    ${[
      "replaceStreamSubscribers",
      "getButtonPressSubscribers",
      "handleSubscribe",
      "emitInitialSnapshots",
      "forwardEvent",
      "normalizeStreamType",
    ]
      .map(method)
      .join("\n")}
  }`,
)

type Store = {connection: {state: string}; wearState: string; wearSettings: unknown}
let store: Store
const isGlassesConnected = (c: {state: string}) => c.state === "connected"
// The real derivation shared with DeviceEventRouter's forward.
const miniappWear = new Bun.Transpiler({loader: "ts"}).transformSync(
  readFileSync(new URL("../MiniappWear.ts", import.meta.url), "utf8")
    .replace(/^import .*$/gm, "")
    .replace(/^export /gm, ""),
)
const miniappWearData = new Function("isGlassesConnected", `${miniappWear}; return miniappWearData`)(isGlassesConnected)

const noop = () => {}
const Host = new Function(
  "MiniappStreamType",
  "MiniappResponseType",
  "MiniappErrorCode",
  "isFeatureEnabled",
  "addStreamProcessing",
  "transcriptionRegistrations",
  "speechProcessingDisabled",
  "logPermissionNotDeclared",
  "cloudClientService",
  "useGlassesStore",
  "isGlassesConnected",
  "miniappWearData",
  "phonePhotoCoordinator",
  "LOG_TAG",
  `${code}; return Host`,
)(
  {
    BUTTON_PRESS: "button_press",
    TRANSCRIPTION_MODEL_STATUS: "transcription_model_status",
    GLASSES_CONNECTION: "glasses_connection",
    GLASSES_WEAR: "glasses_wear",
    TOUCH_EVENT: "touch_event",
    WAKE_WORD: "wake_word",
    CAMERA_TRANSPORT: "camera_transport",
  },
  {EVENT: "miniapp_event"},
  {INTERNAL: "internal", PERMISSION_NOT_DECLARED: "permission_not_declared"},
  () => true,
  noop,
  () => [],
  () => null,
  noop,
  {getAudioPosition: () => null},
  {getState: () => store},
  isGlassesConnected,
  miniappWearData,
  {subscribeButtonPhotos: noop},
  "TEST",
)

function host() {
  const runtime = new Host()
  const sent: Array<{packageName: string; streamType: string; data: any}> = []
  const results: boolean[] = []
  const app = {
    subscriptions: new Set<string>(),
    // No permissions declared: the wear stream needs none.
    installedManifest: {permissions: []},
    transcriptionListeners: {replace: noop},
    requestedLocationRate: null as string | null,
  }
  Object.assign(runtime, {
    connectedApps: new Map([["wearer", app]]),
    streamSubscribers: new Map(),
    buttonPressSubscriberListeners: new Set(),
    navigationHandlers: {isTripActive: () => false},
    sendResult: (_p: string, _r: string, ok: boolean) => results.push(ok),
    sendToMiniapp: (packageName: string, payload: {streamType: string; data: unknown}) =>
      sent.push({packageName, streamType: payload.streamType, data: payload.data}),
  })
  for (const name of [
    "recomputeMicRequirements",
    "updateCloudSubscriptions",
    "recomputeHeadingSubscription",
    "recomputeImuSubscription",
    "recomputeLocationTier",
  ])
    runtime[name] = noop
  return {runtime, sent, results}
}

const settings = {
  wearDetectionEnabled: true,
  unwornPowerOffEnabled: true,
  unwornPowerOffTimeoutMs: 600_000,
  supported: {wearSensor: true, unwornPowerOffTimeout: true},
}

test("subscribing to glasses_wear sends the current state and settings at once, with no permission", () => {
  store = {connection: {state: "connected"}, wearState: "worn", wearSettings: settings}
  const {runtime, sent, results} = host()
  runtime.handleSubscribe("wearer", {type: "subscribe", subscriptions: ["glasses_wear"]})
  expect(results).toEqual([true])
  expect(sent).toHaveLength(1)
  expect(sent[0]).toMatchObject({
    packageName: "wearer",
    streamType: "glasses_wear",
    data: {state: "worn", wearDetectionEnabled: true, unwornPowerOffEnabled: true, unwornPowerOffTimeoutMs: 600_000},
  })
  expect(typeof sent[0].data.timestamp).toBe("number")
  expect(sent[0].data.supported).toBeUndefined()
})

test("the snapshot says unknown while the glasses are disconnected, and the SDK defaults before its settings", () => {
  store = {connection: {state: "disconnected"}, wearState: "worn", wearSettings: null}
  const {runtime, sent} = host()
  runtime.handleSubscribe("wearer", {type: "subscribe", subscriptions: ["glasses_wear"]})
  expect(sent[0].data).toMatchObject({
    state: "unknown",
    wearDetectionEnabled: true,
    unwornPowerOffEnabled: false,
    unwornPowerOffTimeoutMs: null,
  })
})

test("a forwarded change reaches the subscriber, and stops after it unsubscribes", () => {
  store = {connection: {state: "connected"}, wearState: "unknown", wearSettings: settings}
  const {runtime, sent} = host()
  runtime.handleSubscribe("wearer", {type: "subscribe", subscriptions: ["glasses_wear"]})
  const change = {
    state: "not_worn",
    wearDetectionEnabled: true,
    unwornPowerOffEnabled: true,
    unwornPowerOffTimeoutMs: 600_000,
    timestamp: 2,
  }
  runtime.forwardEvent("glasses_wear", change)
  expect(sent.at(-1)).toEqual({packageName: "wearer", streamType: "glasses_wear", data: change})

  runtime.handleSubscribe("wearer", {type: "subscribe", subscriptions: []})
  const count = sent.length
  runtime.forwardEvent("glasses_wear", change)
  expect(sent).toHaveLength(count)
})
