import BluetoothSdk from "@mentra/bluetooth-sdk/internal"
import type {FastLink, FastLinkOptions} from "@mentra/bluetooth-sdk/glasses-wifi"
import {GlassesStream, GlassesStreamError} from "./GlassesStream"
import type {StreamStartRequest, StreamStatusEvent} from "@mentra/bluetooth-sdk/internal"
import {pcmToBase64} from "../utils/pcmToBase64"

export interface RelayOptions {
  streamId: string
  ingestUrl: string
  video?: StreamStartRequest["video"]
  audio?: StreamStartRequest["audio"]
  captureAudio?: boolean
  sound?: boolean
  /** WHIP only: forward the glasses' encoded video untouched. RTMP and SRT always do. */
  videoPassthrough?: boolean
  /** Bearer token for an authenticated WHIP destination. */
  authToken?: string
}

interface NativeRelayEvent {
  attemptId: string
  state: string
  reason: string
}
interface NativeRelay {
  prepare(options: {
    attemptId: string
    ingestUrl: string
    /** The phone's address on the glasses network the glasses Wi-Fi service joined. */
    bindAddress?: string
    captureAudio: boolean
    videoPassthrough?: boolean
    authToken?: string
    audioTransport: "whip" | "ble-lc3" | "none"
    bitrate: number
  }): Promise<string>
  stop(attemptId: string): Promise<void>
  pushOutgoingPcm?(attemptId: string, base64: string, sampleRate: number, channels: number): boolean
  addListener(event: "onRelayState", listener: (event: NativeRelayEvent) => void): {remove(): void}
}

export interface RelayDependencies {
  native: NativeRelay
  /** Tests pass a fake glasses Wi-Fi service. */
  holdWifi?(options: FastLinkOptions): Promise<FastLink>
  startGlasses(request: StreamStartRequest): Promise<StreamStatusEvent | undefined>
  stopGlasses(): Promise<unknown>
  deferredStop(): void
  connected(): boolean
  sleep(ms: number): Promise<void>
  now(): number
  /** Present only on hosts that can pin and decode the glasses' BLE microphone, as ACS does. */
  microphone?: {
    acquire(): () => void
    subscribe(listener: (event: {pcm?: ArrayBuffer; sampleRate?: number; source?: string}) => void): {remove(): void}
  }
}

export interface Relay {
  start(): Promise<StreamStatusEvent | undefined>
  cancel(): void
  stop(): Promise<void>
  owns(streamId: string): boolean
  /** Returns true when the event belongs to the live attempt, so its narration can reach miniapps. */
  handleGlassesStatus(event: StreamStatusEvent): boolean
}

/**
 * Every stream to a destination: the glasses stream ([GlassesStream]) to the native relay on the
 * phone, which sends it on as WHIP, RTMP or SRT. Each rebuild is a new attempt id, for the native
 * relay and the glasses alike, so a late callback from an earlier one is ignored.
 */
export class StreamRelay implements Relay {
  private readonly stream: GlassesStream
  private cancelled = false
  private started = false
  private attempt = 0
  private attemptId: string | null = null
  /** The attempt being stopped on purpose: its stop and failure reports are no reason to rebuild. */
  private retiring: string | null = null
  /** The native relay of [attemptId] is preparing; cancel stops it rather than wait for it. */
  private preparing = false
  private prepareStop: Promise<void> | null = null
  private connectedId: string | null = null
  private startResult: StreamStatusEvent | undefined
  private listener: {remove(): void} | null = null
  private lc3 = false
  private releaseMic: (() => void) | null = null
  private micListener: {remove(): void} | null = null
  private stopping: Promise<void> | null = null

