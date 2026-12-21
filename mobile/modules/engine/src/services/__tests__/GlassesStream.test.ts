import {describe, expect, mock, test} from "bun:test"
import type {GlassesWifiBinding, GlassesWifiEvent, GlassesWifiHold} from "@mentra/bluetooth-sdk/glasses-wifi"
import "./bluetoothSdkTestMock"
import type {GlassesStreamOptions} from "../GlassesStream"
const {GlassesStream, GlassesStreamError, STREAM_HEALTHY_MS} = await import("../GlassesStream")

const tick = async () => {
  for (let turn = 0; turn < 10; turn++) await new Promise((resolve) => setTimeout(resolve, 0))
}

const FIRST: GlassesWifiBinding = {ssid: "glasses", password: "pw", gateway: "192.168.49.1", phoneIpv4: "192.168.49.20"}
const SECOND: GlassesWifiBinding = {...FIRST, phoneIpv4: "192.168.49.21"}

/** A hold on the glasses Wi-Fi service whose link the test drops and brings back. */
function fakeLink() {
  const listeners = new Set<(event: GlassesWifiEvent) => void>()
  let current: GlassesWifiBinding | null = FIRST
  const waiting: Array<{resolve: (binding: GlassesWifiBinding) => void; reject: (error: Error) => void}> = []
  const release = mock(async () => {})
  const hold: GlassesWifiHold = {
    get binding() {
      return current ?? FIRST
    },
    onChange: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    ready: (signal) =>
      current
        ? Promise.resolve(current)
        : new Promise((resolve, reject) => {
            waiting.push({resolve, reject})
            signal?.addEventListener("abort", () => reject(new Error("cancelled")), {once: true})
          }),
    release,
  }
  const emit = (event: GlassesWifiEvent) => listeners.forEach((listener) => listener(event))
  return {
    hold,
    release,
    lose: () => {
      current = null
      emit({type: "lost", reason: "glasses left"})
    },
    restore: (binding = SECOND) => {
      current = binding
      emit({type: "restored", binding})
      waiting.splice(0).forEach((wait) => wait.resolve(binding))
    },
  }
}

function harness(overrides: Partial<GlassesStreamOptions> = {}) {
  const calls: string[] = []
  const link = fakeLink()
  let port = 0
  const holdWifi = mock(async () => link.hold)
  const failed = mock((_error: Error) => {})
  const sleeps: number[] = []
  const deadlines: Array<{ms: number; resolve: () => void}> = []
  let now = 0
  // The glasses' Bluetooth: ready unless the test takes them away.
  let glasses: "ready" | "returned" | "away" = "ready"
  const glassesWaits: number[] = []
  const options: GlassesStreamOptions = {
    consumer: "test",
    receiver: {
      open: mock(async (address: string | undefined) => {
        calls.push(`open:${address}`)
        return `http://${address}:${8000 + ++port}/whip`
      }),
      firstFrame: mock(async () => {
        calls.push("frame")
      }),
      close: mock(async () => {
        calls.push("close")
      }),
    },
    publisher: {
      start: mock(async (url: string) => {
        calls.push(`publish:${url}`)
      }),
      stop: mock(async () => {
        calls.push("unpublish")
      }),
    },
    onFailed: failed,
    ...overrides,
  }
  const stream = new GlassesStream(options, {
    holdWifi,
    whenGlassesReady: async (_signal, timeoutMs) => {
      glassesWaits.push(timeoutMs)
      return glasses
    },
    sleep: async (ms) => void sleeps.push(ms),
    backgroundDelay: (ms) => new Promise((resolve) => deadlines.push({ms, resolve})),
    now: () => now,
  })
  return {
    stream,
    options,
    calls,
    link,
    holdWifi,
    failed,
    sleeps,
    deadlines,
    glassesWaits,
    setGlasses: (next: typeof glasses) => (glasses = next),
    advance: (ms: number) => (now += ms),
  }
}

