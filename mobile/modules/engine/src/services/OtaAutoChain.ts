import type {OtaCheckCurrentGlassesResult} from "./OtaUpdateCheckService"
import {otaDeviceSessionRevision} from "./OtaDeviceSession"

export const MAX_OTA_AUTO_CHAIN_PASSES = 8
export const OTA_AUTO_CHAIN_RECONNECT_TIMEOUT_MS = 120_000

type OtaAutoChainSession = {
  deviceRevision: number
  approvedDowngrade: boolean
  passCount: number
  releaseRange: OtaAutoChainReleaseRange
  reconnectDeadline: number | null
  seenFingerprints: Set<string>
  /** Steps finished by the phone itself (Live 2 BES over BLE) before the glasses' own session. */
  completedPhoneSteps: number
}

export type OtaAutoChainReleaseRange = {
  fromVersion: string | null
  toVersion: string | null
  /** Exact coordinated release identity for the OTA pin, absent for legacy manifests. */
  releaseVersion?: string | null
}

export type OtaAutoChainAdvanceResult =
  | {advance: true; passCount: number}
  | {advance: false; reason: "inactive" | "duplicate" | "max_passes" | "downgrade_not_approved"}

let session: OtaAutoChainSession | null = null

function currentSession(): OtaAutoChainSession | null {
  if (session && session.deviceRevision !== otaDeviceSessionRevision()) session = null
  return session
}

/**
 * Identify the exact update offer that produced one OTA pass. Including the
 * observed versions and manifest body lets a changed manifest advance while a
 * stale post-install version_info response is rejected as a duplicate.
 */
export function otaAutoChainFingerprint(result: OtaCheckCurrentGlassesResult): string {
  return JSON.stringify({
    manifestUrl: result.manifestUrl ?? "",
    manifestBody: result.manifestBody ?? "",
    buildNumber: result.buildNumber ?? "",
    mtkFirmwareVersion: result.mtkFirmwareVersion ?? "",
    besFirmwareVersion: result.besFirmwareVersion ?? "",
    updates: result.updates,
    targetBuildNumber: result.updateInfo?.versionCode ?? result.latestVersionInfo?.versionCode ?? 0,
    targetBesVersion: result.besVersion ?? "",
    mtkPatch: result.mtkPatch
      ? {
          startFirmware: result.mtkPatch.start_firmware,
          endFirmware: result.mtkPatch.end_firmware,
          url: result.mtkPatch.url,
        }
      : null,
  })
}

/** Start a chain after the user explicitly approves its first update pass. */
export function beginOtaAutoChain(
  initialFingerprint: string,
  approvedDowngrade: boolean,
  releaseRange: OtaAutoChainReleaseRange,
): void {
  session = {
    deviceRevision: otaDeviceSessionRevision(),
    approvedDowngrade,
    passCount: 1,
    releaseRange: {...releaseRange},
    reconnectDeadline: null,
    seenFingerprints: new Set([initialFingerprint]),
    completedPhoneSteps: 0,
  }
}

/**
 * Record a step the phone finished on its own (Live 2 BES over BLE). The glasses number only the
 * steps of their own session, so the next pass shows "Update 2 of 2", not "Update 1 of 1".
 */
export function recordOtaAutoChainPhoneStep(): void {
  currentSession()
  if (session) session.completedPhoneSteps += 1
}

export function otaAutoChainCompletedPhoneSteps(): number {
  currentSession()
  return session?.completedPhoneSteps ?? 0
}

export function isOtaAutoChainActive(): boolean {
  return currentSession() !== null
}

export function otaAutoChainReleaseRange(): OtaAutoChainReleaseRange | null {
  currentSession()
  return session ? {...session.releaseRange} : null
}

/** End the current chain. Safe to call when no chain is active. */
export function stopOtaAutoChain(): void {
  session = null
}

/**
 * Start (or continue) the bounded wait for glasses that are rebooting between
 * passes. Re-renders must not extend the original deadline indefinitely.
 */
export function otaAutoChainReconnectWaitRemaining(now = performance.now()): number | null {
  currentSession()
  if (!session) return null

  session.reconnectDeadline ??= now + OTA_AUTO_CHAIN_RECONNECT_TIMEOUT_MS
  return Math.max(0, session.reconnectDeadline - now)
}

/** A successful reconnect allows a future pass to establish a fresh wait. */
export function clearOtaAutoChainReconnectWait(): void {
  currentSession()
  if (session) session.reconnectDeadline = null
}

/**
 * Admit the next pass of an active chain. Repeated offers, unexpectedly
 * destructive downgrades, and runaway chains fail closed and end automation.
 */
export function tryAdvanceOtaAutoChain(
  fingerprint: string,
  isDowngrade: boolean,
  targetVersion: string | null,
  releaseVersion: string | null = null,
): OtaAutoChainAdvanceResult {
  currentSession()
  if (!session) {
    return {advance: false, reason: "inactive"}
  }

  if (isDowngrade && !session.approvedDowngrade) {
    stopOtaAutoChain()
    return {advance: false, reason: "downgrade_not_approved"}
  }

  if (session.seenFingerprints.has(fingerprint)) {
    stopOtaAutoChain()
    return {advance: false, reason: "duplicate"}
  }

  if (session.passCount >= MAX_OTA_AUTO_CHAIN_PASSES) {
    stopOtaAutoChain()
    return {advance: false, reason: "max_passes"}
  }

  session.seenFingerprints.add(fingerprint)
  session.passCount += 1
  if (targetVersion) session.releaseRange.toVersion = targetVersion
  if (releaseVersion) session.releaseRange.releaseVersion = releaseVersion
  return {advance: true, passCount: session.passCount}
}