  constructor(
    private readonly options: RelayOptions,
    private readonly onStatus: (status: string, reason: string) => void,
    onFailure: (error: Error) => void,
    private readonly deps: RelayDependencies,
  ) {
    let wasLive = false
    this.stream = new GlassesStream(
      {
        consumer: "stream-relay",
        // The relay sends the glasses' video on to the cloud, over the phone's internet.
        needsPhoneInternet: true,
        receiver: {
          open: (phoneAddress) => this.openReceiver(phoneAddress),
          close: () => this.closeReceiver(),
        },
        publisher: {
          start: async (url) => {
            this.retiring = null
            const captureAudio = this.options.captureAudio !== false
            const video = videoForDestination(this.options)
            this.startResult = await this.deps.startGlasses({
              type: "start_stream",
              streamId: this.attemptId!,
              streamUrl: url,
              ice: {stun: ""},
              sound: this.options.sound ?? true,
              captureAudio: captureAudio && !this.lc3,
              ...(video !== undefined ? {video} : {}),
              ...(this.options.audio !== undefined ? {audio: this.options.audio} : {}),
            })
          },
          stop: async () => {
            // Its own stop acknowledgement is no failure: fence the attempt before stopping it.
            this.retiring = this.attemptId
            if (this.deps.connected()) await this.deps.stopGlasses()
            else this.deps.deferredStop()
          },
        },
        onState: (state) => {
          if (state.phase === "recovering" && wasLive) this.onStatus("reconnecting", state.reason ?? "")
          wasLive = state.phase === "live"
        },
        onFailed: (error) => {
          if (!this.cancelled) onFailure(error)
        },
      },
      {holdWifi: deps.holdWifi, sleep: deps.sleep, now: deps.now},
    )
  }

  start(): Promise<StreamStatusEvent | undefined> {
    if (this.started) return Promise.reject(new Error("Relay already started"))
    this.started = true
    this.listener = this.deps.native.addListener("onRelayState", (event) => {
      if (event.attemptId !== this.attemptId || event.attemptId === this.retiring || this.cancelled) return
      console.log("[Relay]", {attemptId: event.attemptId, state: event.state, reason: event.reason})
      if (event.state === "diagnostic") return
      if (event.state === "failed") this.stream.restart(event.reason)
      else if (event.state === "connected") {
        if (this.connectedId === event.attemptId) return
        this.connectedId = event.attemptId
        this.onStatus(this.attempt > 1 ? "reconnected" : "connected", event.reason)
      } else this.onStatus(event.state, event.reason)
    })
    // One microphone lease for the whole stream, taken before the link: a source conflict fails
    // here, before the glasses are asked for anything.
    const captureAudio = this.options.captureAudio !== false
    this.lc3 = captureAudio && !!this.deps.microphone && typeof this.deps.native.pushOutgoingPcm === "function"
    try {
      if (this.lc3) this.releaseMic = this.deps.microphone!.acquire()
    } catch (error) {
      return Promise.reject(error)
    }
    return this.stream.start().then(
      () => {
        if (this.cancelled) throw new Error("Relay cancelled")
        return this.startResult
      },
      (error) => {
        throw this.cancelled ? new Error("Relay cancelled") : error instanceof GlassesStreamError ? error.cause : error
      },
    )
  }

  cancel(): void {
    if (this.cancelled) return
    this.cancelled = true
    // Audio forwarding ends here. A missing stop acknowledgement can hold the video
    // link for a cleanup retry, but must never keep the glasses microphone running.
    this.releaseMic?.()
    this.releaseMic = null
    if (this.preparing && this.attemptId && !this.prepareStop) {
      this.prepareStop = this.deps.native.stop(this.attemptId)
      void this.prepareStop.catch(() => undefined) // closeReceiver awaits it and reports a failure.
    }
    void this.stream.stop().catch(() => undefined) // stop() reports a cleanup failure.
  }

  owns(streamId: string): boolean {
    return streamId.startsWith(`${this.options.streamId}-relay-`)
  }

  handleGlassesStatus(event: StreamStatusEvent): boolean {
    if (event.streamId !== this.attemptId || event.streamId === this.retiring || this.cancelled) return false
    if (event.status === "stopped" || event.terminal) {
      this.stream.restart("Glasses publisher stopped")
      return false
    }
    return true
  }

