/// <reference types="bun-types" />

import {afterEach, beforeEach, describe, expect, mock, test} from "bun:test"

// Mock module dependencies BEFORE importing the coordinator.
const streamStatusFor = (req: unknown) => ({
  type: "stream_status",
  kind: "lifecycle",
  status: "streaming",
  streamId: (req as {streamId?: string}).streamId,
  resolvedConfig: {audio: {sampleRate: 16_000}},
})
const startStream = mock(async (req: unknown) => streamStatusFor(req))
const stopStream = mock(async () => {})
const setCameraFovOverride = mock(async (request: {fov: number}) => ({
  ...request,
  roiPosition: "center",
  requestId: "fov-ack",
  timestamp: 1,
}))
const releaseCameraFovOverride = mock(async () => {})

import {bluetoothSdk} from "./bluetoothSdkTestMock"

Object.assign(bluetoothSdk, {
  startStream,
  stopStream,
  setCameraFovOverride,
  releaseCameraFovOverride,
})

const provisionManagedStream = mock(async (_destinations?: unknown) => ({
  liveInputId: "cf-input-test",
  rtmpUrl: "rtmp://ingest.test/abc",
  srtUrl: "srt://ingest.test/abc",
  hlsUrl: "https://playback.test/abc/manifest/video.m3u8",
  dashUrl: "https://playback.test/abc/manifest/video.mpd",
  webrtcUrl: "https://playback.test/abc/whep",
  webrtcPublishUrl: "https://ingest.test/abc/whip",
  outputs: [],
}))
const getManagedStreamStatus = mock(async (_id: string) => ({
  isConnected: true,
  viewerCount: 0,
}))
const teardownManagedStream = mock(async (_id: string) => {})

mock.module("../cloudStreamApi", () => ({
  provisionManagedStream,
  getManagedStreamStatus,
  teardownManagedStream,
}))

// The coordinator's glasses-connected precheck reads the engine glasses store via
// isGlassesConnected. Mock both (the real store transitively drags react-native,
// which bun can't parse) so the precheck passes deterministically.
// The glasses the link reports, and the default wearable miniapps' capabilities come from. They can
// disagree (a model reported before the setting is promoted); the stream limit follows the setting.
let linkModel = "Mentra Live"
let defaultWearable: string | undefined
mock.module("../../stores/settings", () => ({
  useSettingsStore: {getState: () => ({getSetting: (key: string) => (key === "default_wearable" ? defaultWearable : undefined)})},
}))
mock.module("../../stores/glasses", () => ({
  useGlassesStore: {
    getState: () => ({connection: {state: "connected"}, deviceModel: linkModel}),
    subscribe: () => () => {},
  },
}))
mock.module("../GlassesReadiness", () => ({
  isGlassesConnected: () => true,
}))

mock.module("../utils/timers", () => ({
  BgTimer: {
    setInterval: (callback: () => void, delay: number) => setInterval(callback, delay) as unknown as number,
    clearInterval: (intervalId: number) => clearInterval(intervalId),
    setTimeout: (callback: () => void, delay: number) => setTimeout(callback, delay) as unknown as number,
    clearTimeout: (timeoutId: number) => clearTimeout(timeoutId),
  },
}))
mock.module("../../utils/timers", () => ({
  BgTimer: {
    setInterval: (callback: () => void, delay: number) => setInterval(callback, delay) as unknown as number,
    clearInterval: (intervalId: number) => clearInterval(intervalId),
    setTimeout: (callback: () => void, delay: number) => setTimeout(callback, delay) as unknown as number,
    clearTimeout: (timeoutId: number) => clearTimeout(timeoutId),
  },
}))

// Patch global fetch so the HLS readiness HEAD probe is deterministic.
let hlsHeadResponder: () => Response = () => new Response(null, {status: 200})
const realFetch = globalThis.fetch
beforeEach(() => {
  Object.assign(bluetoothSdk, {
    startStream,
    stopStream,
    setCameraFovOverride,
    releaseCameraFovOverride,
    })
  startStream.mockClear()
  stopStream.mockClear()
  setCameraFovOverride.mockClear()
  releaseCameraFovOverride.mockClear()
  provisionManagedStream.mockClear()
  getManagedStreamStatus.mockClear()
  getManagedStreamStatus.mockImplementation(async (_id: string) => ({
    isConnected: true,
    viewerCount: 0,
  }))
  teardownManagedStream.mockClear()
  hlsHeadResponder = () => new Response(null, {status: 200})
  ;(globalThis as {fetch: typeof fetch}).fetch = (async (url) => {
    if (typeof url === "string" && url.includes("manifest/video.m3u8")) {
      return hlsHeadResponder()
    }
    return realFetch(url as string)
  }) as typeof fetch
})
afterEach(() => {
  ;(globalThis as {fetch: typeof fetch}).fetch = realFetch
})

const {
  PhoneStreamCoordinator: BaseCoordinator,
  StreamConflictError,
  LINK_STATUS,
} = await import("../PhoneStreamCoordinator")
const {PhoneCameraFovCoordinator} = await import("../PhoneCameraFovCoordinator")
const {StreamRelay} = await import("../StreamRelay")
const relayPrepare = mock(async (_options: unknown) => "http://192.168.43.2:8080/whip")
const relayStop = mock(async (_id: string) => {})
const relayRelease = mock(async () => {})
const relayBinding = {ssid: "glasses", password: "password", gateway: "192.168.43.1", phoneIpv4: "192.168.43.2"}
const relayHoldWifi = mock(async (_signal: AbortSignal) => ({
  binding: relayBinding,
  onChange: () => () => {},
  ready: async () => relayBinding,
  release: relayRelease,
}))
beforeEach(() => {
  linkModel = "Mentra Live"
  defaultWearable = undefined
})

class PhoneStreamCoordinator extends BaseCoordinator {
  constructor(...[timings, deps]: ConstructorParameters<typeof BaseCoordinator>) {
    super(timings, {
      relayFactory: (options, status, failure, connected, deferredStop, startGlasses) =>
        new StreamRelay(options, status, failure, {
          native: {prepare: relayPrepare, stop: relayStop, addListener: () => ({remove() {}})},
          holdWifi: relayHoldWifi,
          startGlasses: (request) => {
            status("connected", "Phone publisher connected")
            return startGlasses(request)
          },
          stopGlasses: stopStream,
          connected,
          deferredStop,
          sleep: async () => {},
          now: Date.now,
        }),
      relaySendsSrt: () => true,
      ...deps,
    })
  }
}

/** Drivable stand-in for the glasses store's BLE connection state. */
function fakeLink(initial = true) {
  let connected = initial
  const listeners = new Set<(connected: boolean) => void>()
  return {
    source: {
      isConnected: () => connected,
      subscribe: (listener: (connected: boolean) => void) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    },
    listenerCount: () => listeners.size,
    set(next: boolean) {
      if (connected === next) return
      connected = next
      for (const listener of [...listeners]) listener(next)
    },
  }
}

const settle = (ms = 5) => new Promise((r) => setTimeout(r, ms))

