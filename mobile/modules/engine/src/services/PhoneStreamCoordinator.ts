/**
 * PhoneStreamCoordinator — owns all local-miniapp streaming on the phone.
 *
 * Architecture:
 *   miniapp → SDK → LocalMiniappRuntime → coordinator
 *           coordinator → BluetoothSdk (BLE → glasses publisher)
 *           coordinator ↔ cloudStreamApi (managed only, cloud-v2 runtime provisioning)
 *           coordinator → status listeners → routed back to miniapp(s)
 *
 * Single-stream constraint:
 *   At most ONE stream is active across all miniapps. The exception is that
 *   multiple miniapps can subscribe to a single managed stream that's already
 *   running — Cloudflare muxes one ingest into many viewers, so subscribers
 *   share the same playback URLs. Refcounted; teardown happens when the last
 *   subscriber releases.
 *
 * Status routing:
 *   Glasses publisher status arrives over BLE as `stream_status` events with
 *   a `streamId`. The coordinator's `owns(streamId)` lookup lets MantleManager
 *   route phone-owned status events here (not to cloud). For managed streams,
 *   we additionally poll Cloudflare's live-input status every 5s to surface
 *   what the OTHER end of the pipe sees.
 *
 * Important: this is the ONLY place that mints `streamId`s for phone-owned
 * streams. We use a `phone-` prefix so they're trivially distinguishable from
 * cloud-minted managed-stream resource IDs in logs.
 *
 * BLE link loss is a SUSPENDED state, not a failure:
 *   ASG owns the ten-second phone/controller liveness deadline. The coordinator
 *   observes link suspension, retains cloud resources briefly for reconciliation,
 *   and never uses missing JavaScript heartbeats as evidence of publisher failure.
 *   An explicit stop that could not reach BLE is sent on the next reconnect.
 */

import BluetoothSdk from "@mentra/bluetooth-sdk/internal"
import type {StreamResolvedConfig, StreamStartRequest, StreamStatusEvent} from "@mentra/bluetooth-sdk/internal"
import {createStreamRelay, relaySendsSrt, type Relay} from "./StreamRelay"
import {isGlassesConnected} from "./GlassesReadiness"
import {phoneCameraFovCoordinator} from "./PhoneCameraFovCoordinator"
import {useGlassesStore} from "../stores/glasses"
import type {CameraCapabilities} from "../types"
import {DeviceTypes} from "../types/enums"
import {pairedGlassesCapabilities} from "./pairedGlasses"

import {BgTimer} from "../utils/timers"
import {withinLimit} from "../utils/withinLimit"
import {slimStreamStatusEvent, streamStatusSignature} from "./slimStreamStatus"
import {
  getManagedStreamStatus,
  provisionManagedStream,
  teardownManagedStream,
  type CloudflareStatus,
  type ProvisionResult,
  type RestreamDestinationInput,
} from "./cloudStreamApi"

/** One playback check: React Native's fetch has no limit of its own, and the attempts are only counted once it ends. */
const HLS_PROBE_TIMEOUT_MS = 10_000

/**
 * Default cadence + thresholds. Exposed via {@link CoordinatorTimings} so tests
 * can shorten them; production code should never override these.
 */
const DEFAULT_TIMINGS = {
  cloudflareStatusPollMs: 5_000,
  // During WHIP startup, probe quickly so readiness is not quantized to the
  // steady-state 5s monitoring cadence. The delay backs off on each miss.
  cloudflareStartupPollInitialMs: 500,
  // Cloudflare typically needs ~5-10s after first frame before HLS is live.
  hlsReadinessInitialDelayMs: 5_000,
  hlsReadinessPollMs: 2_000,
  hlsReadinessMaxAttempts: 30,
  // Allow ASG's ten-second stop plus a short delivery/reconciliation margin.
  glassesGraceMs: 15_000,
  // Consecutive Cloudflare "publisher disconnected" probes while suspended
  // before we conclude the glasses are off (not just out of BLE range).
  suspendedPublisherGoneProbes: 2,
} as const

type TimingConfig = {[K in keyof typeof DEFAULT_TIMINGS]: number}
export type CoordinatorTimings = Partial<TimingConfig>

/**
 * Where the coordinator learns whether the phone↔glasses BLE link is up.
 * Injected so tests can drive link transitions without the zustand store.
 */
export interface GlassesLinkSource {
  isConnected(): boolean
  /** Fires on every connected↔disconnected transition. */
  subscribe(listener: (connected: boolean) => void): () => void
}

const storeLinkSource: GlassesLinkSource = {
  isConnected: () => isGlassesConnected(useGlassesStore.getState().connection),
  subscribe: (listener) => useGlassesStore.subscribe((s) => isGlassesConnected(s.connection), listener),
}

/**
 * A stream request as the connected glasses should get it: a `video.bitrate` above the most they
 * hold for a whole call (`camera.video.maxBitrateBps`) is lowered to it. A request that names no
 * bitrate is left without one, so the glasses' own default applies. Glasses that report no limit
 * get the request unchanged.
 */
export function limitGlassesStream(
  request: StreamStartRequest,
  camera: CameraCapabilities | null | undefined,
): StreamStartRequest {
  const max = camera?.video?.maxBitrateBps
  const bitrate = request.video?.bitrate
  if (!max || bitrate === undefined || bitrate <= max) return request
  console.info("[STREAM] bitrate lowered to the glasses' limit", {requested: bitrate, limit: max})
  return {...request, video: {...request.video, bitrate: max}}
}


/** Reasons carried on coordinator-sourced `stream_status` fanouts for link events. */
export const LINK_STATUS = {
  suspended: "suspended",
  resumed: "resumed",
  reason: "glasses_disconnected",
} as const

export interface StartUnmanagedOptions {
  streamUrl: string
  video?: StreamStartRequest["video"]
  audio?: StreamStartRequest["audio"]
  sound?: boolean
  /** Optional Bearer token for WHIP Authorization (custom authenticated endpoints). */
  authToken?: string
  captureAudio?: boolean
  /**
   * ICE configuration for the glasses' publisher. SoftAP passes `{stun: ""}`, which puts the
   * glasses in host-only mode: there is no route from the hotspot to a STUN server, so a
   * configured one would only add doomed gathering to every call.
   */
  ice?: StreamStartRequest["ice"]
  /** Correlation id echoed by the glasses into their own logs. See softapTrace. */
  traceId?: string
}

