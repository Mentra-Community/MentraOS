import type {BluetoothSdkInternalModule} from "../_private/BluetoothSdkModule"

const mockNative: Record<string, jest.Mock | undefined> = {}

jest.mock("expo", () => ({
  NativeModule: class {},
  requireNativeModule: () => mockNative,
  requireOptionalNativeModule: () => null,
}))

// The native makePhotoThumbnail: the module wraps the native object's in place, so it is kept here.
let nativeThumbnail: jest.Mock
let press: (press: object) => void
let nativeCapture: jest.Mock
let nativeSubscribe: jest.Mock

const thumbnail = {fileUri: "file:///cache/p1.thumb.jpg", width: 512, height: 384, mimeType: "image/jpeg", size: 30_000}

function load(): BluetoothSdkInternalModule {
  for (const key of Object.keys(mockNative)) delete mockNative[key]
  // What the module binds when it loads.
  for (const name of [
    "getBluetoothStatus",
    "getGlassesStatus",
    "getDefaultDevice",
    "setMicState",
    "displayText",
    "connectDefault",
    "stopScan",
    "uploadPhoto",
    "warmUpCamera",
  ]) {
    mockNative[name] = jest.fn()
  }
  mockNative.addListener = jest.fn((_event: string, listener: (press: object) => void) => {
    press = listener
    return {remove: jest.fn()}
  })
  nativeSubscribe = jest.fn(async () => undefined)
  mockNative.subscribeButtonPhotos = nativeSubscribe
  nativeCapture = jest.fn(async (params: {requestId: string}) => params.requestId)
  mockNative.capturePhoto = nativeCapture
  mockNative.releasePhotoCapture = jest.fn(async () => undefined)
  mockNative.photoCaptureStage = jest.fn(async (_requestId: string, stage: string) =>
    stage === "photo"
      ? {
          state: "success",
          requestId: "p1",
          photoUrl: "file:///cache/p1.jpg",
          contentType: "image/jpeg",
          fileSizeBytes: 2_000_000,
          thumbnail,
        }
      : null,
  )
  nativeThumbnail = jest.fn(async (fileUri: string) => ({...thumbnail, fileUri: `${fileUri}.thumb.jpg`}))
  mockNative.makePhotoThumbnail = nativeThumbnail
  let loaded: BluetoothSdkInternalModule | undefined
  jest.isolateModules(() => {
    loaded = jest.requireActual<typeof import("../_private/BluetoothSdkModule")>(
      "../_private/BluetoothSdkModule",
    ).default
  })
  return loaded!
}

describe("a photo's thumbnail", () => {
  beforeEach(() => {
    jest.spyOn(console, "warn").mockImplementation(() => {})
  })
  afterEach(() => jest.restoreAllMocks())

  it("comes with the photo, as the native capture made it", async () => {
    const sdk = load()
    const photo = await sdk.capturePhoto({requestId: "p1", size: "medium"}).photo()
    expect(photo).toEqual({
      requestId: "p1",
      fileUri: "file:///cache/p1.jpg",
      mimeType: "image/jpeg",
      size: 2_000_000,
      thumbnail,
    })
    expect(nativeThumbnail).not.toHaveBeenCalled()
  })

  it("comes from a capture that asks the native capture for its captured stage once", async () => {
    // iOS answered only the last of two waits on a stage: a shared capture never settled for the first.
    const sdk = load()
    const capture = sdk.capturePhoto({requestId: "p1", size: "medium"})
    await Promise.all([capture.captured, capture.photo()])
    const asked = mockNative.photoCaptureStage!.mock.calls.filter(([, stage]) => stage === "captured")
    expect(asked).toHaveLength(1)
  })

  it("is null from makePhotoThumbnail for a file that isn't an image", async () => {
    const sdk = load()
    nativeThumbnail.mockResolvedValueOnce(null)
    await expect(sdk.makePhotoThumbnail("file:///cache/notes.txt")).resolves.toBeNull()
  })
})

describe("onButtonPhoto", () => {
  it("gives each short press's photo: the glasses' own, or the phone's when they took none", async () => {
    const sdk = load()
    const photos: string[] = []
    const subscription = sdk.onButtonPhoto({sound: true, size: "medium"}, (capture) => photos.push(capture.requestId))
    expect(nativeSubscribe).toHaveBeenLastCalledWith(expect.objectContaining({size: "medium"}))

    press({pressType: "short", photo: "b1"})
    press({pressType: "short", photo: "b2"}) // Pressed again while the camera was busy.
    expect(nativeCapture).not.toHaveBeenCalled()
    press({pressType: "long"})
    press({pressType: "short", local: true}) // Ended a video.
    expect(photos).toEqual(["b1", "b2"])

    press({pressType: "short"})
    press({pressType: "short"}) // The second waits its turn rather than being refused.
    expect(photos).toHaveLength(4)
    expect(nativeCapture.mock.calls.map(([params]) => params.queue)).toEqual([true, true])

    subscription.remove()
    expect(nativeSubscribe).toHaveBeenLastCalledWith(null)
  })
})