  stop(): Promise<void> {
    this.cancel()
    this.listener?.remove()
    this.listener = null
    this.stopping ??= this.stream.stop().finally(() => {
      this.stopping = null
    })
    return this.stopping
  }

  private async openReceiver(phoneAddress: string | undefined): Promise<string> {
    const id = `${this.options.streamId}-relay-${++this.attempt}`
    this.attemptId = id
    const captureAudio = this.options.captureAudio !== false
    this.preparing = true
    let url: string
    try {
      url = await this.deps.native.prepare({
        attemptId: id,
        ingestUrl: this.options.ingestUrl,
        bindAddress: phoneAddress,
        captureAudio,
        ...(this.options.videoPassthrough === true ? {videoPassthrough: true} : {}),
        ...(this.options.authToken ? {authToken: this.options.authToken} : {}),
        audioTransport: this.lc3 ? "ble-lc3" : captureAudio ? "whip" : "none",
        bitrate: this.options.video?.bitrate ?? 2_000_000,
      })
    } finally {
      this.preparing = false
    }
    if (this.cancelled) throw new Error("Relay cancelled")
    if (this.lc3) {
      let received = false
      this.micListener = this.deps.microphone!.subscribe((event) => {
        if (this.cancelled || this.attemptId !== id) return
        if (event.source !== "glasses") {
          this.stream.restart("Managed stream lost the glasses microphone")
          return
        }
        if (!event.pcm?.byteLength) return
        try {
          const accepted = this.deps.native.pushOutgoingPcm!(id, pcmToBase64(event.pcm), event.sampleRate ?? 16000, 1)
          if (accepted && !received) {
            received = true
            console.log("[Relay] First BLE LC3 audio frame", {
              attemptId: id,
              sampleRate: event.sampleRate ?? 16000,
            })
          }
        } catch (error) {
          this.stream.restart(asError(error).message)
        }
      })
    }
    return url
  }

  private async closeReceiver(): Promise<void> {
    this.micListener?.remove()
    this.micListener = null
    const id = this.attemptId
    if (!id) return
    this.retiring = id
    const pending = this.prepareStop
    this.prepareStop = null
    await (pending ?? this.deps.native.stop(id))
  }
}

/**
 * The video to ask the glasses for. An RTMP or SRT stream keeps one picture size from start to end,
 * since its receivers may never look at a second one, so there the glasses give up frame rate instead.
 * WHIP receivers follow size changes.
 */
function videoForDestination({ingestUrl, video}: RelayOptions): RelayOptions["video"] {
  if (!/^(rtmps?|srt):/i.test(ingestUrl)) return video
  return {...video, degradationPreference: video?.degradationPreference ?? "MAINTAIN_RESOLUTION"}
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

export function createStreamRelay(
  options: RelayOptions,
  onStatus: (status: string, reason: string) => void,
  onFailure: (error: Error) => void,
  connected: () => boolean,
  deferredStop: () => void,
  /** The coordinator's start, which applies the glasses' limits: the relay never starts them itself. */
  startGlasses: RelayDependencies["startGlasses"],
): Relay {
  const {requireNativeModule} = require("expo-modules-core") as typeof import("expo-modules-core")
  const {BgTimer} = require("../utils/timers") as typeof import("../utils/timers")
  const native = requireNativeModule<NativeRelay>("MentraGlassesMediaRelay")
  const {default: micSessionManager} = require("./MicSessionManager") as typeof import("./MicSessionManager")
  return new StreamRelay(options, onStatus, onFailure, {
    native,
    startGlasses,
    stopGlasses: () => BluetoothSdk.stopStream(),
    connected,
    deferredStop,
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => BgTimer.setTimeout(resolve, ms)),
    ...(typeof BluetoothSdk.setMicSourcePin === "function"
      ? {
          microphone: {
            acquire: () =>
              micSessionManager.acquire({
                owner: `engine:stream-relay:${options.streamId}`,
                source: "glasses",
                useCase: "livestream",
              }).release,
            subscribe: (listener) => BluetoothSdk.addListener("mic_pcm", listener),
          },
        }
      : {}),
  })
}
