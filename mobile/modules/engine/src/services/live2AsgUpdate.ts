/**
 * Mentra Live 2's system or client update, run by the phone over the glasses' update requests
 * (`download`, `install`, `state`, `reboot`; spec design_docs/hardware/live-2/ota/spec.md).
 * The glasses keep no record of an update: this decides every step from what `state` reports, so
 * a reconnect, a restart or a power cut needs no memory of how far it got.
 *
 * One run updates one component: the check plans the system, whose image carries its client,
 * or the client alone once the system is current, beside the BES (phoneBesBleOta).
 */
import type {OtaStatus} from "@mentra/bluetooth-sdk"
import type {OtaCheckCurrentGlassesResult, VersionInfo, VersionJson} from "./OtaUpdateCheckService"
import {OTA_ERROR_GLASSES_STORAGE_COPY_KEY, OtaCopyError} from "./OtaErrorMapping"

export const PHONE_ASG_SESSION_ID = "phone-asg-update"

const ASG_PACKAGE = "com.mentra.asg_client"
/** How often the run reads the glasses' state while they work or restart. */
export const UPDATE_POLL_MS = 3_000
/** How long a `state` or `reboot` request waits for its answer. */
export const UPDATE_ANSWER_MS = 10_000
/** How long a system `install` waits for its ok, and after each of its progress reports. */
export const SYSTEM_INSTALL_ANSWER_MS = 5 * 60_000
/** How long the system engine may sit idle after an install before the run gives up on it. */
export const ENGINE_IDLE_MS = 60_000
/** How long the glasses may still report a staged system after the reboot request before it's sent again. */
export const UPDATE_REBOOT_RETRY_MS = 60_000
/** How long the glasses may take to come back from a reboot with the new system. */
export const SYSTEM_REBOOT_MS = 10 * 60_000
/** How long the ASG client may take to restart on its new version after its install. */
export const CLIENT_RESTART_MS = 3 * 60_000
/** The fetch of an image of `size` bytes: 2 min plus 1 min per 20 MB, at least 5 min. */
export function downloadTimeoutMs(size: number): number {
  return Math.max(5 * 60_000, 2 * 60_000 + Math.ceil(size / 20_000_000) * 60_000)
}

/** update_engine's status (UpdateEngine.UpdateStatusConstants): idle, applying, applied. */
const ENGINE_UPDATING = 3
const ENGINE_NEEDS_REBOOT = 6
const ENGINE_IDLE = 0

export type Live2AsgStep = {
  component: "system" | "client"
  /** What `state` reads for the component once the step took (`system`, or `asg` for the client). */
  version: string
  sha256: string
  size: number
  /** The image as the manifest gives it; the run may serve it from the phone instead. */
  url: string
}

export type Live2AsgRequestType = "download" | "install" | "state" | "reboot"

/**
 * One request to the glasses' ASG client: resolves with its ok's body, rejects with an error
 * carrying `code` (glassesTransport().request("asg", ...)).
 */
export type Live2AsgRequest = (
  type: Live2AsgRequestType,
  body: Record<string, unknown>,
  timeoutMs: number,
  onProgress?: (progress: Record<string, unknown>) => void,
) => Promise<Record<string, unknown>>

export type Live2AsgRun = {
  request: Live2AsgRequest
  /** Where the glasses fetch the image now; waits for the link when it has to. */
  sourceUrl(step: Live2AsgStep): Promise<string>
  /** The glasses hold the image: they need no link to the phone's files any more. */
  releaseSource(): Promise<void>
  /** Progress, as the glasses' own ota_status would show it. */
  publish(status: OtaStatus): void
  /** False once another attempt or other glasses own the update. */
  isCurrent(): boolean
}

export type Live2State = {
  asg?: unknown
  system?: unknown
  slot?: unknown
  engine?: {status?: unknown; progress?: unknown; last_error?: unknown}
  /** Images already downloaded, by sha256. */
  files?: unknown
  /** Bytes free where a download goes: the storage that holds the person's photos and videos. */
  free_bytes?: unknown
}

const MB = 1024 * 1024
/** Room the glasses keep beside a download, for their camera and Android while it runs. */
export const GLASSES_SPARE_BYTES = 100 * MB

/**
 * The bytes the glasses must free before downloading `step`'s image, or 0. Glasses that hold it
 * already need none, and a glasses app that doesn't report its free space can't be checked.
 */
export function storageShortfall(state: Live2State, step: Live2AsgStep): number {
  if (typeof state.free_bytes !== "number") return 0
  if (Array.isArray(state.files) && state.files.includes(step.sha256)) return 0
  return Math.max(0, step.size + GLASSES_SPARE_BYTES - state.free_bytes)
}