describe("PhoneStreamCoordinator", () => {
  test("respawn waits for old capture cleanup, FOV restoration, and its new crop", async () => {
    const fov = new PhoneCameraFovCoordinator()
    const coord = new PhoneStreamCoordinator({}, {pendingCameraChanges: () => fov.whenSettled()})
    await fov.setOverride("com.a", {fov: 82})
    await coord.startUnmanaged("com.a", {streamUrl: "rtmp://x"})
    startStream.mockImplementationOnce(async (request) => {
      expect(releaseCameraFovOverride).toHaveBeenCalledTimes(1)
      expect(fov.getDiagnosticSnapshot().owners).toMatchObject([{packageName: "com.a", fov: 102}])
      return streamStatusFor(request)
    })
    let completeStop!: () => void
    stopStream.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          completeStop = resolve
        }),
    )
    const stopped = coord.stop("com.a")
    const released = fov.releaseForApp("com.a", stopped)
    const crop = fov.setOverride("com.a", {fov: 102})
    const restarted = coord.startUnmanaged("com.a", {streamUrl: "rtmp://x"})
    await settle()
    expect(startStream).toHaveBeenCalledTimes(1)
    expect(setCameraFovOverride).toHaveBeenCalledTimes(1)
    expect(releaseCameraFovOverride).not.toHaveBeenCalled()

    completeStop()
    await Promise.all([released, crop, restarted])
    expect(startStream).toHaveBeenCalledTimes(2)
    expect(setCameraFovOverride.mock.calls[1]![0]).toMatchObject({fov: 102})
    await coord.stop("com.a")
    await fov.releaseForApp("com.a")
  })

  test("managed start waits for pending camera changes before provisioning", async () => {
    let ready!: () => void
    const barrier = new Promise<void>((resolve) => {
      ready = resolve
    })
    const coord = new PhoneStreamCoordinator(
      {hlsReadinessInitialDelayMs: 1, hlsReadinessPollMs: 1},
      {pendingCameraChanges: () => barrier},
    )
    const started = coord.startManaged("com.a", {})
    await settle()
    expect(provisionManagedStream).not.toHaveBeenCalled()
    expect(startStream).not.toHaveBeenCalled()
    ready()
    await started
    await coord.stop("com.a")
  })

  test("start does not wait for a later FOV release that depends on its queued stop", async () => {
    let barrier = Promise.resolve()
    const coord = new PhoneStreamCoordinator({}, {pendingCameraChanges: () => barrier})
    const started = coord.startUnmanaged("com.a", {streamUrl: "rtmp://x"})
    const stopped = coord.stop("com.a")
    barrier = stopped
    await Promise.all([started, stopped])
    expect(startStream).toHaveBeenCalledTimes(1)
    expect(stopStream).toHaveBeenCalledTimes(1)
  }, 1000)

  describe("BLE link suspension", () => {
    const timings = {
      hlsReadinessInitialDelayMs: 5,
      hlsReadinessPollMs: 5,
      cloudflareStatusPollMs: 1000,
      glassesGraceMs: 60,
    }

    test("link drop suspends without a JavaScript heartbeat watchdog", async () => {
      const link = fakeLink()
      const coord = new PhoneStreamCoordinator(timings, {linkSource: link.source})
      const updates: Array<{status: string; data?: Record<string, unknown>}> = []
      coord.setStatusSubscriber((_pkg, u) => updates.push({status: u.status, data: u.data}))
      const {streamId} = await coord.publishToPhone("com.a", {streamUrl: "rtmp://x"})
      await settle(35)

      link.set(false)
      await settle(35)

      expect(coord.isSuspended()).toBe(true)
      expect(coord.owns(streamId)).toBe(true)
      const suspended = updates.find((u) => u.status === LINK_STATUS.suspended)
      expect(suspended?.data).toMatchObject({reason: "glasses_disconnected", graceMs: 60})
      expect(coord.getDiagnosticSnapshot()).toMatchObject({active: true, suspended: true})
      link.set(true)
      await coord.stop("com.a")
    })

    test("link back within grace resumes the SAME stream without heartbeats", async () => {
      const link = fakeLink()
      const coord = new PhoneStreamCoordinator({...timings, glassesGraceMs: 10_000}, {linkSource: link.source})
      const updates: string[] = []
      coord.setStatusSubscriber((_pkg, u) => updates.push(u.status))
      const {streamId} = await coord.publishToPhone("com.a", {streamUrl: "rtmp://x"})

      link.set(false)
      await settle()
      link.set(true)
      await settle()

      expect(coord.isSuspended()).toBe(false)
      expect(coord.owns(streamId)).toBe(true)
      expect(updates).toEqual([LINK_STATUS.suspended, LINK_STATUS.resumed])
      expect(stopStream).not.toHaveBeenCalled()
      expect(startStream).toHaveBeenCalledTimes(1)
      await coord.stop("com.a")
    })

    test("grace expiry tears down with glasses_disconnected and defers the BLE stop to reconnect", async () => {
      const link = fakeLink()
      const coord = new PhoneStreamCoordinator(timings, {linkSource: link.source})
      const errors: Array<Record<string, unknown> | undefined> = []
      coord.setStatusSubscriber((_pkg, u) => {
        if (u.status === "error") errors.push(u.data)
      })
      const {streamId} = await coord.publishToPhone("com.a", {streamUrl: "rtmp://x"})

      link.set(false)
      await settle(90)

      expect(coord.owns(streamId)).toBe(false)
      expect(errors).toHaveLength(1)
      expect(errors[0]).toMatchObject({
        reason: "glasses_disconnected",
        teardownReason: "glasses_disconnected",
        publisherGone: false,
      })
      // No BLE write while the link is down…
      expect(stopStream).not.toHaveBeenCalled()
      expect(coord.getDiagnosticSnapshot()).toMatchObject({active: false, pendingBleStop: streamId})
      // …but the glasses get their stop as soon as the link returns.
      link.set(true)
      await settle()
      expect(stopStream).toHaveBeenCalledTimes(1)
      expect(coord.getDiagnosticSnapshot()).toMatchObject({active: false, pendingBleStop: null})
      // Nothing left listening once the deferred stop is flushed.
      expect(link.listenerCount()).toBe(0)
    })

    test("two consecutive Cloudflare 'publisher gone' probes end the grace early", async () => {
      const link = fakeLink()
      getManagedStreamStatus.mockImplementation(async () => ({isConnected: true, viewerCount: 0}))
      const coord = new PhoneStreamCoordinator(
        {...timings, cloudflareStatusPollMs: 10, glassesGraceMs: 10_000, suspendedPublisherGoneProbes: 2},
        {linkSource: link.source},
      )
      const errors: Array<Record<string, unknown> | undefined> = []
      coord.setStatusSubscriber((_pkg, u) => {
        if (u.status === "error") errors.push(u.data)
      })
      const {streamId} = await coord.startManaged("com.a", {ingest: "whip"})

      link.set(false)
      // Glasses powered off: Cloudflare stops seeing the publisher.
      getManagedStreamStatus.mockImplementation(async () => ({isConnected: false, viewerCount: 0}))
      await settle(60)

      expect(coord.owns(streamId)).toBe(false)
      expect(errors.at(-1)).toMatchObject({reason: "glasses_disconnected", publisherGone: true})
      expect(teardownManagedStream).toHaveBeenCalledWith("cf-input-test")
      link.set(true)
      await settle()
    })

    test("a single 'publisher gone' probe between connected probes does not end the grace", async () => {
      const link = fakeLink()
      let probe = 0
      getManagedStreamStatus.mockImplementation(async () => {
        probe += 1
        // Alternate: one miss, then seen again — a wobble, not a power-off.
        return {isConnected: probe % 2 === 1, viewerCount: 0}
      })
      const coord = new PhoneStreamCoordinator(
        {...timings, cloudflareStatusPollMs: 10, glassesGraceMs: 10_000, suspendedPublisherGoneProbes: 2},
        {linkSource: link.source},
      )
      const {streamId} = await coord.startManaged("com.a", {ingest: "whip"})
      link.set(false)
      await settle(80)
      expect(coord.owns(streamId)).toBe(true)
      expect(coord.isSuspended()).toBe(true)
      link.set(true)
      await coord.stop("com.a")
    })

    test("explicit stop while the link is down skips the BLE write and defers it", async () => {
      const link = fakeLink()
      const coord = new PhoneStreamCoordinator({...timings, glassesGraceMs: 10_000}, {linkSource: link.source})
      const {streamId} = await coord.publishToPhone("com.a", {streamUrl: "rtmp://x"})
      link.set(false)
      await settle()
      await coord.stop("com.a", streamId)
      expect(coord.owns(streamId)).toBe(false)
      expect(stopStream).not.toHaveBeenCalled()
      link.set(true)
      await settle()
      expect(stopStream).toHaveBeenCalledTimes(1)
    })

    test("discardPendingBleStop drops a failSuspended deferred stop so reconnect cannot hit the next generation", async () => {
      const link = fakeLink()
      const coord = new PhoneStreamCoordinator(timings, {linkSource: link.source})
      const {streamId} = await coord.publishToPhone("com.a", {streamUrl: "rtmp://x"})
      link.set(false)
      await settle(90)
      expect(coord.owns(streamId)).toBe(false)
      expect(coord.getDiagnosticSnapshot()).toMatchObject({active: false, pendingBleStop: streamId})
      // Publisher already gone (failSuspended after glassesGraceMs); SoftAP stopPublishing is a no-op.
      await coord.stop("com.a")
      expect(coord.getDiagnosticSnapshot()).toMatchObject({pendingBleStop: streamId})
      coord.discardPendingBleStop()
      expect(coord.getDiagnosticSnapshot()).toMatchObject({pendingBleStop: null})
      link.set(true)
      await settle()
      expect(stopStream).not.toHaveBeenCalled()
      const next = await coord.publishToPhone("com.a", {streamUrl: "rtmp://y"})
      expect(coord.owns(next.streamId)).toBe(true)
      expect(stopStream).not.toHaveBeenCalled()
      await coord.stop("com.a")
    })

    test("destroying generation N cannot flush stopStream into generation N+1", async () => {
      const link = fakeLink()
      const coord = new PhoneStreamCoordinator({...timings, glassesGraceMs: 10_000}, {linkSource: link.source})
      await coord.publishToPhone("com.a", {streamUrl: "rtmp://x"})
      link.set(false)
      await settle()
      await coord.stop("com.a")
      expect(stopStream).not.toHaveBeenCalled()
      coord.discardPendingBleStop()
      link.set(true)
      await settle()
      const next = await coord.publishToPhone("com.a", {streamUrl: "rtmp://y"})
      expect(coord.owns(next.streamId)).toBe(true)
      expect(stopStream).not.toHaveBeenCalled()
      await coord.stop("com.a")
      expect(stopStream).toHaveBeenCalledTimes(1)
    })

    test("a new stream started after reconnect supersedes the deferred stop", async () => {
      const link = fakeLink()
      const coord = new PhoneStreamCoordinator(timings, {linkSource: link.source})
      const first = await coord.publishToPhone("com.a", {streamUrl: "rtmp://x"})
      link.set(false)
      await settle(90)
      expect(coord.owns(first.streamId)).toBe(false)
      // Deferred stop is flushed on reconnect, before any start can run.
      link.set(true)
      await settle()
      expect(stopStream).toHaveBeenCalledTimes(1)
      const second = await coord.publishToPhone("com.a", {streamUrl: "rtmp://y"})
      expect(coord.owns(second.streamId)).toBe(true)
      expect(coord.getDiagnosticSnapshot()).toMatchObject({active: true, suspended: false})
      await coord.stop("com.a")
      expect(stopStream).toHaveBeenCalledTimes(2)
    })

    test("start is refused while the link is down, with the GLASSES_NOT_CONNECTED code", async () => {
      const link = fakeLink(false)
      const coord = new PhoneStreamCoordinator(timings, {linkSource: link.source})
      const err = await coord.publishToPhone("com.a", {streamUrl: "rtmp://x"}).catch((e) => e)
      expect(err).toBeInstanceOf(StreamConflictError)
      expect((err as InstanceType<typeof StreamConflictError>).code).toBe("GLASSES_NOT_CONNECTED")
      expect(startStream).not.toHaveBeenCalled()
    })

    test("link events while idle are ignored (no listener attached)", async () => {
      const link = fakeLink()
      const coord = new PhoneStreamCoordinator(timings, {linkSource: link.source})
      expect(link.listenerCount()).toBe(0)
      link.set(false)
      link.set(true)
      expect(coord.isSuspended()).toBe(false)
      const {streamId} = await coord.publishToPhone("com.a", {streamUrl: "rtmp://x"})
      expect(link.listenerCount()).toBe(1)
      await coord.stop("com.a", streamId)
      expect(link.listenerCount()).toBe(0)
    })
  })

  describe("unmanaged", () => {
    test("startUnmanaged sends the stream on from the phone: the glasses publish to its receiver", async () => {
      const coord = new PhoneStreamCoordinator()
      const {streamId} = await coord.startUnmanaged("com.a", {streamUrl: "srt://dest.test:9000"})
      expect((relayPrepare.mock.calls.at(-1)![0] as {ingestUrl: string}).ingestUrl).toBe("srt://dest.test:9000")
      expect((startStream.mock.calls.at(-1)![0] as {streamUrl: string}).streamUrl).toBe("http://192.168.43.2:8080/whip")
      expect(coord.owns(streamId)).toBe(true)
      await coord.stop("com.a")
    })

    test("publishToPhone commands glasses and returns a phone-minted streamId", async () => {
      const coord = new PhoneStreamCoordinator({
        hlsReadinessInitialDelayMs: 5,
        hlsReadinessPollMs: 5,
        cloudflareStatusPollMs: 1000,
      })
      const result = await coord.publishToPhone("com.a", {
        streamUrl: "rtmp://my.server/key",
        sound: false,
      })
      const {streamId} = result
      expect(streamId).toMatch(/^phone-u-/)
      expect(result.status).toBe("streaming")
      expect(result.resolvedConfig).toEqual({audio: {sampleRate: 16_000}})
      expect(startStream).toHaveBeenCalledTimes(1)
      const arg = startStream.mock.calls[0]![0] as {
        sound: boolean
        streamUrl: string
        streamId: string
      }
      expect(arg.streamUrl).toBe("rtmp://my.server/key")
      expect(arg.streamId).toBe(streamId)
      expect(arg.sound).toBe(false)
      expect("keepAlive" in arg).toBe(false)
      expect("keepAliveIntervalSeconds" in arg).toBe(false)
      expect(coord.owns(streamId)).toBe(true)
    })

    test("startUnmanaged rejects when another stream is active", async () => {
      const coord = new PhoneStreamCoordinator({
        hlsReadinessInitialDelayMs: 5,
        hlsReadinessPollMs: 5,
        cloudflareStatusPollMs: 1000,
      })
      await coord.publishToPhone("com.a", {streamUrl: "rtmp://x"})
      await expect(coord.publishToPhone("com.b", {streamUrl: "rtmp://y"})).rejects.toBeInstanceOf(StreamConflictError)
    })

    test("stop tears down the stream and reverses owns()", async () => {
      const coord = new PhoneStreamCoordinator({
        hlsReadinessInitialDelayMs: 5,
        hlsReadinessPollMs: 5,
        cloudflareStatusPollMs: 1000,
      })
      const {streamId} = await coord.publishToPhone("com.a", {streamUrl: "rtmp://x"})
      await coord.stop("com.a", streamId)
      expect(stopStream).toHaveBeenCalled()
      expect(coord.owns(streamId)).toBe(false)
    })

    test("stop is a no-op for a non-owning package", async () => {
      const coord = new PhoneStreamCoordinator({
        hlsReadinessInitialDelayMs: 5,
        hlsReadinessPollMs: 5,
        cloudflareStatusPollMs: 1000,
      })
      const {streamId} = await coord.publishToPhone("com.a", {streamUrl: "rtmp://x"})
      await coord.stop("com.b")
      expect(stopStream).not.toHaveBeenCalled()
      expect(coord.owns(streamId)).toBe(true)
    })

    test("start rolls back state if BluetoothSdk.startStream rejects", async () => {
      startStream.mockRejectedValueOnce(new Error("BLE down"))
      const coord = new PhoneStreamCoordinator({
        hlsReadinessInitialDelayMs: 5,
        hlsReadinessPollMs: 5,
        cloudflareStatusPollMs: 1000,
      })
      await expect(coord.publishToPhone("com.a", {streamUrl: "rtmp://x"})).rejects.toThrow("BLE down")
      // The glasses answered, so there is no publisher left to stop.
      expect(stopStream).not.toHaveBeenCalled()
      // Should be able to start another stream after the failure.
      await coord.publishToPhone("com.a", {streamUrl: "rtmp://y"})
      expect(startStream).toHaveBeenCalledTimes(2)
    })

    test("a start that times out stops the publisher the glasses may still be retrying", async () => {
      const timeout = Object.assign(new Error("start stream timed out waiting for glasses response."), {
        code: "request_timeout",
      })
      startStream.mockRejectedValueOnce(timeout)
      const coord = new PhoneStreamCoordinator({
        hlsReadinessInitialDelayMs: 5,
        hlsReadinessPollMs: 5,
        cloudflareStatusPollMs: 1000,
      })
      await expect(coord.publishToPhone("com.a", {streamUrl: "srt://x:1?passphrase=p"})).rejects.toBe(timeout)
      expect(stopStream).toHaveBeenCalledTimes(1)
      expect(coord.getDiagnosticSnapshot().active).toBe(false)
      await coord.publishToPhone("com.a", {streamUrl: "srt://x:1"})
      expect(startStream).toHaveBeenCalledTimes(2)
    })

    test("a failed stop after a start timeout is retried before the next start", async () => {
      const timeout = Object.assign(new Error("start stream timed out waiting for glasses response."), {
        code: "request_timeout",
      })
      startStream.mockRejectedValueOnce(timeout)
      stopStream.mockRejectedValueOnce(new Error("stop stream timed out"))
      const coord = new PhoneStreamCoordinator({
        hlsReadinessInitialDelayMs: 5,
        hlsReadinessPollMs: 5,
        cloudflareStatusPollMs: 1000,
      })
      await expect(coord.publishToPhone("com.a", {streamUrl: "srt://x:1"})).rejects.toBe(timeout)
      expect(coord.getDiagnosticSnapshot().pendingBleStop).not.toBeNull()

      const order: string[] = []
      stopStream.mockImplementationOnce(async () => {
        order.push("stop")
      })
      startStream.mockImplementationOnce(async (request) => {
        order.push("start")
        return streamStatusFor(request)
      })
      await coord.publishToPhone("com.a", {streamUrl: "srt://x:1"})
      expect(order).toEqual(["stop", "start"])
    })

    test("a start that times out with the link down stops the publisher on reconnect", async () => {
      const link = fakeLink()
      const timeout = Object.assign(new Error("start stream timed out waiting for glasses response."), {
        code: "request_timeout",
      })
      startStream.mockImplementationOnce(async () => {
        link.set(false)
        throw timeout
      })
      const coord = new PhoneStreamCoordinator(
        {hlsReadinessInitialDelayMs: 5, hlsReadinessPollMs: 5, cloudflareStatusPollMs: 1000},
        {linkSource: link.source},
      )
      await expect(coord.publishToPhone("com.a", {streamUrl: "srt://x:1"})).rejects.toBe(timeout)
      expect(stopStream).not.toHaveBeenCalled()
      link.set(true)
      await settle()
      expect(stopStream).toHaveBeenCalledTimes(1)
      expect(link.listenerCount()).toBe(0)
    })
  })

  describe("managed", () => {
    test("WHIP probes Cloudflare immediately and retries quickly during startup", async () => {
      getManagedStreamStatus
        .mockImplementationOnce(async () => ({isConnected: false, viewerCount: 0}))
        .mockImplementationOnce(async () => ({isConnected: true, viewerCount: 0}))

      const coord = new PhoneStreamCoordinator({
        cloudflareStartupPollInitialMs: 5,
        cloudflareStatusPollMs: 1000,
        hlsReadinessPollMs: 1000,
        hlsReadinessMaxAttempts: 5,
      })
      const result = await coord.startManaged("com.a", {ingest: "whip"})

      expect(result.mode).toBe("webrtc")
      expect(result.webrtcUrl).toBe("https://playback.test/abc/whep")
      expect(getManagedStreamStatus).toHaveBeenCalledTimes(2)
      await coord.stop("com.a")
    })

    test("WHIP startup resolves when the immediate probe is already connected", async () => {
      const coord = new PhoneStreamCoordinator({
        cloudflareStartupPollInitialMs: 5,
        cloudflareStatusPollMs: 1000,
      })

      const result = await coord.startManaged("com.a", {ingest: "whip"})

      expect(result.mode).toBe("webrtc")
      expect(getManagedStreamStatus).toHaveBeenCalledTimes(1)
      await coord.stop("com.a")
    })

    test("Cloudflare connected cannot unlock playback before the native uplink connects", async () => {
      let relayStatus!: (status: string, reason: string) => void
      const coord = new PhoneStreamCoordinator(
        {
          cloudflareStartupPollInitialMs: 5,
          cloudflareStatusPollMs: 5,
        },
        {
          relayFactory: (_options, status) => {
            relayStatus = status
            return {
              start: async () => undefined,
              stop: async () => {},
              cancel() {},
              owns: () => false,
              handleGlassesStatus: () => false,
            }
          },
        },
      )
      const updates: string[] = []
      coord.setStatusSubscriber((_pkg, update) => updates.push(update.status))
      let resolved = false
      const starting = coord.startManaged("com.a", {ingest: "whip"}).then((result) => {
        resolved = true
        return result
      })
      try {
        await settle(20)
        expect(getManagedStreamStatus).toHaveBeenCalled()
        expect(resolved).toBe(false)
        expect(updates).not.toContain("webrtc_ready")
        relayStatus("connected", "Phone publisher connected")
        await starting
        expect(updates).toContain("webrtc_ready")
      } finally {
        await coord.stop("com.a")
      }
    })

    test("WHIP BLE start timeout does not fall back to RTMP", async () => {
      startStream.mockRejectedValueOnce(new Error("Request timed out waiting for glasses response."))
      const coord = new PhoneStreamCoordinator({
        cloudflareStartupPollInitialMs: 1,
        cloudflareStatusPollMs: 5,
        hlsReadinessInitialDelayMs: 5,
        hlsReadinessPollMs: 5,
      })

      await expect(coord.startManaged("com.a", {ingest: "whip"})).rejects.toThrow(
        /timed out waiting for glasses response/,
      )
      expect(provisionManagedStream).toHaveBeenCalledTimes(1)
      expect(startStream).toHaveBeenCalledTimes(1)
    })

    test("WHIP startup fails when Cloudflare never reports the publisher", async () => {
      getManagedStreamStatus.mockImplementation(async () => ({isConnected: false, viewerCount: 0}))
      const coord = new PhoneStreamCoordinator({
        cloudflareStartupPollInitialMs: 1,
        cloudflareStatusPollMs: 5,
        hlsReadinessInitialDelayMs: 5,
        hlsReadinessPollMs: 5,
        hlsReadinessMaxAttempts: 1,
      })

      await expect(coord.startManaged("com.a", {ingest: "whip"})).rejects.toThrow(
        /WebRTC ingest never reached Cloudflare/,
      )
      expect(startStream).toHaveBeenCalledTimes(1)
      const arg = startStream.mock.calls[0]![0] as {streamUrl: string}
      expect(arg.streamUrl).toBe("http://192.168.43.2:8080/whip")
      expect(relayPrepare).toHaveBeenCalled()
    })

    test("startManaged provisions Cloudflare and resolves when HLS is ready", async () => {
      const coord = new PhoneStreamCoordinator({
        hlsReadinessInitialDelayMs: 5,
        hlsReadinessPollMs: 5,
        cloudflareStatusPollMs: 1000,
      })
      const result = await coord.startManaged("com.a", {
        audio: {bitrate: 64_000},
        sound: false,
        video: {fps: 30},
      })
      expect(result.streamId).toMatch(/^phone-m-/)
      expect(result.status).toBe("streaming")
      expect(result.resolvedConfig).toEqual({audio: {sampleRate: 16_000}})
      expect(result.liveInputId).toBe("cf-input-test")
      expect(result.hlsUrl).toBe("https://playback.test/abc/manifest/video.m3u8")
      expect(result.webrtcUrl).toBe("https://playback.test/abc/whep")
      expect(provisionManagedStream).toHaveBeenCalledTimes(1)
      const arg = startStream.mock.calls[0]![0] as {
        audio: unknown
        sound: boolean
        streamUrl: string
        video: unknown
      }
      // SRT preferred over WHIP/RTMP: Cloudflare's WebRTC ingest doesn't feed
      // HLS playback or recording, and SRT survives RTMPS-hostile firewalls.
      // The phone sends it on; the glasses publish to the phone's receiver.
      expect((relayPrepare.mock.calls.at(-1)![0] as {ingestUrl: string}).ingestUrl).toBe("srt://ingest.test/abc")
      expect(arg.streamUrl).toBe("http://192.168.43.2:8080/whip")
      expect(arg.sound).toBe(false)
      expect(arg.video).toEqual({fps: 30})
      expect(arg.audio).toEqual({bitrate: 64_000})
      expect("keepAlive" in arg).toBe(false)
      expect("keepAliveIntervalSeconds" in arg).toBe(false)
    })

    test("a managed start that times out stops the glasses publisher", async () => {
      const timeout = Object.assign(new Error("start stream timed out waiting for glasses response."), {
        code: "request_timeout",
      })
      startStream.mockRejectedValueOnce(timeout)
      const coord = new PhoneStreamCoordinator({
        hlsReadinessInitialDelayMs: 5,
        hlsReadinessPollMs: 5,
        cloudflareStatusPollMs: 1000,
      })
      await expect(coord.startManaged("com.a", {})).rejects.toBe(timeout)
      expect(stopStream).toHaveBeenCalledTimes(1)
      expect(coord.getDiagnosticSnapshot().active).toBe(false)
    })

    test("startManaged forwards captureAudio=false onto the BLE start_stream payload", async () => {
      const coord = new PhoneStreamCoordinator({
        hlsReadinessInitialDelayMs: 5,
        hlsReadinessPollMs: 5,
        cloudflareStatusPollMs: 1000,
      })
      await coord.startManaged("com.a", {ingest: "whip", captureAudio: false})
      const arg = startStream.mock.calls[0]![0] as {captureAudio?: boolean}
      expect(arg.captureAudio).toBe(false)
    })

    test("RTMP preference publishes to the RTMP ingest URL", async () => {
      const coord = new PhoneStreamCoordinator({
        hlsReadinessInitialDelayMs: 5,
        hlsReadinessPollMs: 5,
        cloudflareStatusPollMs: 1000,
      })
      const result = await coord.startManaged("com.a", {ingest: "rtmp"})
      expect(result.mode).toBe("hls")
      expect((relayPrepare.mock.calls.at(-1)![0] as {ingestUrl: string}).ingestUrl).toBe("rtmp://ingest.test/abc")
      await coord.stop("com.a")
    })

    test("a phone whose relay can't send SRT takes the RTMPS ingest", async () => {
      const coord = new PhoneStreamCoordinator(
        {hlsReadinessInitialDelayMs: 5, hlsReadinessPollMs: 5, cloudflareStatusPollMs: 1000},
        {relaySendsSrt: () => false},
      )
      await coord.startManaged("com.a", {})
      expect((relayPrepare.mock.calls.at(-1)![0] as {ingestUrl: string}).ingestUrl).toBe("rtmp://ingest.test/abc")
      await coord.stop("com.a")
    })

    test("second miniapp joins existing managed stream and gets same URLs", async () => {
      const coord = new PhoneStreamCoordinator({
        hlsReadinessInitialDelayMs: 5,
        hlsReadinessPollMs: 5,
        cloudflareStatusPollMs: 1000,
      })
      const a = await coord.startManaged("com.a", {})
      const b = await coord.startManaged("com.b", {})
      expect(b.streamId).toBe(a.streamId)
      expect(b.hlsUrl).toBe(a.hlsUrl)
      // Provision called exactly ONCE; second join was a refcount add.
      expect(provisionManagedStream).toHaveBeenCalledTimes(1)
    })

    test("second miniapp passing restream destinations is rejected", async () => {
      const coord = new PhoneStreamCoordinator({
        hlsReadinessInitialDelayMs: 5,
        hlsReadinessPollMs: 5,
        cloudflareStatusPollMs: 1000,
      })
      await coord.startManaged("com.a", {})
      await expect(
        coord.startManaged("com.b", {
          restreamDestinations: [{url: "rtmp://yt/STREAM-KEY", name: "YT"}],
        }),
      ).rejects.toBeInstanceOf(StreamConflictError)
    })

    test("multi-subscriber: stop from one keeps stream alive; last stop tears down", async () => {
      const coord = new PhoneStreamCoordinator({
        hlsReadinessInitialDelayMs: 5,
        hlsReadinessPollMs: 5,
        cloudflareStatusPollMs: 1000,
      })
      const a = await coord.startManaged("com.a", {})
      await coord.startManaged("com.b", {})
      await coord.stop("com.a")
      expect(teardownManagedStream).not.toHaveBeenCalled()
      expect(stopStream).not.toHaveBeenCalled()
      await coord.stop("com.b", a.streamId)
      expect(teardownManagedStream).toHaveBeenCalledWith("cf-input-test")
      expect(stopStream).toHaveBeenCalled()
    })

    test("stops the publisher before asking Cloudflare to clean up", async () => {
      const order: string[] = []
      stopStream.mockImplementationOnce(async () => {
        order.push("publisher-stop")
      })
      teardownManagedStream.mockImplementationOnce(async () => {
        order.push("cloud-teardown")
      })
      const coord = new PhoneStreamCoordinator({
        hlsReadinessInitialDelayMs: 5,
        hlsReadinessPollMs: 5,
        cloudflareStatusPollMs: 1000,
      })

      const stream = await coord.startManaged("com.a", {})
      await coord.stop("com.a", stream.streamId)

      expect(order).toEqual(["publisher-stop", "cloud-teardown"])
    })

    test("does not hold the stream lock while remote cleanup is pending", async () => {
      let finishRemoteCleanup!: () => void
      teardownManagedStream.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishRemoteCleanup = resolve
          }),
      )
      const coord = new PhoneStreamCoordinator({
        hlsReadinessInitialDelayMs: 5,
        hlsReadinessPollMs: 5,
        cloudflareStatusPollMs: 1000,
      })

      const first = await coord.startManaged("com.a", {})
      await coord.stop("com.a", first.streamId)
      const second = await coord.startManaged("com.b", {})

      expect(second.streamId).not.toBe(first.streamId)
      finishRemoteCleanup()
      await coord.stop("com.b", second.streamId)
    })

    test("managed cannot start while unmanaged is active", async () => {
      const coord = new PhoneStreamCoordinator({
        hlsReadinessInitialDelayMs: 5,
        hlsReadinessPollMs: 5,
        cloudflareStatusPollMs: 1000,
      })
      await coord.startUnmanaged("com.a", {streamUrl: "rtmp://x"})
      await expect(coord.startManaged("com.b", {})).rejects.toBeInstanceOf(StreamConflictError)
    })

    test("provision failure surfaces to caller and leaves coordinator clean", async () => {
      provisionManagedStream.mockRejectedValueOnce(new Error("cf 502"))
      const coord = new PhoneStreamCoordinator({
        hlsReadinessInitialDelayMs: 5,
        hlsReadinessPollMs: 5,
        cloudflareStatusPollMs: 1000,
      })
      await expect(coord.startManaged("com.a", {})).rejects.toThrow("cf 502")
      // Coordinator should be ready to accept a new stream.
      const {streamId} = await coord.startUnmanaged("com.a", {streamUrl: "rtmp://x"})
      expect(coord.owns(streamId)).toBe(true)
    })
  })

  describe("status routing", () => {
    test("fanout delivers status to all subscribers of a managed stream", async () => {
      const coord = new PhoneStreamCoordinator({
        hlsReadinessInitialDelayMs: 5,
        hlsReadinessPollMs: 5,
        cloudflareStatusPollMs: 1000,
      })
      const updates: Array<{pkg: string; status: string}> = []
      coord.setStatusSubscriber((pkg, update) => updates.push({pkg, status: update.status}))
      const result = await coord.startManaged("com.a", {})
      await coord.startManaged("com.b", {})
      coord.handleGlassesStatus({
        type: "stream_status",
        kind: "lifecycle",
        status: "streaming",
        streamId: `${result.streamId}-relay-1`,
      } as never)
      const streaming = updates.filter((u) => u.status === "streaming")
      expect(streaming.map((u) => u.pkg).sort()).toEqual(["com.a", "com.b"])
    })

    test("fanout strips live bitrate telemetry when FPS telemetry is off", async () => {
      const coord = new PhoneStreamCoordinator({
        hlsReadinessInitialDelayMs: 5,
        hlsReadinessPollMs: 5,
        cloudflareStatusPollMs: 1000,
      })
      let telemetry: Record<string, unknown> | undefined
      coord.setStatusSubscriber((_pkg, update) => {
        if (update.status === "streaming") telemetry = update.data
      })
      const {streamId} = await coord.publishToPhone("com.a", {streamUrl: "http://192.168.43.2:8080/whip"})

      coord.handleGlassesStatus({
        type: "stream_status",
        kind: "lifecycle",
        status: "streaming",
        streamId,
        stats: {bitrate: 912_345, fps: 19.8, duration: 31, temperatureC: 54.6},
      } as never)

      expect(telemetry?.stats).toBeUndefined()
      await coord.stop("com.a")
    })

    test("glasses transient error does NOT tear down (publisher auto-recovers)", async () => {
      const coord = new PhoneStreamCoordinator({
        hlsReadinessInitialDelayMs: 5,
        hlsReadinessPollMs: 5,
        cloudflareStatusPollMs: 1000,
      })
      const {streamId} = await coord.publishToPhone("com.a", {streamUrl: "http://192.168.43.2:8080/whip"})
      coord.handleGlassesStatus({
        type: "stream_status",
        kind: "error",
        status: "error",
        streamId,
        errorDetails: "publisher hiccuped",
      } as never)
      await new Promise((r) => setTimeout(r, 5))
      // The glasses publisher retries after errors (error -> reconnecting ->
      // reconnected); tearing down here would delete the live input out from
      // under a publisher that comes right back.
      expect(coord.owns(streamId)).toBe(true)
      await coord.stop("com.a")
    })

    test("terminal publisher error settles ownership and preserves details", async () => {
      const coord = new PhoneStreamCoordinator()
      let errorData: Record<string, unknown> | undefined
      coord.setStatusSubscriber((_pkg, update) => {
        if (update.status === "error") errorData = update.data
      })
      const {streamId} = await coord.publishToPhone("com.a", {streamUrl: "http://192.168.43.2:8080/whip"})
      coord.handleGlassesStatus({
        type: "stream_status",
        kind: "error",
        status: "error",
        streamId,
        terminal: true,
        errorDetails: "Controller stopped responding",
      })
      await settle()
      expect(coord.owns(streamId)).toBe(false)
      expect(errorData?.errorDetails).toBe("Controller stopped responding")
      expect(stopStream).not.toHaveBeenCalled()
    })

    test("ASG restart stopped snapshot without a stream ID clears phone ownership", async () => {
      const coord = new PhoneStreamCoordinator()
      const {streamId} = await coord.publishToPhone("com.a", {streamUrl: "http://192.168.43.2:8080/whip"})
      coord.handleGlassesStatus({
        type: "stream_status",
        kind: "snapshot",
        status: "stopped",
        sid: "restarted",
        revision: 0,
        terminal: true,
        streaming: false,
        reconnecting: false,
      })
      await settle()
      expect(coord.owns(streamId)).toBe(false)
      expect(stopStream).not.toHaveBeenCalled()
    })

    test("glasses reconnect_failed (gave up) triggers teardown", async () => {
      const coord = new PhoneStreamCoordinator({
        hlsReadinessInitialDelayMs: 5,
        hlsReadinessPollMs: 5,
        cloudflareStatusPollMs: 1000,
      })
      const {streamId} = await coord.publishToPhone("com.a", {streamUrl: "http://192.168.43.2:8080/whip"})
      coord.handleGlassesStatus({
        type: "stream_status",
        kind: "reconnect",
        status: "reconnect_failed",
        streamId,
        maxAttempts: 10,
      } as never)
      // Teardown is async; let it settle.
      await new Promise((r) => setTimeout(r, 5))
      expect(stopStream).not.toHaveBeenCalled()
      expect(coord.owns(streamId)).toBe(false)
    })
  })

  describe("concurrency / transition lock", () => {
    test("two concurrent startManaged calls only provision once and share URLs", async () => {
      // Make the underlying provision slow so the two callers genuinely
      // overlap (without the lock, both would pass the precheck).
      provisionManagedStream.mockImplementationOnce(async () => {
        await new Promise((r) => setTimeout(r, 30))
        return {
          liveInputId: "cf-input-test",
          rtmpUrl: "rtmp://ingest.test/abc",
          srtUrl: "srt://ingest.test/abc",
          hlsUrl: "https://playback.test/abc/manifest/video.m3u8",
          dashUrl: "https://playback.test/abc/manifest/video.mpd",
          webrtcUrl: "https://playback.test/abc/whep",
          webrtcPublishUrl: "https://ingest.test/abc/whip",
          outputs: [],
        }
      })
      const coord = new PhoneStreamCoordinator({
        hlsReadinessInitialDelayMs: 5,
        hlsReadinessPollMs: 5,
        cloudflareStatusPollMs: 1000,
      })
      const [a, b] = await Promise.all([coord.startManaged("com.a", {}), coord.startManaged("com.b", {})])
      expect(a.streamId).toBe(b.streamId)
      expect(provisionManagedStream).toHaveBeenCalledTimes(1)
      expect(startStream).toHaveBeenCalledTimes(1)
    })

    test("concurrent startUnmanaged calls — second rejects, first wins", async () => {
      // Slow the first BLE start so the two callers overlap.
      startStream.mockImplementationOnce(async (req: unknown) => {
        await new Promise((r) => setTimeout(r, 30))
        return streamStatusFor(req)
      })
      const coord = new PhoneStreamCoordinator({
        hlsReadinessInitialDelayMs: 5,
        hlsReadinessPollMs: 5,
        cloudflareStatusPollMs: 1000,
      })
      const results = await Promise.allSettled([
        coord.startUnmanaged("com.a", {streamUrl: "rtmp://a"}),
        coord.startUnmanaged("com.b", {streamUrl: "rtmp://b"}),
      ])
      const fulfilled = results.filter((r) => r.status === "fulfilled")
      const rejected = results.filter((r) => r.status === "rejected")
      expect(fulfilled).toHaveLength(1)
      expect(rejected).toHaveLength(1)
      expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(StreamConflictError)
      expect(startStream).toHaveBeenCalledTimes(1)
    })

    test("stop waits for an in-flight start to finish before calling stopStream", async () => {
      // Slow the BLE start; the stop should queue behind it.
      const order: string[] = []
      startStream.mockImplementationOnce(async (req: unknown) => {
        order.push("start-begin")
        await new Promise((r) => setTimeout(r, 30))
        order.push("start-end")
        return streamStatusFor(req)
      })
      stopStream.mockImplementationOnce(async () => {
        order.push("stop")
      })
      const coord = new PhoneStreamCoordinator({
        hlsReadinessInitialDelayMs: 5,
        hlsReadinessPollMs: 5,
        cloudflareStatusPollMs: 1000,
      })
      const startP = coord.startUnmanaged("com.a", {streamUrl: "rtmp://x"})
      // Fire stop before start has resolved. Without the lock, stop would
      // immediately call BluetoothSdk.stopStream and clear `current`, racing
      // with the still-in-flight start.
      const stopP = coord.stop("com.a")
      await Promise.all([startP, stopP])
      expect(order).toEqual(["start-begin", "start-end", "stop"])
    })
  })
})

