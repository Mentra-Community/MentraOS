/**
 * @fileoverview A meeting's glasses video: the glasses stream ([GlassesStream]) to the meeting's
 * own WHIP receiver on the phone, the one the ACS join binds.
 *
 * The meeting is one consumer of the glasses video streaming service. It brings the receiver (the
 * ACS join, then a rebind of its listener for every rebuild) and the publisher request; the
 * stream owns the link, the order, the rebuilds and the photo pause.
 *
 * Miniapps read the stream's progress as the meeting state's `softap` checklist, whose five steps
 * and failure codes predate this service; [meetingVideoProgress] and [meetingJoinFailure] keep
 * them.
 */

import type {GlassesWifiHold, GlassesWifiHoldOptions} from "@mentra/bluetooth-sdk/glasses-wifi"
import {
  GlassesStream,
  GlassesStreamError,
  type GlassesStreamPhase,
  type GlassesStreamState,
  type StreamReport,
} from "./GlassesStream"

/** The checklist's steps, in order, as miniapps know them. */
export const MEETING_VIDEO_STEPS = ["hotspot", "scopedJoin", "acsJoin", "publish", "live"] as const
export type MeetingVideoStep = (typeof MEETING_VIDEO_STEPS)[number]

export interface MeetingVideoStepState {
  step: MeetingVideoStep
  status: "pending" | "running" | "done" | "failed"
  detail?: string
  error?: string
  durationMs?: number
}

/** The meeting state's `softap` field. */
export interface MeetingVideoProgress {
  traceId: string
  phase: "idle" | "starting" | "recovering" | "live" | "stopping" | "failed"
  steps: MeetingVideoStepState[]
  elapsedMs: number
  mediaGeneration: number
}

/** A join that failed, with the step and code miniapps show it by. */
export class MeetingJoinError extends Error {
  constructor(
    readonly step: MeetingVideoStep,
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = "MeetingJoinError"
  }
}

export function pendingMeetingVideoProgress(traceId: string): MeetingVideoProgress {
  return {
    traceId,
    phase: "starting",
    steps: MEETING_VIDEO_STEPS.map((step) => ({step, status: "pending"})),
    elapsedMs: 0,
    mediaGeneration: 0,
  }
}

const PHASES: Record<GlassesStreamPhase, MeetingVideoProgress["phase"]> = {
  idle: "idle",
  starting: "starting",
  live: "live",
  recovering: "recovering",
  stopping: "stopping",
  stopped: "idle",
  failed: "failed",
}

/** The stream's state as the meeting's five-step checklist: the link fills its first two rows. */
export function meetingVideoProgress(
  state: GlassesStreamState,
  context: {traceId: string; startedAt: number; preflight?: MeetingVideoStepState[]},
): MeetingVideoProgress {
  const byStep = new Map(state.steps.map((step) => [step.step, step]))
  const link = byStep.get("link")!
  const row = (step: MeetingVideoStep, from: (typeof state.steps)[number]): MeetingVideoStepState => {
    const preflight = context.preflight?.find((entry) => entry.step === step)
    const detail = from.detail ?? (from.status === "pending" ? preflight?.detail : undefined)
    return {
      step,
      status: from.status,
      ...(detail ? {detail} : {}),
      ...(from.error ? {error: from.error} : {}),
      ...(from.durationMs !== undefined ? {durationMs: from.durationMs} : {}),
    }
  }
  return {
    traceId: context.traceId,
    phase: PHASES[state.phase],
    steps: [
      row("hotspot", link),
      row("scopedJoin", link),
      row("acsJoin", byStep.get("receiver")!),
      row("publish", byStep.get("publish")!),
      row("live", byStep.get("frame")!),
    ],
    elapsedMs: Date.now() - context.startedAt,
    mediaGeneration: state.generation,
  }
}

/** A stream failure as the join's error: its checklist step and the code miniapps classify. */
export function meetingJoinFailure(error: unknown): MeetingJoinError {
  if (error instanceof MeetingJoinError) return error
  const message = error instanceof Error ? error.message : String(error)
  if (!(error instanceof GlassesStreamError)) {
    return new MeetingJoinError(
      "hotspot",
      error instanceof Error && error.name === "Cancelled" ? "CANCELLED" : "INTERNAL",
      message,
    )
  }
  switch (error.step) {
    case "link":
      return new MeetingJoinError("hotspot", error.code ?? "HOTSPOT_FAILED", message)
    case "receiver":
      return new MeetingJoinError("acsJoin", "ACS_JOIN_FAILED", message)
    case "publish":
      return new MeetingJoinError("publish", "PUBLISH_FAILED", message)
    case "frame":
      return new MeetingJoinError("live", "NO_FIRST_FRAME", message)
  }
}

