/**
 * @fileoverview The glasses video streaming service: the glasses publish WebRTC to a
 * receiver on the phone, over the glasses Wi-Fi link.
 *
 * Every feature that takes the glasses' camera onto the phone streams through one of these: the
 * managed relay (live streams and the SDK's streaming endpoint) and Mentra Call. A feature brings
 * its own receiver, what the stream is for, and its own publisher request; the stream holds the
 * link, opens the receiver at the phone's address on it, tells the glasses to publish there and
 * waits for the first frame, then keeps that going:
 *
 * - The link went down: the glasses Wi-Fi service keeps trying to restore it. The stream waits
 *   up to three minutes, then fails and releases its hold. If the link comes back in time the
 *   stream reopens the receiver at the new address and publishes again.
 * - The media failed (the glasses' publisher stopped, the receiver failed): the consumer calls
 *   [GlassesStream.restart] and the stream rebuilds the receiver and the publisher.
 *
 * A rebuild that fails is tried again, a few times, before the stream gives up. Telling the glasses
 * to publish takes Bluetooth, which can drop while the link stays up: a rebuild then waits for the
 * glasses to come back, for up to three minutes, and that costs no attempt.
 * A photo can pause the publisher while the link and the receiver stay up.
 *
 * The stream knows nothing of the link's kind: the binding it gets from the service is the
 * phone's address and the glasses' address, whatever the radio.
 */

import {
  holdGlassesWifi,
  backgroundDelay,
  whenGlassesReady,
  type GlassesWifiHold,
  type GlassesWifiHoldOptions,
} from "@mentra/bluetooth-sdk/glasses-wifi"
import {PhotoPauseController} from "./PhotoPauseController"

export const GLASSES_STREAM_STEPS = ["link", "receiver", "publish", "frame"] as const
export type GlassesStreamStep = (typeof GLASSES_STREAM_STEPS)[number]

export type GlassesStreamPhase = "idle" | "starting" | "live" | "recovering" | "stopping" | "stopped" | "failed"

export type GlassesStreamStepStatus = "pending" | "running" | "done" | "failed"

export interface GlassesStreamStepState {
  step: GlassesStreamStep
  status: GlassesStreamStepStatus
  /** What the step last reported or produced. */
  detail?: string
  error?: string
  durationMs?: number
}

export interface GlassesStreamState {
  phase: GlassesStreamPhase
  steps: GlassesStreamStepState[]
  /** Bumped by every rebuild of the receiver and the publisher. */
  generation: number
  /** While the link is down: why, and when the stream gives up on it. */
  lost?: {reason: string; deadlineAt: number}
  /** Why the stream is rebuilding, while it is. */
  reason?: string
}

/** A failure, named by the step it happened at. `code` is the cause's own code, when it has one. */
export class GlassesStreamError extends Error {
  readonly code?: string
  constructor(
    readonly step: GlassesStreamStep,
    readonly cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause))
    this.name = "GlassesStreamError"
    const code = (cause as {code?: unknown} | null)?.code
    if (typeof code === "string") this.code = code
  }
}

export type StreamReport = (detail: string) => void

/** Where the glasses publish to: the consumer's WebRTC receiver on the phone. */
export interface StreamReceiver {
  /**
   * Open the receiver at the phone's address on the link, or open it again after [close]: a link
   * that came back can give the phone another address. Returns the URL the glasses publish to.
   */
  open(phoneAddress: string | undefined, report: StreamReport): Promise<string>
  /** Resolves on the first frame of this generation; without it, publishing is enough. */
  firstFrame?(report: StreamReport): Promise<void>
  /** Close it. Idempotent; called before every reopen and when the stream stops. */
  close(): Promise<void>
}

/** Tells the glasses to publish, and to stop. */
export interface GlassesPublisher {
  start(url: string, report: StreamReport): Promise<void>
  /** Idempotent. */
  stop(): Promise<void>
}

