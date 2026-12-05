import type {CodeType, ScanCodeOptions, ScanCodeResult} from "@mentra/engine"

/**
 * The phone's code scanner, shown over the still-mounted miniapp by `CodeScanOverlay`: one scan at a time. A new scan
 * cancels the one before it.
 */
export interface CodeScanRequest {
  id: number
  options: ScanCodeOptions
}

type Pending = {request: CodeScanRequest; settle: (result: ScanCodeResult) => void}

let seq = 0
let current: Pending | null = null
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) {
    try {
      listener()
    } catch (err) {
      console.warn("codeScanRequest listener failed", err)
    }
  }
}

export function subscribeCodeScan(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getCodeScanRequest(): CodeScanRequest | null {
  return current?.request ?? null
}

/** Host seam for `session.system.scanCode`, and the Mentra App's own QR scans. */
export function requestPhoneCodeScan(options: ScanCodeOptions): Promise<ScanCodeResult> {
  const previous = current
  const id = ++seq
  let settled = false
  return new Promise<ScanCodeResult>((resolve) => {
    const settle = (result: ScanCodeResult) => {
      if (settled) return
      settled = true
      if (current?.request.id === id) {
        current = null
        emit()
      }
      resolve(result)
    }
    current = {request: {id, options}, settle}
    emit()
    previous?.settle({cancelled: true})
  })
}

/** Answer the scan `requestId` (the current one when absent); a stale ID is ignored. */
export function completeCodeScan(result: ScanCodeResult, requestId?: number): void {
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
