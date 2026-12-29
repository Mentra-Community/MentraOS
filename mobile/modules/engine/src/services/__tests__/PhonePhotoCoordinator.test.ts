/// <reference types="bun-types" />

import {afterEach, beforeEach, describe, expect, mock, spyOn, test} from "bun:test"

import {mkdtempSync, rmSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {FakeFile, FakePaths, fakeExpoFileSystem, useFakeRoots} from "./fakeExpoFileSystem"

// Mock module dependencies BEFORE importing the coordinator.
mock.module("expo-file-system", () => fakeExpoFileSystem)

// --- BLE native bridge (@mentra/bluetooth-sdk/internal) -------------------
const warmUpCameraNative = mock(async (_req: unknown): Promise<undefined> => undefined)
const stopCameraWarmUpNative = mock(async (_requestId: string): Promise<undefined> => undefined)

/** A Bluetooth SDK capture that went well, unless a test says otherwise. */
type NativeCapture = {
  requestId: string
  captured: Promise<void>
  preview: Promise<{url: string; width?: number; height?: number}>
  photo: () => Promise<{requestId: string; fileUri: string; mimeType: string; size: number}>
  release: () => Promise<void>
}
const nativeReleases: string[] = []
const goodCapture = (params: unknown): NativeCapture => {
  const {requestId} = params as {requestId: string}
  return {
    requestId,
    captured: Promise.resolve(),
    preview: Promise.resolve({url: "data:image/jpeg;base64,AAAA", width: 500, height: 375}),
    photo: async () => ({requestId, fileUri: "file:///cache/ble.jpg", mimeType: "image/jpeg", size: 99}),
    release: async () => void nativeReleases.push(requestId),
  }
}
const capturePhotoNative = mock(goodCapture)

import {bluetoothSdk} from "./bluetoothSdkTestMock"

Object.assign(bluetoothSdk, {
  capturePhoto: capturePhotoNative,
  warmUpCamera: warmUpCameraNative,
  stopCameraWarmUp: stopCameraWarmUpNative,
})

// --- glasses store + readiness ---------------------------------------------
// The coordinator's connected precheck reads the engine glasses store via
// isGlassesConnected. Mock both (the real store transitively drags
// react-native, which bun can't parse); the store state is mutable so each
// test can flip the connection.
let glassesState: {connection: {state: string}; capabilities?: {hasCamera?: boolean}} = {
  connection: {state: "connected"},
}
mock.module("../../stores/glasses", () => ({
  useGlassesStore: {getState: () => glassesState},
}))
// The real BgTimer drags react-native too; held warm-ups renew on it.
mock.module("../../utils/timers", () => ({
  BgTimer: {
    // Unref'd: a released hold's pending renewal must not keep the test process alive.
    setTimeout: (callback: () => void, delayMs: number) => {
      const timer = setTimeout(callback, delayMs)
      ;(timer as {unref?: () => void}).unref?.()
      return timer as unknown as number
    },
    clearTimeout: (timerId: number) => clearTimeout(timerId),
  },
}))
mock.module("../GlassesReadiness", () => ({
  isGlassesConnected: (connection: {state?: string} | undefined) => connection?.state === "connected",
}))

const {BUTTON_PHOTO_JOIN_MS, CAPTURE_PIPELINE_TIMEOUT_MS, PhonePhotoCoordinator, PhotoError} = await import(
  "../PhonePhotoCoordinator"
)
const {fleetEvents} = await import("../fleet/fleetEvents")

beforeEach(() => {
  Object.assign(bluetoothSdk, {
    capturePhoto: capturePhotoNative,
    warmUpCamera: warmUpCameraNative,
    stopCameraWarmUp: stopCameraWarmUpNative,
  })
  capturePhotoNative.mockClear()
  capturePhotoNative.mockImplementation(goodCapture)
  nativeReleases.length = 0
  warmUpCameraNative.mockClear()
  stopCameraWarmUpNative.mockClear()
  glassesState = {connection: {state: "connected"}}
  // Restore default mock behaviors that prior tests may have changed.
  warmUpCameraNative.mockImplementation(async () => undefined)
})

/** Await a rejection and return it as a PhotoError, failing if it resolves. */
async function expectPhotoError(p: Promise<unknown>): Promise<InstanceType<typeof PhotoError>> {
  try {
    await p
  } catch (err) {
    expect(err).toBeInstanceOf(PhotoError)
    return err as InstanceType<typeof PhotoError>
  }
  throw new Error("expected the promise to reject")
}

describe("PhonePhotoCoordinator", () => {
  describe("photos kept on the phone", () => {
    test("takes the photo and resolves with the file", async () => {
      const coord = new PhonePhotoCoordinator()
      const result = await coord.takeLocalPhoto("com.a", {
        size: "low",
        saveToGallery: true,
        preview: true,
      })
      expect(result).toEqual({
        fileUri: "file:///cache/ble.jpg",
        mimeType: "image/jpeg",
        size: 99,
        requestId: expect.stringMatching(/^p[0-9a-z]+$/),
      })
      const arg = capturePhotoNative.mock.calls[0]![0] as Record<string, unknown>
      // A whole photo asks for no preview.
      expect(arg).toMatchObject({requestId: result.requestId, appId: "com.a", size: "low", save: true, preview: false})
      // The photo comes to the phone: no upload target.
      expect("webhookUrl" in arg).toBe(false)
      // takeLocalPhoto releases the glasses' copy once the photo is here.
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(nativeReleases).toEqual([result.requestId])
    })

    test("the photo's thumbnail comes with it", async () => {
      const thumbnail = {
        fileUri: "file:///cache/ble.thumb.jpg",
        width: 512,
        height: 384,
        mimeType: "image/jpeg",
        size: 30000,
      }
      capturePhotoNative.mockImplementation((params: unknown) => {
        const capture = goodCapture(params)
        return {...capture, photo: async () => ({...(await capture.photo()), thumbnail})}
      })
      const result = await new PhonePhotoCoordinator().takeLocalPhoto("com.a", {size: "low"})
      expect(result.thumbnail).toEqual({
        fileUri: "file:///cache/ble.thumb.jpg",
        width: 512,
        height: 384,
        mimeType: "image/jpeg",
      })
    })

    test("a photo from a relayed stream gets its thumbnail made on the phone", async () => {
      const frame = {base64: Buffer.from("jpeg").toString("base64"), width: 1280, height: 720, bytes: 4}
      const makePhotoThumbnail = mock(async (fileUri: string) => ({
        fileUri: fileUri.replace(".jpg", ".thumb.jpg"),
        width: 512,
        height: 288,
        mimeType: "image/jpeg",
        size: 20000,
      }))
      Object.assign(bluetoothSdk, {makePhotoThumbnail})
      const coord = new PhonePhotoCoordinator(
        {isLive: () => true, grab: async () => frame},
        (requestId) => `file:///cache/stream-${requestId}.jpg`,
      )
      const result = await coord.takeLocalPhoto("com.a", {size: "low"})
      expect(capturePhotoNative).not.toHaveBeenCalled()
      expect(makePhotoThumbnail).toHaveBeenCalledWith(result.fileUri)
      expect(result.thumbnail).toEqual({
        fileUri: result.fileUri.replace(".jpg", ".thumb.jpg"),
        width: 512,
        height: 288,
        mimeType: "image/jpeg",
      })

      // A thumbnail that can't be made leaves the photo without one.
      makePhotoThumbnail.mockImplementation(async () => {
        throw new Error("decode failed")
      })
      const warn = spyOn(console, "warn").mockImplementation(() => {})
      const plain = await coord.takeLocalPhoto("com.a", {size: "low"})
      warn.mockRestore()
      expect(plain.fileUri).toStartWith("file:///cache/stream-")
      expect("thumbnail" in plain).toBe(false)
    })

    test("reports the photo to Fleet under its own ID", async () => {
      const stages: string[] = []
      const stop = fleetEvents.subscribe({photo: (event) => stages.push(`${event.stage}:${event.operationId}`)})
      try {
        const result = await new PhonePhotoCoordinator().takeLocalPhoto("com.a", {})
        expect(stages).toEqual([`requested:${result.requestId}`, `captured:${result.requestId}`])
      } finally {
        stop()
      }
    })

    test("many captures are in flight at once, each with its preview", async () => {
      const coord = new PhonePhotoCoordinator()
      const opts = {preview: true}
      const captures = [
        coord.capturePhoto("com.a", opts),
        coord.capturePhoto("com.a", opts),
        coord.capturePhoto("com.a", opts),
      ]
      const previews = await Promise.all(captures.map((capture) => capture.preview))
      expect(capturePhotoNative.mock.calls.map((call) => (call[0] as {preview?: boolean}).preview)).toEqual([
        true,
        true,
        true,
      ])
      expect(capturePhotoNative).toHaveBeenCalledTimes(3)
      expect(new Set(captures.map((capture) => capture.photoId)).size).toBe(3)
      expect(previews[0]).toEqual({url: "data:image/jpeg;base64,AAAA", width: 500, height: 375})
    })

    test("a capture without preview: true asks the glasses for none, and its preview stage is refused", async () => {
      const capture = new PhonePhotoCoordinator().capturePhoto("com.a", {})
      const err = await expectPhotoError(capture.preview)
      expect(err.code).toBe("PREVIEW_NOT_REQUESTED")
      await capture.captured
      expect((capturePhotoNative.mock.calls[0]![0] as {preview?: boolean}).preview).toBe(false)
    })

    test("a miniapp reaches only its own captures, and its own are released when it closes", async () => {
      const coord = new PhonePhotoCoordinator()
      const a = coord.capturePhoto("com.a", {}, "pa")
      coord.capturePhoto("com.a", {}, "pb")
      expect(coord.capture("com.a", "pa")).toBe(a)
      expect(() => coord.capture("com.b", "pa")).toThrow("No photo pa")
      await coord.releaseCaptures("com.a")
      expect(nativeReleases.sort()).toEqual(["pa", "pb"])
      expect(() => coord.capture("com.a", "pa")).toThrow("No photo pa")
    })

    test("a capture the glasses refuse rejects with their code and counts as failed", async () => {
      capturePhotoNative.mockImplementation((params: unknown) => {
        const refused = Promise.reject(Object.assign(new Error("Busy"), {code: "CAMERA_BUSY"}))
        refused.catch(() => undefined)
        return {...goodCapture(params), captured: refused}
      })
      const stages: string[] = []
      const stop = fleetEvents.subscribe({photo: (event) => stages.push(event.stage)})
      try {
        const err = await expectPhotoError(new PhonePhotoCoordinator().capturePhoto("com.a", {}).captured)
        expect(err.code).toBe("CAMERA_BUSY")
        expect(stages).toEqual(["requested", "failed"])
      } finally {
        stop()
      }
    })

    test("rejects with GLASSES_NOT_CONNECTED before sending anything", async () => {
      glassesState = {connection: {state: "disconnected"}}
      const err = await expectPhotoError(new PhonePhotoCoordinator().takeLocalPhoto("com.a", {}))
      expect(err.code).toBe("GLASSES_NOT_CONNECTED")
      expect(capturePhotoNative).not.toHaveBeenCalled()
    })
  })

  describe("holdWarmUp", () => {
    beforeEach(() => {
      Object.assign(bluetoothSdk, {addListener: () => ({remove: () => {}})})
    })

    test("holds the camera warm until the miniapp releases it", async () => {
      const coord = new PhonePhotoCoordinator()
      await coord.holdWarmUp("com.a", "w1", {size: "auto"})
      expect(warmUpCameraNative).toHaveBeenCalledTimes(1)
      const requestId = (warmUpCameraNative.mock.calls[0]![0] as {requestId: string}).requestId
      await coord.releaseWarmUp("com.a", "stale")
      expect(stopCameraWarmUpNative).not.toHaveBeenCalled()
      await coord.releaseWarmUp("com.a", "w1")
      expect(stopCameraWarmUpNative.mock.calls).toEqual([[requestId]])
    })

    test("two warm-ups asked for at once leave one hold, and closing the miniapp releases it", async () => {
      const coord = new PhonePhotoCoordinator()
      await Promise.all([coord.holdWarmUp("com.a", "w1", {}), coord.holdWarmUp("com.a", "w2", {})])
      await coord.stopWarmUpForApp("com.a")
      // Every hold the camera got is released: none keeps renewing after the miniapp closed.
      const warmed = new Set(warmUpCameraNative.mock.calls.map((call) => (call[0] as {requestId: string}).requestId))
      const stopped = new Set(stopCameraWarmUpNative.mock.calls.map((call) => call[0]))
      expect(stopped).toEqual(warmed)
    })
  })

  describe("warmUpCamera", () => {
    test("sends the warm-up command with defaults when connected", async () => {
      const coord = new PhonePhotoCoordinator()
      await coord.warmUpCamera("com.a", {})
      expect(warmUpCameraNative).toHaveBeenCalledTimes(1)
      expect(warmUpCameraNative.mock.calls[0]![0]).toEqual({
        requestId: expect.any(String),
        size: "medium",
        mode: "photo",
        exposureTimeNs: null,
        durationMs: 15000,
      })
      await coord.stopWarmUpForApp("com.a")
    })

    test("passes size/exposure/duration through to the native warm-up command", async () => {
      const coord = new PhonePhotoCoordinator()
      await coord.warmUpCamera("com.a", {size: "high", exposureTimeNs: 5_000_000, durationMs: 20_000})
      expect(warmUpCameraNative.mock.calls[0]![0]).toEqual({
        requestId: expect.any(String),
        size: "high",
        mode: "photo",
        exposureTimeNs: 5_000_000,
        durationMs: 20_000,
      })
      await coord.stopWarmUpForApp("com.a")
    })

    test("text mode warms with mode=text without forcing public max quality", async () => {
      const coord = new PhonePhotoCoordinator()
      await coord.warmUpCamera("com.a", {size: "low", mode: "text"})
      expect(warmUpCameraNative.mock.calls[0]![0]).toEqual({
        requestId: expect.any(String),
        size: "low",
        mode: "text",
        exposureTimeNs: null,
        durationMs: 15000,
      })
      await coord.stopWarmUpForApp("com.a")
    })

    test("passes zsl and mfnr through to the native warm-up command", async () => {
      const coord = new PhonePhotoCoordinator()
      await coord.warmUpCamera("com.a", {zsl: true, mfnr: false})
      expect(warmUpCameraNative.mock.calls[0]![0]).toMatchObject({zsl: true, mfnr: false})
      await coord.stopWarmUpForApp("com.a")
    })

    test("omits zsl and mfnr when unset", async () => {
      const coord = new PhonePhotoCoordinator()
      await coord.warmUpCamera("com.a", {})
      expect(warmUpCameraNative.mock.calls[0]![0]).not.toHaveProperty("zsl")
      expect(warmUpCameraNative.mock.calls[0]![0]).not.toHaveProperty("mfnr")
      await coord.stopWarmUpForApp("com.a")
    })

    test("throws GLASSES_NOT_CONNECTED when glasses are disconnected", async () => {
      glassesState = {connection: {state: "disconnected"}}
      const coord = new PhonePhotoCoordinator()
      const err = await expectPhotoError(coord.warmUpCamera("com.a", {}))
      expect(err.code).toBe("GLASSES_NOT_CONNECTED")
      expect(warmUpCameraNative).not.toHaveBeenCalled()
    })

    test("native warm-up failure surfaces as PhotoError(WARM_UP_FAILED)", async () => {
      warmUpCameraNative.mockRejectedValueOnce(new Error("BLE down"))
      const coord = new PhonePhotoCoordinator()
      const err = await expectPhotoError(coord.warmUpCamera("com.a", {}))
      expect(err.code).toBe("WARM_UP_FAILED")
      expect(err.stage).toBe("command")
      expect(err.transport).toBe("ble")
    })

    test("sends the duration asked for, for the glasses to answer", async () => {
      const coord = new PhonePhotoCoordinator()
      await coord.warmUpCamera("com.a", {durationMs: 600_000})
      expect(warmUpCameraNative.mock.calls[0]![0]).toMatchObject({durationMs: 600_000})
      await coord.stopWarmUpForApp("com.a")
    })

    test("unregister-style cleanup cancels an opening request by its phone-owned ID", async () => {
      let rejectWarmUp!: (error: Error) => void
      warmUpCameraNative.mockImplementationOnce(() => new Promise((_resolve, reject) => (rejectWarmUp = reject)))
      const coord = new PhonePhotoCoordinator()
      const warming = coord.warmUpCamera("com.a", {})
      await Promise.resolve()

      const requestId = (warmUpCameraNative.mock.calls[0]![0] as {requestId: string}).requestId
      await coord.stopWarmUpForApp("com.a")
      expect(stopCameraWarmUpNative).toHaveBeenCalledWith(requestId)

      rejectWarmUp(new Error("cancelled"))
      const err = await expectPhotoError(warming)
      expect(err.code).toBe("WARM_UP_FAILED")
    })

    test("replacing an app lease stops the previous request first", async () => {
      const coord = new PhonePhotoCoordinator()
      await coord.warmUpCamera("com.a", {})
      const firstId = (warmUpCameraNative.mock.calls[0]![0] as {requestId: string}).requestId

      await coord.warmUpCamera("com.a", {size: "high"})
      expect(stopCameraWarmUpNative).toHaveBeenCalledWith(firstId)
      expect(warmUpCameraNative).toHaveBeenCalledTimes(2)
      await coord.stopWarmUpForApp("com.a")
    })

    test("retains a warm-up lease when native cancellation fails", async () => {
      const coord = new PhonePhotoCoordinator()
      await coord.warmUpCamera("com.a", {})
      const requestId = (warmUpCameraNative.mock.calls[0]![0] as {requestId: string}).requestId
      stopCameraWarmUpNative.mockRejectedValueOnce(new Error("BLE down"))

      await expect(coord.stopWarmUpForApp("com.a")).rejects.toThrow("BLE down")
      await coord.stopWarmUpForApp("com.a")

      expect(stopCameraWarmUpNative.mock.calls).toEqual([[requestId], [requestId]])
    })
  })
})

describe("a photo during a stream this phone relays", () => {
  const FRAME = {
    base64: Buffer.from([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9]).toString("base64"),
    width: 1280,
    height: 720,
    bytes: 6,
  }

  function streaming(frame: typeof FRAME | null = FRAME) {
    const grab = mock(async () => frame)
    const coord = new PhonePhotoCoordinator({isLive: () => true, grab})
    return {coord, grab}
  }

  describe("kept on the phone", () => {
    function streamingLocally(frame: typeof FRAME | null = FRAME) {
      const grab = mock(async () => frame)
      const save = mock((requestId: string, _jpeg: Uint8Array) => `file:///cache/stream-photo-${requestId}.jpg`)
      const coord = new PhonePhotoCoordinator({isLive: () => true, grab}, save)
      return {coord, grab, save}
    }

    test("the stream's next frame is saved as the photo, with no glasses request", async () => {
      const {coord, save} = streamingLocally()
      const result = await coord.takeLocalPhoto("com.a", {size: "max"})

      expect(save).toHaveBeenCalledTimes(1)
      const [requestId, jpeg] = save.mock.calls[0]!
      expect([...jpeg]).toEqual([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9])
      expect(result).toEqual({
        fileUri: `file:///cache/stream-photo-${requestId}.jpg`,
        mimeType: "image/jpeg",
        size: 6,
        requestId,
      })
      expect(capturePhotoNative).not.toHaveBeenCalled()
    })

    test("a stream that stops before its next frame leaves the photo to the glasses", async () => {
      const {coord, save} = streamingLocally(null)
      const result = await coord.takeLocalPhoto("com.a", {})
      expect(result.fileUri).toBe("file:///cache/ble.jpg")
      expect(save).not.toHaveBeenCalled()
    })

    test("a caller that paused the stream for the camera gets the camera, not a frame", async () => {
      const {coord, grab, save} = streamingLocally()
      await coord.takeLocalPhoto("com.a", {streamFrame: false})
      expect(capturePhotoNative).toHaveBeenCalledTimes(1)
      expect(grab).not.toHaveBeenCalled()
      expect(save).not.toHaveBeenCalled()
    })

    test("a frame that can't be saved fails the photo at the save stage", async () => {
      const {coord, save} = streamingLocally()
      save.mockImplementation(() => {
        throw new Error("disk full")
      })
      const err = await expectPhotoError(coord.takeLocalPhoto("com.a", {}))
      expect(err.code).toBe("LOCAL_PHOTO_UNAVAILABLE")
      expect(err.stage).toBe("save")
      expect(err.message).toContain("disk full")
      expect(capturePhotoNative).not.toHaveBeenCalled()
    })
  })

  test("a warm-up is a no-op: the stream already has the camera open", async () => {
    const {coord} = streaming()
    await coord.warmUpCamera("com.a", {})
    expect(warmUpCameraNative).not.toHaveBeenCalled()
  })

  test("a caller that paused the stream still warms the camera", async () => {
    const {coord} = streaming()
    await coord.warmUpCamera("com.a", {streamFrame: false})
    expect(warmUpCameraNative).toHaveBeenCalledTimes(1)
  })
})

const {configure, resetForTests, updateUiSeams} = await import("../../runtime/bootstrap")

describe("takePhonePhoto", () => {
  const auth = {getSubjectToken: async () => ({token: "t", type: "core" as const})} as never

  afterEach(() => resetForTests())

  test("takes the photo with the host's camera, sized for its size, with a thumbnail as a glasses photo has", async () => {
    configure({auth})
    const takePhonePhoto = mock(async (_options: unknown) => ({
      fileUri: "file:///cache/ImageManipulator/a.jpg",
      width: 2560,
      height: 1920,
      size: 812_000,
    }))
    updateUiSeams({takePhonePhoto})
    const makePhotoThumbnail = mock(async (fileUri: string) => ({
      fileUri: fileUri.replace(".jpg", ".thumb.jpg"),
      width: 512,
      height: 384,
      mimeType: "image/jpeg",
    }))
    Object.assign(bluetoothSdk, {makePhotoThumbnail})
    glassesState = {connection: {state: "disconnected"}}

    const photo = await new PhonePhotoCoordinator().takePhonePhoto({size: "auto"})
    expect(takePhonePhoto).toHaveBeenCalledWith({maxLongSide: 2560})
    expect(photo).toMatchObject({
      fileUri: "file:///cache/ImageManipulator/a.jpg",
      mimeType: "image/jpeg",
      size: 812_000,
      thumbnail: {fileUri: "file:///cache/ImageManipulator/a.thumb.jpg", width: 512},
    })
    expect(photo.requestId).toBeTruthy()
    expect(capturePhotoNative).not.toHaveBeenCalled()

    await new PhonePhotoCoordinator().takePhonePhoto({size: "max"})
    expect(takePhonePhoto).toHaveBeenLastCalledWith({})
    await new PhonePhotoCoordinator().takePhonePhoto({size: "low"})
    expect(takePhonePhoto).toHaveBeenLastCalledWith({maxLongSide: 640})
  })

  test("a closed camera is PHOTO_CANCELLED, and a host without the camera NOT_IMPLEMENTED", async () => {
    configure({auth})
    updateUiSeams({takePhonePhoto: async () => ({cancelled: true})})
    const cancelled = await expectPhotoError(new PhonePhotoCoordinator().takePhonePhoto({}))
    expect(cancelled.code).toBe("PHOTO_CANCELLED")

    resetForTests()
    configure({auth})
    const missing = await expectPhotoError(new PhonePhotoCoordinator().takePhonePhoto({}))
    expect(missing.code).toBe("NOT_IMPLEMENTED")
  })

  test("the company's open-from policy keeps the camera closed: PHOTO_CANCELLED, once the person is told", async () => {
    let shown = 0
    configure({
      auth,
      dataProtection: {
        canSaveToPhotoLibrary: async () => true,
        canOpenFrom: async (location) => location !== "camera",
        showBlocked: () => void shown++,
      },
    })
    const takePhonePhoto = mock(async () => ({cancelled: true as const}))
    updateUiSeams({takePhonePhoto})
    const refused = await expectPhotoError(new PhonePhotoCoordinator().takePhonePhoto({}))
    expect(refused.code).toBe("PHOTO_CANCELLED")
    expect(takePhonePhoto).not.toHaveBeenCalled()
    expect(shown).toBe(1)
  })
})

describe("a photo published to every miniapp that asks", () => {
  beforeEach(() => {
    Object.assign(bluetoothSdk, {addListener: () => ({remove: () => {}})})
  })

  /** Files copied for each miniapp, and files deleted. */
  function files() {
    const copies: string[] = []
    const discarded: string[] = []
    let n = 0
    return {
      copies,
      discarded,
      files: {
        copy: (uri: string) => {
          const copy = `${uri}#copy${++n}`
          copies.push(copy)
          return copy
        },
        discard: (uri: string) => void discarded.push(uri),
        base64: async (uri: string) => `b64(${uri})`,
      },
    }
  }
  const coordinator = (photoFiles: ReturnType<typeof files>["files"]) =>
    new PhonePhotoCoordinator(undefined, undefined, photoFiles)

  /** Captures the glasses haven't taken yet: `take()` takes them, once they reached the glasses. */
  function slowCapture() {
    const pending: Array<() => void> = []
    capturePhotoNative.mockImplementation((params: unknown) => ({
      ...goodCapture(params),
      captured: new Promise<void>((resolve) => pending.push(resolve)),
    }))
    return async () => {
      await Bun.sleep(0)
      for (const take of pending) take()
    }
  }

  test("two miniapps on one press share one capture, each with its own ID, file and release", async () => {
    const take = slowCapture()
    const {copies, discarded, files: photoFiles} = files()
    const coord = coordinator(photoFiles)
    const docs = coord.capturePhoto("com.docs", {}, "docs-1")
    const notes = coord.capturePhoto("com.notes", {size: "low", saveToGallery: true}, "notes-1")
    await take()
    await Promise.all([docs.captured, notes.captured])
    expect(capturePhotoNative).toHaveBeenCalledTimes(1)
    const [a, b] = await Promise.all([docs.photo(), notes.photo()])
    expect([a.requestId, b.requestId]).toEqual(["docs-1", "notes-1"])
    expect(a.fileUri).not.toBe(b.fileUri)
    expect(copies).toEqual([a.fileUri, b.fileUri])
    // The fetched file goes once both have their copy; the glasses' once both release.
    expect(discarded).toEqual(["file:///cache/ble.jpg"])
    await docs.release()
    expect(nativeReleases).toEqual([])
    await notes.release()
    expect(nativeReleases).toEqual(["docs-1"])
  })

  test("a photo one miniapp took alone is handed over as it is", async () => {
    const {copies, discarded, files: photoFiles} = files()
    const photo = await coordinator(photoFiles).capturePhoto("com.docs", {}, "docs-1").photo()
    expect(photo.fileUri).toBe("file:///cache/ble.jpg")
    expect(copies).toEqual([])
    expect(discarded).toEqual([])
  })

  test("a request once the camera has taken the photo is a capture of its own", async () => {
    const coord = coordinator(files().files)
    await coord.capturePhoto("com.docs", {}, "docs-1").captured
    await coord.capturePhoto("com.notes", {}, "notes-1").captured
    expect(capturePhotoNative).toHaveBeenCalledTimes(2)
  })

  test("a holder that never takes its photo releases its share, and the last one deletes the fetched file", async () => {
    const take = slowCapture()
    const {discarded, files: photoFiles} = files()
    const coord = coordinator(photoFiles)
    const docs = coord.capturePhoto("com.docs", {}, "docs-1")
    const notes = coord.capturePhoto("com.notes", {}, "notes-1")
    await take()
    await docs.photo()
    expect(discarded).toEqual([])
    await notes.release()
    expect(discarded).toEqual(["file:///cache/ble.jpg"])
    await docs.release()
    expect(nativeReleases).toEqual(["docs-1"])
  })

  test("a session's queued captures stay its own", async () => {
    const take = slowCapture()
    const coord = coordinator(files().files)
    coord.capturePhoto("com.docs", {queue: true}, "auto-1")
    coord.capturePhoto("com.notes", {}, "notes-1")
    await take()
    expect(capturePhotoNative.mock.calls.map((call) => (call[0] as {requestId: string}).requestId)).toEqual([
      "auto-1",
      "notes-1",
    ])
  })

  describe("a request for a preview joining a capture taken without one", () => {
    /** Files a miniapp's store has moved away, as keeping a photo does: reading them fails. */
    function movingFiles() {
      const made = files()
      const moved = new Set<string>()
      const read: string[] = []
      return {
        ...made,
        read,
        move: (photo: {fileUri: string; thumbnail?: {fileUri: string}}) => {
          moved.add(photo.fileUri)
          if (photo.thumbnail) moved.add(photo.thumbnail.fileUri)
        },
        files: {
          ...made.files,
          base64: async (uri: string) => {
            if (moved.has(uri)) throw new Error(`File missing: ${uri}`)
            read.push(uri)
            return `b64(${uri})`
          },
        },
      }
    }
    // The glasses photo comes without a thumbnail here, so the phone makes one beside the miniapp's copy.
    beforeEach(() => {
      Object.assign(bluetoothSdk, {
        makePhotoThumbnail: mock(async (fileUri: string) => ({
          fileUri: `${fileUri}.thumb`,
          width: 512,
          height: 384,
          mimeType: "image/jpeg",
          size: 9,
        })),
      })
    })

    async function joined(photoFiles: ReturnType<typeof movingFiles>["files"]) {
      const take = slowCapture()
      const coord = coordinator(photoFiles)
      const notes = coord.capturePhoto("com.notes", {}, "notes-1")
      const docs = coord.capturePhoto("com.docs", {preview: true}, "docs-1")
      await take()
      expect(capturePhotoNative).toHaveBeenCalledTimes(1)
      return {notes, docs}
    }

    test("asking for the photo first, then the preview after its files moved", async () => {
      const f = movingFiles()
      const {notes, docs} = await joined(f.files)
      const own = await docs.photo()
      expect(own.thumbnail?.fileUri).toBe(`${own.fileUri}.thumb`)
      f.move(own)
      expect(await docs.preview).toEqual({
        url: `data:image/jpeg;base64,b64(${own.fileUri}.thumb)`,
        width: 512,
        height: 384,
      })
      await Promise.all([notes.release(), docs.release()])
    })

    test("asking for both at once", async () => {
      const f = movingFiles()
      const {notes, docs} = await joined(f.files)
      const [preview, own] = await Promise.all([docs.preview, docs.photo()])
      f.move(own)
      expect(preview.url).toBe(`data:image/jpeg;base64,b64(${own.fileUri}.thumb)`)
      expect(await docs.preview).toBe(preview)
      expect(f.read).toEqual([`${own.fileUri}.thumb`])
      await Promise.all([notes.release(), docs.release()])
    })

    test("asking only for the preview, its own copy goes on release", async () => {
      const f = movingFiles()
      const {notes, docs} = await joined(f.files)
      await docs.preview
      const copy = f.copies[0]
      await docs.release()
      expect(f.discarded).toContain(copy)
      expect(f.discarded).toContain(`${copy}.thumb`)
      await notes.release()
      expect(nativeReleases).toEqual(["notes-1"])
    })
  })

  test("while a miniapp holds the camera warm, another's photo takes its camera settings", async () => {
    const coord = coordinator(files().files)
    await coord.holdWarmUp("com.docs", "w1", {size: "high", zsl: true, compress: "none"})
    await coord.capturePhoto("com.notes", {size: "low", saveToGallery: true, compress: "high"}, "notes-1").captured
    await coord.capturePhoto("com.docs", {size: "medium", compress: "medium"}, "docs-1").captured
    const sent = capturePhotoNative.mock.calls.map(
      (call) => call[0] as {size: string; zsl?: boolean; save: boolean; compress: string},
    )
    expect(sent.map(({size, zsl, save, compress}) => ({size, zsl, save, compress}))).toEqual([
      // Its compression too: a shared photo the open camera's miniapp also gets must not be shrunk for another.
      {size: "high", zsl: true, save: true, compress: "none"},
      // The holder's own photo keeps what it asked for.
      {size: "medium", zsl: undefined, save: false, compress: "medium"},
    ])
    await coord.releaseWarmUp("com.docs", "w1")
  })

  describe("a button press's photo", () => {
    const subscribed: unknown[] = []
    beforeEach(() => {
      subscribed.length = 0
      Object.assign(bluetoothSdk, {
        subscribeButtonPhotos: async (params: unknown) => void subscribed.push(params),
        buttonCapture: (requestId: string) => goodCapture({requestId}),
      })
    })
    const press = (
      coord: InstanceType<typeof PhonePhotoCoordinator>,
      photo?: string,
      heardBy = ["com.docs", "com.notes"],
    ) => coord.buttonPressed({photo, heardBy, streamFrame: true})

    test("the button photo and thumbnail exist as soon as the miniapp can move them", async () => {
      const root = mkdtempSync(join(tmpdir(), "button-photo-"))
      try {
        useFakeRoots(root)
        const photo = new FakeFile(FakePaths.cache, "original.jpg")
        const thumb = new FakeFile(FakePaths.cache, "thumb.jpg")
        photo.writeSync("full")
        thumb.writeSync("small")
        Object.assign(bluetoothSdk, {
          buttonCapture: (requestId: string) => ({
            ...goodCapture({requestId}),
            photo: async () => ({
              requestId,
              fileUri: photo.uri,
              size: 4,
              mimeType: "image/jpeg",
              thumbnail: {fileUri: thumb.uri, width: 1, height: 1, size: 5, mimeType: "image/jpeg"},
            }),
          }),
        })
        const coord = new PhonePhotoCoordinator()
        coord.subscribeButtonPhotos("com.notes", {})
        const capture = coord.capture("com.notes", press(coord, "b1").get("com.notes")!)
        const result = await capture.photo()
        expect(result.fileUri).not.toBe(photo.uri)
        expect(new FakeFile(result.fileUri).textSync()).toBe("full")
        expect(new FakeFile(result.thumbnail!.fileUri).textSync()).toBe("small")
        await capture.release()
        await Bun.sleep(BUTTON_PHOTO_JOIN_MS + 50)
        expect(photo.exists).toBe(false)
        expect(thumb.exists).toBe(false)
        expect(new FakeFile(result.fileUri).textSync()).toBe("full")
      } finally {
        rmSync(root, {recursive: true, force: true})
      }
    })

    test("one subscription suits every miniapp, and ends with the last of them", () => {
      const coord = coordinator(files().files)
      coord.subscribeButtonPhotos("com.notes", {size: "high", compress: "medium", sound: false, saveToGallery: true})
      coord.subscribeButtonPhotos("com.docs", {size: "medium", preview: true})
      coord.subscribeButtonPhotos("com.docs", {size: "medium", preview: true})
      expect(subscribed).toHaveLength(2)
      expect(subscribed[1]).toMatchObject({size: "high", compress: "none", sound: true, save: true, preview: true})
      coord.subscribeButtonPhotos("com.docs", null)
      expect(subscribed[2]).toMatchObject({size: "high", compress: "medium", sound: false, preview: false})
      coord.subscribeButtonPhotos("com.notes", null)
      expect(subscribed[3]).toBeNull()
    })

    test("while Documentation holds the camera, the press's photo has its size and compression, not the subscriber's", async () => {
      const coord = coordinator(files().files)
      coord.subscribeButtonPhotos("com.notes", {size: "low", compress: "high", sound: false, saveToGallery: true})
      expect(subscribed.at(-1)).toMatchObject({size: "low", compress: "high"})
      await coord.holdWarmUp("com.docs", "w1", {size: "high", zsl: true, compress: "none"})
      expect(subscribed.at(-1)).toMatchObject({size: "high", compress: "none", zsl: true, sound: false, save: true})
      await coord.releaseWarmUp("com.docs", "w1")
      expect(subscribed.at(-1)).toMatchObject({size: "low", compress: "high"})
    })

    test("two subscribers get the glasses' one photo, each its own; one leaving first takes nothing from the other", async () => {
      const {discarded, files: photoFiles} = files()
      const coord = coordinator(photoFiles)
      coord.subscribeButtonPhotos("com.docs", {})
      coord.subscribeButtonPhotos("com.notes", {preview: true})
      const photos = press(coord, "b1")
      // Its miniapp closed between the press and the photo.
      coord.subscribeButtonPhotos("com.docs", null)
      await coord.releaseCaptures("com.docs")
      const notes = coord.capture("com.notes", photos.get("com.notes")!)
      expect((await notes.photo()).fileUri).toContain("#copy")
      await notes.release()
      expect(capturePhotoNative).not.toHaveBeenCalled()
      expect(nativeReleases).toEqual([])
      await Bun.sleep(BUTTON_PHOTO_JOIN_MS + 50)
      expect(nativeReleases).toEqual(["b1"])
      expect(discarded).toEqual(["file:///cache/ble.jpg"])
    })

    test("takePhoto() from a miniapp that heard the press is that photo, for a moment; from any other, a new one", async () => {
      const coord = coordinator(files().files)
      coord.subscribeButtonPhotos("com.notes", {})
      const photos = press(coord, "b1")
      await coord.capture("com.notes", photos.get("com.notes")!).captured
      await coord.capturePhoto("com.docs", {}, "docs-1").photo()
      expect(capturePhotoNative).not.toHaveBeenCalled()
      // Its second photo, and one asked for by voice in a miniapp the press was never sent to.
      await coord.capturePhoto("com.docs", {}, "docs-2").captured
      await coord.capturePhoto("com.ai", {}, "ai-1").captured
      expect(capturePhotoNative).toHaveBeenCalledTimes(2)
      await Bun.sleep(BUTTON_PHOTO_JOIN_MS + 50)
      press(coord, "b2")
      await Bun.sleep(BUTTON_PHOTO_JOIN_MS + 50)
      await coord.capturePhoto("com.docs", {}, "docs-3").captured
      expect(capturePhotoNative).toHaveBeenCalledTimes(3)
    })

    test("two quick presses are two photos, for the subscriber and for a miniapp answering each press", async () => {
      const coord = coordinator(files().files)
      coord.subscribeButtonPhotos("com.notes", {})
      const ids = [press(coord, "b1"), press(coord, "b2")].map((photos) => photos.get("com.notes")!)
      expect(new Set(ids).size).toBe(2)
      await Promise.all(ids.map((id) => coord.capture("com.notes", id).photo()))
      await coord.capturePhoto("com.docs", {}, "docs-1").photo()
      await coord.capturePhoto("com.docs", {}, "docs-2").photo()
      expect(capturePhotoNative).not.toHaveBeenCalled()
    })

    test("when the glasses took none, the phone takes one for everybody", async () => {
      const coord = coordinator(files().files)
      coord.subscribeButtonPhotos("com.notes", {})
      const photos = press(coord)
      await coord.capture("com.notes", photos.get("com.notes")!).photo()
      await coord.capturePhoto("com.docs", {}, "docs-1").photo()
      expect(capturePhotoNative).toHaveBeenCalledTimes(1)
    })

    test("a photo nobody wants any more is deleted from the glasses", () => {
      expect(press(coordinator(files().files), "b1").size).toBe(0)
      expect(nativeReleases).toEqual(["b1"])
    })
  })
})