/** The step the check planned for the glasses' handlers, or null when it planned none. */
export function planLive2AsgStep(checked: OtaCheckCurrentGlassesResult): Live2AsgStep | null {
  if (!checked.manifestBody) return null
  const manifest = JSON.parse(checked.manifestBody) as VersionJson
  const patch = checked.mtkPatch
  if (checked.updates.includes("mtk") && patch) {
    const entries = [
      ...(manifest.sw5100_patches ?? []),
      ...(manifest.sw5100_full_ota ? [manifest.sw5100_full_ota] : []),
      ...(manifest.sw5100_downgrade_patches ?? []),
    ] as unknown as Record<string, unknown>[]
    const raw = entries.find((entry) => entry.url === patch.url)
    if (!raw) throw new Error("The manifest has no Live 2 system image for this update")
    const sha256 = requireSha256(raw.sha256, "system")
    const size = requireSize(raw.size, "system")
    return {component: "system", version: patch.end_firmware, sha256, size, url: patch.url}
  }
  if (checked.updates.includes("apk")) {
    // The manifest's own field name; VersionInfo calls it downloadUrl.
    const app = manifest.sw5100_apps?.[ASG_PACKAGE] as (VersionInfo & {apkUrl?: string}) | undefined
    if (!app?.apkUrl) throw new Error("The manifest has no Live 2 client for this update")
    const sha256 = requireSha256(app.sha256, "client")
    const size = requireSize(app.apkSize, "client")
    return {
      component: "client",
      version: String(app.versionCode),
      sha256,
      size,
      url: app.apkUrl,
    }
  }
  return null
}