describe("GlassesStream", () => {
  test("holds the link, opens the receiver at the phone's address, publishes there, and waits for a frame", async () => {
    const h = harness()
    await h.stream.start()
    expect(h.holdWifi.mock.calls[0][0]).toMatchObject({
      consumer: "test",
    })
    expect(h.calls).toEqual(["open:192.168.49.20", "publish:http://192.168.49.20:8001/whip", "frame"])
    expect(h.stream.state().phase).toBe("live")
    expect(h.stream.stillCaptureReady()).toBe(true)
  })

  test("a failed start names its step, and stop gives back what it took", async () => {
    const h = harness()
    ;(h.options.receiver.open as ReturnType<typeof mock>).mockImplementationOnce(async () => {
      throw new Error("port busy")
    })
    const error = await h.stream.start().catch((cause) => cause)
    expect(error).toBeInstanceOf(GlassesStreamError)
    expect(error.step).toBe("receiver")
    expect(h.stream.state().phase).toBe("failed")
    await h.stream.stop()
    expect(h.calls).toEqual(["close"])
    expect(h.link.release).toHaveBeenCalledTimes(1)
  })

  test("a lost link waits for the service to bring it back, then reopens at the new address", async () => {
    const h = harness()
    await h.stream.start()
    h.link.lose()
    await tick()
    expect(h.stream.state()).toMatchObject({phase: "recovering", lost: {deadlineAt: 180_000}})
    expect(h.calls.slice(3)).toEqual(["unpublish", "close"])
    h.link.restore()
    await tick()
    expect(h.calls.slice(5)).toEqual(["open:192.168.49.21", "publish:http://192.168.49.21:8002/whip", "frame"])
    expect(h.stream.state()).toMatchObject({phase: "live", generation: 1})
    // The service owns joins and their retries: a lost link costs the stream no rebuild or pause.
    expect(h.sleeps).toEqual([])
    expect(h.link.release).not.toHaveBeenCalled()
  })

  test("the stream releases its hold after three minutes of uninterrupted loss", async () => {
    const h = harness()
    await h.stream.start()
    h.link.lose()
    await tick()
    h.link.restore()
    await tick()
    h.link.lose()
    await tick()
    expect(h.deadlines.map(({ms}) => ms)).toEqual([180_000, 180_000])
    h.deadlines[0].resolve()
    await tick()
    expect(h.failed).not.toHaveBeenCalled()
    h.deadlines[1].resolve()
    await tick()
    expect(h.failed).toHaveBeenCalledTimes(1)
    expect(h.failed.mock.calls[0][0].message).toContain("Glasses Wi-Fi link ended")
    expect(h.link.release).toHaveBeenCalledTimes(1)
    expect(h.stream.state().phase).toBe("stopped")
  })

  test("a media failure rebuilds with a growing pause, and gives up without a healthy minute", async () => {
    const h = harness()
    await h.stream.start()
    for (let failure = 1; failure <= 3; failure++) {
      h.stream.restart("publisher stopped")
      await tick()
      expect(h.stream.state().phase).toBe("live")
    }
    expect(h.sleeps).toEqual([1_000, 2_000, 4_000])
    h.stream.restart("publisher stopped")
    await tick()
    expect(h.failed).toHaveBeenCalledTimes(1)
  })

  test("glasses off Bluetooth while the link stays up: rebuilds wait for them and cost no attempt", async () => {
    const h = harness()
    await h.stream.start()
    h.setGlasses("returned")
    for (let failure = 1; failure <= 5; failure++) {
      h.stream.restart("publisher stopped")
      await tick()
      expect(h.stream.state().phase).toBe("live")
    }
    expect(h.sleeps).toEqual([])
    expect(h.glassesWaits.every((timeoutMs) => timeoutMs === 180_000)).toBe(true)
    expect(h.failed).not.toHaveBeenCalled()
  })

  test("glasses that don't come back on Bluetooth fail the stream", async () => {
    const h = harness()
    await h.stream.start()
    h.setGlasses("away")
    h.stream.restart("publisher stopped")
    await tick()
    expect(h.failed).toHaveBeenCalledTimes(1)
    expect(h.failed.mock.calls[0][0].message).toContain("did not come back on Bluetooth")
  })

  test("a healthy minute renews the rebuilds", async () => {
    const h = harness()
    await h.stream.start()
    for (let failure = 1; failure <= 5; failure++) {
      h.advance(STREAM_HEALTHY_MS)
      h.stream.restart("publisher stopped")
      await tick()
    }
    expect(h.failed).not.toHaveBeenCalled()
    expect(h.sleeps).toEqual([1_000, 1_000, 1_000, 1_000, 1_000])
  })

  test("a photo pause stops only the publisher, and resuming publishes to the same receiver", async () => {
    const h = harness()
    await h.stream.start()
    const {pauseId} = await h.stream.pausePublisher()
    expect(h.stream.stillCaptureReady()).toBe(false)
    // The glasses report the publisher the pause stopped: no failure, no rebuild.
    h.stream.restart("Glasses publisher stopped")
    await tick()
    await h.stream.resumePublisher(pauseId)
    expect(h.calls.slice(3)).toEqual(["unpublish", "publish:http://192.168.49.20:8001/whip"])
    expect(h.stream.stillCaptureReady()).toBe(true)
  })

  test("a receiver that would not close keeps the link, and stopping again retries", async () => {
    const h = harness()
    await h.stream.start()
    ;(h.options.receiver.close as ReturnType<typeof mock>).mockImplementationOnce(async () => {
      throw new Error("port still held")
    })
    await expect(h.stream.stop()).rejects.toThrow("port still held")
    expect(h.link.release).not.toHaveBeenCalled()
    await h.stream.stop()
    expect(h.calls.filter((call) => call === "close")).toHaveLength(1)
    expect(h.link.release).toHaveBeenCalledTimes(1)
    expect(h.stream.state().phase).toBe("stopped")
  })

  test("stop during the hold cancels it and never opens the receiver", async () => {
    const h = harness()
    let resolveHold!: (hold: GlassesWifiHold) => void
    h.holdWifi.mockImplementationOnce(() => new Promise((resolve) => (resolveHold = resolve)))
    const started = h.stream.start().catch((error) => error)
    await tick()
    expect((h.holdWifi.mock.calls[0][0] as {signal: AbortSignal}).signal.aborted).toBe(false)
    const stopped = h.stream.stop()
    expect((h.holdWifi.mock.calls[0][0] as {signal: AbortSignal}).signal.aborted).toBe(true)
    resolveHold(h.link.hold)
    expect(await started).toBeInstanceOf(Error)
    await stopped
    expect(h.calls).toEqual([])
    expect(h.link.release).toHaveBeenCalledTimes(1)
  })

  test("a lost link that exceeds the stream timeout fails once, without rebuilding", async () => {
    const h = harness()
    await h.stream.start()
    h.link.lose()
    await tick()
    h.deadlines[0].resolve()
    await tick()
    expect(h.stream.state().phase).toBe("stopped")
    expect(h.failed).toHaveBeenCalledTimes(1)
    expect((h.options.receiver.open as ReturnType<typeof mock>).mock.calls.length).toBe(1)
  })

  test("a media failure reported while starting rebuilds once the start is live", async () => {
    let stream: InstanceType<typeof GlassesStream> | null = null
    let first = true
    const h = harness({
      receiver: {
        open: mock(async (address: string | undefined) => `http://${address}:8001/whip`),
        firstFrame: mock(async () => {
          if (first) stream!.restart("cloud publish failed")
          first = false
        }),
        close: mock(async () => {}),
      },
    })
    stream = h.stream
    await h.stream.start()
    await tick()
    expect((h.options.receiver.open as ReturnType<typeof mock>).mock.calls.length).toBe(2)
    expect(h.stream.state()).toMatchObject({phase: "live", generation: 1})
  })

  test("media failures while the link is down cost no rebuild: the restore rebuilds once", async () => {
    const h = harness()
    await h.stream.start()
    h.link.lose()
    await tick()
    for (let i = 0; i < 5; i++) h.stream.restart("the meeting's glasses video failed")
    await tick()
    expect(h.stream.state().phase).toBe("recovering")
    h.link.restore()
    await tick()
    expect(h.stream.state()).toMatchObject({phase: "live", generation: 1})
    expect(h.failed).not.toHaveBeenCalled()
  })

  test("failures the old media reports while a rebuild replaces it cost no further rebuild", async () => {
    let stream: InstanceType<typeof GlassesStream> | null = null
    const h = harness({
      publisher: {
        start: mock(async () => {}),
        // Stopping the old publisher makes the old receiver report a failure, as the meeting's does.
        stop: mock(async () => stream!.restart("the meeting's glasses video failed")),
      },
    })
    stream = h.stream
    await h.stream.start()
    h.link.lose()
    await tick()
    h.link.restore()
    await tick()
    h.stream.restart("the meeting's glasses video failed")
    await tick()
    expect(h.stream.state()).toMatchObject({phase: "live", generation: 2})
    expect((h.options.receiver.open as ReturnType<typeof mock>).mock.calls.length).toBe(3)
    expect(h.failed).not.toHaveBeenCalled()
  })
})