describe("managed relay ownership", () => {
  test("a failed start returns without waiting for remote cleanup and releases the transition lock", async () => {
    const coord = new PhoneStreamCoordinator()
    let finishCleanup!: () => void
    teardownManagedStream.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishCleanup = resolve
        }),
    )
    const startupError = new Error("hotspot enable timed out")
    relayHoldWifi.mockRejectedValueOnce(startupError)
    try {
      await expect(coord.startManaged("com.a", {ingest: "whip"})).rejects.toBe(startupError)
      expect(coord.getDiagnosticSnapshot().active).toBe(false)
      await coord.startManaged("com.b", {ingest: "whip"})
      expect(coord.getDiagnosticSnapshot().playbackReady).toBe(true)
    } finally {
      finishCleanup?.()
      await coord.stop("com.a")
      await coord.stop("com.b")
    }
  })

  test("Stop interrupts pending permission preparation before waiting for the transition lock", async () => {
    const coord = new PhoneStreamCoordinator()
    let cancelPrepare!: (error: Error) => void
    let finishCleanup!: () => void
    const cleanup = new Promise<void>((resolve) => {
      finishCleanup = resolve
    })
    relayPrepare.mockImplementationOnce(
      () =>
        new Promise<string>((_resolve, reject) => {
          cancelPrepare = reject
        }),
    )
    relayStop.mockImplementationOnce(async () => {
      cancelPrepare(new Error("Relay cancelled"))
      await cleanup
    })
    const starting = coord.startManaged("com.a", {ingest: "whip"}).catch((error) => error)
    await settle()
    const beforeStop = relayStop.mock.calls.length
    const stopping = coord.stop("com.a")
    try {
      await settle()
      expect(relayStop.mock.calls.length - beforeStop).toBe(1)
      expect(coord.getDiagnosticSnapshot().active).toBe(true)
      expect(startStream).not.toHaveBeenCalled()
      finishCleanup()
      expect(await starting).toBeInstanceOf(Error)
      await stopping
      expect(coord.getDiagnosticSnapshot().active).toBe(false)
      expect(teardownManagedStream).toHaveBeenCalled()
      await coord.startManaged("com.b", {ingest: "whip"})
      await coord.stop("com.b")
    } finally {
      cancelPrepare(new Error("test cleanup"))
      finishCleanup()
      await stopping
    }
  })

  test("two WHIP subscribers share one receiver and last stop releases it", async () => {
    const coord = new PhoneStreamCoordinator()
    const beforeStart = relayPrepare.mock.calls.length
    const beforeStop = relayStop.mock.calls.length
    const first = await coord.startManaged("com.a", {ingest: "whip"})
    const second = await coord.startManaged("com.b", {ingest: "whip"})
    expect(second.streamId).toBe(first.streamId)
    expect(relayPrepare.mock.calls.length - beforeStart).toBe(1)
    await coord.stop("com.a")
    expect(relayStop.mock.calls.length - beforeStop).toBe(0)
    await coord.stop("com.b")
    expect(relayStop.mock.calls.length - beforeStop).toBe(1)
  })

  test("failed relay cleanup blocks subscribers until stop succeeds", async () => {
    const coord = new PhoneStreamCoordinator()
    await coord.startManaged("com.a", {ingest: "whip"})
    relayStop.mockRejectedValueOnce(new Error("still draining"))
    await expect(coord.stop("com.a")).rejects.toThrow("still draining")
    await expect(coord.startManaged("com.b", {ingest: "whip"})).rejects.toThrow("cleanup has not completed")
    await coord.stop("com.a")
    expect(coord.getDiagnosticSnapshot().active).toBe(false)
  })

  test("a reconnect retries failed native cleanup instead of resuming a stopped stream", async () => {
    const link = fakeLink()
    const coord = new PhoneStreamCoordinator({}, {linkSource: link.source})
    const status = mock(() => {})
    coord.setStatusSubscriber(status)
    try {
      await coord.startManaged("com.a", {ingest: "whip"})
      relayStop.mockRejectedValueOnce(new Error("still draining"))
      await expect(coord.stop("com.a")).rejects.toThrow("still draining")
      const stopsBeforeReconnect = relayStop.mock.calls.length
      status.mockClear()
      // The reconnect arrives before queued cleanup runs: the relay must now
      // confirm the native/BLE stop instead of taking the offline deferral path.
      link.set(false)
      link.set(true)
      await settle()
      expect(relayStop.mock.calls.length - stopsBeforeReconnect).toBe(1)
      expect(coord.getDiagnosticSnapshot()).toEqual({active: false, pendingBleStop: null})
      expect(status).not.toHaveBeenCalled()
      expect(link.listenerCount()).toBe(0)
    } finally {
      await coord.stop("com.a")
    }
  })

  test("WHIP does not fall back to glasses internet Wi-Fi when provisioning omits its endpoint", async () => {
    const coord = new PhoneStreamCoordinator()
    provisionManagedStream.mockImplementationOnce(async () => ({
      liveInputId: "no-whip",
      rtmpUrl: "rtmp://test",
      srtUrl: "srt://test",
      hlsUrl: "https://test/hls",
      dashUrl: "https://test/dash",
      webrtcUrl: "",
      webrtcPublishUrl: "",
      outputs: [],
    }))
    await expect(coord.startManaged("com.a", {ingest: "whip"})).rejects.toThrow("no usable ingest")
    expect(startStream).not.toHaveBeenCalled()
    expect(teardownManagedStream).toHaveBeenCalledWith("no-whip")
  })

  test("stop without BLE releases phone resources and stops the glasses stream when BLE returns", async () => {
    const link = fakeLink()
    const coord = new PhoneStreamCoordinator({}, {linkSource: link.source})
    const releasesBefore = relayRelease.mock.calls.length
    await coord.startManaged("com.a", {ingest: "whip"})
    link.set(false)
    await coord.stop("com.a")
    expect(stopStream).not.toHaveBeenCalled()
    // The Wi-Fi hold goes back to the service at once; it turns the AP off when nobody holds it.
    expect(relayRelease.mock.calls.length).toBe(releasesBefore + 1)
    link.set(true)
    await settle()
    expect(stopStream).toHaveBeenCalledTimes(1)
    expect(link.listenerCount()).toBe(0)
  })
})

