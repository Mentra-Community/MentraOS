/**
 * Mentra Live 2's system or client update, run by the phone over the glasses' update requests
 * (`install`, `state`, `reboot`, factory-only `download`; spec design_docs/hardware/live-2/ota/spec.md).
 * The glasses keep no record of an update: this decides every step from what `state` reports, so
 * a reconnect, a restart or a power cut needs no memory of how far it got.
 *
 * The phone drives the system first and checks the running client again after reboot. Both
 * use transport ranges, except the original factory receiver which takes a system ZIP by URL.
 */
import type {OtaStatus} from "@mentra/bluetooth-sdk"
import type {OtaCheckCurrentGlassesResult, VersionInfo, VersionJson} from "./OtaUpdateCheckService"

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
/** update_engine's status (UpdateEngine.UpdateStatusConstants): idle, applying, checking, finishing, applied. */
const ENGINE_UPDATING = 3
const ENGINE_VERIFYING = 4
const ENGINE_FINALIZING = 5
const ENGINE_NEEDS_REBOOT = 6
const ENGINE_IDLE = 0
/** update_engine's ErrorCode::kDownloadTransferError: its stream broke; asked again, it resumes. */
const ENGINE_TRANSFER_ERROR = 9
/** The most bytes of a system package in one range the phone sends: one at a time, read into memory on iOS. */
export const STREAM_RANGE_BYTES = 16 * 1024 * 1024
/** How many times a system's stream may stop for a dropped link and resume before the step fails. */
export const STREAM_RESUMES = 10
/** How long a stream may stand still, with the phone sending nothing, before its Wi-Fi link is restarted. */
export const STREAM_STALL_MS = 30_000
/**
 * The same once the glasses took a client's last byte. They normally install and restart sooner, and the
 * install itself needs no link; glasses that dropped the last range as it came are waiting for it.
 */
const CLIENT_TAKEN_STALL_MS = 60_000
/** How many times a step restarts its Wi-Fi link before it fails. */
export const LINK_RESTARTS = 5
/** The glasses' package reader waited minutes for bytes: nothing was applied, so it can be asked again. */
const STREAM_STALLED = "apply_refused: stream_stalled"
/** How long after asking again the run waits before reading update_engine's error as a new one. */
const RESUME_SETTLE_MS = 10_000

export type Live2AsgStep = {
  component: "system" | "client"
  /** What `state` reads for the component once the step took (`system`, or `asg` for the client). */
  version: string
  sha256: string
  size: number
  /** Where the phone fetches the artifact declared by the manifest. */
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
  /** Acquire the link. Only a factory system download needs the local artifact URL. */
  prepare?(mode: "system" | "client" | "factory-system"): Promise<string | void>
  /**
   * Sends `length` bytes of the step's image from `offset` to the glasses' client through the
   * transport; resolves once they took them. `onProgress` hears the bytes sent.
   */
  sendRange(step: Live2AsgStep, offset: number, length: number, onProgress: (sent: number) => void): Promise<void>
  /**
   * Takes the Wi-Fi link down and up, keeping the phone's files. Glasses clients whose reader waits on
   * the connection of a link that dropped let go of it only then, and ask for the rest.
   */
  restartLink(component: Live2AsgStep["component"]): Promise<void>
  /** The glasses hold the image, or update_engine read it all: they need no link to the phone's files any more. */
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
  /** The range the APK or system reader is waiting for. */
  stream?: {sha256?: unknown; need?: unknown; length?: unknown}
}

/** A range of the package the glasses wait for. */
type StreamNeed = {offset: number; length: number}

/** The range of package `sha256` that `body` (a `stream` state or an install's progress) asks for. */
function streamNeed(body: Record<string, unknown> | undefined, sha256: string): StreamNeed | null {
  if (!body || typeof body.need !== "number" || typeof body.length !== "number" || !(body.length > 0)) return null
  if ("sha256" in body && body.sha256 !== sha256) return null
  return {offset: body.need, length: body.length}
}

