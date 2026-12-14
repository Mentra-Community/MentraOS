/**
 * Mentra Live 2 BES firmware over phone BLE.
 *
 * Live 2 BES updates never go through the glasses: the phone downloads `update_ota.bin`
 * (manifest sha256 checked), checks the image, and sends it to the glasses transport's
 * `bes-updater` endpoint, which carries it over the BES2700's OTA GATT service and has it applied. The glasses' ASG client is never sent an
 * ota_start while BES is pending, so it cannot flash BES over its UART. Either direction: any BES
 * that differs from the manifest's is flashed, and once this step lands the BES matches it, so a
 * later glasses session for the system image leaves BES alone.
 *
 * Progress is reported as the same OtaStatus shape the glasses send, as one BES step, so the
 * install coordinator's BES reboot handling (disconnect, reconnect, complete) and the progress
 * screen work unchanged.
 */
import type {OtaStatus} from "@mentra/bluetooth-sdk"
import {besBleOta} from "@mentra/bluetooth-sdk/ota-transport"
import {glassesTransport} from "@mentra/bluetooth-sdk/transport"
import {planArtifacts, prepareArtifacts} from "./OtaArtifactDownloader"
import type {OtaCheckResult, OtaCheckCurrentGlassesResult} from "./OtaUpdateCheckService"
import {currentOtaModelProfile} from "./currentOtaModelProfile"

import {PHONE_BES_SESSION_ID} from "./phoneBesSession"

export {PHONE_BES_SESSION_ID}

/** Share of the step's percent the download takes; the BLE transfer takes the rest. */
const DOWNLOAD_SHARE = 20

export class PhoneBesBleOtaError extends Error {
  constructor(
    public readonly code: "unsupported_platform" | "no_bes_firmware" | "ble_failed",
    message: string,
    cause?: unknown,
  ) {
    super(message)
    this.name = "PhoneBesBleOtaError"
    if (cause !== undefined) Object.defineProperty(this, "cause", {value: cause})
  }
}

/** True when this install's BES step belongs to the phone: Live 2 with a BES update pending. */
export function routesBesOverPhoneBle(result: Pick<OtaCheckResult, "updates"> | null | undefined): boolean {
  return currentOtaModelProfile() === "live2_sw5100" && !!result?.updates.includes("bes")
}

function status(
  phase: OtaStatus["phase"],
  stepPercent: number,
  value: OtaStatus["status"] = "in_progress",
  error?: string,
): OtaStatus {
  const percent = Math.max(0, Math.min(100, Math.round(stepPercent)))
  const step =
    phase === "download" ? (percent * DOWNLOAD_SHARE) / 100 : DOWNLOAD_SHARE + (percent * (100 - DOWNLOAD_SHARE)) / 100
  return {
    sessionId: PHONE_BES_SESSION_ID,
    totalSteps: 1,
    currentStep: 1,
    stepType: "bes",
    phase,
    stepPercent: percent,
    overallPercent: Math.round(step),
    status: value,
    ...(error ? {error} : {}),
  }
}

/**
 * The transfer's progress as a BES install step: below 100 until the BES applied it, which comes
 * after the last segment.
 */
export function besTransferToStatus(sent: number, total: number): OtaStatus {
  return status("install", total > 0 ? Math.min(99, (sent * 100) / total) : 0)
}

/**
 * Download, check and send the pending BES image to the BES updater. Resolves once the BES
 * confirmed Apply (or dropped the link to restart before its reply arrived); the caller then waits
 * for the reconnect and checks the reported version. Rejects with PhoneBesBleOtaError.
 */
export async function installBesOverPhoneBle(
  result: OtaCheckCurrentGlassesResult,
  onStatus: (status: OtaStatus) => void,
): Promise<{filePath: string}> {
  const ble = besBleOta
  if (!ble) {
    throw new PhoneBesBleOtaError(
      "unsupported_platform",
      "BES updates for Mentra Live 2 need the Mentra app on Android or iOS",
    )
  }
  const plan = planArtifacts(result).filter((entry) => entry.kind === "bes")
  if (plan.length !== 1) {
    throw new PhoneBesBleOtaError("no_bes_firmware", "The update has no BES firmware to install")
  }

  onStatus(status("download", 0))
  const [artifact] = await prepareArtifacts(plan, (progress) => onStatus(status("download", progress.artifactPercent)))
  onStatus(status("download", 100))

  try {
    const image = await ble.validateImage(artifact.filePath)
    await glassesTransport().sendFile(
      "bes-updater",
      {path: artifact.filePath, name: "update_ota.bin", size: image.size, sha256: artifact.sha256},
      (sent, total) => onStatus(besTransferToStatus(sent, total)),
    )
    onStatus(status("install", 100, "step_complete"))
    return {filePath: artifact.filePath}
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new PhoneBesBleOtaError("ble_failed", `BES update over Bluetooth failed: ${message}`, error)
  }
}
