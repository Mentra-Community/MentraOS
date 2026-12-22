/**
 * PhonePhotoCoordinator — owns local-miniapp takePhoto() end-to-end.
 *
 * Architecture:
 *   miniapp → SDK → LocalMiniappRuntime → photo runtime hook
 *          → coordinator.takePhoto(packageName, opts)
 *            ├── (precheck) glasses connected + hasCamera
 *            ├── cloudClientService.startManagedPhoto → {requestId, uploadUrl, readUrl}  (cloud-v2 runtime presign)
 *            ├── BluetoothSdk.uploadPhoto(requestId, size, uploadUrl, compress, sound)
 *            └── race:
 *                  - cloudClientService.awaitManagedPhotoReady(requestId) resolves on photo.ready push
 *                  - BluetoothSdk.uploadPhoto rejects if terminal photo_response is an error
 *                  - handlePhotoError(requestId, code, message) rejects if MantleManager observes
 *                    the same BLE photo_response error before the native promise crosses the bridge
 *
 * `activeRequests` lets MantleManager's gated `photo_response` listener
 * short-circuit our long-poll with a typed error (CAMERA_BUSY, BATTERY_LOW,
 * etc.) instead of waiting 30s for cloud's timeout.
 *
 * takeLocalPhoto() is the same capture without the cloud: the photo comes over
 * BLE, native saves it as a file, and the caller gets that file. It is where
 * photos are going (design_docs: platform/media/local-photos); takePhoto()'s
 * managed path stays for miniapps built before it.
 *
 * While this phone relays a glasses stream (a Teams call, a managed WebRTC
 * stream) the glasses camera is taken, so on either path the photo is the
 * stream's next decoded frame instead: no BLE command, and the phone uploads
 * or saves the JPEG itself. See StreamFrameSource. Any other stream still gets
 * the glasses' CAMERA_BUSY.
 */

import {parsePhotoCompression, type PhotoCompression} from "@mentra/cloud-protocol/photo-compression"
import {Buffer} from "buffer"
import {BgTimer} from "../utils/timers"
import BluetoothSdk, {holdCameraWarm, type CameraWarmHold} from "@mentra/bluetooth-sdk/internal"
import type {
  PhotoCapture as BluetoothPhotoCapture,
  PhotoCaptureWithPreview as BluetoothPhotoCaptureWithPreview,
  PhotoPreview,
  PhotoSize,
  PhotoThumbnail,
  PhotoTransferMethod,
} from "@mentra/bluetooth-sdk/internal"
import {cloudClientService} from "./CloudClientService"
import {fleetEvents} from "./fleet/fleetEvents"
import {isGlassesConnected} from "./GlassesReadiness"
import {nativeStreamFrames, type StreamFrame, type StreamFrameSource} from "./StreamFrameSource"
import {useGlassesStore} from "../stores/glasses"
import {getUiSeams} from "../runtime/bootstrap"
import {admitOpenFrom} from "./dataProtection"

interface PhotoResult {
  photoUrl: string
  mimeType: string
  size: number
}

/** Map legacy/cloud size names onto the native take_photo enum. */
function normalizePhotoSize(value: unknown): PhotoSize {
  if (typeof value !== "string") return "medium"
  switch (value) {
    case "small":
      return "low"
    case "large":
      return "high"
    case "full":
      return "max"
    default:
      return (["auto", "low", "medium", "high", "max"] as const).includes(value as PhotoSize)
        ? (value as PhotoSize)
        : "medium"
  }
}

export interface PhotoOpts {
  /** Wait in the glasses camera's queue while another photo is taken, instead of `CAMERA_BUSY`: a camera session's trigger only. */
  queue?: boolean
  /** Legacy cloud size names are normalized before the native take_photo command. */
  size?: PhotoSize | "small" | "large" | "full"
  mode?: "photo" | "text"
  /** Select direct-only, phone-relayed BLE, or the default Wi-Fi/BLE fallback policy. */
  transferMethod?: PhotoTransferMethod
  compress?: PhotoCompression
  sound?: boolean
  saveToGallery?: boolean
  exposureTimeNs?: number
  iso?: number | null
  aeExposureDivisor?: number
  isoCap?: number
  noiseReduction?: boolean
  edgeEnhancement?: boolean
  /** ZSL preview buffering. */
  zsl?: boolean
  /** MFNR still capture. */
  mfnr?: boolean
  ispDigitalGain?: number
  ispAnalogGain?: string
  /** A capture (`capturePhoto`) also sends its small preview. */
  preview?: boolean
  /**
   * False when the caller paused the stream to give the camera to this photo, so a frame from
   * that stream must not stand in for it. Default true.
   */
  streamFrame?: boolean
}

export interface PhotoTaken {
  photoUrl: string
  mimeType: string
  size: number
  requestId: string
}

/** A photo's thumbnail, made natively on the phone (the Bluetooth SDK's PhotoThumbnail). */
export interface LocalPhotoThumbnail {
  fileUri: string
  width: number
  height: number
  mimeType: string
}

/**
 * A photo kept on the phone. The file is in the app's cache folder and is the caller's to move, as
 * is its thumbnail beside it (absent when the photo couldn't be read as an image).
 */
export interface LocalPhotoTaken {
  fileUri: string
  mimeType: string
  size: number
  requestId: string
  thumbnail?: LocalPhotoThumbnail
}

/**
 * One photo kept on the phone, in stages (the Bluetooth SDK's PhotoCapture, with the Wi-Fi link
 * for the full photo): `captured` when the camera is free again, `preview` (at most 500 px) when
 * the capture asked for one (it rejects with `PREVIEW_NOT_REQUESTED` otherwise), `photo()` the full size, which waits on the glasses until first asked for, and
 * `release()` when it isn't needed.
 */
export interface PhoneCapture {
  readonly photoId: string
  readonly captured: Promise<void>
  readonly preview: Promise<PhotoPreview>
  photo(): Promise<LocalPhotoTaken>
  release(): Promise<void>
}

/** The camera settings a held warm-up keeps the glasses camera configured with. */
type WarmSettings = Pick<
  PhotoOpts,
  "size" | "mode" | "exposureTimeNs" | "aeExposureDivisor" | "zsl" | "mfnr" | "compress"
>

/**
 * How long after a button press reaches the phone its photo is still the one a miniapp that heard the press gets:
 * the time the press takes to reach the miniapp and come back as its `takePhoto()`, with room for a busy phone.
 * Longer, and a photo asked for later, by voice say, would be the press's old one.
 */
export const BUTTON_PHOTO_JOIN_MS = 1_000

/** From the smallest to the largest, `auto` being the largest the link carries well. */
const PHOTO_SIZES: PhotoSize[] = ["low", "medium", "auto", "high", "max"]
const COMPRESSIONS: PhotoCompression[] = ["none", "low", "medium", "high"]