describe("relay stop while playback is warming up", () => {
  test("stop between entry setup and readiness registration rejects the start", async () => {
    const coord = new PhoneStreamCoordinator()
    let stopping: Promise<void> | undefined
    getManagedStreamStatus.mockImplementationOnce(async () => {
      stopping = coord.stop("com.a")
      return {isConnected: false, viewerCount: 0}
    })
    await expect(coord.startManaged("com.a", {ingest: "whip"})).rejects.toThrow("stopped before playback readiness")
    await stopping
  })

  test("an in-flight cloud probe cannot announce readiness during slow native cleanup", async () => {
    const coord = new PhoneStreamCoordinator()
    const updates: string[] = []
    coord.setStatusSubscriber((_pkg, update) => updates.push(update.status))
    let reply!: (status: {isConnected: boolean; viewerCount: number}) => void
    getManagedStreamStatus.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          reply = resolve
        }),
    )
    const starting = coord.startManaged("com.a", {ingest: "whip"}).catch((error) => error)
    await settle()
    let cleaned!: () => void
    relayStop.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          cleaned = resolve
        }),
    )
    const stopping = coord.stop("com.a")
    await settle()
    reply({isConnected: true, viewerCount: 0})
    await settle()
    expect(updates).not.toContain("webrtc_ready")
    expect(await starting).toBeInstanceOf(Error)
    cleaned()
    await stopping
  })
})

