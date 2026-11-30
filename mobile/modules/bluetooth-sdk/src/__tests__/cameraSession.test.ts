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

  it("continuous: photos back to back as fast as the camera takes them, with the trigger's options", async () => {
    const {taken, take} = camera()
    const session = openCameraSession(take, {sound: true, size: "large"}, "test")
    const run = session.continuous({sound: false})
    const photos: unknown[] = []
    run.onPhoto((capture) => {
      photos.push(capture)
      ;(capture as {release: () => void}).release()
    })
    await settle()
    expect(mockLink.opens).toBe(1)
    expect(taken.length).toBeGreaterThan(5)
    // Each is handed out once the camera took it: only those still on the camera aren't yet.
    expect(photos.length).toBeGreaterThanOrEqual(taken.length - CAMERA_DEPTH)
    // Its photos wait on the glasses camera rather than being refused; a tap's don't (below).
    expect(taken[0].options).toEqual({sound: false, size: "large", queue: true})
    run.stop()
    await session.close()
    expect(mockLink.closes).toBe(1)
  })

  it("continuous: the guard holds it while photos would pile up on the glasses", async () => {
    const {taken, take} = camera()
    const session = openCameraSession(take, {sound: false}, "test")
    session.continuous()
    await settle()
    // Nothing released: it stops at the guard.
    expect(taken).toHaveLength(PENDING_GUARD)
    taken[0].release()
    await settle()
    expect(taken).toHaveLength(PENDING_GUARD + 1)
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

  it("continuous: the next photo waits on the glasses camera while one is being taken", async () => {
    const {shots, take} = handCamera()
    const session = openCameraSession(take, {sound: false}, "test")
    const handed: unknown[] = []
    session.continuous().onPhoto((capture) => handed.push(capture))
    await settle()
    // Nothing taken yet: the camera has the one being taken and the next, no more, and none is handed out.
    expect(shots).toHaveLength(CAMERA_DEPTH)
    expect(handed).toHaveLength(0)
    shots[0]()
    await settle()
    expect(shots).toHaveLength(CAMERA_DEPTH + 1)
    expect(handed).toHaveLength(1)
    void session.close()
  })

  it("a photo asked for during the trigger waits until the camera is free, and isn't queued", async () => {
    const {shots, options, take} = handCamera()
    const session = openCameraSession(take, {sound: false}, "test")
    session.continuous()
    await settle()
    const asked = session.capture({sound: true})
    shots[0]()
    await settle()
    // The trigger's queued ones are still on the camera: the tap waits for them, and no more are queued.
    expect(shots).toHaveLength(CAMERA_DEPTH)
    for (const shot of shots.slice(1)) shot()
    await asked
    expect(options[CAMERA_DEPTH]).toEqual({sound: true})
    void session.close()
  })

  it("continuous: stopping releases the photos the camera hasn't taken, and hands none of them out", async () => {
    const {shots, released, take} = handCamera()
    const session = openCameraSession(take, {sound: false}, "test")
    const handed: unknown[] = []
    const run = session.continuous()
    run.onPhoto((capture) => handed.push(capture))
    await settle()
    shots[0]()
    await settle()
    run.stop()
    await settle()
    expect(handed).toHaveLength(1)
    // The one taken is handed out; the rest on the camera are released.
    expect(released).toEqual(Array.from({length: CAMERA_DEPTH}, (_, i) => i + 1))
    void session.close()
  })

  it("continuous: goes on over Bluetooth when the fast link drops, one photo at a time, and speeds up when it is back", async () => {
    const {shots, released, take} = handCamera()
    const session = openCameraSession(take, {sound: false}, "test")
    const handed: Array<{release: () => void}> = []
    session.continuous().onPhoto((capture) => handed.push(capture as {release: () => void}))
    await settle()
    // Fast link up: the camera has its full queue.
    expect(shots).toHaveLength(CAMERA_DEPTH)
    setFast("down")
    // The ones on the camera are taken and handed out; none is asked for until they are released.
    shots.forEach((shot) => shot())
    await settle()
    expect(handed).toHaveLength(CAMERA_DEPTH)
    expect(shots).toHaveLength(CAMERA_DEPTH)
    handed.splice(0).forEach((capture) => capture.release())
    await settle()
    // Bluetooth only: one at a time, the next once the last is released. It never stops.
    for (let photo = 0; photo < 3; photo++) {
      expect(shots).toHaveLength(CAMERA_DEPTH + photo + 1)
      shots[shots.length - 1]()
      await settle()
      expect(shots).toHaveLength(CAMERA_DEPTH + photo + 1)
      handed.splice(0).forEach((capture) => capture.release())
      await settle()
    }
    expect(released).toHaveLength(CAMERA_DEPTH + 3)
    // The fast link is back: the camera's queue fills again.
    setFast("up")
    await settle()
    expect(shots.length - released.length).toBe(CAMERA_DEPTH)
    void session.close()
  })

  it("continuous: takes photos over Bluetooth while the fast link can't come up, one at a time", async () => {
    mockLink.fail = true
    const {taken, take} = camera()
    const session = openCameraSession(take, {sound: false}, "test")
    session.continuous()
    await settle()
    expect(taken).toHaveLength(BLUETOOTH_PENDING)
    taken[0].release()
    await settle()
    expect(taken).toHaveLength(BLUETOOTH_PENDING + 1)
    // A tap waits for the camera, then goes through.
    const asked = session.capture({sound: true})
    taken[1].release()
    expect((await asked).options).toEqual({sound: true})
    taken.forEach((capture) => capture.release())
    await session.close()
  })

  it("continuous: takes nothing while the glasses are away, and goes on over Bluetooth once they are back", async () => {
    mockLink.fail = true
    mockLink.state = {glasses: "disconnected", fast: "down"}
    const {taken, take} = camera()
    const session = openCameraSession(take, {sound: false}, "test")
    session.continuous()
    await settle()
    expect(taken).toHaveLength(0)
    mockLink.state = {glasses: "connected", fast: "down"}
    mockLink.listeners.forEach((listener) => listener({...mockLink.state}))
    await settle()
    expect(taken).toHaveLength(BLUETOOTH_PENDING)
    taken.forEach((capture) => capture.release())
    await session.close()
  })

  it("stopping the trigger keeps the session's link; starting another replaces it", async () => {
    const {taken, take} = camera()
    const session = openCameraSession(take, {sound: false}, "test")
    const first = session.continuous()
    await settle()
    first.stop()
    const afterStop = taken.length
    taken.forEach((capture) => capture.release())
    await settle()
    expect(taken).toHaveLength(afterStop)
    expect(mockLink.closes).toBe(0)
    const second = session.continuous({size: "a"})
    const seen: string[] = []
    second.onPhoto(() => seen.push("second"))
    const third = session.continuous({size: "b"})
    third.onPhoto((capture) => {
      seen.push("third")
      ;(capture as {release: () => void}).release()
    })
    await settle()
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every((who) => who === "third")).toBe(true)
    third.stop()
    taken.forEach((capture) => capture.release())
    await session.close()
  })

  it("closes at once for new photos, and gives the link and camera back once its photos are released", async () => {
    const {taken, take} = camera()
    const {counts, warm} = warmth()
    const session = openCameraSession(take, {sound: false}, "test", warm)
    session.continuous()
    await settle()
    session.continuous().stop()
    const handedOut = taken.length
    let closed = false
    const closing = session.close().then(() => (closed = true))
    await settle()
    // The photo still on the glasses keeps the link.
    expect(closed).toBe(false)
    expect(mockLink.closes).toBe(0)
    expect(counts.releases).toBe(0)
    taken.forEach((capture) => capture.release())
    await closing
    expect(mockLink.closes).toBe(1)
    expect(counts.releases).toBe(1)
    expect(taken).toHaveLength(handedOut)
    await expect(session.capture()).rejects.toThrow("closed")
  })
})