export interface StartManagedOptions {
  restreamDestinations?: RestreamDestinationInput[]
  video?: StreamStartRequest["video"]
  audio?: StreamStartRequest["audio"]
  sound?: boolean
  /**
   * Ingest protocol preference — a real latency/durability trade on Cloudflare:
   *   - "srt" (default): SRT ingest -> LL-HLS playback (~10-20s glass-to-screen),
   *     with shareable HLS/DASH URLs and automatic recording.
   *   - "whip": WebRTC ingest -> WHEP playback (<1s glass-to-screen), but NO
   *     HLS/DASH playback and NO recording (Cloudflare limitation; the returned
   *     hlsUrl will serve 204 forever).
   *   - "rtmp": RTMPS ingest over TCP 443 -> HLS playback. Survives networks
   *     that drop WHIP/SRT UDP.
   */
  ingest?: "srt" | "whip" | "rtmp"
  /** When false, glasses skip encoding their mic for this WHIP session. */
  captureAudio?: boolean
  /**
   * WHIP relay only: forward the glasses' encoded video instead of decoding and re-encoding it.
   * Fixed for the life of the stream. A second caller joining a running stream cannot change it.
   */
  videoPassthrough?: boolean
}

export interface StreamPublisherStartResult {
  streamId: string
  status: string
  resolvedConfig?: StreamResolvedConfig
}

export interface ManagedStartResult extends StreamPublisherStartResult {
  liveInputId: string
  /** Playback mode this stream supports: "hls" (SRT/RTMP ingest — use hlsUrl/
   *  dashUrl, recording on) or "webrtc" (WHIP ingest — use webrtcUrl/WHEP,
   *  sub-second, no HLS, no recording). */
  mode: "hls" | "webrtc"
  hlsUrl: string
  dashUrl: string
  webrtcUrl?: string
}

export type StreamStatusUpdate = {
  streamId: string
  source: "glasses" | "cloudflare" | "coordinator"
  status: string
  data?: Record<string, unknown>
}

export type StatusSubscriber = (packageName: string, update: StreamStatusUpdate) => void

/** A managed relay whose decoded frames its owner may preview on the phone. */
export interface RelayPreviewSource {
  ownerPackage: string
  /** Stable for the life of the managed stream, across relay retries. A new stream gets a new id. */
  instanceId: string
}

const relayPreviewInstanceId = (streamId: string): string => `relay-${streamId}`

interface UnmanagedEntry {
  kind: "unmanaged"
  streamId: string
  packageName: string
  streamUrl: string
  /** Set for a stream to a destination; absent when the glasses publish to a receiver on this phone. */
  relay?: Relay
}

interface ManagedEntry {
  kind: "managed"
  streamId: string
  liveInputId: string
  ingestUrl: string
  /** Playback mode the chosen ingest supports: SRT/RTMP feed HLS; WHIP feeds
   *  only WHEP. Readiness is gated differently per mode. */
  mode: "hls" | "webrtc"
  hlsUrl: string
  dashUrl: string
  webrtcUrl?: string
  stopping?: boolean
  relay?: Relay
  relayConnected?: boolean
  relayConnectionRevision?: number
  publisherStart?: StreamPublisherStartResult
  subscribers: Set<string>
  /**
   * The package that provisioned this stream, for as long as it stays subscribed. Only it may
   * preview the relay's decoded frames. Set once at provision and cleared, never reassigned,
   * when that package unsubscribes: a later joiner does not inherit the picture.
   */
  previewOwner: string | null
  /** The relay forwards the glasses' encoded video, so the phone holds no decoded frame to show. */
  videoPassthrough: boolean
  hlsReady: boolean
  hlsReadyResolvers: Array<(result: ManagedStartResult) => void>
  hlsReadyRejecters: Array<(err: Error) => void>
  cloudflareTimer?: ReturnType<typeof BgTimer.setTimeout>
  hlsTimer?: ReturnType<typeof BgTimer.setInterval>
  hlsAttempts: number
  /** Cloudflare status probes made during this stream session. */
  cloudflareAttempts: number
  /** Wall-clock origin for end-to-end managed startup diagnostics. */
  startupStartedAtMs: number
}

type Entry = UnmanagedEntry | ManagedEntry

export class StreamConflictError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    /** Pipeline stage that failed (provision | command | publish | playback). */
    public readonly stage?: string,
    /** Transport in play at the failure (cloud-rest | ble | wifi). */
    public readonly transport?: string,
  ) {
    super(message)
    this.name = "StreamConflictError"
  }
}

interface SuspendedState {
  since: number
  graceTimer: ReturnType<typeof BgTimer.setTimeout>
  /** Consecutive Cloudflare probes that saw no publisher during this suspension. */
  publisherGoneProbes: number
}

export class PhoneStreamCoordinator {
  private current: Entry | null = null
  private statusSubscriber: StatusSubscriber | null = null
  private idCounter = 0
  private readonly timings: TimingConfig
  private readonly relayFactory: typeof createStreamRelay
  private readonly relaySendsSrt: () => boolean
  private readonly linkSource: GlassesLinkSource
  private readonly pendingCameraChanges: () => Promise<void>
  /** The connected glasses' camera, for the limits every stream request meets in [startGlasses]. */
  private readonly glassesCamera?: () => CameraCapabilities | null | undefined
  private unsubscribeLink: (() => void) | null = null
  /** Read-only observers of a relay preview source ending; see [onRelayPreviewReleased]. */
  private readonly relayPreviewReleasedListeners = new Set<(instanceId: string) => void>()
  private suspended: SuspendedState | null = null
  /**
   * A stream was torn down while the BLE link was down, so the glasses never
   * got `stopStream`. Sent on the next reconnect (if no new stream has claimed
   * the slot) so a publisher that outlived its input does not keep pushing
   * until its own watchdog fires. `generation` belongs to the publisher that
   * queued it; a later SoftAP media hop must not inherit this stop.
   */
  private pendingBleStop: {
    streamId: string
    generation: number
    discarded?: boolean
  } | null = null
  /** Bumped each time an unmanaged/managed publisher claims the slot. */
  private publisherGeneration = 0
  /**
   * Serializes state transitions (start, stop, teardown). Without it, a
   * second `start*` racing with the first can pass the `this.current === null`
   * pre-check while the first is still awaiting its provision/BLE work, and
   * end up provisioning two separate streams. A teardown racing with a start
   * can clear `current` mid-stop and let the start fire BLE writes that
   * collide with the in-flight stopStream.
   */
  private inFlight: Promise<void> = Promise.resolve()
  /** Drop identical stream_status fanouts within one session. */
  private lastFanoutSignature: string | null = null
  /** Send full resolvedConfig only once per stream session. */
  private resolvedConfigForwarded = false

  constructor(
    timings: CoordinatorTimings = {},
    deps: {
      linkSource?: GlassesLinkSource
      pendingCameraChanges?: () => Promise<void>
      relayFactory?: typeof createStreamRelay
      relaySendsSrt?: () => boolean
      glassesCamera?: () => CameraCapabilities | null | undefined
    } = {},
  ) {
    this.relayFactory = deps.relayFactory ?? createStreamRelay
    this.relaySendsSrt = deps.relaySendsSrt ?? relaySendsSrt
    this.timings = {...DEFAULT_TIMINGS, ...timings}
    this.linkSource = deps.linkSource ?? storeLinkSource
    this.pendingCameraChanges = deps.pendingCameraChanges ?? (() => phoneCameraFovCoordinator.whenSettled())
    this.glassesCamera = deps.glassesCamera
  }

