import {afterEach, beforeEach, expect, jest, mock, test} from "bun:test"
import {readFileSync} from "node:fs"

import {MiniappErrorCode, MiniappRequestType, MiniappResponseType} from "@mentra/miniapp"

mock.module("../../utils/timers", () => ({
  BgTimer: {
    setTimeout: (callback: () => void, delay: number) => setTimeout(callback, delay) as unknown as number,
    clearTimeout: (id: number) => clearTimeout(id),
  },
}))
const {MiniappRequests, REQUEST_LIMITS} = await import("../MiniappRequests")

// The runtime's real way in and out for a miniapp's requests, without its native imports.
const source = readFileSync(new URL("../LocalMiniappRuntime.ts", import.meta.url), "utf8")
const method = (name: string) => {
  const start = source.search(new RegExp(`^  (private|public) (async )?${name}\\(`, "m"))
  if (start < 0) throw new Error(`Missing method ${name}`)
  const rest = source.slice(start)
  return rest.slice(0, rest.search(/^ {2}}$/m) + 3)
}
const field = source.match(/^ {2}private readonly requests = [\s\S]*?^ {2}}\)$/m)![0]
const code = new Bun.Transpiler({loader: "ts"}).transformSync(`class LocalMiniappRuntime {
  ${field}
  ${["handleRawMessage", "dispatch", "sendResult", "sendRequestResult", "enqueueBlobRequest", "handleBlobRequestError"]
    .map(method)
    .join("\n")}
  ${["handleCopyClipboard", "handleSpeakerStreamOpen", "handleVideoRecordingStart", "handleCameraWarmUp"]
    .map(method)
    .join("\n")}
  ${["accountForWrite", "handleStorageSet", "handleStorageDelete", "handleStorageClear", "handleStorageSetMultiple"]
    .map(method)
    .join("\n")}
  ${["handleScanCode", "handleStreamPreviewStart", "handleMeetingCreate"].map(method).join("\n")}
}`)

const APP = "com.a"
const MINUTE = 60_000
const flush = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve()
}
const passes = async (ms: number) => {
  await flush()
  jest.advanceTimersByTime(ms)
  await flush()
}
const later = <T>(value: T, ms: number) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms))
const never = () => new Promise<never>(() => {})

type Answer = {id: string; ok: boolean; data?: unknown; error?: {code: string; message: string}}

function runtime(overrides: Record<string, unknown> = {}, seams: Record<string, unknown> = {}) {
  const answers: Answer[] = []
  const closed: unknown[][] = []
  const close =
    (what: string) =>
    async (...args: unknown[]) =>
      void closed.push([what, ...args])
  const native = {
    openStream: async () => {},
    startRecording: async () => ({recordingId: "rec-1"}),
    holdWarmUp: async () => {},
    holdLight: async () => {},
    startPreview: async () => ({handleId: "h-1"}),
    createMeeting: async () => ({meetingRef: "m-1"}),
    retireMeeting: close("meeting"),
    resolveMentraUserId: async () => "mu_1",
    scanCode: async () => ({data: "code"}),
    ...seams,
  }
  const names = {
    LOG_TAG: "TEST",
    MiniappRequests,
    MiniappErrorCode,
    MiniappRequestType,
    MiniappResponseType,
    REQUEST_WIFI_SETUP_TYPE: MiniappRequestType.REQUEST_WIFI_SETUP,
    parseEnvelope: (raw: string) => JSON.parse(raw),
    Clipboard: {setStringAsync: async () => {}},
    audioPlaybackService: {openStream: native.openStream, abortStream: close("speaker")},
    phoneVideoCoordinator: {startRecording: native.startRecording, stopRecording: close("recording")},
    phonePhotoCoordinator: {holdWarmUp: native.holdWarmUp, releaseWarmUp: close("warm-up")},
    phoneCameraLightCoordinator: {hold: native.holdLight, release: close("light")},
    acsMeetingService: {photoPauseHeld: () => false},
    getStreamPreviewHost: () => ({start: native.startPreview, stop: close("preview")}),
    createMeeting: native.createMeeting,
    retireMeeting: native.retireMeeting,
    getUiSeams: () => ({scanCode: native.scanCode}),
    invokeScanCodeSeam: (scan: () => Promise<unknown>) => scan(),
    cloudClientService: {resolveMentraUserId: native.resolveMentraUserId},
    logPermissionNotDeclared: () => {},
  }
  const Host = new Function(...Object.keys(names), `${code}; return LocalMiniappRuntime`)(...Object.values(names))
  Host.SPEAKER_STREAM_SAMPLE_RATES = new Set([16000])
  const app = {installedManifest: {permissions: [{type: "CAMERA"}]}, runtimeId: "rt-1"}
  const host = Object.assign(new Host(), {
    connectedApps: new Map([[APP, app]]),
    blobRequestQueues: new Map(),
    speakerStreamCounter: 0,
    handlePong: () => {},
    setSpeakerState: () => {},
    cameraPermitted: () => true,
    hasManifestPermission: () => true,
    sendToMiniapp: (_app: string, message: Answer & {requestId: string}) => {
      const {requestId: id, ok, data, error} = message
      answers.push({id, ok, ...(data !== undefined ? {data} : {}), ...(error ? {error} : {})})
    },
    ...overrides,
  })
  return {
    host,
    answers,
    closed,
    send: (type: string, payload: object = {}, requestId = "r1") =>
      host.handleRawMessage(APP, JSON.stringify({requestId, payload: {type, ...payload}})),
  }
}
const timedOut = (type: string, id = "r1") => ({
  id,
  ok: false,
  error: {code: MiniappErrorCode.ACTION_TIMEOUT, message: `The Mentra App didn't finish ${type} within 60 seconds`},
})

