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
      return (["auto", "low", "medium", "high", "max"] as const).includes(value as PhotoSize) ? (value as PhotoSize) : "medium"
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
  private readonly heldWarmUps = new Map<string, {warmUpId: string; hold: Promise<CameraWarmHold | null>}>()

  constructor(
    private readonly streamFrames: StreamFrameSource = nativeStreamFrames,
    private readonly uploadStreamFrame: StreamFrameUpload = putStreamFrame,
    private readonly saveStreamFrame: StreamFrameSave = saveStreamFrameFile,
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
      }).then((response) => {
        // Native success is emitted only after the direct/phone-relayed upload
        // completes. It is an independent completion signal when photo.ready
        // cannot reach this phone (for example, a cross-pod WS routing gap).
        // Older native bridges may resolve at dispatch with no response: those
        // must still wait for the cloud push, never return an unuploaded image.
        if (response?.state !== "success" || response.requestId !== bleRequestId) return
        const e = this.activeRequests.get(requestId)
        if (!e || e.abort.signal.aborted) return
        e.resolve({photoUrl: readUrl, mimeType: "image/jpeg", size: -1})
      }).catch((err) => {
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
   * be in flight; the glasses refuse a capture only while another is being taken (`CAMERA_BUSY`).
   * The full photo comes over the glasses Wi-Fi link when it is up, else over Bluetooth.
   */
  capturePhoto(
    packageName: string,
    opts: PhotoOpts,
    photoId = mintLocalRequestId(),
    /** Called once the capture is released, by the miniapp or by its closing. */
    onReleased?: () => void,
  ): PhoneCapture {
    const owned = this.captures.get(packageName) ?? new Map<string, PhoneCapture>()
    this.captures.set(packageName, owned)
    const forget = () => {
      if (owned.delete(photoId)) onReleased?.()
    }
    const capture = this.startCapture(packageName, opts, photoId, forget)
    owned.set(photoId, capture)
    return capture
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
   * camera over the miniapp and the person takes it. Rejects with `PHOTO_CANCELLED` when they close
   * the camera instead. `size` caps its long side as a glasses photo's does (`auto` as `high`, `max`
   * the phone camera's full size); the glasses' capture settings don't apply.
   */
  async takePhonePhoto(opts: PhotoOpts): Promise<LocalPhotoTaken> {
    const takePhonePhoto = getUiSeams().takePhonePhoto
    if (!takePhonePhoto) {
      throw new PhotoError("NOT_IMPLEMENTED", "This Mentra App can't take photos with the phone's camera.", "command")
    }
    const requestId = mintLocalRequestId()
    const maxLongSide = PHONE_PHOTO_LONG_SIDE[normalizePhotoSize(opts.size ?? "auto")]
    let result
    try {
      result = await takePhonePhoto({...(maxLongSide ? {maxLongSide} : {}), sound: opts.sound !== false})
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

  private startCapture(packageName: string, opts: PhotoOpts, photoId: string, forget: () => void): PhoneCapture {
    const failed = (err: unknown) => {
      fleetEvents.photo({operationId: photoId, stage: "failed", failedStage: "requested"})
      throw this.toPhotoError(err, "BLE_SEND_FAILED", "capture", "ble")
    }
    const started = (async () => {
      if (!isGlassesConnected(useGlassesStore.getState().connection)) {
        throw new PhotoError("GLASSES_NOT_CONNECTED", "Glasses are not connected", "command", "ble")
      }
      // A stream this phone relays holds the glasses camera, and its next frame is the photo.
      return (await this.grabStreamFrame(opts)) ?? null
    })()
    fleetEvents.photo({operationId: photoId, stage: "requested"})
    const glasses = started.then((frame) =>
      frame
        ? null
        : BluetoothSdk.capturePhoto({
            requestId: photoId,
            appId: packageName,
            ...captureParams(opts, parsePhotoCompression(opts.compress)),
            preview: opts.preview === true,
            ...(opts.queue ? {queue: true} : {}),
          }),
    )
    const stage = <T>(
      fromGlasses: (c: BluetoothPhotoCapture) => Promise<T>,
      fromFrame: (f: StreamFrame) => T | Promise<T>,
    ) => quiet(Promise.all([started, glasses]).then(([frame, c]) => (c ? fromGlasses(c) : fromFrame(frame!))))
    const captured = stage(
      (c) => c.captured,
      () => undefined,
    ).then(() => fleetEvents.photo({operationId: photoId, stage: "captured"}), failed)
    let preview: Promise<PhotoPreview> | undefined
    let photo: Promise<LocalPhotoTaken> | undefined
    return {
      photoId,
      captured: quiet(captured),
      get preview() {
        if (!opts.preview) {
          return (preview ??= quiet(
            Promise.reject(new PhotoError("PREVIEW_NOT_REQUESTED", "Ask for a preview with preview: true when capturing", "command")),
          ))
        }
        return (preview ??= stage(
          (c) => (c as BluetoothPhotoCaptureWithPreview).preview,
          (f) => ({url: `data:image/jpeg;base64,${f.base64}`, width: f.width, height: f.height}),
        ))
      },
      photo: () =>
        (photo ??= stage(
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
      release: async () => {
        forget()
        await (await glasses.catch(() => null))?.release()
      },
    }
  }

  /** A frame taken from the stream, saved as this photo's file, with its thumbnail as a glasses photo has. */
  private async saveStreamFramePhoto(requestId: string, frame: StreamFrame): Promise<LocalPhotoTaken> {
    let fileUri: string
    try {
      fileUri = this.saveStreamFrame(requestId, Buffer.from(frame.base64, "base64"))
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      throw new PhotoError("LOCAL_PHOTO_UNAVAILABLE", `Could not save the photo taken from the stream: ${detail}`, "save")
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
      /** False when the caller paused the stream to give the camera to its photo. Default true. */
      streamFrame?: boolean
    },
  ): Promise<void> {
    if (!isGlassesConnected(useGlassesStore.getState().connection)) {
      throw new PhotoError("GLASSES_NOT_CONNECTED", "Glasses are not connected", "command", "ble")
    }
    const previous = this.heldWarmUps.get(packageName)
    const entry: {warmUpId: string; hold: Promise<CameraWarmHold | null>} = {warmUpId, hold: Promise.resolve(null)}
    // Registered before any wait: a warm-up asked for meanwhile replaces this one instead of missing it.
    this.heldWarmUps.set(packageName, entry)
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
      if (current()) this.heldWarmUps.delete(packageName)
      throw this.toPhotoError(err, "WARM_UP_FAILED", "command", "ble")
    }
  }

  /** A miniapp released its held warm-up. A stale ID (replaced since) releases nothing. */
  async releaseWarmUp(packageName: string, warmUpId: string): Promise<void> {
    const entry = this.heldWarmUps.get(packageName)
    if (!entry || entry.warmUpId !== warmUpId) return
    this.heldWarmUps.delete(packageName)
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