  /**
   * Every glasses stream starts here, whoever asked: a miniapp's own stream, a managed stream, its
   * relay's attempts and a meeting's video. The one place a request meets the glasses' limits.
   */
  private startGlasses(request: StreamStartRequest): Promise<StreamStatusEvent | undefined> {
    const paired = pairedGlassesCapabilities()
    const limited = limitGlassesStream(request, this.glassesCamera ? this.glassesCamera() : paired.camera)
    const video = limited.video
    // Both relay and meeting streams terminate on the phone. Start Live 2 HD at the
    // measured 2 Mbps or its lower requested ceiling, leaving congestion control free to adapt.
    if (paired.modelName !== DeviceTypes.LIVE_2 || !video?.height || video.height < 720) {
      return BluetoothSdk.startStream(limited)
    }
    const startup = Math.max(2_000_000, video.minBitrateBps ?? 0)
    return BluetoothSdk.startStream({
      ...limited,
      video: {
        ...video,
        degradationPreference: video.degradationPreference ?? "MAINTAIN_RESOLUTION",
        ...(video.initialBitrateBps == null && video.bitrate != null && video.bitrate > 0
          ? {initialBitrateBps: Math.min(video.bitrate, startup)}
          : {}),
      },
    })
  }

  /**
   * Fail fast if glasses aren't connected — BEFORE provisioning. Without this a
   * managed start would create a provider live input, fail the BLE command, and
   * tear the input down again: a slow, billable no-op with a confusing error.
   */
  private assertGlassesConnected(): void {
    if (!this.linkSource.isConnected()) {
      throw new StreamConflictError("GLASSES_NOT_CONNECTED", "Glasses are not connected", "command", "ble")
    }
  }

  /** True while the active stream is parked on a dropped BLE link. */
  isSuspended(): boolean {
    return this.suspended !== null
  }

  /**
   * Run `work` under the transition lock. Each call awaits the previous
   * transition before re-evaluating preconditions, so e.g. two concurrent
   * `startManaged` calls are observed sequentially.
   */
  private async runExclusive<T>(work: () => Promise<T>): Promise<T> {
    const prev = this.inFlight
    let release!: () => void
    this.inFlight = new Promise<void>((r) => (release = r))
    try {
      await prev
      return await work()
    } finally {
      release()
    }
  }

  /**
   * Register the function that routes status updates to miniapps.
   * LocalMiniappRuntime wires this so updates become EVENT envelopes on the
   * `stream_status` stream for every subscribing miniapp.
   */
  setStatusSubscriber(cb: StatusSubscriber): void {
    this.statusSubscriber = cb
  }

  /**
   * True when a phone-owned stream currently uses this streamId. For managed
   * streams, all subscribers share the same streamId so a single equality
   * check covers the multi-subscriber case.
   */
  owns(streamId: string): boolean {
    return this.current !== null && (this.current.streamId === streamId || !!this.current.relay?.owns(streamId))
  }

  /**
   * The managed relay its owner may preview from frames the phone already decoded, or null.
   *
   * Every condition is about this stream as provisioned, never about who happens to be subscribed
   * now: it is a WHIP stream, so the phone relays it; the relay decodes rather than forwarding
   * encoded video; the package that provisioned it is still subscribed; and it is not being torn
   * down. A relay between retries still qualifies, because the stream id outlives its attempts.
   */
  relayPreviewSource(): RelayPreviewSource | null {
    const entry = this.current
    if (!entry || entry.kind !== "managed" || entry.stopping) return null
    if (entry.mode !== "webrtc" || !entry.relay || entry.videoPassthrough) return null
    const owner = entry.previewOwner
    if (!owner || !entry.subscribers.has(owner)) return null
    return {ownerPackage: owner, instanceId: relayPreviewInstanceId(entry.streamId)}
  }

  /**
   * Observe relay preview sources ending, by the id [relayPreviewSource] reported: the stream was
   * torn down, failed to start, or its owner unsubscribed. Observers cannot affect the stream:
   * their failures are swallowed here.
   */
  onRelayPreviewReleased(listener: (instanceId: string) => void): () => void {
    this.relayPreviewReleasedListeners.add(listener)
    return () => this.relayPreviewReleasedListeners.delete(listener)
  }

  /** End this stream as a preview source, once. Safe to call on every path that ends it. */
  private releaseRelayPreview(entry: ManagedEntry): void {
    if (entry.previewOwner === null) return
    entry.previewOwner = null
    if (entry.mode !== "webrtc" || entry.videoPassthrough) return
    const instanceId = relayPreviewInstanceId(entry.streamId)
    for (const listener of [...this.relayPreviewReleasedListeners]) {
      try {
        listener(instanceId)
      } catch (error) {
        console.warn("[STREAM] relay preview release observer failed", error)
      }
    }
  }

  /** Report-safe stream ownership snapshot for incident diagnostics. */
  getDiagnosticSnapshot(): Record<string, unknown> {
    if (!this.current) return {active: false, pendingBleStop: this.pendingBleStop?.streamId ?? null}
    const link = {
      suspended: this.suspended !== null,
      ...(this.suspended ? {suspendedForMs: Date.now() - this.suspended.since} : {}),
    }
    return this.current.kind === "managed"
      ? {
          active: true,
          kind: this.current.kind,
          streamId: this.current.streamId,
          subscribers: [...this.current.subscribers].sort(),
          previewOwner: this.current.previewOwner,
          relayPreview: this.relayPreviewSource() !== null,
          mode: this.current.mode,
          playbackReady: this.current.hlsReady,
          stopping: this.current.stopping === true,
          ...link,
        }
      : {
          active: true,
          kind: this.current.kind,
          streamId: this.current.streamId,
          ownerPackageName: this.current.packageName,
          ...link,
        }
  }

  /** A stream to the caller's own destination: the glasses stream to this phone, which sends it on. */
  startUnmanaged(packageName: string, opts: StartUnmanagedOptions): Promise<StreamPublisherStartResult> {
    return this.startUnmanagedEntry(packageName, opts, true)
  }

  /** The glasses publish to a receiver on this phone, such as Mentra Call's meeting listener. */
  publishToPhone(packageName: string, opts: StartUnmanagedOptions): Promise<StreamPublisherStartResult> {
    return this.startUnmanagedEntry(packageName, opts, false)
  }