const {warn, error} = console
beforeEach(() => {
  jest.useFakeTimers()
  console.warn = console.error = () => {}
})
afterEach(() => {
  jest.useRealTimers()
  Object.assign(console, {warn, error})
})

test("every request type says how long it may take, and why when it has no limit", () => {
  for (const type of Object.values(MiniappRequestType)) {
    const limit = REQUEST_LIMITS[type]
    expect(limit, type).toBeDefined()
    if (!limit.oneWay && limit.limitMs === null) expect(limit.because, type).toBeTruthy()
  }
})

test("a handler that never answers: the miniapp is told after 60 seconds, once", async () => {
  const h = runtime({handleProfileGet: never})
  h.send(MiniappRequestType.PROFILE_GET)
  await passes(MINUTE - 1)
  expect(h.answers).toEqual([])
  await passes(1)
  await passes(60 * MINUTE)
  expect(h.answers).toEqual([timedOut("miniapp_profile_get")])
})

test("a handler that throws, at once or later, answers with its error", async () => {
  const h = runtime({
    handleSubscribe: () => {
      throw new Error("no stream")
    },
    handleProfileGet: async () => Promise.reject(new Error("no profile")),
  })
  h.send(MiniappRequestType.SUBSCRIBE, {}, "now")
  h.send(MiniappRequestType.PROFILE_GET, {}, "later")
  await flush()
  expect(h.answers).toEqual([
    {id: "now", ok: false, error: {code: MiniappErrorCode.INTERNAL, message: "no stream"}},
    {id: "later", ok: false, error: {code: MiniappErrorCode.INTERNAL, message: "no profile"}},
  ])
})

test("a second answer goes nowhere, and one in time stops the clock", async () => {
  const h = runtime()
  h.host.handleProfileGet = async (app: string, id: string) => {
    h.host.sendResult(app, id, true, "first")
    h.host.sendResult(app, id, false)
    throw new Error("after its answer")
  }
  h.send(MiniappRequestType.PROFILE_GET)
  await passes(2 * MINUTE)
  expect(h.answers).toEqual([{id: "r1", ok: true, data: "first"}])
})

test("long work has no limit on the whole", async () => {
  const h = runtime()
  h.host.handleSpeak = async (app: string, _payload: object, id: string) => {
    await later(null, 30 * MINUTE)
    h.host.sendResult(app, id, true)
  }
  h.send(MiniappRequestType.SPEAK)
  await passes(30 * MINUTE)
  expect(h.answers).toEqual([{id: "r1", ok: true}])
})

test("a meeting that is never retired: the miniapp is told after 60 seconds", async () => {
  const h = runtime({handleMeetingRetire: never})
  h.send(MiniappRequestType.MEETING_RETIRE)
  await passes(MINUTE)
  expect(h.answers).toEqual([timedOut("miniapp_meeting_retire")])
})