export interface MeetingVideoDeps {
  /** Tests pass a fake glasses Wi-Fi service. */
  holdWifi?(options: GlassesWifiHoldOptions): Promise<GlassesWifiHold>
  /** Runs before the phone joins the glasses' hotspot, which takes its internet. */
  beforeJoin?: GlassesWifiHoldOptions["beforeJoin"]
  /** The ACS join, with its WHIP listener bound to [bindAddress]; resolves once it is bound. */
  joinMeeting(bindAddress: string | undefined, report: StreamReport): Promise<void>
  /** The bound listener's URL. */
  ingestUrl(): string | null
  /** Bind the standing meeting's listener again, e.g. at the phone's new address on the link. */
  rebindIngest(): Promise<string | null>
  firstFrame(fresh: boolean): Promise<void>
  /** Whether the wearer's voice comes over Bluetooth LC3, so the glasses publish video only. */
  glassesLc3Uplink(): boolean
  startPublishing(options: {
    streamUrl: string
    ice: {stun: string}
    traceId: string
    captureAudio: boolean
    video?: {width: number; height: number; fps: number; bitrate: number}
  }): Promise<unknown>
  stopPublishing(): Promise<void>
  /** The glasses' own stream status lines, for the checklist. */
  onGlassesStreamStatus?(listener: (status: string, detail?: string) => void): () => void
  sleep?(ms: number): Promise<void>
}

/**
 * The meeting's glasses stream. Its receiver joins the meeting the first time it opens and binds
 * the meeting's listener again on every rebuild, so the meeting stays up while the media hop is
 * rebuilt.
 */
export function createMeetingGlassesStream(args: {
  traceId: string
  video?: {width: number; height: number; fps: number; maxBitrateBps: number}
  deps: MeetingVideoDeps
  onState: (state: GlassesStreamState) => void
  onFailed: (error: Error) => void
  onPhotoPauseExpired: (pauseId: string) => void
}): GlassesStream {
  const {deps} = args
  let joined = false
  let generation = 0
  return new GlassesStream(
    {
      consumer: "mentra-call",
      beforeJoin: deps.beforeJoin,
      // Teams needs the phone's internet: never trade it for the glasses' video.
      needsPhoneInternet: true,
      receiver: {
        async open(phoneAddress, report) {
          generation++
          if (!joined) {
            report(phoneAddress ? `Opening the video receiver on ${phoneAddress}, then joining Teams` : "Joining Teams")
            await deps.joinMeeting(phoneAddress, report)
            joined = true
            const url = deps.ingestUrl()
            if (!url) throw new Error("the meeting reported no ingest URL")
            return url
          }
          report("Binding the video receiver again")
          const url = await deps.rebindIngest()
          if (!url) throw new Error("the meeting reported no ingest URL")
          return url
        },
        firstFrame: (report) => {
          report("Waiting for the first glasses video frame on this phone")
          return deps.firstFrame(generation > 1)
        },
        // The meeting's listener closes with the meeting, and a rebind replaces it.
        close: async () => undefined,
      },
      publisher: {
        async start(url, report) {
          const unsubscribe = deps.onGlassesStreamStatus?.((status, detail) => {
            if (status === "initializing") report("Glasses camera starting, posting its offer to the phone")
            else if (status === "streaming") report("Glasses are streaming to the phone")
            else if (status === "error" || status === "reconnecting") report(`Glasses reported: ${detail ?? status}`)
          })
          const lc3 = deps.glassesLc3Uplink()
          report(
            lc3
              ? "Publishing video only; the wearer's voice comes over Bluetooth"
              : "Publishing video and the glasses microphone",
          )
          try {
            await deps.startPublishing({
              streamUrl: url,
              ice: {stun: ""},
              traceId: args.traceId,
              captureAudio: !lc3,
              ...(args.video
                ? {
                    video: {
                      width: args.video.width,
                      height: args.video.height,
                      fps: args.video.fps,
                      bitrate: args.video.maxBitrateBps,
                    },
                  }
                : {}),
            })
          } finally {
            unsubscribe?.()
          }
        },
        stop: () => deps.stopPublishing(),
      },
      onState: args.onState,
      onFailed: args.onFailed,
      onPhotoPauseExpired: args.onPhotoPauseExpired,
    },
    {holdWifi: deps.holdWifi, sleep: deps.sleep},
  )
}