test("automatic timeout reports native cleanup failure and keeps its owner until stop succeeds", async () => {
  const coord = new PhoneStreamCoordinator({
    cloudflareStartupPollInitialMs: 1,
    cloudflareStatusPollMs: 1,
    hlsReadinessMaxAttempts: 2,
    hlsReadinessPollMs: 2,
  })
  const reasons: unknown[] = []
  coord.setStatusSubscriber((_pkg, update) => reasons.push(update.data?.reason))
  getManagedStreamStatus.mockImplementation(async () => ({isConnected: false, viewerCount: 0}))
  relayStop.mockRejectedValueOnce(new Error("native still draining"))
  await expect(coord.startManaged("com.a", {ingest: "whip"})).rejects.toThrow("never reached Cloudflare")
  await settle(10)
  expect(reasons).toContain("cleanup_failed")
  expect(coord.getDiagnosticSnapshot().active).toBe(true)
  await coord.stop("com.a")
  expect(coord.getDiagnosticSnapshot().active).toBe(false)
})

describe("glasses status in WHIP relay mode", () => {
  test("the live attempt's glasses status reaches miniapps under the managed streamId", async () => {
    const coord = new PhoneStreamCoordinator()
    const updates: Array<{source: string; status: string; streamId: string; data?: Record<string, unknown>}> = []
    coord.setStatusSubscriber((_pkg, update) => updates.push(update))
    const {streamId} = await coord.startManaged("com.a", {ingest: "whip"})
    try {
      coord.handleGlassesStatus({
        type: "stream_status",
        kind: "reconnect",
        status: "reconnecting",
        streamId: `${streamId}-relay-1`,
        attempt: 1,
        maxAttempts: 5,
      } as never)
      // A late status from an attempt that is not live stays internal.
      coord.handleGlassesStatus({
        type: "stream_status",
        kind: "lifecycle",
        status: "streaming",
        streamId: `${streamId}-relay-0`,
      } as never)

      const glasses = updates.filter((u) => u.source === "glasses")
      expect(glasses).toHaveLength(1)
      expect(glasses[0]).toMatchObject({
        streamId,
        status: "reconnecting",
        data: {streamId, kind: "reconnect", attempt: 1, maxAttempts: 5},
      })
    } finally {
      await coord.stop("com.a")
    }
  })

  test("a glasses stop is reported as the relay reconnecting, not as the stream stopping", async () => {
    const coord = new PhoneStreamCoordinator()
    const updates: Array<{source: string; status: string}> = []
    coord.setStatusSubscriber((_pkg, update) => updates.push(update))
    const {streamId} = await coord.startManaged("com.a", {ingest: "whip"})
    try {
      coord.handleGlassesStatus({
        type: "stream_status",
        kind: "lifecycle",
        status: "stopped",
        streamId: `${streamId}-relay-1`,
      } as never)
      await settle()
      expect(updates.some((u) => u.source === "glasses" && u.status === "stopped")).toBe(false)
      expect(updates).toContainEqual(expect.objectContaining({source: "coordinator", status: "reconnecting"}))
    } finally {
      await coord.stop("com.a")
    }
  })
})