test("a photo shared into a call ends after its longest hold and the 75 seconds it needs before that", async () => {
  const h = runtime({handleMeetingCaptureStill: never})
  h.send(MiniappRequestType.MEETING_CAPTURE_STILL, {durationMs: 30_000})
  await passes(105_000 - 1)
  expect(h.answers).toEqual([])
  await passes(1)
  expect(h.answers.map(({error}) => error!.code)).toEqual([MiniappErrorCode.ACTION_TIMEOUT])
})

test("a prompt answered after ten minutes gets its answer", async () => {
  const h = runtime({}, {scanCode: () => later({data: "code"}, 10 * MINUTE)})
  h.send(MiniappRequestType.SCAN_CODE)
  await passes(10 * MINUTE)
  expect(h.answers).toEqual([{id: "r1", ok: true, data: {data: "code"}}])
})

test("a prompt in the middle of work: the clock runs before it and starts again after it", async () => {
  const h = runtime()
  h.host.handleScanCode = async (app: string, _payload: object, id: string) => {
    await later(null, 50_000)
    await h.host.requests.waitForPerson(app, id, () => later(null, 10 * MINUTE))
    await never()
  }
  h.send(MiniappRequestType.SCAN_CODE)
  await passes(50_000)
  await passes(10 * MINUTE)
  await passes(MINUTE - 1)
  expect(h.answers).toEqual([])
  await passes(1)
  expect(h.answers).toEqual([timedOut("miniapp_scan_code")])
})

test("two prompts at once: the clock starts again once both are answered", async () => {
  const h = runtime()
  h.host.handleScanCode = async (app: string, _payload: object, id: string) => {
    const ask = (ms: number) => h.host.requests.waitForPerson(app, id, () => later(null, ms))
    await Promise.all([ask(MINUTE), ask(5 * MINUTE)])
    h.host.sendResult(app, id, true)
  }
  h.send(MiniappRequestType.SCAN_CODE)
  await passes(MINUTE)
  await passes(4 * MINUTE)
  expect(h.answers).toEqual([{id: "r1", ok: true}])
})

const TWO_MINUTES = 2 * MINUTE
test.each([
  [
    "speaker stream",
    MiniappRequestType.SPEAKER_STREAM_OPEN,
    {},
    {openStream: () => later(undefined, TWO_MINUTES)},
    ["speaker", expect.stringContaining("spkstream_")],
  ],
  [
    "recording",
    MiniappRequestType.VIDEO_RECORDING_START,
    {},
    {startRecording: () => later({recordingId: "rec-1"}, TWO_MINUTES)},
    ["recording", APP, "rec-1"],
  ],
  [
    "camera warm-up",
    MiniappRequestType.CAMERA_WARM_UP,
    {hold: true, warmUpId: "w-1"},
    {holdWarmUp: () => later(undefined, TWO_MINUTES)},
    ["warm-up", APP, "w-1"],
  ],
  [
    "camera light",
    MiniappRequestType.CAMERA_LIGHT_HOLD,
    {holdId: "l-1"},
    {holdLight: () => later(undefined, TWO_MINUTES)},
    ["light", APP, "l-1"],
  ],
  [
    "stream preview",
    MiniappRequestType.STREAM_PREVIEW_START,
    {},
    {startPreview: () => later({handleId: "h-1"}, TWO_MINUTES)},
    ["preview", {packageName: APP, runtimeId: "rt-1", handleId: "h-1"}],
  ],
  [
    "meeting",
    MiniappRequestType.MEETING_CREATE,
    {},
    {createMeeting: () => later({meetingRef: "m-1"}, TWO_MINUTES)},
    ["meeting", "m-1"],
  ],
] as const)("a %s that opens too late is closed again", async (_name, type, payload, seams, expected) => {
  const h = runtime({}, seams)
  h.send(type, payload)
  await passes(MINUTE)
  expect(h.answers).toEqual([timedOut(type)])
  expect(h.closed).toEqual([])
  await passes(MINUTE)
  expect(h.answers).toHaveLength(1)
  expect(h.closed).toEqual([[...expected]])
  expect(h.host.connectedApps.get(APP).activeSpeakerStreamId).toBeUndefined()
})

