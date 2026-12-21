import {beforeEach, describe, expect, it, jest} from "@jest/globals"

/** While set, an open waits for it before going on: a join that takes its time. */
let mockJoining: Promise<void> | undefined
// The fast link, faked: the test says when it comes up or goes down, and whether opening fails.
const mockLink = {
  opens: 0,
  closes: 0,
  fail: false,
  /** The code the failed open carries (`SOFTAP_WIFI_DISABLED`: the phone's Wi-Fi is off). */
  failCode: "",
  held: false,
  /** Whether each open asked for Wi-Fi Direct only, in order. */
  wifiDirectOnly: [] as boolean[],
  state: {glasses: "connected" as "connected" | "disconnected", fast: "down" as "up" | "down"},
  listeners: new Set<(state: {glasses: string; fast: string}) => void>(),
}
jest.mock("../glasses-wifi/link", () => ({
  createLink: () => ({
    get state() {
      return {...mockLink.state}
    },
    onChange: (listener: (state: {glasses: string; fast: string}) => void) => {
      mockLink.listeners.add(listener)
      return () => mockLink.listeners.delete(listener)
    },
    openFast: async (options?: {wifiDirectOnly?: boolean}) => {
      mockLink.opens++
      mockLink.wifiDirectOnly.push(options?.wifiDirectOnly === true)
      if (mockLink.fail) throw Object.assign(new Error("no link"), mockLink.failCode ? {code: mockLink.failCode} : {})
      if (mockJoining) await mockJoining
      // Opening a link already held waits for that link to be back, as the service does.
      if (mockLink.held) {
        if (mockLink.state.fast === "up") return
        await new Promise<void>((resolve) => {
          const listener = (state: {fast: string}) => {
            if (state.fast !== "up") return
            mockLink.listeners.delete(listener)
            resolve()
          }
          mockLink.listeners.add(listener)
        })
        return
      }
      mockLink.held = true
      mockLink.state = {...mockLink.state, fast: "up"}
    },
    closeFast: async () => {
      mockLink.closes++
      mockLink.held = false
    },
  }),
}))
jest.mock("../glasses-wifi/native", () => ({delay: () => new Promise<void>((resolve) => setTimeout(resolve, 0))}))
const setFast = (fast: "up" | "down") => {
  mockLink.state = {...mockLink.state, fast}
  mockLink.listeners.forEach((listener) => listener({...mockLink.state}))
}

const {openCameraSession, PENDING_GUARD, CAMERA_DEPTH, BLUETOOTH_PENDING, isPhoneWifiOff} = jest.requireActual<
  typeof import("../glasses-wifi/camera-session")
>("../glasses-wifi/camera-session")
const settle = async () => {
  for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setTimeout(resolve, 0))
}

/** Captures the camera takes at once; each records its options and can be released. */
function camera() {
  const taken: Array<{options: {sound?: boolean; size?: string}; release: () => void}> = []
  const take = (options: {sound?: boolean; size?: string}, released: () => void) => {
    // A real capture takes most of a second; this one takes a timer turn, so a trigger yields between photos.
    const capture = {options, captured: new Promise<void>((resolve) => setTimeout(resolve, 0)), release: released}
    taken.push(capture)
    return capture
  }
  return {taken, take}
}

/** A warm camera that counts its holds and releases. */
function warmth(fail = false) {
  const counts = {holds: 0, releases: 0, fail}
  const warm = async () => {
    counts.holds++
    if (counts.fail) throw new Error("glasses away")
    return {release: async () => void counts.releases++}
  }
  return {counts, warm}
}