export interface GlassesStreamOptions {
  /** Who streams, for the logs and the link's holder list. */
  consumer: string
  receiver: StreamReceiver
  publisher: GlassesPublisher
  /** The link's `beforeJoin`: runs before the phone joins the glasses' hotspot. */
  beforeJoin?: GlassesWifiHoldOptions["beforeJoin"]
  /**
   * The consumer needs the phone's own internet (a call, a stream to the cloud): the link never
   * joins the glasses' hotspot when that would leave the phone with none.
   */
  needsPhoneInternet?: boolean
  /** Every transition, for a consumer that shows them. A listener that throws is ignored. */
  onState?: (state: GlassesStreamState) => void
  /** The stream gave up after it was live: the link ended, or every rebuild failed. */
  onFailed?: (error: Error) => void
  /** Fired when a photo pause hits its ceiling and the publisher starts again by itself. */
  onPhotoPauseExpired?: (pauseId: string) => void
  photoPauseCeilingMs?: number
}

export interface GlassesStreamDeps {
  /** The glasses Wi-Fi service's hold; tests pass a fake. */
  holdWifi?(options: GlassesWifiHoldOptions): Promise<GlassesWifiHold>
  /** The glasses' Bluetooth, which publishing needs; tests pass a fake. */
  whenGlassesReady?(signal: AbortSignal, timeoutMs: number): Promise<"ready" | "returned" | "away">
  backgroundDelay?(ms: number): Promise<void>
  sleep?(ms: number): Promise<void>
  now?(): number
}

/** Rebuilds without a healthy minute between them before the stream gives up; a lost link doesn't count. */
export const STREAM_REBUILD_ATTEMPTS = 3
/** A stream live this long has its rebuild count reset. */
export const STREAM_HEALTHY_MS = 60_000
const RESTORE_DEADLINE_MS = 3 * 60_000
const REBUILD_BACKOFF_MS = 1_000

class Cancelled extends Error {
  constructor() {
    super("The glasses stream was stopped")
    this.name = "Cancelled"
  }
}

export class GlassesStream {
  private phase: GlassesStreamPhase = "idle"
  private steps: GlassesStreamStepState[] = freshSteps()
  private generation = 0
  private hold: GlassesWifiHold | null = null
  private unsubscribe: (() => void) | null = null
  private url: string | null = null
  /** The receiver was asked to open, and hasn't closed since. */
  private receiving = false
  /** The glasses were asked to publish, and haven't been stopped since. */
  private publishing = false
  private reason: string | null = null
  private lost: {reason: string; deadlineAt: number} | null = null
  private readonly stopping = new AbortController()
  private operation: Promise<void> = Promise.resolve()
  private rebuilding = false
  private rebuildAgain: string | null = null
  /** A media failure reported while starting, rebuilt for once the start is live. */
  private restartAfterStart: string | null = null
  private attempts = 0
  private liveAt: number | null = null
  private stopped: Promise<void> | null = null
  private readonly photoPause: PhotoPauseController
  private readonly holdWifi: (options: GlassesWifiHoldOptions) => Promise<GlassesWifiHold>
  private readonly whenGlassesReady: (signal: AbortSignal, timeoutMs: number) => Promise<"ready" | "returned" | "away">
  private readonly backgroundDelay: typeof backgroundDelay
  private readonly sleep: (ms: number) => Promise<void>
  private readonly now: () => number

  constructor(
    private readonly options: GlassesStreamOptions,
    deps: GlassesStreamDeps = {},
  ) {
    this.holdWifi = deps.holdWifi ?? holdGlassesWifi
    this.whenGlassesReady = deps.whenGlassesReady ?? whenGlassesReady
    this.backgroundDelay = deps.backgroundDelay ?? backgroundDelay
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
    this.now = deps.now ?? Date.now
    this.photoPause = new PhotoPauseController({
      ceilingMs: options.photoPauseCeilingMs,
      onExpired: (pauseId) => options.onPhotoPauseExpired?.(pauseId),
      stopPublisher: () => options.publisher.stop(),
      startPublisher: async () => {
        if (this.phase === "live" && this.url) await options.publisher.start(this.url, () => undefined)
      },
    })
  }

