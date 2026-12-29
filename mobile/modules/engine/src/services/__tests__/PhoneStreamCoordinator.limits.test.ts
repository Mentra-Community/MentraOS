/// <reference types="bun-types" />

import {afterEach, beforeEach, expect, jest, mock, test} from "bun:test"

import {bluetoothSdk} from "./bluetoothSdkTestMock"

// The real cloud calls under the coordinator, against a cloud that doesn't answer. No step of a start that
// follows the person's answer may wait for ever, and one that gives up leaves nothing running.
const BgTimer = {
  setInterval: (callback: () => void, delay: number) => setInterval(callback, delay) as unknown as number,
  clearInterval: (id: number) => clearInterval(id),
  setTimeout: (callback: () => void, delay: number) => setTimeout(callback, delay) as unknown as number,
  clearTimeout: (id: number) => clearTimeout(id),
}
mock.module("../../utils/timers", () => ({BgTimer}))
mock.module("../../stores/settings", () => ({useSettingsStore: {getState: () => ({getSetting: () => undefined})}}))
mock.module("../../stores/glasses", () => ({
  useGlassesStore: {
    getState: () => ({connection: {state: "connected"}, deviceModel: "Mentra Live"}),
    subscribe: () => () => {},
  },
}))
mock.module("../GlassesReadiness", () => ({isGlassesConnected: () => true}))
Object.assign(bluetoothSdk, {startStream: mock(async () => ({})), stopStream: mock(async () => {})})

const wire = (streamId: string) => ({
  streamId,
  ingest: {rtmpUrl: "rtmps://ingest.test/a", webrtcPublishUrl: "https://ingest.test/a/whip"},
  playback: {
    hls: "https://playback.test/a.m3u8",
    dash: "https://playback.test/a.mpd",
    webrtc: "https://playback.test/a",
  },
})
const cloud = {
  startManagedStream: mock(async (_options: unknown): Promise<unknown> => wire("in-1")),
  getManagedStreamStatus: mock(async (_id: string): Promise<unknown> => ({isConnected: true})),
  stopManagedStream: mock(async (_id: string): Promise<void> => {}),
}
mock.module("../CloudClientService", () => ({cloudClientService: cloud}))

const {PhoneStreamCoordinator} = await import("../PhoneStreamCoordinator")
const {CLOUD_REQUEST_TIMEOUT_MS} = await import("../cloudStreamApi")

const never = () => new Promise<never>(() => {})
const flush = async () => {
  for (let i = 0; i < 50; i++) await Promise.resolve()
}
/** Lets `ms` pass a second at a time, so timers set by what each second settled run too. */
const passes = async (ms: number) => {
  for (let left = ms; left > 0; left -= 1000) {
    jest.advanceTimersByTime(Math.min(1000, left))
    await flush()
  }
}
function watch(promise: Promise<unknown>) {
  const seen: {state: string; value?: any} = {state: "pending"}
  promise.then(
    (value) => Object.assign(seen, {state: "resolved", value}),
    (value) => Object.assign(seen, {state: "rejected", value}),
  )
  return seen
}

let relayStart: () => Promise<undefined>
const relayStop = mock(async () => {})
const coordinator = () =>
  new PhoneStreamCoordinator(
    {},
    {
      relaySendsSrt: () => true,
      relayFactory: (_options, status) => ({
        start: async () => {
          await relayStart()
          status("connected", "Phone publisher connected")
          return undefined
        },
        stop: relayStop,
        cancel() {},
        owns: () => false,
        handleGlassesStatus: () => false,
      }),
    },
  )

const realFetch = globalThis.fetch
beforeEach(() => {
  jest.useFakeTimers()
  relayStart = async () => undefined
  relayStop.mockClear()
  for (const call of Object.values(cloud)) call.mockClear()
  cloud.getManagedStreamStatus.mockImplementation(async () => ({isConnected: true}))
})
afterEach(() => {
  jest.useRealTimers()
  globalThis.fetch = realFetch
})

test("a cloud that never answers the start ends it, and the next start works", async () => {
  cloud.startManagedStream.mockImplementationOnce(never)
  const coord = coordinator()
  const seen = watch(coord.startManaged("com.a", {ingest: "whip"}))
  await flush()
  await passes(CLOUD_REQUEST_TIMEOUT_MS - 1000)
  expect(seen.state).toBe("pending")
  await passes(1000)
  expect(seen).toMatchObject({
    state: "rejected",
    value: {
      code: "STREAM_PROVISION_FAILED",
      stage: "provision",
      message: "Mentra Cloud didn't answer within 30 seconds",
    },
  })
  expect(coord.getDiagnosticSnapshot()).toMatchObject({active: false})

  const retry = watch(coord.startManaged("com.a", {ingest: "whip"}))
  await flush()
  expect(retry).toMatchObject({state: "resolved", value: {mode: "webrtc"}})
  await coord.stop("com.a")
})

test("a stream the cloud makes after the start gave up is taken down", async () => {
  let answer!: (value: unknown) => void
  cloud.startManagedStream.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
  const seen = watch(coordinator().startManaged("com.a", {ingest: "whip"}))
  await flush()
  await passes(CLOUD_REQUEST_TIMEOUT_MS)
  expect(seen.state).toBe("rejected")
  expect(cloud.stopManagedStream).not.toHaveBeenCalled()
  answer(wire("in-late"))
  await flush()
  expect(cloud.stopManagedStream.mock.calls).toEqual([["in-late"]])
})

test("status checks that never answer end a WHIP start and stop everything it began", async () => {
  cloud.getManagedStreamStatus.mockImplementation(never)
  const coord = coordinator()
  const seen = watch(coord.startManaged("com.a", {ingest: "whip"}))
  await flush()
  await passes(100_000)
  expect(seen).toMatchObject({state: "rejected"})
  expect(relayStop).toHaveBeenCalledTimes(1)
  expect(cloud.stopManagedStream.mock.calls).toEqual([["in-1"]])
  expect(coord.getDiagnosticSnapshot()).toMatchObject({active: false})
})

test("playback checks that never answer end an HLS start and stop everything it began", async () => {
  globalThis.fetch = never as unknown as typeof fetch
  const coord = coordinator()
  const seen = watch(coord.startManaged("com.a", {}))
  await flush()
  await passes(100_000)
  expect(seen).toMatchObject({state: "rejected"})
  expect(relayStop).toHaveBeenCalledTimes(1)
  expect(cloud.stopManagedStream.mock.calls).toEqual([["in-1"]])
})

test("a Wi-Fi prompt answered after ten minutes, during the start, still starts the stream", async () => {
  relayStart = () => new Promise((resolve) => setTimeout(() => resolve(undefined), 10 * 60_000))
  const coord = coordinator()
  const seen = watch(coord.startManaged("com.a", {ingest: "whip"}))
  await flush()
  await passes(10 * 60_000)
  expect(seen).toMatchObject({state: "resolved", value: {mode: "webrtc"}})
  await coord.stop("com.a")
})
