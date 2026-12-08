import type {CodeType, PhonePhotoOptions, PhonePhotoResult, ScanCodeOptions, ScanCodeResult} from "@mentra/engine"

/**
 * The phone's camera, shown over the still-mounted miniapp by `PhoneCameraOverlay`: one request at a time, to scan a
 * code or to take a photo. A new request cancels the one before it.
 */
export type PhoneCameraRequest =
  | {id: number; kind: "scan"; options: ScanCodeOptions}
  | {id: number; kind: "photo"; options: PhonePhotoOptions}

export type PhoneCameraResult = ScanCodeResult | PhonePhotoResult

type Pending = {request: PhoneCameraRequest; settle: (result: PhoneCameraResult) => void}

let seq = 0
let current: Pending | null = null
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) {
    try {
      listener()
    } catch (err) {
      console.warn("phoneCameraRequest listener failed", err)
    }
  }
}

export function subscribePhoneCamera(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getPhoneCameraRequest(): PhoneCameraRequest | null {
  return current?.request ?? null
}

function open<R extends PhoneCameraResult>(
  request: {kind: "scan"; options: ScanCodeOptions} | {kind: "photo"; options: PhonePhotoOptions},
): Promise<R> {
  const previous = current
  const id = ++seq
  let settled = false
  return new Promise<R>((resolve) => {
    const settle = (result: PhoneCameraResult) => {
      if (settled) return
      settled = true
      if (current?.request.id === id) {
        current = null
        emit()
      }
      resolve(result as R)
    }
    current = {request: {id, ...request} as PhoneCameraRequest, settle}
    emit()
    previous?.settle({cancelled: true})
  })
}

/** Host seam for `session.system.scanCode`, and the Mentra App's own QR scans. */
export function requestPhoneCodeScan(options: ScanCodeOptions): Promise<ScanCodeResult> {
  return open<ScanCodeResult>({kind: "scan", options})
}

/** Host seam for a miniapp's photo from the phone's camera: one tap on the shutter takes it and hands it back. */
export function requestPhonePhoto(options: PhonePhotoOptions): Promise<PhonePhotoResult> {
  return open<PhonePhotoResult>({kind: "photo", options})
}

/** Answer the request `requestId` (the current one when absent); a stale ID is ignored. */
export function completePhoneCamera(result: PhoneCameraResult, requestId?: number): void {
  if (requestId !== undefined && current?.request.id !== requestId) return
  current?.settle(result)
}

/**
 * What the camera read, as the scan's answer: its text and its kind, when it is a kind the scan asked for; null for
 * any other, which the scanner ignores. iOS reads a UPC-A as an EAN-13, and expo-camera drops its leading 0: an
 * `ean13` of 12 digits is a UPC-A, and as an EAN-13 its text has the 0 back.
 */
export function codeRead(
  reported: string,
  data: string,
  wanted: readonly CodeType[],
): {data: string; type: CodeType} | null {
  if (reported === "ean13" && /^\d{12}$/.test(data)) {
    if (wanted.includes("upc_a")) return {data, type: "upc_a"}
    return wanted.includes("ean13") ? {data: `0${data}`, type: "ean13"} : null
  }
  return wanted.includes(reported as CodeType) ? {data, type: reported as CodeType} : null
}