  private async startUnmanagedEntry(
    packageName: string,
    opts: StartUnmanagedOptions,
    relayed: boolean,
  ): Promise<StreamPublisherStartResult> {
    // Pre-check the obvious-bad input before queueing — the lock is for
    // serializing state transitions, not for validating arguments.
    if (!opts.streamUrl || typeof opts.streamUrl !== "string") {
      throw new StreamConflictError("STREAM_URL_REQUIRED", "streamUrl is required")
    }
    this.assertGlassesConnected()
    // Capture before entering the stream queue: a later FOV release may itself
    // await stop(), and must not become a circular dependency of this start.
    const cameraReady = this.pendingCameraChanges()
    return this.runExclusive(async () => {
      await cameraReady
      this.assertGlassesConnected()
      await this.flushPendingBleStop()
      if (this.current) {
        throw new StreamConflictError(
          "STREAM_ALREADY_ACTIVE",
          `A ${this.current.kind} stream is already active. Stop it before starting a new one.`,
        )
      }

      const streamId = this.mintId("u")
      ++this.publisherGeneration
      const entry: UnmanagedEntry = {
        kind: "unmanaged",
        streamId,
        packageName,
        streamUrl: opts.streamUrl,
      }
      // Claim the slot BEFORE the BLE call so a concurrent caller waiting on
      // the lock sees the in-progress entry and rejects with the conflict.
      this.current = entry

      try {
        if (relayed) {
          entry.relay = this.createRelay(entry, opts.streamUrl, opts)
          const event = await entry.relay.start()
          this.startLifecycle(streamId)
          // The glasses report the relay attempt's id; the caller knows the stream's.
          return {...publisherStartResult(streamId, event), streamId}
        }
        const event = await this.startGlasses({
          type: "start_stream",
          streamUrl: opts.streamUrl,
          streamId,
          sound: opts.sound ?? true,
          // The native bridge rejects explicit `undefined` values ("Value is
          // undefined, expected an Object") — only include what was provided.
          ...(opts.video !== undefined ? {video: opts.video} : {}),
          ...(opts.audio !== undefined ? {audio: opts.audio} : {}),
          ...(opts.authToken ? {authToken: opts.authToken} : {}),
          ...(typeof opts.captureAudio === "boolean" ? {captureAudio: opts.captureAudio} : {}),
          ...(opts.ice !== undefined ? {ice: opts.ice} : {}),
          ...(opts.traceId ? {traceId: opts.traceId} : {}),
        })
        const result = publisherStartResult(streamId, event)
        this.startLifecycle(streamId)
        return result
      } catch (err) {
        if (entry.relay) await entry.relay.stop()
        else if (isRequestTimeout(err)) await this.stopTimedOutPublisher(streamId)
        this.current = null
        throw err
      }
    })
  }

  /** The relay that carries [entry] to [destination]. Its failure tears the stream down. */
  private createRelay(entry: Entry, destination: string, opts: StartManagedOptions & {authToken?: string}): Relay {
    const {streamId} = entry
    if (entry.kind === "managed") {
      entry.relayConnected = false
      entry.relayConnectionRevision = 0
    }
    return this.relayFactory(
      {
        streamId,
        ingestUrl: destination,
        ...(opts.video !== undefined ? {video: opts.video} : {}),
        ...(opts.audio !== undefined ? {audio: opts.audio} : {}),
        ...(opts.sound !== undefined ? {sound: opts.sound} : {}),
        ...(opts.captureAudio !== undefined ? {captureAudio: opts.captureAudio} : {}),
        ...(opts.videoPassthrough !== undefined ? {videoPassthrough: opts.videoPassthrough} : {}),
        ...(opts.authToken ? {authToken: opts.authToken} : {}),
      },
      (status, reason) => {
        if (this.current !== entry || (entry.kind === "managed" && entry.stopping)) return
        if (entry.kind === "managed") {
          const connected = status === "connected" || status === "reconnected"
          if (entry.relayConnected !== connected) {
            entry.relayConnected = connected
            entry.relayConnectionRevision = (entry.relayConnectionRevision ?? 0) + 1
          }
        }
        this.fanout({streamId, source: "coordinator", status, data: {reason, transport: "softap_relay"}})
      },
      (error) => {
        void this.runExclusive(async () => {
          if (this.current !== entry) return
          this.fanout({streamId, source: "coordinator", status: "error", data: {reason: error.message}})
          await this.teardownLocked("relay_failed")
        }).catch((cleanupError) => console.warn("[STREAM] relay cleanup failed", cleanupError))
      },
      () => this.linkSource.isConnected(),
      () => {
        this.pendingBleStop = {streamId, generation: this.publisherGeneration}
        this.attachLink()
      },
      (request) => this.startGlasses(request),
    )
  }