  state(): GlassesStreamState {
    return {
      phase: this.phase,
      steps: this.steps.map((step) => ({...step})),
      generation: this.generation,
      ...(this.lost ? {lost: {...this.lost}} : {}),
      ...(this.phase === "recovering" && this.reason ? {reason: this.reason} : {}),
    }
  }

  /**
   * Hold the link, open the receiver, publish, and wait for the first frame. Rejects with a
   * [GlassesStreamError] naming the step that failed; what it took is the caller's to give back
   * with [stop], as for a stream that started.
   */
  start(): Promise<void> {
    if (this.phase !== "idle") return Promise.reject(new Error(`The glasses stream is already ${this.phase}`))
    this.phase = "starting"
    this.emit()
    const run = this.runStart()
    this.operation = run.catch(() => undefined)
    return run
  }

  private async runStart(): Promise<void> {
    try {
      await this.step("link", async (report) => {
        const hold = await this.holdWifi({
          consumer: this.options.consumer,
          signal: this.stopping.signal,
          beforeJoin: this.options.beforeJoin,
          needsPhoneInternet: this.options.needsPhoneInternet,
          report,
        })
        this.hold = hold
        this.checkpoint()
        this.unsubscribe = hold.onChange((event) => {
          if (event.type === "lost") this.onLost(event.reason)
          else this.lost = null
        })
        report(
          hold.binding.phoneIpv4 ? `Phone is ${hold.binding.phoneIpv4} on ${hold.binding.ssid}` : hold.binding.ssid,
        )
      })
      await this.build()
      this.becomeLive()
      const restart = this.restartAfterStart
      this.restartAfterStart = null
      if (restart !== null) this.scheduleRebuild(restart)
    } catch (error) {
      if (this.phase === "stopping" || this.phase === "stopped") throw error
      this.phase = "failed"
      this.emit()
      throw error
    }
  }

  /** The media failed: rebuild the receiver and the publisher. Joins a rebuild already running. */
  restart(reason: string): void {
    // A photo holds the publisher stopped on purpose: what its stop reports is no failure.
    if (this.photoPause.holding()) return
    // While the link is down, media fails because of it: the rebuild when the service restores the link covers it.
    if (this.lost) return
    // A failure while starting is kept: the stream rebuilds once the start has settled live.
    if (this.phase === "starting") this.restartAfterStart ??= reason
    if (this.phase !== "live" && this.phase !== "recovering") return
    this.scheduleRebuild(reason)
  }

  /** Whether the glasses' camera can serve a still while it streams: live, not paused or rebuilding. */
  stillCaptureReady(): boolean {
    return this.phase === "live" && !this.photoPause.holding() && !this.rebuilding
  }

  /** Stop the glasses' publisher for a photo; the link and the receiver stay up. */
  pausePublisher(): Promise<{pauseId: string}> {
    if (this.phase !== "live") return Promise.reject(new Error(`Cannot pause a glasses stream that is ${this.phase}`))
    return this.photoPause.pause()
  }

  /** A stale pause id does nothing; the current one starts the publisher again. */
  async resumePublisher(pauseId: string): Promise<void> {
    await this.photoPause.resume(pauseId)
  }

  /**
   * Stop publishing, close the receiver and give the link back. Rejects when the publisher or the
   * receiver would not stop, keeping the link and what is left; calling it again tries again.
   */
  stop(): Promise<void> {
    if (this.stopped) return this.stopped
    this.photoPause.cancel()
    this.phase = "stopping"
    this.stopping.abort()
    this.emit()
    const stopped = this.operation
      .catch(() => undefined)
      .then(() => this.teardown())
      .then(() => {
        this.phase = "stopped"
        this.emit()
      })
    this.stopped = stopped
    stopped.catch(() => {
      if (this.stopped === stopped) this.stopped = null
    })
    return stopped
  }