function requireSha256(value: unknown, what: string): string {
  if (typeof value !== "string" || !/^[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error(`The manifest's ${what} image has no sha256`)
  }
  return value.toLowerCase()
}

function requireSize(value: unknown, what: string): number {
  if (typeof value !== "number" || !(value > 0)) throw new Error(`The manifest's ${what} image has no size`)
  return value
}

/**
 * Run `step` until the glasses run its version. Throws with what went wrong; returns early, with
 * nothing more done, once the run is no longer current.
 */
export async function runLive2AsgStep(step: Live2AsgStep, run: Live2AsgRun): Promise<void> {
  // The step's own bar: the transfer is its first half and the install its second. It never
  // falls back: not when the install starts at 0, nor when the engine reads below the install's report.
  let bar = 0
  const publish = (
    phase: OtaStatus["phase"],
    percent: number,
    status: OtaStatus["status"] = "in_progress",
    bytesDownloaded?: number,
  ) => {
    bar = Math.max(
      bar,
      status === "complete" ? 100 : phase === "download" ? Math.floor(percent / 2) : 50 + Math.floor(percent / 2),
    )
    run.publish({
      sessionId: PHONE_ASG_SESSION_ID,
      totalSteps: 1,
      currentStep: 1,
      stepType: step.component === "system" ? "mtk" : "apk",
      phase,
      stepPercent: percent,
      overallPercent: bar,
      status,
      // Bytes arriving are the transfer's liveness, whatever the rounded percent shows.
      ...(bytesDownloaded !== undefined ? {bytesDownloaded} : {}),
    })
  }
  const running = (state: Live2State) => String(step.component === "system" ? state.system : state.asg)
  const readState = async () => (await run.request("state", {}, UPDATE_ANSWER_MS)) as Live2State
  /** The glasses' state once they answer again, or null when the run stopped or `ms` passed. */
  const awaitState = async (ms: number): Promise<Live2State | null> => {
    const deadline = Date.now() + ms
    while (run.isCurrent() && Date.now() < deadline) {
      await sleep(UPDATE_POLL_MS)
      if (!run.isCurrent()) return null
      try {
        return await readState()
      } catch {
        // Down or restarting: ask again.
      }
    }
    return null
  }

  const state = await readState()
  if (!run.isCurrent()) return
  if (running(state) === step.version) {
    publish("install", 100, "complete")
    return
  }

  // The image goes where the person's photos and videos are: a full system package is about
  // 400 MB. Refused before a byte is written, never part way.
  const short = storageShortfall(state, step)
  if (short > 0) {
    const mb = String(Math.ceil(short / MB))
    throw new OtaCopyError(OTA_ERROR_GLASSES_STORAGE_COPY_KEY, {mb}, undefined, "insufficient_storage")
  }

  // Downloaded files are wiped when the ASG client starts: fetch right before installing.
  const url = await run.sourceUrl(step)
  if (!run.isCurrent()) return
  publish("download", 0)
  const downloaded = await run.request(
    "download",
    {url, size: step.size, sha256: step.sha256},
    downloadTimeoutMs(step.size),
    (progress) => {
      const received = downloadedBytes(progress)
      if (received === undefined) return
      publish("download", Math.min(99, Math.floor((received * 100) / step.size)), "in_progress", received)
    },
  )
  if (!run.isCurrent()) return
  publish("download", 100, "in_progress", step.size)
  const file = typeof downloaded.file === "string" && downloaded.file ? downloaded.file : step.sha256
  await run.releaseSource()
  if (!run.isCurrent()) return

  if (step.component === "client") {
    publish("install", 0)
    // The ASG client restarts on its new version: no ok comes back, the new process is the answer.
    // An error reply is the installer refusing the APK (its reason, e.g. a downgrade Android won't
    // take): the client stays, so that ends the step. No answer, or a link lost to the restart, is
    // the install going ahead.
    let refused: string | undefined
    run.request("install", {file}, CLIENT_RESTART_MS).catch((error: unknown) => {
      const code = errorCode(error)
      if (code && !TRANSPORT_FAILURES.includes(code)) refused = code
    })
    const deadline = Date.now() + CLIENT_RESTART_MS
    let last = running(state)
    while (run.isCurrent() && Date.now() < deadline) {
      const after = await awaitState(deadline - Date.now())
      if (!run.isCurrent()) return
      if (refused) throw new Error(`The glasses refused client ${step.version}: ${refused}`)
      if (!after) break
      last = running(after)
      if (last === step.version) {
        publish("install", 100, "complete")
        return
      }
      // Another version than the one it ran: the client restarted, on something else.
      if (last !== running(state)) break
    }
    if (!run.isCurrent()) return
    throw new Error(`The glasses still run client ${last}`)
  }

  publish("install", 0)
  try {
    await run.request("install", {file}, SYSTEM_INSTALL_ANSWER_MS, (progress) => {
      const percent = progress.percent
      if (typeof percent === "number" && percent >= 0) publish("install", Math.min(99, Math.floor(percent)))
    })
  } catch (error) {
    const code = errorCode(error)
    // No answer (the link dropped, or a long apply): the state read below decides. A system an
    // earlier update staged is no obstacle: the glasses drop it for the one they're asked to install.
    if (!code || !TRANSPORT_FAILURES.includes(code)) {
      throw new Error(`The glasses couldn't install system ${step.version}: ${code ?? String(error)}`)
    }
  }
  if (!run.isCurrent()) return

  // The engine applies the payload; a reconnect meanwhile only delays the next read.
  let idleSince: number | null = null
  while (run.isCurrent()) {
    let now: Live2State
    try {
      now = await readState()
    } catch {
      await sleep(UPDATE_POLL_MS)
      continue
    }
    if (!run.isCurrent()) return
    if (running(now) === step.version) {
      publish("install", 100, "complete")
      return
    }
    const status = Number(now.engine?.status)
    const lastError = Number(now.engine?.last_error ?? 0)
    if (lastError) throw new Error(`The glasses' system install failed: update_engine_error=${lastError}`)
    if (status === ENGINE_NEEDS_REBOOT) break
    if (status === ENGINE_IDLE) {
      idleSince ??= Date.now()
      if (Date.now() - idleSince > ENGINE_IDLE_MS) throw new Error("The glasses' system install stopped")
    } else {
      // Downloading, verifying or finalizing; an error shows in last_error.
      idleSince = null
      if (status === ENGINE_UPDATING) publish("install", Math.min(99, enginePercent(now.engine?.progress)))
    }
    await sleep(UPDATE_POLL_MS)
  }
  if (!run.isCurrent()) return

  publish("install", 100)
  const deadline = Date.now() + SYSTEM_REBOOT_MS
  let rebootAskedAt = -Infinity
  let last: Live2State | null = null
  while (run.isCurrent() && Date.now() < deadline) {
    if (Date.now() - rebootAskedAt >= UPDATE_REBOOT_RETRY_MS) {
      rebootAskedAt = Date.now()
      // Its answer may not make it out before the glasses go down.
      await run.request("reboot", {}, UPDATE_ANSWER_MS).catch(() => {})
      if (!run.isCurrent()) return
    }
    const after = await awaitState(deadline - Date.now())
    if (!run.isCurrent()) return
    if (!after) break
    last = after
    if (running(after) === step.version) {
      publish("install", 100, "complete")
      return
    }
    // Still waiting for a reboot: not down yet, or the request never reached them.
    if (Number(after.engine?.status) !== ENGINE_NEEDS_REBOOT) break
  }
  if (!run.isCurrent()) return
  const seen = last ? ` (system ${String(last.system)}, slot ${String(last.slot)})` : ""
  throw new Error(`The glasses restarted without running system ${step.version}${seen}`)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Codes for a request that got no answer from the glasses, as against their own error reply. */
const TRANSPORT_FAILURES = ["timeout", "unreachable", "peer_restarted"]

function errorCode(error: unknown): string | undefined {
  const code = (error as {code?: unknown})?.code
  return typeof code === "string" ? code : undefined
}

/** update_engine's progress, 0..1 or 0..100, as a percent. */
function enginePercent(progress: unknown): number {
  if (typeof progress !== "number" || !(progress > 0)) return 0
  return Math.floor(progress <= 1 ? progress * 100 : progress)
}

/** The bytes a download's progress reports, if it does. */
function downloadedBytes(progress: Record<string, unknown>): number | undefined {
  return typeof progress.bytes === "number" && progress.bytes >= 0 ? progress.bytes : undefined
}