test("a meeting created after its miniapp stopped is retired, and a retirement that fails is logged", async () => {
  const warned = mock(() => {})
  console.warn = warned
  let retires: () => Promise<void> = async () => {}
  const retired: string[] = []
  const h = runtime(
    {},
    {
      createMeeting: () => later({meetingRef: "m-1"}, MINUTE / 2),
      retireMeeting: (ref: string) => {
        retired.push(ref)
        return retires()
      },
    },
  )
  h.send(MiniappRequestType.MEETING_CREATE)
  h.host.requests.drop(APP)
  await passes(MINUTE / 2)
  expect(retired).toEqual(["m-1"])
  expect(warned).not.toHaveBeenCalled()

  retires = () => Promise.reject(new Error("offline"))
  h.send(MiniappRequestType.MEETING_CREATE)
  h.host.requests.drop(APP)
  await passes(MINUTE / 2)
  expect(retired).toEqual(["m-1", "m-1"])
  expect(warned).toHaveBeenCalledTimes(1)
  expect(h.answers).toEqual([])
})

test.each([
  ["opens", "stopped"],
  ["fails to open", "error"],
] as const)("a speaker stream that %s too late leaves the state of the retry playing alone", async (how, alone) => {
  for (const retries of [true, false]) {
    const states: string[] = []
    const opened: Array<{onEnded: (id: string, ok: boolean, error: null, ms: null, started: boolean) => void}> = []
    let slow = true
    const h = runtime(
      {setSpeakerState: (_app: string, state: string) => states.push(state)},
      {
        openStream: async (stream: (typeof opened)[number]) => {
          opened.push(stream)
          if (!slow) return
          await later(undefined, TWO_MINUTES)
          if (how === "fails to open") throw new Error("no speaker")
        },
      },
    )
    h.send(MiniappRequestType.SPEAKER_STREAM_OPEN, {}, "a")
    await passes(MINUTE)
    slow = false
    if (retries) h.send(MiniappRequestType.SPEAKER_STREAM_OPEN, {}, "b")
    await passes(MINUTE)
    const first = opened[0] as (typeof opened)[number] & {streamId: string}
    if (how === "opens") first.onEnded(first.streamId, true, null, null, true)
    if (retries) {
      expect(states).toEqual(["loading", "loading", "playing"])
      expect(h.answers.at(-1)!.data).toEqual({streamId: h.host.connectedApps.get(APP).activeSpeakerStreamId})
    } else expect(states.at(-1)).toBe(alone)
  }
})

test("one that opens in time stays open", async () => {
  const h = runtime()
  h.send(MiniappRequestType.SPEAKER_STREAM_OPEN, {}, "a")
  h.send(MiniappRequestType.VIDEO_RECORDING_START, {}, "b")
  h.send(MiniappRequestType.CAMERA_LIGHT_HOLD, {holdId: "l-1"}, "c")
  h.send(MiniappRequestType.MEETING_CREATE, {}, "d")
  await passes(TWO_MINUTES)
  expect(h.answers.map(({ok}) => ok)).toEqual([true, true, true, true])
  expect(h.closed).toEqual([])
})

test("a stopped miniapp's requests have no clock, and their answers go nowhere", async () => {
  const h = runtime({handleProfileGet: never})
  h.send(MiniappRequestType.PROFILE_GET)
  h.send(MiniappRequestType.SCAN_CODE, {}, "r2")
  h.host.requests.drop(APP)
  expect(jest.getTimerCount()).toBe(0)
  await passes(2 * MINUTE)
  expect(h.answers).toEqual([])
})

test("a miniapp that isn't running gets no record", () => {
  const h = runtime({handleProfileGet: never, connectedApps: new Map()})
  h.send(MiniappRequestType.PROFILE_GET)
  expect(jest.getTimerCount()).toBe(0)
})

test("while the account doesn't answer, blob requests that took too long don't run afterwards", async () => {
  let known: (id: string) => void = () => {}
  const h = runtime({}, {resolveMentraUserId: () => new Promise((resolve) => (known = resolve))})
  const handleGet = mock((app: string, _payload: object, id: string) => void h.host.sendResult(app, id, true))
  h.host.blobStore = {handleGet, handleDelete: handleGet}
  h.send(MiniappRequestType.BLOB_GET, {}, "a")
  h.send(MiniappRequestType.BLOB_DELETE, {}, "b")
  await passes(MINUTE)
  expect(h.answers).toEqual([timedOut("miniapp_blob_get", "a"), timedOut("miniapp_blob_delete", "b")])
  h.send(MiniappRequestType.BLOB_GET, {}, "c")
  known("mu_1")
  await flush()
  known("mu_1")
  await flush()
  expect(handleGet).toHaveBeenCalledTimes(1)
  expect(h.answers[2]).toEqual({id: "c", ok: true})
  expect(h.host.requests.open.get(APP).size).toBe(0)
})