  private onLost(reason: string): void {
    if (this.lost || this.stopping.signal.aborted) return
    const loss = {reason, deadlineAt: this.now() + RESTORE_DEADLINE_MS}
    this.lost = loss
    // A previous loss may have recovered and a different one begun while this native wait ran.
    void this.backgroundDelay(RESTORE_DEADLINE_MS).then(() => {
      if (this.lost !== loss || this.stopping.signal.aborted) return
      this.stopping.abort()
      this.fail(new GlassesStreamError("link", new Error("Glasses Wi-Fi link ended: the glasses did not bring the link back")))
      // The owner may already be stopping in onFailed. Both paths share one teardown.
      void this.stop().catch((error) => console.warn("[GlassesStream] cleanup after link loss failed", error))
    })
    if (this.phase === "live" || this.phase === "recovering") this.scheduleRebuild(`Glasses Wi-Fi link lost: ${reason}`)
    else this.emit()
  }

  private scheduleRebuild(reason: string): void {
    if (this.rebuilding) {
      this.rebuildAgain = reason
      return
    }
    this.rebuilding = true
    this.reason = reason
    this.photoPause.cancel()
    this.phase = "recovering"
    this.emit()
    this.operation = this.runRebuilds(reason)
  }

  private async runRebuilds(reason: string): Promise<void> {
    let why: string | null = reason
    try {
      while (why !== null) {
        this.rebuildAgain = null
        if (this.liveAt !== null && this.now() - this.liveAt >= STREAM_HEALTHY_MS) this.attempts = 0
        this.liveAt = null
        console.log(`[GlassesStream] ${this.options.consumer} rebuilding: ${why}`)
        this.reason = why
        try {
          await this.closeMedia()
        } catch (error) {
          // What would not stop still holds the glasses or a port: a rebuild on top would fight it.
          this.fail(error instanceof Error ? error : new Error(String(error)))
          return
        }
        try {
          // A link that went down isn't the media failing: the service brings it back, and the
          // rebuild waits for it. Nor are glasses off Bluetooth, which can't be told to publish:
          // the rebuild waits for them as long. Every other rebuild counts, with a growing pause.
          if (!this.lost) {
            const glasses = await this.whenGlassesReady(this.stopping.signal, RESTORE_DEADLINE_MS).catch(
              (error: unknown) => {
                if (this.stopping.signal.aborted) throw new Cancelled()
                throw error
              },
            )
            if (glasses === "away") {
              this.fail(new GlassesStreamError("publish", new Error("The glasses did not come back on Bluetooth")))
              return
            }
            if (glasses === "ready") {
              if (this.attempts >= STREAM_REBUILD_ATTEMPTS) {
                this.fail(new Error(why))
                return
              }
              await this.sleep(REBUILD_BACKOFF_MS * 2 ** this.attempts++)
            }
          }
          this.checkpoint()
          await this.build()
          this.becomeLive()
          why = this.rebuildAgain
        } catch (error) {
          if (error instanceof Cancelled || this.stopping.signal.aborted) return
          // A failed wait cannot be repaired by rebuilding the media.
          if (error instanceof GlassesStreamError && error.step === "link") {
            this.fail(error)
            return
          }
          why = this.rebuildAgain ?? (error instanceof Error ? error.message : String(error))
        }
      }
    } finally {
      this.rebuilding = false
    }
  }