  async startManaged(packageName: string, opts: StartManagedOptions): Promise<ManagedStartResult> {
    const cameraReady = this.pendingCameraChanges()
    const startupStartedAtMs = Date.now()
    // streamId doesn't exist yet — it's minted a few lines below, once we
    // know this is a fresh provision rather than a join onto an existing one.
    console.info("[STREAM_STARTUP]", {
      stage: "requested",
      packageName,
      ingest: opts.ingest,
      elapsedMs: 0,
    })
    // Two-phase: the entry-claim runs under the transition lock; the wait for
    // HLS readiness happens AFTER the lock releases so a long warm-up doesn't
    // block subsequent start/stop transitions on this coordinator.
    this.assertGlassesConnected()
    type JoinDecision =
      | {kind: "join"; entry: ManagedEntry; immediate: ManagedStartResult | null}
      | {kind: "fresh"; entry: ManagedEntry}

    const decision = await this.runExclusive(async (): Promise<JoinDecision> => {
      await cameraReady
      this.assertGlassesConnected()
      await this.flushPendingBleStop()
      if (this.current && this.current.kind === "unmanaged") {
        throw new StreamConflictError(
          "STREAM_ALREADY_ACTIVE",
          "An unmanaged stream is already active. Stop it before starting a managed stream.",
        )
      }

      // Join an existing managed stream if one is already running.
      if (this.current && this.current.kind === "managed") {
        const existing = this.current
        if (existing.stopping)
          throw new StreamConflictError(
            "STREAM_CLEANUP_PENDING",
            "Previous stream cleanup has not completed; retry stop first",
          )
        if (opts.ingest !== undefined && (opts.ingest === "whip") !== (existing.mode === "webrtc")) {
          throw new StreamConflictError(
            "STREAM_MODE_CONFLICT",
            "Stop the existing stream before switching playback modes",
          )
        }
        // Restream destinations are immutable after provision — a second
        // caller trying to dictate destinations on an already-live stream
        // is a likely bug or a feature we don't yet support.
        if (opts.restreamDestinations && opts.restreamDestinations.length > 0) {
          throw new StreamConflictError(
            "STREAM_DESTINATIONS_LOCKED",
            "Restream destinations cannot be modified on an already-running managed stream.",
          )
        }
        existing.subscribers.add(packageName)
        const immediate: ManagedStartResult | null = existing.hlsReady ? managedStartResult(existing) : null
        return {kind: "join", entry: existing, immediate}
      }

      // Fresh provision — claim slot BEFORE awaiting Cloudflare so a
      // concurrent caller queued behind us sees a managed stream in flight
      // and joins instead of double-provisioning.
      const provision = await provisionManagedStream(opts.restreamDestinations)
      const streamId = this.mintId("m")
      ++this.publisherGeneration
      let ingestUrl: string
      try {
        ingestUrl = pickIngestUrl(provision, opts.ingest, this.relaySendsSrt())
      } catch (error) {
        await teardownManagedStream(provision.liveInputId).catch(() => undefined)
        throw error
      }
      const mode: ManagedEntry["mode"] = ingestUrl === provision.webrtcPublishUrl ? "webrtc" : "hls"

      const entry: ManagedEntry = {
        kind: "managed",
        streamId,
        liveInputId: provision.liveInputId,
        ingestUrl,
        mode,
        hlsUrl: provision.hlsUrl,
        dashUrl: provision.dashUrl,
        webrtcUrl: provision.webrtcUrl,
        subscribers: new Set([packageName]),
        previewOwner: packageName,
        videoPassthrough: opts.videoPassthrough === true,
        hlsReady: false,
        hlsReadyResolvers: [],
        hlsReadyRejecters: [],
        hlsAttempts: 0,
        cloudflareAttempts: 0,
        startupStartedAtMs,
      }
      this.current = entry

      console.info("[STREAM_STARTUP]", {
        streamId,
        stage: "provisioned",
        mode,
        elapsedMs: Date.now() - startupStartedAtMs,
      })

      try {
        entry.relay = this.createRelay(entry, ingestUrl, opts)
        const event = await entry.relay.start()
        entry.publisherStart = {...publisherStartResult(streamId, event), streamId}
        console.info("[STREAM_STARTUP]", {
          streamId,
          stage: "publisher_ready",
          mode,
          elapsedMs: Date.now() - startupStartedAtMs,
        })
      } catch (err) {
        entry.stopping = true
        this.releaseRelayPreview(entry)
        // Startup has not reached startLifecycle yet. Retain a link observer if
        // cleanup fails so a reconnect can drain the owned relay.
        this.attachLink()
        try {
          await entry.relay?.stop()
          this.current = null
          await this.flushPendingBleStop()
          this.detachLinkIfIdle()
        } catch (cleanupError) {
          console.warn("[STREAM] startup cleanup failed", cleanupError)
        } finally {
          // Preserve the startup failure even if cleanup fails, and do not hold
          // the transition lock while the remote cleanup request is pending.
          void teardownManagedStream(provision.liveInputId).catch((cleanupError) =>
            console.warn("[STREAM] teardownManagedStream failed:", cleanupError),
          )
        }
        throw err
      }

      this.startLifecycle(streamId)
      this.startCloudflareStatusPoll(entry)
      // hls mode: readiness = a real HLS manifest exists. webrtc mode: HLS
      // never materializes (Cloudflare WHIP limitation) — readiness resolves
      // once both the native uplink and Cloudflare report connected.
      if (entry.mode === "hls") {
        this.startHlsReadinessPoll(entry)
      }
      return {kind: "fresh", entry}
    })

    if (this.current !== decision.entry || decision.entry.stopping) {
      throw new Error("Stream stopped before playback readiness")
    }
    if (decision.kind === "join" && decision.immediate) {
      return decision.immediate
    }

    // The first Cloudflare probe runs immediately and can complete before the
    // transition lock releases. Avoid stranding this caller after readiness
    // resolvers have already been drained.
    if (decision.entry.hlsReady) {
      return managedStartResult(decision.entry)
    }

    // Wait for playback readiness OUTSIDE the lock — readiness can take ~10s
    // and we don't want to block other transitions for that long.
    return new Promise<ManagedStartResult>((resolve, reject) => {
      decision.entry.hlsReadyResolvers.push(resolve)
      decision.entry.hlsReadyRejecters.push(reject)
    })
  }

  async stop(packageName: string, streamId?: string): Promise<void> {
    // Cancel in-flight native preparation immediately; cleanup remains serialized below.
    const pending = this.current
    if (
      pending?.kind === "managed" &&
      (!streamId || pending.streamId === streamId) &&
      pending.subscribers.size === 1 &&
      pending.subscribers.has(packageName)
    )
      pending.relay?.cancel()
    await this.runExclusive(async () => {
      if (!this.current) return

      // If a streamId was passed but doesn't match, ignore — silent no-op
      // matches the cloud's tolerant behavior.
      if (streamId && this.current.streamId !== streamId) return

      if (this.current.kind === "managed") {
        const entry = this.current
        entry.subscribers.delete(packageName)
        // The provisioner leaving ends its preview even when the stream lives on for others.
        if (entry.previewOwner === packageName) this.releaseRelayPreview(entry)
        if (entry.subscribers.size > 0) {
          // Other miniapps still subscribed; keep the stream alive.
          return
        }
      } else if (this.current.packageName !== packageName) {
        // Unmanaged stream: only the owner can stop it.
        return
      }

      await this.teardownLocked("explicit_stop")
    })
  }

  /**
   * Drop a deferred BLE `stopStream` that belonged to a publisher that is gone.
   *
   * SoftAP recovery destroys generation N and rebuilds N+1. If failSuspended already
   * tore the publisher down after `glassesGraceMs`, `stop()` is a no-op but a pending
   * stop would still flush into the new hop on reconnect. Call this from SoftAP
   * `stopPublishing` so the deferred command dies with its generation.
   */
  discardPendingBleStop(): void {
    const pending = this.pendingBleStop
    if (!pending) return
    pending.discarded = true
    this.pendingBleStop = null
    this.detachLinkIfIdle()
  }

  /**
   * Called by MantleManager when a `stream_status` event arrives from glasses
   * and the registry says it's phone-owned.
   */
  handleGlassesStatus(event: StreamStatusEvent): void {
    if (!this.current) return
    if (this.current.relay) {
      const live = this.current.relay.handleGlassesStatus(event)
      // The relay owns the lifecycle: a glasses stop or terminal error is one attempt ending,
      // which the relay reports as `reconnecting` or `error`. Forward only the live attempt's
      // narration, under the streamId miniapps know.
      const attemptEnded = event.status === "stopped" || event.status === "reconnect_failed" || event.terminal === true
      if (live && !attemptEnded) this.fanoutGlassesStatus(this.current.streamId, event)
      return
    }
    if (event.streamId && event.streamId !== this.current.streamId) return

    this.fanoutGlassesStatus(this.current.streamId, event)

    // Glasses-reported TERMINAL states unwind the coordinator. Terminal means
    // the publisher gave up or stopped — NOT a transient `kind:"error"`: the
    // glasses publisher auto-recovers (error → reconnecting → reconnected),
    // and tearing down on the first hiccup deletes the live input out from
    // under a publisher that comes right back (it then retries into a dead
    // input forever). ASG explicitly marks terminal failures; serialize teardown
    // with any start/stop currently in flight.
    const isStopped =
      (event.kind === "lifecycle" && event.status === "stopped") ||
      (event.kind === "snapshot" && event.status === "stopped")
    const isGiveUp = event.kind === "reconnect" && event.status === "reconnect_failed"
    if (event.terminal === true || isGiveUp || isStopped) {
      const reason = isGiveUp ? "glasses_gave_up" : event.status === "error" ? "glasses_error" : "glasses_stopped"
      const targetStreamId = this.current.streamId
      this.requestTeardown(targetStreamId, reason, {sendBleStop: false})
    }
  }