/** The step the check planned for the glasses' handlers, or null when it planned none. */
export function planLive2AsgStep(checked: OtaCheckCurrentGlassesResult, afterSystem = false): Live2AsgStep | null {
  if (!checked.manifestBody) return null
  const manifest = JSON.parse(checked.manifestBody) as VersionJson
  const patch = checked.mtkPatch
  if (!afterSystem && checked.updates.includes("mtk")) {
    if (!patch) throw new Error("The manifest has no Live 2 system image for this update")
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
  if (afterSystem || checked.updates.includes("apk")) {
    // The manifest's own field name; VersionInfo calls it downloadUrl.
    const app = manifest.sw5100_apps?.[ASG_PACKAGE] as (VersionInfo & {apkUrl?: string}) | undefined
    if (afterSystem && !app?.versionCode) return null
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

  // The factory ASG predates range transfers. Only its first system ZIP needs the phone server.
  const factory = step.component === "system" && (state.asg === 306000765 || state.asg === 306000767)
  const url = await run.prepare?.(factory ? "factory-system" : step.component)
  if (!run.isCurrent()) return
  const client = step.component === "client"
  let lastTransfer = Date.now()
  let received = 0
  let applied = 0
  const publishTransfer = () =>
    publish(
      "download",
      Math.min(99, Math.max(applied, Math.floor((received * 100) / step.size))),
      "in_progress",
      received,
    )
  /** Where the furthest range the glasses took ends. */
  let taken = 0
  let sending = false
  let pending: StreamNeed | null = null
  const send = (need: StreamNeed) => {
    if (!run.isCurrent() || need.offset < 0 || need.offset >= step.size) return
    // The reader may ask for the next range before the previous POST has returned.
    if (sending) {
      pending = need
      return
    }
    sending = true
    // A client is read in order: the glasses have what comes before the range they ask for, and no
    // more. A system's end is read first, so its bytes sent so far count whatever their offsets.
    let counted = 0
    if (client) taken = need.offset
    const length = Math.min(need.length, STREAM_RANGE_BYTES, step.size - need.offset)
    run
      .sendRange(step, need.offset, length, (sent) => {
        lastTransfer = Date.now()
        if (sent <= counted) return
        received = client
          ? Math.max(received, need.offset + sent)
          : Math.min(step.size, received + sent - counted)
        counted = sent
        publishTransfer()
      })
      .then(() => {
        lastTransfer = Date.now()
        taken = Math.max(taken, need.offset + length)
        // The Wi-Fi link goes once the install begins: only when the glasses took the last byte.
        if (client && taken === step.size && run.isCurrent()) publish("install", 0)
      })
      // The glasses ask again for what didn't arrive.
      .catch((error: unknown) =>
        console.warn(`[OTA_PROGRESS] Live 2 ${step.component} range ${need.offset} not sent`, error),
      )
      .finally(() => {
        sending = false
        const next = pending
        pending = null
        if (next && next.offset !== need.offset) send(next)
      })
  }

  publishTransfer()
  const image = {sha256: step.sha256, size: step.size}
  let body: Record<string, unknown> = client ? {...image, component: "client"} : image
  let releasing: Promise<void> | null = null
  const release = () => (releasing ??= run.releaseSource())
  if (factory) {
    if (!url) throw new Error("The phone is not serving the factory system update")
    const downloaded = await run.request("download", {...image, url}, SYSTEM_INSTALL_ANSWER_MS, ({bytes}) => {
      if (typeof bytes !== "number") return
      received = bytes
      publishTransfer()
    })
    if (!run.isCurrent()) return
    if (downloaded.file !== step.sha256) throw new Error("The glasses did not confirm the system ZIP")
    body = {file: downloaded.file}
    await release()
    if (!run.isCurrent()) return
    publish("install", 0)
  }
  const engine = (status: number, percent: number) => {
    if (factory && status === ENGINE_UPDATING) {
      publish("install", Math.min(99, percent))
    } else if (status === ENGINE_UPDATING) {
      if (percent > applied) lastTransfer = Date.now()
      applied = Math.max(applied, percent)
      publishTransfer()
    } else if (status === ENGINE_VERIFYING || status === ENGINE_FINALIZING) {
      // update_engine read the whole payload: the glasses need no more of the phone's files.
      void release()
      publish("install", Math.min(99, percent))
    }
  }
  // A system an earlier update staged keeps update_engine at status 6 until the glasses drop it,
  // once they have read this package's payload: only this install's own staging ends the stream.
  let applying = false
  let refused: string | undefined
  const install = () =>
    run
      .request("install", body, SYSTEM_INSTALL_ANSWER_MS, (progress) => {
        const need = streamNeed(progress, step.sha256)
        if (need) send(need)
        if (typeof progress.status === "number" && typeof progress.percent === "number")
          engine(progress.status, progress.percent)
      })
      .then(() => {
        applying = true
      })
      .catch((error: unknown) => {
        const code = errorCode(error)
        // No answer (the link dropped, or a long apply), or update_engine's own error: the state
        // read below decides. A system an earlier update staged is no obstacle: the glasses drop it
        // for the one they're asked to install.
        if (!code || TRANSPORT_FAILURES.includes(code) || code.startsWith("update_engine_error=")) return
        refused = code
      })
  void install()

  let idleSince: number | null = null
  let resumes = 0
  let resumedAt = Date.now()
  let linkRestarts = 0
  const restartLink = async (why: string) => {
    linkRestarts++
    console.log(
      `[OTA_PROGRESS] Live 2 ${step.component} ${why}: restarting the Wi-Fi link (${linkRestarts}/${LINK_RESTARTS})`,
    )
    await run.restartLink(step.component)
    lastTransfer = Date.now()
    idleSince = null
  }
  while (run.isCurrent()) {
    if (refused) {
      if (factory || refused !== STREAM_STALLED || linkRestarts >= LINK_RESTARTS)
        throw new Error(`The glasses couldn't install ${step.component} ${step.version}: ${refused}`)
      await restartLink(refused)
      if (!run.isCurrent()) return
      refused = undefined
      // A client starts over; a system goes on from what update_engine applied.
      if (client) received = taken = 0
      resumedAt = Date.now()
      void install()
    }
    if (client && Date.now() - lastTransfer > CLIENT_RESTART_MS)
      throw new Error(`The glasses did not start client ${step.version}`)
    let now: Live2State
    try {
      now = await readState()
    } catch {
      await sleep(UPDATE_POLL_MS)
      continue
    }
    if (!run.isCurrent()) return
    if (running(now) === step.version) {
      await release()
      publish("install", 100, "complete")
      return
    }
    const need = streamNeed(now.stream, step.sha256)
    // While a range waits for a link that is down, it is sending. Once the link is back and nothing is
    // on its way, a stream that stands still won't start again by itself.
    const clientTaken = client && taken >= step.size
    const streaming = client ? !clientTaken || linkRestarts === 0 : Number(now.engine?.status) === ENGINE_UPDATING
    const stallMs = clientTaken ? CLIENT_TAKEN_STALL_MS : STREAM_STALL_MS
    if (!factory && streaming && !sending && Date.now() - lastTransfer > stallMs) {
      if (linkRestarts >= LINK_RESTARTS) throw new Error(`The ${step.component} update stopped reaching the glasses`)
      await restartLink("stream stands still")
      continue
    }
    if (need) send(need)
    if (client) {
      // PackageInstaller replaces the process. Only the version reported after restart confirms success.
      if (running(now) !== running(state)) throw new Error(`The glasses still run client ${running(now)}`)
      await sleep(UPDATE_POLL_MS)
      continue
    }
    const status = Number(now.engine?.status)
    const lastError = Number(now.engine?.last_error ?? 0)
    if (status !== ENGINE_NEEDS_REBOOT && status !== ENGINE_IDLE) applying = true
    if (status === ENGINE_NEEDS_REBOOT && applying && !need) break
    if (lastError && Date.now() - resumedAt > RESUME_SETTLE_MS) {
      // A link down for longer than update_engine's retries: asked again, it resumes where it
      // stopped, from the bytes it already applied.
      if (factory || lastError !== ENGINE_TRANSFER_ERROR || resumes >= STREAM_RESUMES) {
        throw new Error(`The glasses' system install failed: update_engine_error=${lastError}`)
      }
      resumes++
      resumedAt = Date.now()
      console.log(`[OTA_PROGRESS] Live 2 system stream stopped (update_engine_error=${lastError}): resuming`)
      void install()
    }
    if (status === ENGINE_IDLE && !need && !sending && !lastError) {
      idleSince ??= Date.now()
      if (Date.now() - idleSince > ENGINE_IDLE_MS) throw new Error("The glasses' system install stopped")
    } else {
      idleSince = null
      if (status !== ENGINE_IDLE) engine(status, enginePercent(now.engine?.progress))
    }
    await sleep(UPDATE_POLL_MS)
  }
  if (!run.isCurrent()) return
  await release()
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
