/**
 * Mentra Live 2's system or client update, run by the phone over the glasses' update handlers
 * (asg_client docs/features/update-protocol.md; spec design_docs/hardware/live-2/ota/spec.md).
 * The glasses only hold, validate and install an image; this decides every step from what they
 * report, so a reconnect, a restart or a power cut needs no memory of how far it got.
 *
 * One run updates one component: the check plans the system, whose image carries its client,
 * or the client alone once the system is current, beside the BES (phoneBesBleOta).
 */
import type {OtaStatus} from "@mentra/bluetooth-sdk"
import type {OtaCheckCurrentGlassesResult, VersionInfo, VersionJson} from "./OtaUpdateCheckService"

export const PHONE_ASG_SESSION_ID = "phone-asg-update"

const ASG_PACKAGE = "com.mentra.asg_client"
/** How long a request waits for its answer before the run asks again. */
export const UPDATE_ANSWER_MS = 8_000
/** How often the run reads the glasses' status while nothing arrives (bytes arriving push nothing). */
export const UPDATE_POLL_MS = 3_000
/** How long a staged system may still answer as staged after the reboot request before it's sent again. */
export const UPDATE_REBOOT_RETRY_MS = 60_000
/** Installs of one image the run asks for before it gives up. */
const MAX_INSTALLS = 2

export type Live2AsgStep = {
  component: "system" | "client"
  /** What the component's `running` reads once the step took. */
  version: string
  /** The `target` of `update_offer`. */
  target: Record<string, unknown>
  sha256: string
  size: number
  /** The image as the manifest gives it; the run may serve it from the phone instead. */
  url: string
}

/** The update handlers' channel: one request at a time, and every status the glasses send. */
export type UpdateChannel = {
  send(request: Record<string, unknown>): Promise<boolean>
  onStatus(listener: (status: Record<string, unknown>) => void): {remove(): void}
}

export type Live2AsgRun = {
  channel: UpdateChannel
  /** Where the glasses fetch the image now; waits for the link when it has to. */
  sourceUrl(step: Live2AsgStep): Promise<string>
  /** The glasses hold a validated image: they need no link to the phone's files any more. */
  releaseSource(): Promise<void>
  /** Progress, as the glasses' own ota_status would show it. */
  publish(status: OtaStatus): void
  /** False once another attempt or other glasses own the update. */
  isCurrent(): boolean
}