describe("relay preview source", () => {
  const stubRelay = () => ({
    start: async () => undefined,
    stop: async () => {},
    cancel() {},
    owns: () => false,
    handleGlassesStatus: () => false,
  })

  test("the package that provisioned a WHIP stream owns its relay preview", async () => {
    const coord = new PhoneStreamCoordinator()
    try {
      expect(coord.relayPreviewSource()).toBeNull()
      await coord.startManaged("com.call", {ingest: "whip"})
      const streamId = coord.getDiagnosticSnapshot().streamId as string
      expect(coord.relayPreviewSource()).toEqual({ownerPackage: "com.call", instanceId: `relay-${streamId}`})
      expect(coord.getDiagnosticSnapshot()).toMatchObject({previewOwner: "com.call", relayPreview: true})
    } finally {
      await coord.stop("com.call")
    }
  })

  test("a package that joins the stream never becomes the owner", async () => {
    const coord = new PhoneStreamCoordinator()
    try {
      await coord.startManaged("com.call", {ingest: "whip"})
      const before = coord.relayPreviewSource()
      await coord.startManaged("com.other", {ingest: "whip"})
      expect(coord.relayPreviewSource()).toEqual(before)
      expect(coord.relayPreviewSource()?.ownerPackage).toBe("com.call")
    } finally {
      await coord.stop("com.call")
      await coord.stop("com.other")
    }
  })

  test("a stream the phone does not relay has no preview source", async () => {
    const coord = new PhoneStreamCoordinator({hlsReadinessInitialDelayMs: 1, hlsReadinessPollMs: 5})
    const released: string[] = []
    coord.onRelayPreviewReleased((id) => released.push(id))
    await coord.startManaged("com.call", {ingest: "srt"})
    expect(coord.relayPreviewSource()).toBeNull()
    expect(coord.getDiagnosticSnapshot()).toMatchObject({relayPreview: false})
    await coord.stop("com.call")
    expect(released).toEqual([])
  })

  test("encoded passthrough has no preview source: the phone holds no decoded frame", async () => {
    const coord = new PhoneStreamCoordinator()
    const released: string[] = []
    coord.onRelayPreviewReleased((id) => released.push(id))
    await coord.startManaged("com.call", {ingest: "whip", videoPassthrough: true})
    expect(coord.relayPreviewSource()).toBeNull()
    await coord.stop("com.call")
    expect(released).toEqual([])
  })

  test("the owner unsubscribing ends the source even while the stream lives on for another package", async () => {
    const coord = new PhoneStreamCoordinator()
    const released: string[] = []
    coord.onRelayPreviewReleased((id) => released.push(id))
    try {
      await coord.startManaged("com.call", {ingest: "whip"})
      const instanceId = coord.relayPreviewSource()!.instanceId
      await coord.startManaged("com.other", {ingest: "whip"})
      await coord.stop("com.call")
      expect(released).toEqual([instanceId])
      expect(coord.relayPreviewSource()).toBeNull()
      expect(coord.getDiagnosticSnapshot()).toMatchObject({
        active: true,
        subscribers: ["com.other"],
        previewOwner: null,
      })
      // Neither the remaining subscriber nor the returning provisioner inherits the picture.
      await coord.startManaged("com.call", {ingest: "whip"})
      expect(coord.relayPreviewSource()).toBeNull()
    } finally {
      await coord.stop("com.call")
      await coord.stop("com.other")
    }
    expect(released).toHaveLength(1)
  })

  test("a joiner leaving does not end the owner's source", async () => {
    const coord = new PhoneStreamCoordinator()
    const released: string[] = []
    coord.onRelayPreviewReleased((id) => released.push(id))
    try {
      await coord.startManaged("com.call", {ingest: "whip"})
      await coord.startManaged("com.other", {ingest: "whip"})
      await coord.stop("com.other")
      expect(released).toEqual([])
      expect(coord.relayPreviewSource()?.ownerPackage).toBe("com.call")
    } finally {
      await coord.stop("com.call")
    }
  })

  test("teardown ends the source exactly once, and the next stream gets a new id", async () => {
    const coord = new PhoneStreamCoordinator()
    const released: string[] = []
    const unsubscribe = coord.onRelayPreviewReleased((id) => released.push(id))
    await coord.startManaged("com.call", {ingest: "whip"})
    const first = coord.relayPreviewSource()!.instanceId
    await coord.stop("com.call")
    expect(released).toEqual([first])
    expect(coord.relayPreviewSource()).toBeNull()

    await coord.startManaged("com.call", {ingest: "whip"})
    const second = coord.relayPreviewSource()!.instanceId
    expect(second).not.toBe(first)
    unsubscribe()
    await coord.stop("com.call")
    expect(released).toEqual([first])
  })

  test("a relay retry keeps the source, because the managed stream id outlives its attempts", async () => {
    let relayStatus!: (status: string, reason: string) => void
    const coord = new PhoneStreamCoordinator(
      {cloudflareStartupPollInitialMs: 5, cloudflareStatusPollMs: 5},
      {
        relayFactory: (_options, status) => {
          relayStatus = status
          return {
            ...stubRelay(),
            start: async () => {
              status("connected", "Phone publisher connected")
              return undefined
            },
          }
        },
      },
    )
    const released: string[] = []
    coord.onRelayPreviewReleased((id) => released.push(id))
    try {
      await coord.startManaged("com.call", {ingest: "whip"})
      const before = coord.relayPreviewSource()
      relayStatus("reconnecting", "Reconnecting to the glasses")
      expect(coord.relayPreviewSource()).toEqual(before)
      relayStatus("reconnected", "Phone publisher connected")
      expect(coord.relayPreviewSource()).toEqual(before)
      expect(released).toEqual([])
    } finally {
      await coord.stop("com.call")
    }
  })

  test("a relay that fails for good ends the source", async () => {
    let relayFailure!: (error: Error) => void
    const coord = new PhoneStreamCoordinator(
      {cloudflareStartupPollInitialMs: 5, cloudflareStatusPollMs: 5},
      {
        relayFactory: (_options, status, failure) => {
          relayFailure = failure
          return {
            ...stubRelay(),
            start: async () => {
              status("connected", "Phone publisher connected")
              return undefined
            },
          }
        },
      },
    )
    const released: string[] = []
    coord.onRelayPreviewReleased((id) => released.push(id))
    await coord.startManaged("com.call", {ingest: "whip"})
    const instanceId = coord.relayPreviewSource()!.instanceId
    relayFailure(new Error("Glasses hotspot connection was lost"))
    await settle()
    expect(released).toEqual([instanceId])
    expect(coord.relayPreviewSource()).toBeNull()
    expect(coord.getDiagnosticSnapshot().active).toBe(false)
  })

  test("a stream that fails to start was never a usable source and is released", async () => {
    const coord = new PhoneStreamCoordinator()
    const released: string[] = []
    coord.onRelayPreviewReleased((id) => released.push(id))
    relayHoldWifi.mockRejectedValueOnce(new Error("hotspot enable timed out"))
    await expect(coord.startManaged("com.call", {ingest: "whip"})).rejects.toThrow("hotspot enable timed out")
    expect(coord.relayPreviewSource()).toBeNull()
    expect(released).toHaveLength(1)
    await coord.stop("com.call")
  })

  test("a stream whose cleanup is still pending is not a source", async () => {
    const coord = new PhoneStreamCoordinator()
    relayPrepare.mockRejectedValueOnce(new Error("prepare failed"))
    relayStop.mockRejectedValueOnce(new Error("native still draining"))
    await expect(coord.startManaged("com.call", {ingest: "whip"})).rejects.toThrow("prepare failed")
    expect(coord.getDiagnosticSnapshot()).toMatchObject({active: true, stopping: true, relayPreview: false})
    expect(coord.relayPreviewSource()).toBeNull()
    await coord.stop("com.call")
  })

  test("a throwing release observer cannot break teardown or starve the next observer", async () => {
    const coord = new PhoneStreamCoordinator()
    const released: string[] = []
    coord.onRelayPreviewReleased(() => {
      throw new Error("observer")
    })
    coord.onRelayPreviewReleased((id) => released.push(id))
    await coord.startManaged("com.call", {ingest: "whip"})
    await coord.stop("com.call")
    expect(released).toHaveLength(1)
    expect(coord.getDiagnosticSnapshot().active).toBe(false)
  })
})