/** One photo that suits every miniapp: the largest size, the least compression, and whatever any of them wants. */
function mergePhotoOpts(all: PhotoOpts[]): PhotoOpts {
  const merged: PhotoOpts = {}
  for (const opts of all) {
    for (const [key, value] of Object.entries(opts)) {
      if (value !== undefined && !(key in merged)) (merged as Record<string, unknown>)[key] = value
    }
  }
  const size = Math.max(...all.map((o) => PHOTO_SIZES.indexOf(normalizePhotoSize(o.size ?? "medium"))))
  const compress = Math.min(...all.map((o) => COMPRESSIONS.indexOf(parsePhotoCompression(o.compress))))
  return {
    ...merged,
    size: PHOTO_SIZES[size],
    compress: COMPRESSIONS[compress],
    mode: all.every((o) => o.mode === "text") ? "text" : "photo",
    sound: all.some((o) => o.sound !== false),
    saveToGallery: all.some((o) => o.saveToGallery === true),
    preview: all.some((o) => o.preview === true),
  }
}

/** Pipeline stage a photo request failed at — surfaced to the miniapp so a dev
 *  sees exactly where it broke, not just a flattened message. */
export type PhotoStage = "presign" | "command" | "capture" | "upload" | "push" | "save"
/** Transport in play at the point of failure. */
export type PhotoTransport = "cloud-rest" | "ble" | "wifi" | "ws"

export class PhotoError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly stage?: PhotoStage,
    public readonly transport?: PhotoTransport,
  ) {
    super(message)
    this.name = "PhotoError"
  }
}

function parsePhotoTransferMethod(value: unknown): PhotoTransferMethod | undefined {
  if (value === undefined) return undefined
  if (value === "auto" || value === "direct" || value === "ble") return value
  throw new PhotoError(
    "INVALID_ARGUMENT",
    `Invalid transferMethod ${JSON.stringify(value)}. Expected "auto", "direct", or "ble".`,
  )
}

interface ActiveRequest {
  packageName: string
  abort: AbortController
  resolve: (r: PhotoResult) => void
  reject: (err: Error) => void
}

/**
 * Last-resort ceiling for the complete capture + encode + transfer + upload
 * pipeline. This must exceed the managed-photo service's 30s ready-push
 * timeout so the cloud can return its more specific failure first.
 *
 * Text mode commonly spends several seconds detecting/cropping the region and
 * can take another 10s+ to transfer over BLE. A 15s ceiling incorrectly
 * rejected successful captures while their upload was still in progress.
 */
export const CAPTURE_PIPELINE_TIMEOUT_MS = 45_000
export const CAMERA_WARM_UP_DEFAULT_DURATION_MS = 15_000
export const CAMERA_WARM_UP_MAX_DURATION_MS = 300_000
/** A stream frame is a few hundred kilobytes; a PUT slower than this has stalled. */
export const STREAM_FRAME_UPLOAD_TIMEOUT_MS = 20_000

/** PUT the JPEG to the managed-photo upload URL. Throws unless the store accepted it. */
export type StreamFrameUpload = (uploadUrl: string, jpeg: Uint8Array) => Promise<void>

const putStreamFrame: StreamFrameUpload = async (uploadUrl, jpeg) => {
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), STREAM_FRAME_UPLOAD_TIMEOUT_MS)
  try {
    // The content type is part of what the upload URL was signed for.
    const response = await fetch(uploadUrl, {
      method: "PUT",
      headers: {"Content-Type": "image/jpeg"},
      // An exact-length copy: the view may sit inside a larger pooled buffer.
      body: new Uint8Array(jpeg).buffer,
      signal: abort.signal,
    })
    if (!response.ok) throw new Error(`upload returned ${response.status}`)
  } finally {
    clearTimeout(timer)
  }
}

/** Write the JPEG to a file in the app's cache folder, named after the request, and return its URI. */
export type StreamFrameSave = (requestId: string, jpeg: Uint8Array) => string

const saveStreamFrameFile: StreamFrameSave = (requestId, jpeg) => {
  // Loaded here, not at the top: only a stream-frame photo for local delivery writes a file.
  const {File, Paths} = require("expo-file-system") as typeof import("expo-file-system")
  const file = new File(Paths.cache, `stream-photo-${requestId}.jpg`)
  file.create({overwrite: true})
  file.writeSync(new Uint8Array(jpeg))
  return file.uri
}

/** A shared photo's files: each miniapp that took it gets its own copy, and the glasses' one goes once all have theirs. */
export interface PhotoFiles {
  /** A copy of the file beside it, in the app's cache folder; returns its URI. */
  copy(uri: string): string
  /** Delete the file, if it is still there. */
  discard(uri: string): void
  /** The file's bytes, base64. */
  base64(uri: string): Promise<string>
}

let photoCopyCounter = 0

const cacheFiles: PhotoFiles = {
  copy: (uri) => {
    const {File, Paths} = require("expo-file-system") as typeof import("expo-file-system")
    const copy = new File(Paths.cache, `photo-copy-${Date.now().toString(36)}-${++photoCopyCounter}.jpg`)
    // The blob store moves this file on receipt, and the last copy releases the source.
    new File(uri).copySync(copy)
    return copy.uri
  },
  base64: (uri) => {
    const {File} = require("expo-file-system") as typeof import("expo-file-system")
    return new File(uri).base64()
  },
  discard: (uri) => {
    try {
      const {File} = require("expo-file-system") as typeof import("expo-file-system")
      const file = new File(uri)
      if (file.exists) file.delete()
    } catch {
      /* already gone */
    }
  },
}

/**
 * One capture on the glasses, which every miniapp asking for a photo while it is being taken shares: the glasses
 * take one photo at a time, so a second request would only come back `CAMERA_BUSY`.
 */
interface Shot {
  /** The miniapps holding it. */
  readonly packages: Set<string>
  readonly preview: boolean
  /** Settles once the camera has taken it (or refused it). Until then, another miniapp's request joins it. */
  readonly captured: Promise<void>
  /** `captured` settled: only what {@link press} allows can still join. */
  settled: boolean
  /** A button press's photo: the miniapps sent that press can join it until then, even once it is taken. */
  press?: {readonly heardBy: ReadonlySet<string>; readonly until: number}
  readonly previewOf: () => Promise<PhotoPreview>
  /** The photo, fetched from the glasses once, whoever asks first. */
  readonly fetch: () => Promise<LocalPhotoTaken>
  /** The fetch, if one started. */
  readonly fetching: () => Promise<LocalPhotoTaken> | undefined
  /** Holders that haven't released it: the glasses copy is deleted once none is left. */
  holders: number
  /** Holders that haven't taken their photo or released it: the fetched file is deleted once none is left. */
  fileUsers: number
  readonly releaseGlasses: () => Promise<void>
}

let bleRequestCounter = 0

/** A phone photo's long side for each size; none is the phone camera's full size. */
const PHONE_PHOTO_LONG_SIDE: Record<PhotoSize, number | undefined> = {
  low: 640,
  medium: 1280,
  auto: 2560,
  high: 2560,
  max: undefined,
}

