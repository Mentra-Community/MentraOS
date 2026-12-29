import {expect, test} from "bun:test"
import {readFileSync} from "node:fs"

// The real SUBSCRIBE bookkeeping and event fan-out, without the runtime's native
// imports: a fix the location task forwards reaches the app that subscribed the
// way the SDK's session.location.onUpdate does, and again after it resubscribes.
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
      "forwardEvent",
      "normalizeStreamType",
    ]
      .map(method)
      .join("\n")}
  }`,
)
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
  "phonePhotoCoordinator",
  "LOG_TAG",
  `${code}; return Host`,
)(
  {
    LOCATION_UPDATE: "location_update",
    BUTTON_PRESS: "button_press",
    TRANSCRIPTION_MODEL_STATUS: "transcription_model_status",
    GLASSES_CONNECTION: "glasses_connection",
    TOUCH_EVENT: "touch_event",
  },
  {EVENT: "miniapp_event"},
  {INTERNAL: "internal", PERMISSION_NOT_DECLARED: "permission_not_declared"},
  () => true,
  noop,
  () => [],
  () => null,
  noop,
  {getAudioPosition: () => null},
  {subscribeButtonPhotos: noop},
  "TEST",
)

function host() {
  const runtime = new Host()
  const sent: Array<{packageName: string; streamType: string; data: unknown}> = []
  const app = {
    subscriptions: new Set<string>(),
    installedManifest: {permissions: [{type: "LOCATION"}]},
    transcriptionListeners: {replace: noop},
    requestedLocationRate: null as string | null,
  }
  Object.assign(runtime, {
    connectedApps: new Map([["cyberspeed", app]]),
    streamSubscribers: new Map(),
    buttonPressSubscriberListeners: new Set(),
    navigationHandlers: {isTripActive: () => false},
    sendResult: noop,
    sendToMiniapp: (packageName: string, payload: {streamType: string; data: unknown}) =>
      sent.push({packageName, streamType: payload.streamType, data: payload.data}),
  })
  for (const name of [
    "recomputeMicRequirements",
    "updateCloudSubscriptions",
    "recomputeHeadingSubscription",
    "recomputeImuSubscription",
    "recomputeLocationTier",
    "emitInitialSnapshots",
  ])
    runtime[name] = noop
  return {runtime, app, sent}
}

// What the SDK's EventManager sends for session.location.onUpdate next to other streams.
const withLocation = {
  type: "subscribe",
  subscriptions: ["stream_status", "glasses_battery", {stream: "location_stream", rate: "realtime"}],
}
const withoutLocation = {type: "subscribe", subscriptions: ["stream_status", "glasses_battery"]}
const fix = {lat: 37.77, lng: -122.42, accuracy: 4, timestamp: 1}

test("a fix from the location task reaches an onUpdate subscriber", () => {
  const {runtime, app, sent} = host()
  runtime.handleSubscribe("cyberspeed", withLocation)
  expect(app.requestedLocationRate).toBe("realtime")

  runtime.forwardEvent("location_update", fix)
  expect(sent).toEqual([{packageName: "cyberspeed", streamType: "location_update", data: fix}])
})

test("unsubscribing stops fixes and subscribing again brings them back", () => {
  const {runtime, sent} = host()
  runtime.handleSubscribe("cyberspeed", withLocation)
  runtime.handleSubscribe("cyberspeed", withoutLocation)
  runtime.forwardEvent("location_update", fix)
  expect(sent).toHaveLength(0)

  runtime.handleSubscribe("cyberspeed", withLocation)
  runtime.forwardEvent("location_update", fix)
  expect(sent).toHaveLength(1)
})