describe("the glasses' bitrate limit", () => {
  // Glasses whose camera holds at most 2.5 Mbps for a whole call (Mentra Live 2's profile).
  const limited = () => ({video: {canRecord: true, canStream: true, maxBitrateBps: 2_500_000}})
  const sent = () => (startStream.mock.calls.at(-1)![0] as {video?: Record<string, unknown>}).video

  test("a miniapp's own stream asking above it is lowered to it, relayed or published to the phone", async () => {
    const coord = new PhoneStreamCoordinator({}, {glassesCamera: limited})
    const request = {streamUrl: "https://whip.test", video: {width: 1280, height: 720, bitrate: 5_000_000}}
    await coord.startUnmanaged("com.a", request)
    expect(sent()).toEqual({width: 1280, height: 720, bitrate: 2_500_000})
    await coord.stop("com.a")
    await coord.publishToPhone("com.a", request)
    expect(sent()).toEqual({width: 1280, height: 720, bitrate: 2_500_000})
    await coord.stop("com.a")
  })

  test("a managed stream asking above it is lowered, whatever its ingest", async () => {
    for (const ingest of ["srt", "whip"] as const) {
      const coord = new PhoneStreamCoordinator(
        {hlsReadinessInitialDelayMs: 5, hlsReadinessPollMs: 5, cloudflareStatusPollMs: 1000},
        {glassesCamera: limited},
      )
      startStream.mockClear()
      await coord.startManaged("com.a", {ingest, video: {fps: 30, bitrate: 6_000_000, minBitrateBps: 1_000_000}})
      expect(sent()).toEqual({fps: 30, bitrate: 2_500_000, minBitrateBps: 1_000_000})
      await coord.stop("com.a")
    }
  })

  test("a request at or under it, or naming no bitrate, reaches the glasses as asked", async () => {
    const coord = new PhoneStreamCoordinator({}, {glassesCamera: limited})
    await coord.startUnmanaged("com.a", {streamUrl: "https://whip.test", video: {fps: 30, bitrate: 2_000_000}})
    expect(sent()).toEqual({fps: 30, bitrate: 2_000_000})
    await coord.stop("com.a")
    // No bitrate: none is added, so the glasses' own default applies.
    await coord.startUnmanaged("com.a", {streamUrl: "https://whip.test", video: {fps: 30}})
    expect(sent()).toEqual({fps: 30})
    await coord.stop("com.a")
  })

  test("glasses that report no limit get the request unchanged", async () => {
    const coord = new PhoneStreamCoordinator({}, {glassesCamera: () => ({video: {canRecord: true, canStream: true}})})
    await coord.startUnmanaged("com.a", {streamUrl: "https://whip.test", video: {bitrate: 5_000_000}})
    expect(sent()).toEqual({bitrate: 5_000_000})
    await coord.stop("com.a")
  })
})