type ComponentStatus = {
  running?: unknown
  progress?: unknown
  received?: unknown
  receipt?: {
    state?: string
    held?: boolean
    reason?: string
    target?: {sha256?: string}
  } | null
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
    const target: Record<string, unknown> = {version: patch.end_firmware, sha256, size}
    if (typeof raw.start_firmware === "string" && raw.start_firmware) target.start_version = raw.start_firmware
    if (typeof raw.post_timestamp === "number") target.post_timestamp = raw.post_timestamp
    return {component: "system", version: patch.end_firmware, target, sha256, size, url: patch.url}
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
      target: {version_code: app.versionCode, sha256, size},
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
  let next = 0
  let latest: Record<string, unknown> | null = null
  let wake: (() => void) | null = null
  const answers = new Map<string, (status: Record<string, unknown> | null) => void>()
  const subscription = run.channel.onStatus((status) => {
    const id = status.request_id
    const answer = typeof id === "string" ? answers.get(id) : undefined
    if (answer) answer(status)
    else latest = status
    wake?.()
  })

  /** The answer to a request, or null when none came (the glasses are away or restarting). */
  const ask = async (type: string, body: Record<string, unknown> = {}): Promise<Record<string, unknown> | null> => {
    const id = `phone-${++next}`
    const answer = new Promise<Record<string, unknown> | null>((resolve) => {
      const timer = setTimeout(() => answers.get(id)?.(null), UPDATE_ANSWER_MS)
      answers.set(id, (status) => {
        clearTimeout(timer)
        answers.delete(id)
        resolve(status)
      })
    })
    const sent = await run.channel.send({type, v: 1, request_id: id, ...body}).catch(() => false)
    if (!sent) answers.get(id)?.(null)
    return answer
  }

  /** The next status the glasses push, or null after `ms`. */
  const pushed = (ms: number) =>
    new Promise<Record<string, unknown> | null>((resolve) => {
      const take = () => {
        const status = latest
        latest = null
        return status
      }
      if (latest) {
        resolve(take())
        return
      }
      const timer = setTimeout(() => {
        wake = null
        resolve(null)
      }, ms)
      wake = () => {
        clearTimeout(timer)
        wake = null
        resolve(take())
      }
    })

  const stepType = step.component === "system" ? "mtk" : "apk"
  const publish = (
    phase: OtaStatus["phase"],
    percent: number,
    status: OtaStatus["status"] = "in_progress",
    bytesDownloaded?: number,
  ) =>
    run.publish({
      sessionId: PHONE_ASG_SESSION_ID,
      totalSteps: 1,
      currentStep: 1,
      stepType,
      phase,
      stepPercent: percent,
      overallPercent: percent,
      status,
      // Bytes arriving are the transfer's liveness, whatever the rounded percent shows.
      ...(bytesDownloaded !== undefined ? {bytesDownloaded} : {}),
    })

  let offers = 0
  let installs = 0
  let rebootSentAt: number | null = null
  try {
    let status: Record<string, unknown> | null = null
    while (run.isCurrent()) {
      status = status ?? (await ask("update_status_request"))
      if (!run.isCurrent()) return
      const component = (status?.components as Record<string, ComponentStatus> | undefined)?.[step.component]
      if (!status || !component) {
        if (status) throw new Error(`The glasses have no ${step.component} update handler`)
        status = await pushed(UPDATE_POLL_MS)
        continue
      }
      status = null
      if (String(component.running) === step.version) {
        publish("install", 100, "complete")
        return
      }
      const receipt = component.receipt
      const state = receipt?.target?.sha256 === step.sha256 ? receipt.state : undefined
      if (!state || (state === "failed" && !receipt?.held)) {
        if (rebootSentAt !== null)
          throw new Error(`The glasses restarted without running ${step.component} ${step.version}`)
        if (offers > 0 && state) {
          throw new Error(`The glasses couldn't take the ${step.component} image: ${receipt?.reason ?? "failed"}`)
        }
        const url = await run.sourceUrl(step)
        if (!run.isCurrent()) return
        const answer = await ask("update_offer", {component: step.component, target: step.target, source: {url}})
        if (answer?.error) throw new Error(`The glasses refused the ${step.component} image: ${String(answer.error)}`)
        offers++
        publish("download", 0)
        status = answer
        continue
      }
      switch (state) {
        case "receiving":
        case "received": {
          const received = typeof component.received === "number" ? component.received : 0
          publish(
            "download",
            state === "received" ? 100 : Math.min(99, Math.floor((received * 100) / step.size)),
            "in_progress",
            received,
          )
          status = await pushed(UPDATE_POLL_MS)
          break
        }
        case "validated":
        case "failed": {
          if (installs >= MAX_INSTALLS) {
            throw new Error(`The glasses couldn't install the ${step.component} image: ${receipt?.reason ?? "failed"}`)
          }
          // Everything the glasses need is on them: the link goes before the install restarts them.
          await run.releaseSource()
          if (!run.isCurrent()) return
          const answer = await ask("update_install", {component: step.component, sha256: step.sha256})
          if (answer?.error && answer.error !== "installing") {
            throw new Error(`The glasses refused to install the ${step.component} image: ${String(answer.error)}`)
          }
          installs++
          publish("install", 0)
          status = answer
          break
        }
        case "installing": {
          const progress = typeof component.progress === "number" ? component.progress : 0
          publish("install", Math.min(99, progress))
          status = await pushed(UPDATE_POLL_MS)
          break
        }
        case "staged": {
          publish("install", 100)
          // A staged answer a minute after the request means the reboot never happened (its
          // request was lost); while the glasses reboot, they don't answer at all.
          if (rebootSentAt === null || Date.now() - rebootSentAt >= UPDATE_REBOOT_RETRY_MS) {
            await run.releaseSource()
            if (!run.isCurrent()) return
            // Its answer may not make it out before the glasses go down.
            await ask("update_reboot")
            rebootSentAt = Date.now()
          }
          status = await pushed(UPDATE_POLL_MS)
          break
        }
        case "installed":
          throw new Error(
            `The glasses installed ${step.component} ${step.version} but run ${String(component.running)}`,
          )
        default:
          status = await pushed(UPDATE_POLL_MS)
      }
    }
  } finally {
    subscription.remove()
    for (const answer of [...answers.values()]) answer(null)
  }
}
