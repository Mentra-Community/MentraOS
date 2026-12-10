/** Where a Mentra Live 2 BES firmware update over BLE stands. */
export type BesBleOtaPhase = "validating" | "connecting" | "transferring" | "applying" | "rebooting" | "done" | "failed"

export type BesBleOtaProgressEvent = {
  phase: BesBleOtaPhase
  /** Bytes the BES has verified so far (segment CRCs passed). */
  sent: number
  total: number
  message: string
}

export type BesBleOtaImageInfo = {
  size: number
  crc32: string
}

export type BesBleOtaResult = BesBleOtaImageInfo & {
  /** The BES replied to Apply. False when it rebooted before the reply arrived. */
  applyConfirmed: boolean
  /** The BES dropped the link to reboot within 40 s of Apply. */
  disconnected: boolean
}

export type MentraBesBleOtaModuleEvents = {
  besBleOtaProgress: (event: BesBleOtaProgressEvent) => void
}
