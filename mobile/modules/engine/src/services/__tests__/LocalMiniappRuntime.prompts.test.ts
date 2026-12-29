import {afterEach, beforeEach, expect, jest, mock, test} from "bun:test"
import {readFileSync} from "node:fs"

import {MiniappErrorCode, MiniappRequestType} from "@mentra/miniapp"

mock.module("../../utils/timers", () => ({
  BgTimer: {
    setTimeout: (callback: () => void, delay: number) => setTimeout(callback, delay) as unknown as number,
    clearTimeout: (id: number) => clearTimeout(id),
  },
}))
const {MiniappRequests} = await import("../MiniappRequests")
const {resolveForegroundLocationPermission} = await import("../ForegroundLocationPermission")

// The real request handlers, without the runtime's native imports: what a miniapp gets when the person
// takes ten minutes over a permission prompt, and when the work after it stalls.
const source = readFileSync(new URL("../LocalMiniappRuntime.ts", import.meta.url), "utf8")
const methods = ["handleLocationPoll", "handleManagedStreamStart"].map((name) => {
  const start = source.search(new RegExp(`^  private async ${name}\\(`, "m"))
  if (start < 0) throw new Error(`Missing method ${name}`)
  const rest = source.slice(start)
  return rest.slice(0, rest.search(/^ {2}}$/m) + 3)
})
const code = new Bun.Transpiler({loader: "ts"}).transformSync(`class Host { ${methods.join("\n")} }`)

const TEN_MINUTES = 10 * 60_000
const position = {coords: {latitude: 48.85, longitude: 2.35, accuracy: 20}, timestamp: 1}
const never = () => new Promise<never>(() => {})
const later = <T>(value: T, ms: number) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms))
const passes = async (ms: number) => {
  jest.advanceTimersByTime(ms)
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

type Answer = {ok: boolean; data?: unknown; error?: {code: string; message: string}}

function host(location: Record<string, unknown> = {}, wifi: () => Promise<boolean> = async () => true) {
  const answers: Answer[] = []
  let sent = 0
  const Location = {
    Accuracy: {Low: 2},
    getForegroundPermissionsAsync: async () => ({status: "undetermined"}),
    requestForegroundPermissionsAsync: async () => ({status: "granted"}),
    getLastKnownPositionAsync: async () => null,
    enableNetworkProviderAsync: async () => {},
    getCurrentPositionAsync: mock(async () => position),
    ...location,
  }
  const startManaged = mock(async () => ({streamId: "m-1"}))
  const names = {
    Location,
    AppState: {currentState: "active"},
    Platform: {OS: "android"},
    LOG_TAG: "TEST",
    MiniappErrorCode,
    MiniappRequestType,
    resolveForegroundLocationPermission,
    phoneStreamCoordinator: {startManaged},
    permissions: {check: async () => false, request: wifi},
    PermissionFeatures: {LOCAL_WIFI: "local_wifi"},
    normalizeStreamVideoConfig: () => undefined,
    normalizeStreamAudioConfig: () => undefined,
    normalizeCaptureAudio: () => undefined,
  }
  const Host = new Function(...Object.keys(names), `${code}; return Host`)(...Object.values(names))
  const requests = new MiniappRequests((_app, _id, message) =>
    answers.push({ok: false, data: undefined, error: {code: MiniappErrorCode.ACTION_TIMEOUT, message}}),
  )
  const runtime = Object.assign(new Host(), {
    requests,
    requireManifestPermission: () => true,
    sendResult: (app: string, id: string, ok: boolean, data?: unknown, error?: Answer["error"]) => {
      const outcome = requests.finish(app, id)
      if (outcome === "send") answers.push({ok, data, error})
      return outcome !== "late"
    },
  })
  const run = (type: MiniappRequestType, handle: (id: string) => Promise<void>) => {
    const id = `r${++sent}`
    requests.start("com.a", id, type)
    return handle(id)
  }
  return {
    answers,
    Location,
    startManaged,
    locate: () => run(MiniappRequestType.LOCATION_POLL, (id) => runtime.handleLocationPoll("com.a", id)),
    stream: () =>
      run(MiniappRequestType.MANAGED_STREAM_START, (id) =>
        runtime.handleManagedStreamStart("com.a", {ingest: "whip"}, id),
      ),
  }
}

beforeEach(() => jest.useFakeTimers())
afterEach(() => jest.useRealTimers())

const fix = {ok: true, data: {lat: 48.85, lng: 2.35, accuracy: 20, timestamp: 1}, error: undefined}

test("a location prompt answered after ten minutes still gets the fix", async () => {
  const h = host({requestForegroundPermissionsAsync: () => later({status: "granted"}, TEN_MINUTES)})
  void h.locate()
  await passes(0)
  await passes(TEN_MINUTES)
  expect(h.answers).toEqual([fix])
})

test("Android's location accuracy prompt doesn't count against the fix either", async () => {
  const h = host({enableNetworkProviderAsync: () => later(undefined, TEN_MINUTES)})
  void h.locate()
  await passes(0)
  await passes(TEN_MINUTES)
  expect(h.answers).toEqual([fix])
  expect(h.Location.getCurrentPositionAsync).toHaveBeenCalledWith({accuracy: 2, mayShowUserSettingsDialog: false})
})

test("denying location answers as before", async () => {
  const h = host({requestForegroundPermissionsAsync: async () => ({status: "denied"})})
  await h.locate()
  expect(h.answers).toEqual([
    {
      ok: false,
      data: undefined,
      error: {code: MiniappErrorCode.PERMISSION_NOT_DECLARED, message: "Location permission not granted"},
    },
  ])
})

test("a fix that never comes ends with a clear error, counted from the answer, and the next one works", async () => {
  const h = host({requestForegroundPermissionsAsync: () => later({status: "granted"}, TEN_MINUTES)})
  h.Location.getCurrentPositionAsync.mockImplementationOnce(never)
  void h.locate()
  await passes(0)
  await passes(TEN_MINUTES)
  await passes(60_000 - 1)
  expect(h.answers).toEqual([])
  await passes(1)
  expect(h.answers).toEqual([
    {
      ok: false,
      data: undefined,
      error: {
        code: MiniappErrorCode.ACTION_TIMEOUT,
        message: "The Mentra App didn't finish miniapp_location_poll within 60 seconds",
      },
    },
  ])
  void h.locate()
  await passes(0)
  await passes(TEN_MINUTES)
  expect(h.answers[1]).toEqual(fix)
})

test("a failed fix keeps its own error", async () => {
  const h = host({getCurrentPositionAsync: async () => Promise.reject(new Error("Location services are off"))})
  await h.locate()
  expect(h.answers[0]!.error).toEqual({code: MiniappErrorCode.INTERNAL, message: "Location services are off"})
})

test("a WHIP stream starts after a Nearby devices prompt answered after ten minutes", async () => {
  const h = host({}, () => later(true, TEN_MINUTES))
  void h.stream()
  await passes(0)
  expect(h.startManaged).not.toHaveBeenCalled()
  await passes(TEN_MINUTES)
  expect(h.answers).toEqual([{ok: true, data: {streamId: "m-1"}, error: undefined}])
})

test("denying Nearby devices starts nothing and answers as before", async () => {
  const h = host({}, async () => false)
  await h.stream()
  expect(h.startManaged).not.toHaveBeenCalled()
  expect(h.answers[0]!.error).toMatchObject({
    code: MiniappErrorCode.INTERNAL,
    message: "Nearby devices permission is required to join the glasses hotspot",
  })
})
