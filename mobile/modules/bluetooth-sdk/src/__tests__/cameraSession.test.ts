import {beforeEach, describe, expect, it, jest} from "@jest/globals"

// The fast link, faked: the test says when it comes up or goes down, and whether opening fails.
const mockLink = {
  opens: 0,
  closes: 0,
  fail: false,
  held: false,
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
    openFast: async () => {
      mockLink.opens++
      if (mockLink.fail) throw new Error("no link")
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

const {openCameraSession, PENDING_GUARD, CAMERA_DEPTH, BLUETOOTH_PENDING} = jest.requireActual<typeof import("../glasses-wifi/camera-session")>(
  "../glasses-wifi/camera-session",
)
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
      held: false,
      state: {glasses: "connected", fast: "down"},
    })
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
    for (let i = 0; i < 3; i++) void session.capture({queue: true})
    await settle()
    const asked = session.capture({sound: true})
    shots[0]()
    await settle()
    // The queued ones are still on the camera: the tap waits for them.
    expect(shots).toHaveLength(3)
    for (const shot of shots.slice(1)) shot()
    await asked
    expect(options[3]).toEqual({sound: true})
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
})