const after = (ms: number) => () =>
  new Promise((_, reject) => setTimeout(() => reject(new Error("Sign-in did not answer in time")), ms))

test.each([
  ["just before", MINUTE - 1, MiniappErrorCode.NOT_CONNECTED],
  ["together with", MINUTE, MiniappErrorCode.ACTION_TIMEOUT],
  ["just after", MINUTE + 1, MiniappErrorCode.ACTION_TIMEOUT],
] as const)(
  "an account given up %s the request's clock: one answer, and the queue goes on",
  async (_name, ms, code) => {
    let resolve: () => Promise<unknown> = after(ms)
    const h = runtime({}, {resolveMentraUserId: () => resolve()})
    const written = mock((app: string, _payload: object, id: string) => void h.host.sendResult(app, id, true))
    h.host.blobStore = {handleDelete: written}
    h.send(MiniappRequestType.BLOB_DELETE, {}, "a")
    await flush()
    resolve = async () => "mu_1"
    await passes(MINUTE - 1)
    // Queued behind it, with time left.
    h.send(MiniappRequestType.BLOB_DELETE, {}, "b")
    await passes(1)
    await passes(1)
    await passes(5 * MINUTE)
    expect(h.answers.filter(({id}) => id === "a").map(({error}) => error!.code)).toEqual([code])
    expect(h.answers.filter(({id}) => id === "b")).toEqual([{id: "b", ok: true}])
    expect(written).toHaveBeenCalledTimes(1)
  },
)

test("a blob write queued behind a stuck sign-in doesn't run once its own request timed out", async () => {
  let known: (id: string) => void = () => {}
  let resolve: () => Promise<unknown> = after(MINUTE)
  const h = runtime({}, {resolveMentraUserId: () => resolve()})
  const written = mock(() => {})
  h.host.blobStore = {handleDelete: written}
  h.send(MiniappRequestType.BLOB_DELETE, {}, "a")
  await passes(1_000)
  h.send(MiniappRequestType.BLOB_DELETE, {}, "b")
  // The queue is free after a minute, and "b" waits for the account in its turn.
  resolve = () => new Promise((done) => (known = done))
  await passes(MINUTE - 1_000)
  await passes(1_000)
  known("mu_1")
  await passes(MINUTE)
  expect(h.answers).toEqual([timedOut("miniapp_blob_delete", "a"), timedOut("miniapp_blob_delete", "b")])
  expect(written).not.toHaveBeenCalled()
  expect(h.host.requests.open.get(APP).size).toBe(0)
})

test.each([
  [MiniappRequestType.STORAGE_SET, {key: "k", value: 1}],
  [MiniappRequestType.STORAGE_DELETE, {key: "k"}],
  [MiniappRequestType.STORAGE_CLEAR, {}],
  [MiniappRequestType.STORAGE_SET_MULTIPLE, {data: {k: 1}, values: {k: 1}}],
] as const)("%s doesn't run when the account comes after its timeout", async (type, payload) => {
  for (const [ms, runs] of [
    [MINUTE + 1, 0],
    [MINUTE - 1, 1],
  ] as const) {
    const write = mock(async () => {})
    const h = runtime(
      {simpleStorage: {set: write, delete: write, clear: write, setMultiple: write}},
      {resolveMentraUserId: () => later("mu_1", ms)},
    )
    h.send(type, payload)
    await passes(MINUTE - 1)
    await passes(1)
    await passes(1)
    expect(write).toHaveBeenCalledTimes(runs)
    expect(h.answers).toEqual([runs ? {id: "r1", ok: true} : timedOut(type)])
  }
})

test("copying something that isn't text says so", async () => {
  const h = runtime()
  h.send(MiniappRequestType.COPY_CLIPBOARD, {text: 5})
  await flush()
  expect(h.answers[0]!.error!.code).toBe(MiniappErrorCode.INVALID_ARGUMENT)
})