describe("which glasses the limit is for", () => {
  test("Live 2 HD relay and meeting starts respect the cap and caller, without adding a floor", async () => {
    const sent = () => (startStream.mock.calls.at(-1)![0] as {video: Record<string, unknown>}).video
    defaultWearable = "Mentra Live 2"
    const coord = new PhoneStreamCoordinator()
    const streamUrl = "https://whip.test"
    const hd = {width: 1280, height: 720, fps: 30}
    await coord.startUnmanaged("com.a", {streamUrl, video: {...hd, bitrate: 5_000_000}})
    expect(sent()).toEqual({...hd, bitrate: 2_500_000, initialBitrateBps: 2_000_000, degradationPreference: "MAINTAIN_RESOLUTION"})
    await coord.stop("com.a")
    await coord.publishToPhone("com.a", {streamUrl, video: {...hd, bitrate: 800_000}})
    expect(sent()).toEqual({...hd, bitrate: 800_000, initialBitrateBps: 800_000, degradationPreference: "MAINTAIN_RESOLUTION"})
    await coord.stop("com.a")
    const custom = {...hd, bitrate: 1_000_000, minBitrateBps: 300_000, initialBitrateBps: 700_000, degradationPreference: "BALANCED" as const}
    await coord.startUnmanaged("com.a", {streamUrl, video: custom})
    expect(sent()).toEqual(custom)
    await coord.stop("com.a")
    const highMinimum = {...hd, bitrate: 3_000_000, minBitrateBps: 2_300_000}
    await coord.startUnmanaged("com.a", {streamUrl, video: highMinimum})
    expect(sent()).toEqual({
      ...highMinimum,
      bitrate: 2_500_000,
      initialBitrateBps: 2_300_000,
      degradationPreference: "MAINTAIN_RESOLUTION",
    })
    await coord.stop("com.a")
    const sd = {height: 540, width: 960, bitrate: 1_000_000}
    await coord.publishToPhone("com.a", {streamUrl, video: sd})
    expect(sent()).toEqual(sd)
    await coord.stop("com.a")
    defaultWearable = "Mentra Live"
    await coord.startUnmanaged("com.a", {streamUrl, video: hd})
    expect(sent()).toEqual(hd)
    await coord.stop("com.a")
  })

  test("the paired glasses miniapps are told about, not the model the link reports", async () => {
    const sent = () => (startStream.mock.calls.at(-1)![0] as {video?: Record<string, unknown>}).video
    const request = {streamUrl: "https://whip.test", video: {bitrate: 5_000_000}}

    // Paired Mentra Live 2 while the link still reports a Mentra Live: Live 2's limit.
    defaultWearable = "Mentra Live 2"
    linkModel = "Mentra Live"
    const coord = new PhoneStreamCoordinator()
    await coord.startUnmanaged("com.a", request)
    expect(sent()).toEqual({bitrate: 2_500_000})
    await coord.stop("com.a")

    // Paired Mentra Live while the link reports a Mentra Live 2: Mentra Live has no limit.
    defaultWearable = "Mentra Live"
    linkModel = "Mentra Live 2"
    await coord.startUnmanaged("com.a", request)
    expect(sent()).toEqual({bitrate: 5_000_000})
    await coord.stop("com.a")
  })
})