describe("camera session", () => {
  beforeEach(() => {
    Object.assign(mockLink, {
      opens: 0,
      closes: 0,
      fail: false,
      failCode: "",
      held: false,
      wifiDirectOnly: [],
      state: {glasses: "connected", fast: "down"},
    })
    mockJoining = undefined
    mockLink.listeners.clear()
  })

  it("holds the fast link and the warm camera from open to close, with no photo asked for", async () => {
    const {taken, take} = camera()
    const {counts, warm} = warmth()
    const session = openCameraSession(take, {sound: false}, "test", warm)
    await settle()
    expect(mockLink.opens).toBe(1)
    expect(mockLink.state.fast).toBe("up")
    expect(counts.holds).toBe(1)
    expect(taken).toHaveLength(0)
    await session.close()
    expect(mockLink.closes).toBe(1)
    expect(counts.releases).toBe(1)
  })

  it("takes a photo asked for with the session's options under its own", async () => {
    const {taken, take} = camera()
    const session = openCameraSession(take, {sound: false, size: "large"}, "test")
    await settle()
    const asked = await session.capture({sound: true})
    expect(asked.options).toEqual({sound: true, size: "large"})
    expect(taken).toHaveLength(1)
    asked.release()
    await session.close()
  })

  it("takes a photo asked for even while only Bluetooth is left", async () => {
    mockLink.fail = true
    const {taken, take} = camera()
    const session = openCameraSession(take, {sound: false}, "test")
    await settle()
    const asked = await session.capture()
    expect(taken).toHaveLength(1)
    asked.release()
    await session.close()
  })

  it("asks again for a camera that could not warm when the glasses come back", async () => {
    const {take} = camera()
    const {counts, warm} = warmth(true)
    const session = openCameraSession(take, {sound: false}, "test", warm)
    await settle()
    expect(counts.holds).toBe(1)
    counts.fail = false
    mockLink.listeners.forEach((listener) => listener({glasses: "connected", fast: "up"}))
    await settle()
    expect(counts.holds).toBe(2)
    await session.close()
    expect(counts.releases).toBe(1)
  })

  /** What a caller writes to take photos back to back: room, then a queued capture, until stopped. */
  function backToBack(session: ReturnType<typeof openCameraSession>, handed: unknown[] = []) {
    let stopped = false
    void (async () => {
      while (!stopped) {
        try {
          await session.ready()
          if (stopped) return
          const capture = (await session.capture({queue: true})) as {captured: Promise<void>}
          capture.captured.then(
            () => handed.push(capture),
            () => undefined,
          )
        } catch {
          return
        }
      }
    })()
    return () => {
      stopped = true
    }
  }

  it("ready() holds photos taken back to back at the guard while the fast link is up", async () => {
    const {taken, take} = camera()
    const session = openCameraSession(take, {sound: false, size: "large"}, "test")
    const stop = backToBack(session)
    await settle()
    // Nothing released: it stops at the guard. Queued photos wait on the glasses camera, not refused.
    expect(taken).toHaveLength(PENDING_GUARD)
    expect(taken[0].options).toEqual({sound: false, size: "large", queue: true})
    taken[0].release()
    await settle()
    expect(taken).toHaveLength(PENDING_GUARD + 1)
    stop()
    taken.forEach((capture) => capture.release())
    await session.close()
  })

  /** Captures the test takes by hand: `shots[i]()` is the camera taking the i-th. */
  function handCamera() {
    const shots: Array<() => void> = []
    const released: number[] = []
    const options: object[] = []
    const take = (asked: object, done: () => void) => {
      options.push(asked)
      const index = shots.length
      let reject = (_error: Error) => {}
      const captured = new Promise<void>((resolve, fail) => {
        shots.push(resolve)
        reject = fail
      })
      captured.catch(() => undefined)
      return {
        captured,
        release: () => {
          released.push(index)
          reject(new Error("released"))
          done()
        },
      }
    }
    return {shots, released, options, take}
  }

  it("queued captures wait on the glasses camera, up to its depth; ready() waits for a place there", async () => {
    const {shots, take} = handCamera()
    const session = openCameraSession(take, {sound: false}, "test")
    backToBack(session)
    await settle()
    expect(shots).toHaveLength(CAMERA_DEPTH)
    // The camera's queue is full: no capture waits in the session, so a caller that stops leaves none behind.
    let ready = false
    void session.ready().then(() => (ready = true))
    await settle()
    expect(ready).toBe(false)
    shots[0]()
    await settle()
    expect(shots).toHaveLength(CAMERA_DEPTH + 1)
    void session.close()
  })

  it("a plain capture waits until the camera is free, and isn't queued", async () => {
    const {shots, options, take} = handCamera()
    const session = openCameraSession(take, {sound: false}, "test")
    for (let i = 0; i < CAMERA_DEPTH; i++) void session.capture({queue: true})
    await settle()
    const asked = session.capture({sound: true})
    shots[0]()
    await settle()
    // The queued ones are still on the camera: the tap waits for them.
    expect(shots).toHaveLength(CAMERA_DEPTH)
    for (const shot of shots.slice(1)) shot()
    await asked
    expect(options[CAMERA_DEPTH]).toEqual({sound: true})
    void session.close()
  })

  it("over Bluetooth only, ready() lets one photo out at a time; the fast link back fills the camera again", async () => {
    const {shots, released, take} = handCamera()
    const session = openCameraSession(take, {sound: false}, "test")
    const handed: Array<{release: () => void}> = []
    backToBack(session, handed)
    await settle()
    expect(shots).toHaveLength(CAMERA_DEPTH)
    setFast("down")
    // The ones on the camera are taken; none more until they are released.
    shots.forEach((shot) => shot())
    await settle()
    const out = CAMERA_DEPTH
    expect(handed).toHaveLength(out)
    expect(shots).toHaveLength(out)
    handed.splice(0).forEach((capture) => capture.release())
    await settle()
    for (let photo = 0; photo < 3; photo++) {
      expect(shots).toHaveLength(out + photo + 1)
      shots[shots.length - 1]()
      await settle()
      expect(shots).toHaveLength(out + photo + 1)
      handed.splice(0).forEach((capture) => capture.release())
      await settle()
    }
    setFast("up")
    await settle()
    expect(shots.length - released.length).toBe(CAMERA_DEPTH)
    void session.close()
  })

  it("ready() waits while the glasses are away, and resolves once they are back", async () => {
    mockLink.fail = true
    mockLink.state = {glasses: "disconnected", fast: "down"}
    const {take} = camera()
    const session = openCameraSession(take, {sound: false}, "test")
    let ready = false
    void session.ready().then(() => (ready = true))
    await settle()
    expect(ready).toBe(false)
    mockLink.state = {glasses: "connected", fast: "down"}
    mockLink.listeners.forEach((listener) => listener({...mockLink.state}))
    await settle()
    expect(ready).toBe(true)
    await session.close()
  })

  it("closes at once for new photos, and gives the link and camera back once its photos are released", async () => {
    const {taken, take} = camera()
    const {counts, warm} = warmth()
    const session = openCameraSession(take, {sound: false}, "test", warm)
    backToBack(session)
    await settle()
    const handedOut = taken.length
    let closed = false
    const closing = session.close().then(() => (closed = true))
    await settle()
    // The photos still on the glasses keep the link.
    expect(closed).toBe(false)
    expect(mockLink.closes).toBe(0)
    expect(counts.releases).toBe(0)
    taken.forEach((capture) => capture.release())
    await closing
    expect(mockLink.closes).toBe(1)
    expect(counts.releases).toBe(1)
    expect(taken).toHaveLength(handedOut)
    await expect(session.capture()).rejects.toThrow("closed")
    await expect(session.ready()).rejects.toThrow("closed")
  })

  it("a capture that cannot start fails alone, and the next one still gets the camera", async () => {
    const {taken, take} = camera()
    let refuse = true
    const session = openCameraSession(
      (options: {sound?: boolean; size?: string}, released: () => void) => {
        if (refuse) throw new Error("no camera")
        return take(options, released)
      },
      {sound: false},
      "test",
    )
    await settle()
    await expect(session.capture()).rejects.toThrow("no camera")
    refuse = false
    const asked = await session.capture()
    expect(taken).toHaveLength(1)
    asked.release()
    await session.close()
  })

  describe("when the held link is lost mid-session", () => {
    function prompt(answer = false) {
      const calls: number[] = []
      return {calls, handler: {phoneWifiOff: async () => (calls.push(1), answer)}}
    }

    it("asks about the phone's Wi-Fi once per loss, without holding photos", async () => {
      const {taken, take} = camera()
      const {calls, handler} = prompt()
      const session = openCameraSession(take, {sound: false}, "test", undefined, handler)
      await settle()
      expect(calls).toHaveLength(0)
      // The phone's Wi-Fi goes off: the service keeps trying to bring the held link back, and only says it is down.
      setFast("down")
      await settle()
      expect(calls).toHaveLength(1)
      ;(await session.capture()).release()
      expect(taken).toHaveLength(1)
      // Still down: no second question for the same loss.
      setFast("down")
      await settle()
      expect(calls).toHaveLength(1)
      // Back, then lost again: asked again.
      setFast("up")
      setFast("down")
      await settle()
      expect(calls).toHaveLength(2)
      // The service restored the held link: the open waits for it rather than opening a new one.
      expect(mockLink.closes).toBe(0)
      void session.close()
    })

    it("asks nothing when the glasses themselves went away", async () => {
      const {take} = camera()
      const {calls, handler} = prompt()
      const session = openCameraSession(take, {sound: false}, "test", undefined, handler)
      await settle()
      mockLink.state = {glasses: "disconnected", fast: "down"}
      mockLink.listeners.forEach((listener) => listener({...mockLink.state}))
      await settle()
      expect(calls).toHaveLength(0)
      void session.close()
    })
  })

  describe("with the phone's Wi-Fi off", () => {
    /** The person's answer to the Wi-Fi prompt, given when the test says. */
    function prompt() {
      const asked: Array<(on: boolean) => void> = []
      const handler = {
        linkWaitMs: 60,
        phoneWifiOff: () => new Promise<boolean>((resolve) => asked.push(resolve)),
      }
      return {asked, handler}
    }

    beforeEach(() => {
      mockLink.fail = true
      mockLink.failCode = "SOFTAP_WIFI_DISABLED"
    })

    it("tells a Wi-Fi-off failure from any other", () => {
      expect(isPhoneWifiOff(Object.assign(new Error("off"), {code: "SOFTAP_WIFI_DISABLED"}))).toBe(true)
      expect(isPhoneWifiOff(Object.assign(new Error("gone"), {code: "SOFTAP_UNAVAILABLE"}))).toBe(false)
      expect(isPhoneWifiOff(null)).toBe(false)
    })

    it("asks once, holds photos meanwhile, and takes them over Wi-Fi once it is on", async () => {
      const {taken, take} = camera()
      const {asked, handler} = prompt()
      const linkAtTake: string[] = []
      const session = openCameraSession(
        (options: {sound?: boolean; size?: string}, released: () => void) => {
          linkAtTake.push(mockLink.state.fast)
          return take(options, released)
        },
        {sound: false},
        "test",
        undefined,
        handler,
      )
      await settle()
      expect(asked).toHaveLength(1)
      const photo = session.capture()
      await settle()
      // The person is still looking at the prompt: the photo waits instead of going over Bluetooth.
      expect(taken).toHaveLength(0)
      mockLink.fail = false
      asked[0](true)
      ;(await photo).release()
      expect(asked).toHaveLength(1)
      expect(linkAtTake).toEqual(["up"])
      await session.close()
    })

    it("after the prompt asks for Wi-Fi Direct only, and stays on Bluetooth when the glasses have none", async () => {
      const {taken, take} = camera()
      const {asked, handler} = prompt()
      const session = openCameraSession(take, {sound: false}, "test", undefined, handler)
      await settle()
      const photo = session.capture()
      await settle()
      mockLink.failCode = "WIFI_DIRECT_UNAVAILABLE"
      asked[0](true)
      ;(await photo).release()
      expect(taken).toHaveLength(1)
      expect(mockLink.wifiDirectOnly).toEqual([false, true])
      await settle()
      // No hotspot fallback and no retries: the session stays on Bluetooth.
      expect(mockLink.opens).toBe(2)
      expect(mockLink.state.fast).toBe("down")
      void session.close()
    })

    it("takes photos over Bluetooth at once when the person says not now", async () => {
      const {taken, take} = camera()
      const {asked, handler} = prompt()
      const session = openCameraSession(take, {sound: false}, "test", undefined, handler)
      await settle()
      const photo = session.capture()
      await settle()
      expect(taken).toHaveLength(0)
      asked[0](false)
      ;(await photo).release()
      expect(taken).toHaveLength(1)
      expect(mockLink.state.fast).toBe("down")
      // The link is asked for again later, but the person is not: later photos go over Bluetooth unhindered.
      await settle()
      expect(mockLink.opens).toBeGreaterThan(1)
      expect(asked).toHaveLength(1)
      ;(await session.capture()).release()
      expect(taken).toHaveLength(2)
      void session.close()
    })

    it("waits a bounded time for a link still joining after Wi-Fi came on, then goes over Bluetooth", async () => {
      const {taken, take} = camera()
      const {asked, handler} = prompt()
      const session = openCameraSession(take, {sound: false}, "test", undefined, handler)
      await settle()
      const photo = session.capture()
      let joined = () => {}
      mockJoining = new Promise<void>((resolve) => (joined = resolve))
      mockLink.fail = false
      asked[0](true)
      await settle()
      expect(taken).toHaveLength(0)
      // linkWaitMs (60 ms) passes with the join still under way: the photo goes over Bluetooth.
      await new Promise((resolve) => setTimeout(resolve, 80))
      ;(await photo).release()
      expect(taken).toHaveLength(1)
      expect(mockLink.state.fast).toBe("down")
      joined()
      await settle()
      expect(mockLink.state.fast).toBe("up")
      await session.close()
    })

    it("goes over Bluetooth when the prompt is not answered in time, and over Wi-Fi once it comes on", async () => {
      const {taken, take} = camera()
      const {asked, handler} = prompt()
      const linkAtTake: string[] = []
      const session = openCameraSession(
        (options: {sound?: boolean; size?: string}, released: () => void) => {
          linkAtTake.push(mockLink.state.fast)
          return take(options, released)
        },
        {sound: false},
        "test",
        undefined,
        {...handler, answerWaitMs: 300},
      )
      await settle()
      const photo = session.capture()
      await settle()
      expect(taken).toHaveLength(0)
      // Nobody looks at the phone: after answerWaitMs the photo goes over Bluetooth, the prompt still up.
      await new Promise((resolve) => setTimeout(resolve, 350))
      ;(await photo).release()
      expect(linkAtTake).toEqual(["down"])
      // The person turns Wi-Fi on later: the next photo comes over the fast link.
      mockLink.fail = false
      asked[0](true)
      await settle()
      expect(mockLink.state.fast).toBe("up")
      ;(await session.capture()).release()
      expect(linkAtTake).toEqual(["down", "up"])
      expect(asked).toHaveLength(1)
      await session.close()
    })

    it("asks nothing when the link failed for another reason", async () => {
      mockLink.failCode = "SOFTAP_UNAVAILABLE"
      const {take} = camera()
      const {asked, handler} = prompt()
      const session = openCameraSession(take, {sound: false}, "test", undefined, handler)
      await settle()
      ;(await session.capture()).release()
      expect(asked).toHaveLength(0)
      void session.close()
    })
  })
})