/** The Bluetooth SDK's thumbnail as a local photo carries it. */
function thumbnailOf(t: PhotoThumbnail): LocalPhotoThumbnail {
  return {fileUri: t.fileUri, width: t.width, height: t.height, mimeType: t.mimeType}
}

/**
 * A photo's preview made on the phone from its thumbnail (or one made now, which joins the photo), for a capture the
 * glasses sent none for. Read before the photo is handed over: the miniapp's store moves its files.
 */
async function previewFromPhoto(
  photo: LocalPhotoTaken,
  files: PhotoFiles,
): Promise<{photo: LocalPhotoTaken; preview: Promise<PhotoPreview>}> {
  const thumbnail =
    photo.thumbnail ??
    (await BluetoothSdk.makePhotoThumbnail(photo.fileUri).then(
      (t) => (t ? thumbnailOf(t) : undefined),
      () => undefined,
    ))
  if (!thumbnail) {
    const missing = new PhotoError("PREVIEW_UNAVAILABLE", "No preview could be made from this photo", "capture")
    return {photo, preview: quiet(Promise.reject(missing))}
  }
  const url = await files.base64(thumbnail.fileUri).then(
    (b64) => `data:image/jpeg;base64,${b64}`,
    () => undefined,
  )
  const preview = url
    ? Promise.resolve({url, width: thumbnail.width, height: thumbnail.height})
    : quiet(Promise.reject(new PhotoError("PREVIEW_UNAVAILABLE", "Could not read the photo's thumbnail", "capture")))
  return {photo: {...photo, thumbnail}, preview}
}

/** A stage the caller may never await is not an unhandled rejection. */
function quiet<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => undefined)
  return promise
}

/** Short 4-hex-char correlation id sent over BLE instead of the full cloud
 *  requestId UUID (wire v2 keeps BLE JSON small). */
function mintBleRequestId(): string {
  bleRequestCounter = (bleRequestCounter + 1) & 0xffff
  return bleRequestCounter.toString(16).padStart(4, "0")
}