  /** Receiver, publisher, first frame, on the link as it is now (or once it is back). */
  private async build(): Promise<void> {
    const hold = this.hold
    if (!hold) throw new GlassesStreamError("link", new Error("The glasses Wi-Fi link is not held"))
    const fresh = this.phase === "recovering"
    if (fresh) this.generation++
    for (const step of GLASSES_STREAM_STEPS)
      if (step !== "link") this.patch(step, {status: "pending", error: undefined})
    let binding = hold.binding
    if (this.lost) {
      await this.step("link", async (report) => {
        report(`Waiting for the glasses Wi-Fi link to come back (${this.lost?.reason ?? ""})`)
        binding = await hold.ready(this.stopping.signal)
        report(binding.phoneIpv4 ? `Phone is ${binding.phoneIpv4} on ${binding.ssid}` : binding.ssid)
      })
    }
    const {receiver, publisher} = this.options
    await this.step("receiver", async (report) => {
      this.receiving = true
      this.url = await receiver.open(binding.phoneIpv4, report)
      // What failed before this receiver opened was the old media, which the rebuild replaced.
      this.rebuildAgain = null
      report(`Receiver ready at ${this.url}`)
    })
    await this.step("publish", async (report) => {
      this.checkpoint()
      this.publishing = true
      await publisher.start(this.url!, report)
    })
    await this.step("frame", async (report) => {
      if (receiver.firstFrame) await receiver.firstFrame(report)
    })
  }

  /** Stop the publisher and close the receiver, keeping the link. Rejects with what would not stop. */
  private async closeMedia(): Promise<void> {
    const failures: string[] = []
    this.url = null
    if (this.publishing) {
      await this.options.publisher.stop().then(
        () => (this.publishing = false),
        (error) => failures.push(`publisher: ${message(error)}`),
      )
    }
    if (this.receiving) {
      await this.options.receiver.close().then(
        () => (this.receiving = false),
        (error) => failures.push(`receiver: ${message(error)}`),
      )
    }
    if (failures.length) throw new Error(`The glasses stream would not stop: ${failures.join("; ")}`)
  }

  /** Everything, the link last: a publisher or receiver that would not stop keeps it held. */
  private async teardown(): Promise<void> {
    await this.closeMedia()
    this.unsubscribe?.()
    this.unsubscribe = null
    const hold = this.hold
    this.hold = null
    await hold?.release()
  }

  private becomeLive(): void {
    this.checkpoint()
    this.phase = "live"
    this.reason = null
    this.liveAt = this.now()
    this.emit()
  }

  private fail(error: Error): void {
    if (this.phase === "stopping" || this.phase === "stopped" || this.phase === "failed") return
    console.warn(`[GlassesStream] ${this.options.consumer} failed: ${error.message}`)
    this.phase = "failed"
    this.photoPause.cancel()
    this.emit()
    // The consumer decides what a failed stream means (a call ends, a live stream reports it) and
    // stops it; the link stays held until then, like every other resource of the stream.
    this.options.onFailed?.(error)
  }

  private checkpoint(): void {
    if (this.stopping.signal.aborted) throw new Cancelled()
  }

  private async step(step: GlassesStreamStep, run: (report: StreamReport) => Promise<void>): Promise<void> {
    this.checkpoint()
    const startedAt = this.now()
    this.patch(step, {status: "running", error: undefined})
    try {
      await run((detail) => {
        if (!this.stopping.signal.aborted) this.patch(step, {detail})
      })
      this.checkpoint()
    } catch (error) {
      if (error instanceof Cancelled || this.stopping.signal.aborted) throw new Cancelled()
      this.patch(step, {status: "failed", error: message(error), durationMs: this.now() - startedAt})
      throw error instanceof GlassesStreamError ? error : new GlassesStreamError(step, error)
    }
    this.patch(step, {status: "done", durationMs: this.now() - startedAt})
  }

  private patch(step: GlassesStreamStep, patch: Partial<GlassesStreamStepState>): void {
    this.steps = this.steps.map((entry) => (entry.step === step ? {...entry, ...patch} : entry))
    this.emit()
  }

  private emit(): void {
    try {
      this.options.onState?.(this.state())
    } catch (error) {
      console.warn("[GlassesStream] state listener threw", error)
    }
  }
}

function freshSteps(): GlassesStreamStepState[] {
  return GLASSES_STREAM_STEPS.map((step) => ({step, status: "pending"}))
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