  // ===========================================================================
  // BLE link suspension
  // ===========================================================================

  private attachLink(): void {
    if (this.unsubscribeLink) return
    this.unsubscribeLink = this.linkSource.subscribe((connected) => this.handleLinkChange(connected))
  }

  private detachLinkIfIdle(): void {
    if (this.current || this.pendingBleStop || !this.unsubscribeLink) return
    this.unsubscribeLink()
    this.unsubscribeLink = null
  }

  private handleLinkChange(connected: boolean): void {
    if (this.current?.kind === "managed" && this.current.stopping) {
      // A failed stop must not resume as a live stream. A disconnect lets the
      // relay release local resources and defer BLE cleanup; a reconnect lets
      // it retry cleanup that previously timed out. Both stay under the lock.
      this.requestTeardown(this.current.streamId, "cleanup_link_changed")
      return
    }
    if (connected) {
      if (this.current && this.suspended) {
        this.resumeLocked()
      } else if (!this.current && this.pendingBleStop) {
        void this.runExclusive(() => this.flushPendingBleStop()).catch((error) =>
          console.warn("[STREAM] deferred cleanup failed", error),
        )
      }
      return
    }
    if (this.current && !this.suspended) this.suspend()
  }

  private suspend(): void {
    const entry = this.current
    if (!entry) return
    const since = Date.now()
    const graceTimer = BgTimer.setTimeout(() => this.onGraceExpired(entry.streamId), this.timings.glassesGraceMs)
    this.suspended = {since, graceTimer, publisherGoneProbes: 0}
    console.warn("[STREAM] BLE link lost; stream suspended", {
      streamId: entry.streamId,
      graceMs: this.timings.glassesGraceMs,
    })
    this.fanout({
      streamId: entry.streamId,
      source: "coordinator",
      status: LINK_STATUS.suspended,
      data: {reason: LINK_STATUS.reason, graceMs: this.timings.glassesGraceMs, since},
    })
  }

  private resumeLocked(): void {
    const entry = this.current
    const suspended = this.suspended
    if (!entry || !suspended) return
    BgTimer.clearTimeout(suspended.graceTimer)
    this.suspended = null
    const suspendedMs = Date.now() - suspended.since
    console.info("[STREAM] BLE link back; stream resumed", {streamId: entry.streamId, suspendedMs})
    // A resumed session is a fresh status baseline for subscribers.
    this.lastFanoutSignature = null
    this.fanout({
      streamId: entry.streamId,
      source: "coordinator",
      status: LINK_STATUS.resumed,
      data: {reason: LINK_STATUS.reason, suspendedMs},
    })
  }

  private onGraceExpired(streamId: string): void {
    if (this.current?.streamId !== streamId || !this.suspended) return
    this.failSuspended(streamId, "glasses_disconnected", {publisherGone: false})
  }

  /**
   * End a suspended stream. `publisherGone` distinguishes "glasses are off and
   * Cloudflare confirms nothing is publishing" from "grace ran out with the
   * publisher possibly still alive" — miniapps word the two differently.
   */
  private failSuspended(streamId: string, reason: string, detail: {publisherGone: boolean}): void {
    this.fanout({
      streamId,
      source: "coordinator",
      status: "error",
      data: {reason: LINK_STATUS.reason, teardownReason: reason, ...detail},
    })
    this.requestTeardown(streamId, reason)
  }

  /** Event/timer failures have no awaiting caller; retain and report cleanup errors locally. */
  private requestTeardown(streamId: string, reason: string, options: {sendBleStop?: boolean} = {}): void {
    void this.runExclusive(async () => {
      if (this.current?.streamId !== streamId) return
      await this.teardownLocked(reason, options)
    }).catch((error) => {
      console.warn("[STREAM] cleanup failed", error)
      if (this.current?.streamId === streamId) {
        this.fanout({streamId, source: "coordinator", status: "error", data: {reason: "cleanup_failed"}})
      }
    })
  }

  /**
   * Stop the publisher of a start that timed out. The phone stopped waiting,
   * but the glasses may still be starting it or retrying it through their
   * reconnect backoff, holding the camera with nothing here tracking it. A stop
   * that cannot be sent now, or fails, stays deferred: it goes out on the next
   * reconnect, and every start flushes it before commanding a new publisher.
   */
  private async stopTimedOutPublisher(streamId: string): Promise<void> {
    if (this.linkSource.isConnected()) {
      try {
        await BluetoothSdk.stopStream()
        return
      } catch (err) {
        console.warn("[STREAM] stopStream after a start timeout failed; retrying it later:", err)
      }
    }
    this.pendingBleStop = {streamId, generation: this.publisherGeneration}
    this.attachLink()
  }

  private async flushPendingBleStop(): Promise<void> {
    const pending = this.pendingBleStop
    if (!pending || pending.discarded || this.current || !this.linkSource.isConnected()) return
    console.info("[STREAM] BLE link back; sending deferred stopStream", pending)
    await BluetoothSdk.stopStream()
    if (this.pendingBleStop === pending) this.pendingBleStop = null
    this.detachLinkIfIdle()
  }

  // ===========================================================================
  // Internal
  // ===========================================================================

  private mintId(prefix: "u" | "m"): string {
    this.idCounter += 1
    return `phone-${prefix}-${Date.now().toString(36)}-${this.idCounter}`
  }

  /** Observe link/status; native SDK and ASG own controller liveness. */
  private startLifecycle(_streamId: string): void {
    this.pendingBleStop = null
    this.attachLink()
  }