/** A local photo has no cloud request to name it, so the phone does. */
function mintLocalRequestId(): string {
  return `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
}

/** The capture settings of a native take_photo request, shared by both delivery paths. */
function captureParams(opts: PhotoOpts, compress: PhotoCompression) {
  return {
    size: normalizePhotoSize(opts.size ?? "medium"),
    mode: opts.mode ?? "photo",
    compress,
    save: opts.saveToGallery ?? false,
    sound: opts.sound ?? true,
    exposureTimeNs: opts.exposureTimeNs ?? null,
    iso: opts.iso,
    aeExposureDivisor: opts.aeExposureDivisor,
    isoCap: opts.isoCap,
    noiseReduction: opts.noiseReduction,
    edgeEnhancement: opts.edgeEnhancement,
    ...(opts.zsl != null ? {zsl: opts.zsl} : {}),
    ...(opts.mfnr != null ? {mfnr: opts.mfnr} : {}),
    ispDigitalGain: opts.ispDigitalGain,
    ispAnalogGain: opts.ispAnalogGain,
  }
}

export class PhonePhotoCoordinator {
  // Cloud requestId → in-flight slot. The gated photo_response listener
  // (DeviceEventRouter) resolves short BLE ids via bleIdToCloud before calling
  // owns() / handlePhotoError().
  private readonly activeRequests = new Map<string, ActiveRequest>()
  /** Short BLE correlation id (4-char hex) → full cloud requestId. */
  private readonly bleIdToCloud = new Map<string, string>()
  private readonly activeWarmUps = new Map<
    string,
    {requestId: string; durationMs: number; expiryTimer?: ReturnType<typeof setTimeout>}
  >()
  /** Each miniapp's held warm-up (`camera.warmUp()`), by package: one at a time, until it releases it or closes. */
  private readonly heldWarmUps = new Map<
    string,
    {warmUpId: string; hold: Promise<CameraWarmHold | null>; settings: WarmSettings}
  >()
  /** The captures another miniapp's request can join, oldest first ({@link joinable}). */
  private shots: Shot[] = []
  /** The miniapps that get a photo for every short press of the camera button, with what each asked for. */
  private readonly buttonPhotos = new Map<string, PhotoOpts>()
  /** The glasses' subscription as last sent, to send only changes. */
  private sentButtonPhotos = "null"

  constructor(
    private readonly streamFrames: StreamFrameSource = nativeStreamFrames,
    private readonly uploadStreamFrame: StreamFrameUpload = putStreamFrame,
    private readonly saveStreamFrame: StreamFrameSave = saveStreamFrameFile,
    private readonly files: PhotoFiles = cacheFiles,
  ) {}

  /** The relayed stream's next frame, or null when no stream passes through this phone. */
  private async grabStreamFrame(opts: PhotoOpts): Promise<StreamFrame | null> {
    return opts.streamFrame !== false && this.streamFrames.isLive() ? this.streamFrames.grab() : null
  }

  /** Report-safe camera ownership snapshot for incident diagnostics. */
  getDiagnosticSnapshot(): Record<string, unknown> {
    return {
      captureOwners: [...new Set([...this.activeRequests.values()].map((request) => request.packageName))].sort(),
      warmUpOwners: [...new Set([...this.activeWarmUps.keys(), ...this.heldWarmUps.keys()])].sort(),
      activeCaptureCount: this.activeRequests.size,
    }
  }

  async takePhoto(packageName: string, opts: PhotoOpts): Promise<PhotoTaken> {
    const compress = parsePhotoCompression(opts.compress)
    const transferMethod = parsePhotoTransferMethod(opts.transferMethod)

    // Pre-check: if glasses aren't even connected, the BLE photo command
    // would be sent into the void and we'd wait 30s for the cloud long-poll
    // to time out. Fail fast with a typed error.
    //
    // We DON'T pre-check `hasCamera` here — the canonical capability data
    // lives in `getModelCapabilities(deviceModel)` from @mentra/engine and
    // pulling that into this file would add a cross-package import. If a
    // cameraless device receives the BLE photo command, the glasses-side
    // handler will return a photo_response error within ~1s and the gated
    // photo_response listener in MantleManager will short-circuit our
    // long-poll. Slower but correct.
    if (!isGlassesConnected(useGlassesStore.getState().connection)) {
      throw new PhotoError("GLASSES_NOT_CONNECTED", "Glasses are not connected", "command", "ble")
    }

    // A stream this phone relays holds the glasses camera, so the photo is that stream's next
    // frame. Null when there is no such stream or it just stopped; the glasses then decide,
    // and answer CAMERA_BUSY if they are still streaming some other way.
    const streamFrame = await this.grabStreamFrame(opts)

    // Text-mode sensor resolution is owned by ASG constants; the glasses ignore the public
    // size when mode=text.
    const captureSize = opts.size ?? "medium"

    // 1) Presign via the cloud-v2 managed-photo service. Local miniapps use
    //    ONLY the cloud-v2 path: the runtime presigns upload+read URLs and the
    //    phone (as the device controller) delivers the bytes; the legacy
    //    backend_url mint is gone from this flow.
    let requestId: string
    let uploadUrl: string
    let readUrl: string
    const flowStarted = performance.now()
    try {
      const presignStarted = performance.now()
      const r = await cloudClientService.startManagedPhoto()
      const presignMs = Math.round(performance.now() - presignStarted)
      if (typeof __DEV__ !== "undefined" && __DEV__) {
        console.debug(
          `[PhonePhotoCoordinator] presign ${presignMs}ms size=${opts.mode === "text" ? "max" : captureSize} mode=${
            opts.mode ?? "photo"
          }`,
        )
      }
      requestId = r.requestId
      uploadUrl = r.uploadUrl
      readUrl = r.readUrl
    } catch (err) {
      throw this.toPhotoError(err, "PHOTO_REQUEST_FAILED", "presign", "cloud-rest")
    }

    if (streamFrame) return this.deliverStreamFrame(requestId, uploadUrl, readUrl, streamFrame)

    // 2) Build the outcome Promise FIRST so both resolve+reject handles
    //    are wired into activeRequests BEFORE any code path can produce
    //    an error. Without this, a fast BLE photo_response (BATTERY_LOW
    //    etc.) racing with the Promise constructor could fire
    //    handlePhotoError() against a no-op rejectFn and silently drop
    //    the error.
    // When the managed-photo upload URL is loopback (the local storage provider
    // reached over `adb reverse`), the glasses cannot reach it over WiFi —
    // localhost on the glasses is the glasses. Force BLE transfer so the phone
    // (which CAN reach the reversed runtime) relays the bytes; a public r2/s3
    // presigned URL stays on "auto".
    const isLoopbackUpload = /^https?:\/\/(localhost|127\.0\.0\.1|10\.0\.2\.2)\b/.test(uploadUrl)

    const abort = new AbortController()
    const bleRequestId = mintBleRequestId()
    this.bleIdToCloud.set(bleRequestId, requestId)

    const outcome = new Promise<PhotoResult>((resolve, reject) => {
      this.activeRequests.set(requestId, {packageName, abort, resolve, reject})
    })

    // Last-resort watchdog for a wedged pipeline. The managed-photo ready push
    // normally resolves or rejects first; this only prevents an indefinite hang
    // if both the native terminal response and cloud push disappear.
    const captureWatchdog = setTimeout(() => {
      const e = this.activeRequests.get(requestId)
      if (!e) return
      e.abort.abort()
      e.reject(
        new PhotoError(
          "CAPTURE_TIMEOUT",
          "Photo capture did not complete. The take_photo command, media processing, transfer, or upload may have stalled.",
          "capture",
          isLoopbackUpload ? "ble" : "wifi",
        ),
      )
    }, CAPTURE_PIPELINE_TIMEOUT_MS)
    // Clear the watchdog on BOTH arms. Not `.finally()`: that would mint a new
    // promise that re-rejects unobserved whenever the photo fails (the caller
    // only awaits `outcome` itself), i.e. an unhandled rejection per failure.
    const clearWatchdog = () => clearTimeout(captureWatchdog)
    void outcome.then(clearWatchdog, clearWatchdog)

    // Fleet counts a photo from here: it has a request ID and is about to be asked of the glasses.
    // Every stage reports under that ID, and no report can throw or wait.
    fleetEvents.photo({operationId: requestId, stage: "requested"})

    // 3) Drive glasses over BLE. uploadPhoto now resolves at terminal
    //    photo_response success, so run it beside the cloud poll instead of
    //    awaiting it before polling. Native defaults transferMethod to "auto"
    //    (Wi-Fi direct with BLE fallback) unless the miniapp forces BLE.
    try {
      void BluetoothSdk.uploadPhoto({
        requestId: bleRequestId,
        appId: packageName,
        ...captureParams(opts, compress),
        webhookUrl: uploadUrl,
        authToken: null,
        ...(isLoopbackUpload ? {transferMethod: "ble" as const} : transferMethod ? {transferMethod} : {}),
      })
        .then((response) => {
          // Native success is emitted only after the direct/phone-relayed upload
          // completes. It is an independent completion signal when photo.ready
          // cannot reach this phone (for example, a cross-pod WS routing gap).
          // Older native bridges may resolve at dispatch with no response: those
          // must still wait for the cloud push, never return an unuploaded image.
          if (response?.state !== "success" || response.requestId !== bleRequestId) return
          const e = this.activeRequests.get(requestId)
          if (!e || e.abort.signal.aborted) return
          e.resolve({photoUrl: readUrl, mimeType: "image/jpeg", size: -1})
        })
        .catch((err) => {
          const e = this.activeRequests.get(requestId)
          if (!e) return
          e.abort.abort()
          e.reject(this.toPhotoError(err, "BLE_SEND_FAILED", "command", "ble"))
        })
    } catch (err) {
      this.activeRequests.delete(requestId)
      this.bleIdToCloud.delete(bleRequestId)
      fleetEvents.photo({operationId: requestId, stage: "failed", failedStage: "requested"})
      throw this.toPhotoError(err, "BLE_SEND_FAILED", "command", "ble")
    }

    // 4) Await the runtime's photo.ready push (replaces the legacy long-poll).
    //    handlePhotoError races against it and uses the same entry to reject
    //    first.
    cloudClientService
      .awaitManagedPhotoReady(requestId)
      .then((res) => {
        const e = this.activeRequests.get(requestId)
        if (!e) return // already settled by handlePhotoError
        e.resolve({photoUrl: res.readUrl ?? readUrl, mimeType: "image/jpeg", size: -1})
      })
      .catch((err) => {
        const e = this.activeRequests.get(requestId)
        if (e) e.reject(this.toPhotoError(err, "POLL_FAILED", "push", "ws"))
      })

    try {
      const result = await outcome
      // Either signal that settles the outcome (the glasses' own upload confirmation, or the ready push) is the capture.
      fleetEvents.photo({operationId: requestId, stage: "captured"})
      if (typeof __DEV__ !== "undefined" && __DEV__) {
        console.debug(
          `[PhonePhotoCoordinator] takePhoto complete ${Math.round(
            performance.now() - flowStarted,
          )}ms requestId=${requestId}`,
        )
      }
      return {
        photoUrl: result.photoUrl,
        mimeType: result.mimeType,
        size: result.size,
        requestId,
      }
    } catch (err) {
      // Every way this photo can fail lands here: the glasses' error, the watchdog, a dead push channel. It was
      // requested and never captured.
      fleetEvents.photo({operationId: requestId, stage: "failed", failedStage: "requested"})
      throw err
    } finally {
      this.activeRequests.delete(requestId)
      this.bleIdToCloud.delete(bleRequestId)
    }
  }

  /**
   * Upload a frame taken from the stream as this request's photo. The capture options do not
   * apply: the frame has the stream's resolution and exposure, and the glasses play no shutter
   * sound because they were never asked.
   */
  private async deliverStreamFrame(
    requestId: string,
    uploadUrl: string,
    readUrl: string,
    frame: StreamFrame,
  ): Promise<PhotoTaken> {
    fleetEvents.photo({operationId: requestId, stage: "requested"})
    try {
      await this.uploadStreamFrame(uploadUrl, Buffer.from(frame.base64, "base64"))
    } catch (err) {
      fleetEvents.photo({operationId: requestId, stage: "failed", failedStage: "requested"})
      const detail = err instanceof Error ? err.message : String(err)
      throw new PhotoError(
        "PHONE_UPLOAD_FAILED",
        `Could not upload the photo taken from the stream: ${detail}`,
        "upload",
        "cloud-rest",
      )
    }
    fleetEvents.photo({operationId: requestId, stage: "captured"})
    return {photoUrl: readUrl, mimeType: "image/jpeg", size: frame.bytes, requestId}
  }

  /** Each miniapp's captures, so one miniapp never reaches another's and a closing one releases its own. */
  private readonly captures = new Map<string, Map<string, PhoneCapture>>()

  /**
   * Take a photo that stays on the phone, in stages: no cloud request and no upload. Any number can
   * be in flight. The full photo comes over the glasses Wi-Fi link when it is up, else over Bluetooth.
   *
   * Photos are published to every miniapp that asks: a request from another miniapp while the glasses
   * are taking one (the same button press, say) joins that capture instead of being refused
   * `CAMERA_BUSY`, and each miniapp gets the photo under its own ID, its own file, and its own release.
   * A queued capture (a camera session's back-to-back photos) is its miniapp's alone. One asking for a
   * preview the capture under way has none of joins it too, and its preview is made from its photo.
   * While a miniapp holds the camera warm, the others' photos take its camera settings, so the camera
   * stays warm for it. A button press's photo ({@link buttonPressed}) is shared the same way, a little longer.
   */
  capturePhoto(
    packageName: string,
    opts: PhotoOpts,
    photoId = mintLocalRequestId(),
    /** Called once the capture is released, by the miniapp or by its closing. */
    onReleased?: () => void,
  ): PhoneCapture {
    return this.own(packageName, photoId, onReleased, (forget) =>
      this.startCapture(packageName, this.withWarmSettings(packageName, opts), photoId, forget),
    )
  }

  /** Record a capture as its miniapp's own, until it is released. */
  private own(
    packageName: string,
    photoId: string,
    onReleased: (() => void) | undefined,
    start: (forget: () => void) => PhoneCapture,
  ): PhoneCapture {
    const owned = this.captures.get(packageName) ?? new Map<string, PhoneCapture>()
    this.captures.set(packageName, owned)
    const capture = start(() => {
      if (owned.delete(photoId)) onReleased?.()
    })
    owned.set(photoId, capture)
    return capture
  }

  /** Another miniapp's held warm camera keeps its settings: this photo takes them, unless its miniapp holds one. */
  private withWarmSettings(packageName: string, opts: PhotoOpts): PhotoOpts {
    if (this.heldWarmUps.has(packageName)) return opts
    const held = this.heldWarmUps.values().next().value
    if (!held) return opts
    const settings = Object.fromEntries(Object.entries(held.settings).filter(([, value]) => value !== undefined))
    return {...opts, ...settings}
  }

  /** A miniapp's own capture by its photo ID. */
  capture(packageName: string, photoId: string): PhoneCapture {
    const capture = this.captures.get(packageName)?.get(photoId)
    if (!capture) throw new PhotoError("PHOTO_RELEASED", `No photo ${photoId} for this miniapp`, "command")
    return capture
  }

  /** A miniapp closed: its photos still on the glasses are deleted. */
  async releaseCaptures(packageName: string): Promise<void> {
    const owned = this.captures.get(packageName)
    this.captures.delete(packageName)
    await Promise.all([...(owned?.values() ?? [])].map((capture) => capture.release().catch(() => undefined)))
  }

  /** takePhoto's local delivery: the whole photo, as capturePhoto(...).photo() gives it. */
  async takeLocalPhoto(packageName: string, opts: PhotoOpts): Promise<LocalPhotoTaken> {
    const capture = this.capturePhoto(packageName, {...opts, preview: false})
    try {
      return await capture.photo()
    } finally {
      void capture.release().catch(() => undefined)
    }
  }

  /**
   * A photo with the phone's own camera, kept on the phone like a glasses photo: the host shows the
   * camera full screen and one tap on its shutter takes it. Rejects with `PHOTO_CANCELLED` when they close
   * the camera instead. `size` caps its long side as a glasses photo's does (`auto` as `high`, `max`
   * the phone camera's full size); the glasses' capture settings don't apply.
   */
  async takePhonePhoto(opts: PhotoOpts): Promise<LocalPhotoTaken> {
    const takePhonePhoto = getUiSeams().takePhonePhoto
    if (!takePhonePhoto) {
      throw new PhotoError("NOT_IMPLEMENTED", "This Mentra App can't take photos with the phone's camera.", "command")
    }
    // The company's policy can keep the phone camera's photos out of the app: then the camera doesn't open, and the
    // photo is cancelled once the person has been told why.
    if (!(await admitOpenFrom("camera"))) {
      throw new PhotoError(
        "PHOTO_CANCELLED",
        "Your organization's policy doesn't allow photos from the phone's camera.",
        "capture",
      )
    }
    const requestId = mintLocalRequestId()
    const maxLongSide = PHONE_PHOTO_LONG_SIDE[normalizePhotoSize(opts.size ?? "auto")]
    let result
    try {
      result = await takePhonePhoto(maxLongSide ? {maxLongSide} : {})
    } catch (err) {
      throw this.toPhotoError(err, "PHONE_CAMERA_FAILED", "capture")
    }
    if ("cancelled" in result) {
      throw new PhotoError("PHOTO_CANCELLED", "The photo was cancelled: the phone's camera was closed.", "capture")
    }
    const thumbnail = await BluetoothSdk.makePhotoThumbnail(result.fileUri).catch((err: unknown) => {
      console.warn(`[PhonePhotoCoordinator] No thumbnail for phone photo ${requestId}:`, err)
      return null
    })
    return {
      fileUri: result.fileUri,
      mimeType: "image/jpeg",
      size: result.size,
      requestId,
      ...(thumbnail ? {thumbnail: thumbnailOf(thumbnail)} : {}),
    }
  }

  /**
   * A miniapp gets a photo for every short press of the camera button, with these settings, or none any more. The
   * glasses hold one subscription for all of them, so one press is one photo, taken without waiting for the phone.
   */
  subscribeButtonPhotos(packageName: string, opts: PhotoOpts | null): void {
    if (opts) this.buttonPhotos.set(packageName, opts)
    else if (!this.buttonPhotos.delete(packageName)) return
    this.sendButtonPhotos()
  }

  /** The one photo that suits every subscriber. A warm camera keeps its holder's settings, as for any other photo. */
  private buttonPhotoOpts(): PhotoOpts | null {
    if (this.buttonPhotos.size === 0) return null
    const only = this.buttonPhotos.size === 1 ? [...this.buttonPhotos.keys()][0]! : ""
    return this.withWarmSettings(only, mergePhotoOpts([...this.buttonPhotos.values()]))
  }

  /** After any change of the subscribers or of the warm camera's holder. */
  private sendButtonPhotos(): void {
    const opts = this.buttonPhotoOpts()
    const params = opts && {
      ...captureParams(opts, parsePhotoCompression(opts.compress)),
      preview: opts.preview === true,
    }
    const wanted = JSON.stringify(params)
    if (wanted === this.sentButtonPhotos) return
    this.sentButtonPhotos = wanted
    BluetoothSdk.subscribeButtonPhotos(params).catch((err: unknown) =>
      console.warn("[PhonePhotoCoordinator] The glasses' button photos could not be set:", err),
    )
  }

  /**
   * A short press that is the phone's to act on, before any miniapp hears of it. `photo` names the photo the glasses
   * took for it; without one they took none, and the phone takes it here (from the stream, during a call). Returns
   * each subscriber's photo ID. The miniapps sent the press ({@link heardBy}) can ask for the same photo for
   * {@link BUTTON_PHOTO_JOIN_MS}, or until it is taken.
   */
  buttonPressed(press: {photo?: string; heardBy: Iterable<string>; streamFrame: boolean}): Map<string, string> {
    const photos = new Map<string, string>()
    const opts = this.buttonPhotoOpts()
    if (!opts) {
      // Nobody wants it since: the glasses hadn't heard yet.
      if (press.photo) void quiet(BluetoothSdk.buttonCapture(press.photo, false).release())
      return photos
    }
    const [first] = this.buttonPhotos.keys()
    const shot = this.shoot(
      first!,
      // Behind the photo being taken, as the glasses' own: every press gives one.
      {...opts, streamFrame: press.streamFrame, queue: true},
      press.photo ?? mintLocalRequestId(),
      press.photo ? BluetoothSdk.buttonCapture(press.photo, opts.preview === true) : undefined,
    )
    shot.press = {heardBy: new Set(press.heardBy), until: Date.now() + BUTTON_PHOTO_JOIN_MS}
    this.shots.push(shot)
    // Kept for those who may still join, whatever the subscribers do with theirs.
    const kept = this.hold(shot, "", {}, () => undefined)
    const wait = new Promise<void>((resolve) => BgTimer.setTimeout(resolve, BUTTON_PHOTO_JOIN_MS))
    void Promise.all([wait, shot.captured.catch(() => undefined)]).then(() => kept.release())
    for (const [packageName, own] of this.buttonPhotos) {
      const photoId = mintLocalRequestId()
      this.own(packageName, photoId, undefined, (forget) => this.join(packageName, shot, own, photoId, forget))
      photos.set(packageName, photoId)
    }
    return photos
  }

  /** The oldest capture this miniapp can join and hasn't: one being taken, or a press's it heard, for a moment more. */
  private joinable(packageName: string): Shot | undefined {
    const now = Date.now()
    this.shots = this.shots.filter((shot) => !shot.settled || (shot.press && now < shot.press.until))
    return this.shots.find(
      (shot) => !shot.packages.has(packageName) && (!shot.settled || shot.press!.heardBy.has(packageName)),
    )
  }

  private startCapture(packageName: string, opts: PhotoOpts, photoId: string, forget: () => void): PhoneCapture {
    // A queued capture is its session's own.
    const joined = opts.queue ? undefined : this.joinable(packageName)
    if (joined) {
      const after = joined.press && `${Date.now() - (joined.press.until - BUTTON_PHOTO_JOIN_MS)} ms after the press`
      console.log(
        `[PhonePhotoCoordinator] ${packageName}'s photo ${photoId} joins ${after ? `the button's, ${after}` : "the capture under way"}`,
      )
    }
    const shot = joined ?? this.shoot(packageName, opts, photoId)
    if (!joined && !opts.queue) this.shots.push(shot)
    return this.join(packageName, shot, opts, photoId, forget)
  }

  /** A miniapp's own share of a capture, counted by the fleet. */
  private join(packageName: string, shot: Shot, opts: PhotoOpts, photoId: string, forget: () => void): PhoneCapture {
    fleetEvents.photo({operationId: photoId, stage: "requested"})
    shot.captured.then(
      () => fleetEvents.photo({operationId: photoId, stage: "captured"}),
      () => fleetEvents.photo({operationId: photoId, stage: "failed", failedStage: "requested"}),
    )
    return this.hold(shot, packageName, opts, forget, photoId)
  }

  /** One holder's share of a capture: its own ID, file and release. */
  private hold(
    shot: Shot,
    packageName: string,
    opts: PhotoOpts,
    forget: () => void,
    photoId = mintLocalRequestId(),
  ): PhoneCapture {
    shot.packages.add(packageName)
    shot.holders++
    shot.fileUsers++
    let fileDone = false
    const doneWithFile = (fetched?: LocalPhotoTaken) => {
      if (fileDone) return
      fileDone = true
      // A photo only one miniapp took is handed over as it is; a shared one's own file goes once every copy is made.
      if (--shot.fileUsers === 0 && fetched && shot.packages.size > 1) {
        this.files.discard(fetched.fileUri)
        if (fetched.thumbnail) this.files.discard(fetched.thumbnail.fileUri)
      }
    }
    let photo: Promise<LocalPhotoTaken> | undefined
    let preview: Promise<PhotoPreview> | undefined
    let released = false
    const files = this.files
    // Joining a capture taken without a preview, its preview is made from its own photo's thumbnail.
    const previewFromOwnPhoto = !shot.preview && opts.preview === true
    let madePreview: Promise<PhotoPreview> | undefined
    let handedOver = false
    const ownPhoto = () =>
      (photo ??= quiet(
        shot.fetch().then(
          async (fetched) => {
            const shared = shot.packages.size > 1
            const own: LocalPhotoTaken = shared
              ? {
                  ...fetched,
                  fileUri: this.files.copy(fetched.fileUri),
                  ...(fetched.thumbnail
                    ? {thumbnail: {...fetched.thumbnail, fileUri: this.files.copy(fetched.thumbnail.fileUri)}}
                    : {}),
                }
              : fetched
            doneWithFile(fetched)
            const taken = {...own, requestId: photoId}
            if (!previewFromOwnPhoto) return taken
            const made = await previewFromPhoto(taken, files)
            madePreview = made.preview
            return made.photo
          },
          (err: unknown) => {
            doneWithFile()
            throw err
          },
        ),
      ))
    return {
      photoId,
      captured: shot.captured,
      get preview() {
        if (!previewFromOwnPhoto) return shot.previewOf()
        // Made with the photo, while its files are still the coordinator's.
        return (preview ??= quiet(ownPhoto().then(() => madePreview!)))
      },
      photo: () => {
        handedOver = true
        return ownPhoto()
      },
      release: async () => {
        forget()
        if (released) return
        released = true
        // Fetched only for its preview: its own copy was never handed over, so it goes here.
        if (photo && !handedOver && previewFromOwnPhoto) {
          await photo.then(
            (own) => {
              files.discard(own.fileUri)
              if (own.thumbnail) files.discard(own.thumbnail.fileUri)
            },
            () => undefined,
          )
        }
        if (!photo) {
          doneWithFile()
          // The last holder without the photo leaves a shared file another fetched behind: delete it.
          if (shot.fileUsers === 0 && shot.packages.size > 1) {
            await shot.fetching()?.then(
              (fetched) => {
                this.files.discard(fetched.fileUri)
                if (fetched.thumbnail) this.files.discard(fetched.thumbnail.fileUri)
              },
              () => undefined,
            )
          }
        }
        if (--shot.holders === 0) await shot.releaseGlasses()
      },
    }
  }

  /** Start one capture on the glasses (or from the stream this phone relays), open to other miniapps until it is taken. */
  private shoot(
    packageName: string,
    opts: PhotoOpts,
    photoId: string,
    /** The capture the glasses started themselves, for a press. */
    taken?: BluetoothPhotoCapture,
  ): Shot {
    const started = (async () => {
      if (taken) return null
      if (!isGlassesConnected(useGlassesStore.getState().connection)) {
        throw new PhotoError("GLASSES_NOT_CONNECTED", "Glasses are not connected", "command", "ble")
      }
      // A stream this phone relays holds the glasses camera, and its next frame is the photo.
      return (await this.grabStreamFrame(opts)) ?? null
    })()
    const glasses = started.then((frame) =>
      frame
        ? null
        : (taken ??
          BluetoothSdk.capturePhoto({
            requestId: photoId,
            appId: packageName,
            ...captureParams(opts, parsePhotoCompression(opts.compress)),
            preview: opts.preview === true,
            ...(opts.queue ? {queue: true} : {}),
          })),
    )
    const stage = <T>(
      fromGlasses: (c: BluetoothPhotoCapture) => Promise<T>,
      fromFrame: (f: StreamFrame) => T | Promise<T>,
    ) => quiet(Promise.all([started, glasses]).then(([frame, c]) => (c ? fromGlasses(c) : fromFrame(frame!))))
    const captured = stage(
      (c) => c.captured,
      () => undefined,
    ).catch((err: unknown) => {
      throw this.toPhotoError(err, "BLE_SEND_FAILED", "capture", "ble")
    })
    let preview: Promise<PhotoPreview> | undefined
    let fetched: Promise<LocalPhotoTaken> | undefined
    const shot: Shot = {
      packages: new Set(),
      preview: opts.preview === true,
      captured: quiet(captured),
      settled: false,
      previewOf: () => {
        if (!opts.preview) {
          return (preview ??= quiet(
            Promise.reject(
              new PhotoError("PREVIEW_NOT_REQUESTED", "Ask for a preview with preview: true when capturing", "command"),
            ),
          ))
        }
        return (preview ??= stage(
          (c) => (c as BluetoothPhotoCaptureWithPreview).preview,
          (f) => ({url: `data:image/jpeg;base64,${f.base64}`, width: f.width, height: f.height}),
        ))
      },
      fetch: () =>
        (fetched ??= stage(
          // The Bluetooth SDK fetches it over the glasses Wi-Fi link when that is up.
          (c) =>
            c.photo().then((p) => ({
              fileUri: p.fileUri,
              mimeType: p.mimeType,
              size: p.size,
              requestId: photoId,
              ...(p.thumbnail ? {thumbnail: thumbnailOf(p.thumbnail)} : {}),
            })),
          (f) => this.saveStreamFramePhoto(photoId, f),
        )),
      fetching: () => fetched,
      holders: 0,
      fileUsers: 0,
      releaseGlasses: async () => {
        await (await glasses.catch(() => null))?.release()
      },
    }
    const settle = () => {
      shot.settled = true
    }
    captured.then(settle, settle)
    return shot
  }

  /** A frame taken from the stream, saved as this photo's file, with its thumbnail as a glasses photo has. */
  private async saveStreamFramePhoto(requestId: string, frame: StreamFrame): Promise<LocalPhotoTaken> {
    let fileUri: string
    try {
      fileUri = this.saveStreamFrame(requestId, Buffer.from(frame.base64, "base64"))
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      throw new PhotoError(
        "LOCAL_PHOTO_UNAVAILABLE",
        `Could not save the photo taken from the stream: ${detail}`,
        "save",
      )
    }
    const thumbnail = await BluetoothSdk.makePhotoThumbnail(fileUri).catch((err: unknown) => {
      console.warn(`[PhonePhotoCoordinator] No thumbnail for stream photo ${requestId}:`, err)
      return null
    })
    return {
      fileUri,
      mimeType: "image/jpeg",
      size: frame.bytes,
      requestId,
      ...(thumbnail ? {thumbnail: thumbnailOf(thumbnail)} : {}),
    }
  }

  /** Map a short BLE requestId from photo_response back to the cloud requestId. */
  resolveCloudRequestId(bleOrCloudId: string): string {
    return this.bleIdToCloud.get(bleOrCloudId) ?? bleOrCloudId
  }

  /**
   * Pre-warm the glasses camera so the next takePhoto() is near-instant.
   *
   * Pure BLE — NO cloud presign, NO upload, NO long-poll. The phone mints and owns
   * the requestId, sends the warm-up command, and resolves when the camera reports
   * ready (the native promise resolves on the ready status event).
   */
  async warmUpCamera(
    packageName: string,
    opts: {
      size?: PhotoOpts["size"]
      mode?: "photo" | "text"
      exposureTimeNs?: number
      durationMs?: number
      zsl?: boolean
      mfnr?: boolean
      /** False when the caller paused the stream to give the camera to its photo. Default true. */
      streamFrame?: boolean
    },
  ): Promise<void> {
    // Pre-check: if glasses aren't connected, the BLE warm-up command would be
    // sent into the void. Fail fast with a typed error.
    if (!isGlassesConnected(useGlassesStore.getState().connection)) {
      throw new PhotoError("GLASSES_NOT_CONNECTED", "Glasses are not connected", "command", "ble")
    }

    // The stream already has the camera open, and the next photo comes from its frames. The
    // glasses would refuse a warm-up while they stream.
    if (opts.streamFrame !== false && this.streamFrames.isLive()) return

    let lease: {requestId: string; durationMs: number; expiryTimer?: ReturnType<typeof setTimeout>} | undefined
    try {
      await this.stopWarmUpForApp(packageName)
      const requestId = mintBleRequestId()
      const requestedDuration =
        typeof opts.durationMs === "number" && Number.isFinite(opts.durationMs) && opts.durationMs > 0
          ? Math.round(opts.durationMs)
          : CAMERA_WARM_UP_DEFAULT_DURATION_MS
      const durationMs = Math.min(requestedDuration, CAMERA_WARM_UP_MAX_DURATION_MS)
      lease = {requestId, durationMs}
      this.activeWarmUps.set(packageName, lease)
      await BluetoothSdk.warmUpCamera({
        requestId,
        size: normalizePhotoSize(opts.size ?? "medium"),
        mode: opts.mode ?? "photo",
        exposureTimeNs: opts.exposureTimeNs ?? null,
        durationMs,
        ...(opts.zsl != null ? {zsl: opts.zsl} : {}),
        ...(opts.mfnr != null ? {mfnr: opts.mfnr} : {}),
      })
      if (this.activeWarmUps.get(packageName) === lease) {
        lease.expiryTimer = setTimeout(() => {
          if (this.activeWarmUps.get(packageName) === lease) {
            this.activeWarmUps.delete(packageName)
          }
        }, durationMs)
      }
    } catch (err) {
      if (lease && this.activeWarmUps.get(packageName) === lease) {
        if (lease.expiryTimer) clearTimeout(lease.expiryTimer)
        this.activeWarmUps.delete(packageName)
      }
      throw this.toPhotoError(err, "WARM_UP_FAILED", "command", "ble")
    }
  }

  /**
   * Keep the camera warm for a miniapp until it releases `warmUpId` or closes, however long that is: the Bluetooth
   * SDK's hold re-arms the glasses' 5-minute lease. A miniapp's new warm-up replaces its previous one. Resolves once
   * the camera is warm.
   */
  async holdWarmUp(
    packageName: string,
    warmUpId: string,
    opts: {
      size?: PhotoOpts["size"]
      mode?: "photo" | "text"
      exposureTimeNs?: number
      zsl?: boolean
      mfnr?: boolean
      /** An open camera's exposure: another miniapp's photo taken while it's open gets it too. */
      aeExposureDivisor?: number
      /** An open camera's compression: another miniapp's photo taken while it's open gets it too. */
      compress?: PhotoOpts["compress"]
      /** False when the caller paused the stream to give the camera to its photo. Default true. */
      streamFrame?: boolean
    },
  ): Promise<void> {
    if (!isGlassesConnected(useGlassesStore.getState().connection)) {
      throw new PhotoError("GLASSES_NOT_CONNECTED", "Glasses are not connected", "command", "ble")
    }
    const previous = this.heldWarmUps.get(packageName)
    const entry: {warmUpId: string; hold: Promise<CameraWarmHold | null>; settings: WarmSettings} = {
      warmUpId,
      hold: Promise.resolve(null),
      settings: {
        size: opts.size,
        mode: opts.mode,
        exposureTimeNs: opts.exposureTimeNs,
        aeExposureDivisor: opts.aeExposureDivisor,
        zsl: opts.zsl,
        mfnr: opts.mfnr,
        compress: opts.compress,
      },
    }
    // Registered before any wait: a warm-up asked for meanwhile replaces this one instead of missing it.
    this.heldWarmUps.set(packageName, entry)
    this.sendButtonPhotos()
    const current = () => this.heldWarmUps.get(packageName) === entry
    entry.hold = (async () => {
      if (previous) await (await previous.hold.catch(() => null))?.release()
      await this.stopTimedWarmUp(packageName)
      // As warmUpCamera: the stream has the camera open, and the next photo comes from its frames.
      if (!current() || (opts.streamFrame !== false && this.streamFrames.isLive())) return null
      const hold = await holdCameraWarm(
        BluetoothSdk as never,
        {
          size: normalizePhotoSize(opts.size ?? "medium"),
          mode: opts.mode ?? "photo",
          exposureTimeNs: opts.exposureTimeNs ?? null,
          ...(opts.zsl != null ? {zsl: opts.zsl} : {}),
          ...(opts.mfnr != null ? {mfnr: opts.mfnr} : {}),
        },
        // Renewals keep running while the app is in the background.
        (ms) => new Promise<void>((resolve) => BgTimer.setTimeout(resolve, ms)),
      )
      // Replaced or released while the camera warmed: the newer warm-up, if any, holds the camera.
      if (!current()) {
        await hold.release()
        return null
      }
      return hold
    })()
    try {
      await entry.hold
    } catch (err) {
      if (current()) {
        this.heldWarmUps.delete(packageName)
        this.sendButtonPhotos()
      }
      throw this.toPhotoError(err, "WARM_UP_FAILED", "command", "ble")
    }
  }

  /** A miniapp released its held warm-up. A stale ID (replaced since) releases nothing. */
  async releaseWarmUp(packageName: string, warmUpId: string): Promise<void> {
    const entry = this.heldWarmUps.get(packageName)
    if (!entry || entry.warmUpId !== warmUpId) return
    this.heldWarmUps.delete(packageName)
    this.sendButtonPhotos()
    await (await entry.hold.catch(() => null))?.release()
  }

  /** Release a miniapp's warm-ups, held or timed, even if one is still opening. */
  async stopWarmUpForApp(packageName: string): Promise<void> {
    const held = this.heldWarmUps.get(packageName)
    if (held) await this.releaseWarmUp(packageName, held.warmUpId)
    // Nothing timed to stop: return at once, as a warm-up that follows waits on this.
    if (this.activeWarmUps.has(packageName)) await this.stopTimedWarmUp(packageName)
  }

  /** Stop a 3.4 miniapp's timed warm-up. */
  private async stopTimedWarmUp(packageName: string): Promise<void> {
    const active = this.activeWarmUps.get(packageName)
    if (!active) return
    await BluetoothSdk.stopCameraWarmUp(active.requestId)
    if (this.activeWarmUps.get(packageName) === active) {
      this.activeWarmUps.delete(packageName)
      if (active.expiryTimer) clearTimeout(active.expiryTimer)
    }
  }

  /** True iff this requestId (short BLE id or cloud id) is one we're currently waiting on. */
  owns(requestId: string): boolean {
    const cloudId = this.resolveCloudRequestId(requestId)
    return this.activeRequests.has(cloudId)
  }

  /**
   * Called by MantleManager's gated photo_response listener when glasses
   * report an error (BATTERY_LOW, CAMERA_BUSY, etc.) for a phone-owned
   * requestId. Rejects the in-flight takePhoto Promise immediately.
   */
  handlePhotoError(requestId: string, errorCode: string, errorMessage: string): void {
    const cloudId = this.resolveCloudRequestId(requestId)
    const entry = this.activeRequests.get(cloudId)
    if (!entry) return
    this.bleIdToCloud.delete(requestId)
    // Abort the in-flight long-poll first so we don't double-resolve.
    entry.abort.abort()
    entry.reject(new PhotoError(errorCode || "GLASSES_ERROR", errorMessage || "Glasses error", "capture", "ble"))
    // cloud-v2 pending photo requests TTL out on their own; nothing to free.
  }

  private toPhotoError(err: unknown, fallbackCode: string, stage?: PhotoStage, transport?: PhotoTransport): PhotoError {
    if (err instanceof PhotoError) return err
    const code = (err as {code?: string})?.code
    const message = err instanceof Error ? err.message : String(err)
    return new PhotoError(code || fallbackCode, message, stage, transport)
  }
}

// Singleton — coordinator state is process-wide (mirrors phoneStreamCoordinator).
export const phonePhotoCoordinator = new PhonePhotoCoordinator()