  private startCloudflareStatusPoll(entry: ManagedEntry): void {
    // Keep the existing ~60s readiness budget while decoupling it from probe
    // count. Startup probes begin immediately and back off to the normal 5s
    // monitoring cadence, so a just-connected publisher is noticed quickly
    // without increasing steady-state traffic.
    const connectTimeoutMs = Math.max(1, this.timings.hlsReadinessMaxAttempts * this.timings.hlsReadinessPollMs)
    const pollingStartedAtMs = Date.now()

    const scheduleNext = () => {
      if (this.current !== entry || entry.stopping) return
      const waitingForWebRtc = entry.mode === "webrtc" && !entry.hlsReady
      const elapsedMs = Date.now() - pollingStartedAtMs
      const remainingMs = Math.max(0, connectTimeoutMs - elapsedMs)
      const startupDelayMs = Math.min(
        this.timings.cloudflareStatusPollMs,
        this.timings.cloudflareStartupPollInitialMs * 2 ** Math.min(Math.max(0, entry.cloudflareAttempts - 1), 10),
      )
      const delayMs = waitingForWebRtc ? Math.min(startupDelayMs, remainingMs) : this.timings.cloudflareStatusPollMs
      entry.cloudflareTimer = BgTimer.setTimeout(() => void poll(), delayMs)
    }

    const poll = async () => {
      if (this.current !== entry || entry.stopping) return
      const requestStartedAtMs = Date.now()
      const relayRevision = entry.relayConnectionRevision
      let keepPolling = true
      entry.cloudflareAttempts += 1
      try {
        const status: CloudflareStatus = await getManagedStreamStatus(entry.liveInputId)
        if (this.current !== entry || entry.stopping) return
        console.debug("[STREAM_STARTUP]", {
          streamId: entry.streamId,
          stage: "cloudflare_probe",
          connected: status.isConnected,
          attempt: entry.cloudflareAttempts,
          requestMs: Date.now() - requestStartedAtMs,
          elapsedMs: Date.now() - entry.startupStartedAtMs,
        })
        this.fanout({
          streamId: entry.streamId,
          source: "cloudflare",
          status: status.isConnected ? "connected" : "disconnected",
          data: status as unknown as Record<string, unknown>,
        })
        // While the BLE link is down, Cloudflare is the only witness to the
        // publisher. Two consecutive "nobody is publishing" probes mean the
        // glasses are off, not merely out of Bluetooth range — stop waiting.
        if (this.suspended) {
          if (status.isConnected) {
            this.suspended.publisherGoneProbes = 0
          } else {
            this.suspended.publisherGoneProbes += 1
            if (this.suspended.publisherGoneProbes >= this.timings.suspendedPublisherGoneProbes) {
              this.failSuspended(entry.streamId, "glasses_disconnected_publisher_gone", {publisherGone: true})
              keepPolling = false
            }
          }
        }
        // Cloudflare can report connected after signaling, before ICE succeeds.
        // Require the native uplink too, and reject a cloud result spanning a retry.
        if (entry.mode === "webrtc" && !entry.hlsReady) {
          if (
            status.isConnected &&
            (!entry.relay || (entry.relayConnected && relayRevision === entry.relayConnectionRevision))
          ) {
            entry.hlsReady = true
            console.info("[STREAM_STARTUP]", {
              streamId: entry.streamId,
              stage: "playback_ready",
              mode: entry.mode,
              probes: entry.cloudflareAttempts,
              elapsedMs: Date.now() - entry.startupStartedAtMs,
            })
            const result = managedStartResult(entry)
            for (const r of entry.hlsReadyResolvers) r(result)
            entry.hlsReadyResolvers = []
            entry.hlsReadyRejecters = []
            this.fanout({
              streamId: entry.streamId,
              source: "coordinator",
              status: "webrtc_ready",
              data: result as unknown as Record<string, unknown>,
            })
          } else {
            if (Date.now() - pollingStartedAtMs >= connectTimeoutMs) {
              const err = new Error(`WebRTC ingest never reached Cloudflare after ${connectTimeoutMs}ms`)
              for (const reject of entry.hlsReadyRejecters) reject(err)
              entry.hlsReadyResolvers = []
              entry.hlsReadyRejecters = []
              this.fanout({
                streamId: entry.streamId,
                source: "coordinator",
                status: "error",
                data: {reason: "webrtc_not_connected"},
              })
              const targetStreamId = entry.streamId
              this.requestTeardown(targetStreamId, "webrtc_not_connected")
              keepPolling = false
            }
          }
        }
      } catch (err) {
        if (this.current !== entry || entry.stopping) return
        console.warn("[STREAM] cloudflare status poll failed:", err)
        if (entry.mode === "webrtc" && !entry.hlsReady && Date.now() - pollingStartedAtMs >= connectTimeoutMs) {
          const timeoutErr = new Error(`WebRTC ingest status could not be confirmed after ${connectTimeoutMs}ms`)
          for (const reject of entry.hlsReadyRejecters) reject(timeoutErr)
          entry.hlsReadyResolvers = []
          entry.hlsReadyRejecters = []
          const targetStreamId = entry.streamId
          this.requestTeardown(targetStreamId, "webrtc_status_unavailable")
          keepPolling = false
        }
      } finally {
        if (keepPolling) scheduleNext()
      }
    }

    // The glasses publisher has already reported streaming, so the first
    // status request is useful now. Most starts avoid the old blind 5s wait.
    void poll()
  }

  private startHlsReadinessPoll(entry: ManagedEntry): void {
    // Skip the first few seconds — Cloudflare doesn't have first-frame yet,
    // and the HEAD requests would all 404 and burn battery.
    const tick = async () => {
      if (this.current !== entry || entry.stopping) return
      entry.hlsAttempts += 1
      try {
        // Require a real manifest (200 with a body), not just res.ok — the
        // playback edge returns 204 No Content while the input has no
        // HLS-capable frames (e.g. WebRTC ingest), and 204 is "ok".
        const res = await withinLimit(
          fetch(entry.hlsUrl, {method: "HEAD"}),
          HLS_PROBE_TIMEOUT_MS,
          new Error("HLS manifest check timed out"),
        )
        if (this.current !== entry || entry.stopping) return
        if (res.status === 200) {
          entry.hlsReady = true
          console.info("[STREAM_STARTUP]", {
            streamId: entry.streamId,
            stage: "playback_ready",
            mode: entry.mode,
            probes: entry.hlsAttempts,
            elapsedMs: Date.now() - entry.startupStartedAtMs,
          })
          if (entry.hlsTimer) {
            BgTimer.clearInterval(entry.hlsTimer)
            entry.hlsTimer = undefined
          }
          const result = managedStartResult(entry)
          for (const r of entry.hlsReadyResolvers) r(result)
          entry.hlsReadyResolvers = []
          entry.hlsReadyRejecters = []
          this.fanout({
            streamId: entry.streamId,
            source: "coordinator",
            status: "hls_ready",
            data: result as unknown as Record<string, unknown>,
          })
          return
        }
      } catch {
        // 404 / network blip is expected while Cloudflare warms up.
      }
      if (entry.hlsAttempts >= this.timings.hlsReadinessMaxAttempts) {
        if (entry.hlsTimer) {
          BgTimer.clearInterval(entry.hlsTimer)
          entry.hlsTimer = undefined
        }
        const err = new Error(
          `HLS playback URL did not become ready after ${this.timings.hlsReadinessMaxAttempts} attempts`,
        )
        for (const reject of entry.hlsReadyRejecters) reject(err)
        entry.hlsReadyResolvers = []
        entry.hlsReadyRejecters = []
        this.fanout({
          streamId: entry.streamId,
          source: "coordinator",
          status: "error",
          data: {reason: "hls_not_ready"},
        })
        const targetStreamId = entry.streamId
        this.requestTeardown(targetStreamId, "hls_not_ready")
      }
    }
    BgTimer.setTimeout(() => {
      // Guard: stream may have been torn down during the initial delay.
      if (this.current !== entry || entry.stopping) return
      entry.hlsTimer = BgTimer.setInterval(tick, this.timings.hlsReadinessPollMs)
    }, this.timings.hlsReadinessInitialDelayMs)
  }

  /** Fan out a glasses publisher status, deduplicated, under the stream's public id. */
  private fanoutGlassesStatus(streamId: string, event: StreamStatusEvent): void {
    const includeResolvedConfig = !this.resolvedConfigForwarded && !!event.resolvedConfig
    if (includeResolvedConfig) this.resolvedConfigForwarded = true
    const slimData = slimStreamStatusEvent(event, {includeResolvedConfig})
    // A relay attempt has its own publisher id; miniapps only know the managed one.
    slimData.streamId = streamId
    const signature = streamStatusSignature(slimData)
    if (signature === this.lastFanoutSignature) return
    this.lastFanoutSignature = signature
    this.fanout({streamId, source: "glasses", status: event.status, data: slimData})
  }

  private fanout(update: StreamStatusUpdate): void {
    if (!this.current || !this.statusSubscriber) return
    const targets = this.current.kind === "managed" ? Array.from(this.current.subscribers) : [this.current.packageName]
    for (const pkg of targets) {
      try {
        this.statusSubscriber(pkg, update)
      } catch (err) {
        console.warn("[STREAM] statusSubscriber threw:", err)
      }
    }
  }

  /**
   * Run teardown of the currently-active stream. Caller must hold the
   * transition lock (see {@link runExclusive}). Keeps `this.current`
   * populated until BluetoothSdk.stopStream resolves so a concurrent caller
   * waiting on the lock can't claim the slot mid-stop and have its
   * startStream BLE write collide with our in-flight stopStream.
   */
  private async teardownLocked(reason: string, options: {sendBleStop?: boolean} = {}): Promise<void> {
    const entry = this.current
    if (!entry) return
    const sendBleStop = options.sendBleStop !== false

    this.lastFanoutSignature = null
    this.resolvedConfigForwarded = false

    if (this.suspended) {
      BgTimer.clearTimeout(this.suspended.graceTimer)
      this.suspended = null
    }

    // With the link down a BLE write can only fail (and hold the transition
    // lock for the native timeout). Defer it to the next reconnect instead.
    const linkUp = this.linkSource.isConnected()
    if (sendBleStop && !linkUp) {
      this.pendingBleStop = {streamId: entry.streamId, generation: this.publisherGeneration}
      console.warn("[STREAM] BLE link down during teardown; stopStream deferred", {
        streamId: entry.streamId,
        reason,
      })
    }

    if (entry.kind === "managed") {
      entry.stopping = true
      this.releaseRelayPreview(entry)
      if (entry.cloudflareTimer) BgTimer.clearTimeout(entry.cloudflareTimer)
      if (entry.hlsTimer) BgTimer.clearInterval(entry.hlsTimer)
      // Reject any still-pending HLS readiness waiters.
      const pendingErr = new Error(`Stream torn down: ${reason}`)
      for (const reject of entry.hlsReadyRejecters) reject(pendingErr)
      entry.hlsReadyResolvers = []
      entry.hlsReadyRejecters = []
    }

    // Relay stop owns the BLE publisher, native peers and its Wi-Fi hold. Keep the entry on failure
    // so another start cannot acquire resources whose teardown has not been confirmed.
    if (entry.relay) await entry.relay.stop()
    try {
      if (sendBleStop && linkUp && !entry.relay) {
        await BluetoothSdk.stopStream()
      }
    } catch (err) {
      console.warn("[STREAM] BluetoothSdk.stopStream failed:", err)
    } finally {
      // Release the slot AFTER the BLE stop finished, so the next start can
      // safely write its own start_stream without colliding with ours.
      // Only clear if we're still the active entry (defensive — runExclusive
      // serializes us, so this should always be true).
      if (this.current === entry) this.current = null
      if (entry.kind === "managed") {
        // Start remote cleanup only after the publisher has stopped, but do not
        // hold the local transition lock on an unbounded network request. The
        // runtime's durable cleanup queue owns retries if this request fails or
        // the app exits before Cloudflare finishes finalizing the recording.
        void teardownManagedStream(entry.liveInputId).catch((err) => {
          console.warn("[STREAM] teardownManagedStream failed:", err)
        })
      }
      // BLE can recover while native cleanup is draining; no second link event is required.
      await this.flushPendingBleStop()
      this.detachLinkIfIdle()
    }
  }
}

/** The native SDK's code for a request the glasses never answered. */
function isRequestTimeout(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as {code?: unknown}).code === "request_timeout"
}

function pickIngestUrl(p: ProvisionResult, preference: "srt" | "whip" | "rtmp" | undefined, sendsSrt: boolean): string {
  // Glasses' StreamCommandHandler detects protocol from URL prefix.
  //
  // Default priority: SRT > RTMP. WHIP is explicit. SRT first: Cloudflare's WebRTC (WHIP)
  // ingest does NOT feed HLS/DASH playback or recording — a WHIP-ingested
  // managed stream reports "connected" while its hlsUrl serves 204 forever,
  // which breaks the managed contract (subscribers share HLS playback). SRT
  // also survives office firewalls that kill RTMPS:443 mid-handshake.
  //
  // "whip" preference flips the trade: sub-second WHEP playback for
  // live-monitor use cases, accepting no HLS and no recording.
  // "rtmp" prefers TCP 443 ingest so networks that drop WHIP/SRT UDP still
  // get HLS playback. Callers must request it explicitly; WHIP starts do not
  // fall back to RTMP.
  //
  // A phone whose relay can't send SRT (iPhone, for now) takes RTMPS, which feeds the same HLS.
  //
  // Throw if none resolved so the caller's Promise rejects with a clear
  // message rather than the glasses' "unknown protocol" error.
  const srt = sendsSrt ? p.srtUrl : undefined
  const url = preference === "whip" ? p.webrtcPublishUrl : preference === "rtmp" ? p.rtmpUrl || srt : srt || p.rtmpUrl
  if (!url) {
    throw new Error("Cloudflare provision returned no usable ingest URL")
  }
  return url
}

function publisherStartResult(streamId: string, event?: StreamStatusEvent): StreamPublisherStartResult {
  return {
    streamId: event?.streamId || streamId,
    status: event?.status ?? "streaming",
    ...(event?.resolvedConfig ? {resolvedConfig: event.resolvedConfig} : {}),
  }
}

function managedStartResult(entry: ManagedEntry): ManagedStartResult {
  const publisher = entry.publisherStart ?? publisherStartResult(entry.streamId)
  return {
    ...publisher,
    streamId: entry.streamId,
    liveInputId: entry.liveInputId,
    mode: entry.mode,
    hlsUrl: entry.hlsUrl,
    dashUrl: entry.dashUrl,
    webrtcUrl: entry.webrtcUrl,
  }
}

// Singleton — coordinator's single-stream constraint is process-wide.
export const phoneStreamCoordinator = new PhoneStreamCoordinator()
