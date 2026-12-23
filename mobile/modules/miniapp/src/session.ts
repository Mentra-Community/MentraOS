/**
 * @fileoverview MiniappSession — central session object for a local miniapp.
 *
 * Owns the transport, the request/response correlation map, the readiness queue,
 * the PONG auto-reply, the visibility state, and all per-module instances.
 *
 * Lifecycle:
 *   const session = new MiniappSession()
 *   await session.connect()          // sends CONNECT, resolves on CONNECT_ACK
 *   session.display.render([...])
 *   ...
 *   session.disconnect()
 */

import {EventEmitter} from "eventemitter3"

import {makeRequestId, MiniappEnvelope, parseEnvelope, serializeEnvelope} from "./envelope"
import {getMentraOSGlobals, MiniappColorScheme} from "./globals"
import type {CameraCapabilities} from "./hardware"
import {needsNewerMentraApp} from "./needsNewerApp"
import {MiniappErrorCode, MiniappRequestType, MiniappResponseType} from "./protocol"

import {createTransport, CreateTransportOptions} from "./transport/auto"
import {Transport} from "./transport/types"
import {CameraModule} from "./modules/camera"
import {LinkModule} from "./modules/link"
import {AuthModule} from "./modules/auth"
import {CloudModule} from "./modules/cloud"
import {ConfigurationModule, type ConfigurationSource} from "./modules/configuration"
import {DashboardAPI} from "./modules/dashboard"
import {DisplayManager} from "./modules/display"
import {EventManager, type TranscriptionEventRoute, type UnsubscribeFn} from "./modules/events"
import {isTranscriptionLanguage, type TranscriptionLanguage} from "./modules/languages"
import type {SpeechProcessingOptions} from "./modules/speechProcessing"
import {GlassesModule} from "./modules/glasses"
import {HeadingModule} from "./modules/heading"
import {ImuModule} from "./modules/imu"
import {InputModule} from "./modules/input"
import {LedModule} from "./modules/led"
import {LocationModule} from "./modules/location"
import {MicModule} from "./modules/mic"
import {NavigationModule} from "./modules/navigation"
import {PermissionsModule} from "./modules/permissions"
import {PhoneModule} from "./modules/phone"
import {ContactsModule} from "./modules/contacts"
import {ProfileModule} from "./modules/profile"
import {TranscriptionModule} from "./modules/transcription"
import {TranslationModule} from "./modules/translation"
import {UIModuleImpl, type UIModule} from "./modules/ui"
import {SimpleStorage} from "./modules/storage"
import {SpeakerModule} from "./modules/speaker"
import {StreamModule} from "./modules/stream"
import {SystemModule} from "./modules/system"
import {MiniappsModule} from "./modules/miniapps"
import {ActionsModule} from "./modules/actions"
import {TelemetryModule} from "./modules/telemetry"
import {BlobModule} from "./modules/blob"
import {
  MeetingModule,
  parseMeetingCapabilities,
  parseMeetingUnansweredReason,
  parseMeetingEndReason,
  parseMeetingMediaSource,
  parseMeetingParticipants,
  parseMeetingRecovery,
  parseMeetingSoftApProgress,
} from "./modules/meeting"

const REQUEST_TYPES: ReadonlySet<string> = new Set(Object.values(MiniappRequestType))

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * Typed display capabilities for the scene API. All limit fields are optional
 * in the type because older hosts don't send them — treat absence as "unknown",
 * not zero. Populated on the "ready" event (null in `start()`).
 */
export interface DisplayCapabilities {
  /** Legacy panel dimensions. Prefer drawable width/height when present. */
  resolution?: {width: number; height: number}
  /** Public drawable canvas in px — raw coordinate space for `display.render()` boxes. */
  width?: number
  height?: number
  /** False ⇒ the device can't position elements; scenes degrade to text walls host-side. */
  canPosition?: boolean
  /** Element budgets. Rects share the text pool on container-based devices. */
  maxTextElements?: number
  maxImageElements?: number
  /** Per-image dimension cap (box-level), when the device has one. */
  maxImagePx?: {width: number; height: number}
  shapes?: string[]
  intensityLevels?: number
  partialUpdate?: boolean
  /** Legacy capability fields (resolution, isColor, maxTextLines, …) ride along. */
  [key: string]: unknown
}

/** Minimal snapshot of the currently-connected glasses. Phone-provided. */
export interface GlassesCapabilities {
  /** Display block — null/absent on displayless devices (e.g. Mentra Live). */
  display?: DisplayCapabilities | null
  /** Camera block — null/absent on glasses without a camera (e.g. Even Realities G1). */
  camera?: CameraCapabilities | null
  [key: string]: unknown
}

export type MiniappVisibility = "foreground" | "background"

export interface MiniappSessionOptions extends CreateTransportOptions {
  /** Override auto-detected packageName. Normally provided via window.MentraOS. */
  packageName?: string
  /** Override the ready timeout. Default 10s. */
  connectTimeoutMs?: number
}

export interface ConnectAckPayload {
  type: MiniappResponseType.CONNECT_ACK
  userId: string
  packageName: string
  capabilities: GlassesCapabilities | null
  visibility?: MiniappVisibility
  colorScheme?: MiniappColorScheme
  /** The person's preferred language, a registry BCP-47 tag. Absent on Mentra Apps before 3.5. */
  language?: string
  /**
   * Manifest-declared permission record. Mirrors cloud SDK v3's PermissionRecord:
   * `{location, microphone, camera, notifications, calendar, contacts}` — booleans
   * indicating whether the miniapp's manifest declared each. This is
   * declaration-only; OS-grant state is not modeled.
   */
  permissions?: PermissionRecord
  /** Miniapp-scoped backend auth. Never a Core or runtime token. */
  auth?: MiniappAuthState
  /**
   * Read-only configuration (managed settings) for this exact package: its declared keys merged from the shipped,
   * deployment and workspace layers, or a deployment's strings for a bundle that declares none.
   */
  configuration?: Readonly<Record<string, unknown>>
  /** The layer each key's value came from. Absent on Mentra Apps before managed settings. */
  configurationSources?: Readonly<Record<string, ConfigurationSource>>
  /** Host-advertised optional features. Absent on older Mentra Apps. */
  hostFeatures?: HostFeatures
  /**
   * Every request type this Mentra App implements. The SDK refuses any other with `NeedsNewerMentraAppError` before
   * sending it. Absent on Mentra Apps before it: everything is sent.
   */
  requestTypes?: string[]
  /** Configured keys whose value this Mentra App doesn't understand; `configuration.get` throws for them. */
  configurationUnsupported?: string[]
}

export interface HostFeatures {
  /** @internal Runtime projects transcription independently for each listener. */
  transcriptionListeners?: boolean
  /** Host honors `startStream({captureAudio})` for the lifetime of a WHIP session. */
  captureAudio?: boolean
  /**
   * Host honors `startStream({ingest: "whip", videoPassthrough})`: on a managed WHIP stream the phone
   * forwards the glasses' encoded video without decoding and re-encoding it. Android only.
   */
  videoPassthrough?: boolean
  /** Host keeps the UI closed until a background session that announced it sends READY. */
  initReady?: boolean
  /**
   * Host installs miniapps from a miniapp URL through `session.miniapps.install({url})`. Only a miniapp on the
   * Mentra App's system list may call it; older Mentra Apps answer NOT_PERMITTED.
   */
  miniappInstall?: boolean
  /** Host takes the miniapp's own events from `session.telemetry.capture` (Fleet Management's miniapp telemetry). */
  telemetry?: boolean
}

export interface MiniappAuthState {
  mentraUserId: string
  oemId?: string
  token: string
  expiresAt: number
}

export interface AuthUpdatePayload {
  type: MiniappResponseType.AUTH_UPDATE
  auth?: MiniappAuthState
}

interface AuthRefreshResult {
  auth?: MiniappAuthState
}

/**
 * Manifest-declared permission record. v3-aligned: lowercase canonical keys.
 * Booleans indicate whether the miniapp declared each in its manifest.json.
 */
export type PermissionType =
  | "location"
  | "microphone"
  | "camera"
  | "notifications"
  | "calendar"
  | "contacts"
  | "profile"
export type PermissionRecord = Record<PermissionType, boolean>

const ALL_PERMISSION_TYPES: readonly PermissionType[] = [
  "location",
  "microphone",
  "camera",
  "notifications",
  "calendar",
  "contacts",
  "profile",
] as const

export class NotConnectedError extends Error {
  readonly code = MiniappErrorCode.NOT_CONNECTED
  constructor(message = "MiniappSession is not connected") {
    super(message)
    this.name = "NotConnectedError"
  }
}

/**
 * @internal — `connect()` rejects with this when the host did not answer CONNECT
 * within `connectTimeoutMs`. The session stays usable: `connect()` sends CONNECT again.
 */
export class ConnectAckTimeoutError extends Error {
  constructor() {
    super("MiniappSession: CONNECT_ACK timeout")
    this.name = "ConnectAckTimeoutError"
  }
}

export interface MiniappRequestError {
  code: string
  message: string
  /** A finer cause, where a request documents one (`INSTALL_FAILED` from `session.miniapps.install`). */
  reason?: string
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

interface PendingRequest {
  requestId: string
  resolve: (value: unknown) => void
  reject: (error: MiniappRequestError) => void
  /** Timeout handle; cleared when the response (or a transport failure) settles the request. */
  timer?: ReturnType<typeof setTimeout>
}

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000
/** Pause before a `registerMiniapp` session sends CONNECT again after a CONNECT_ACK timeout. */
const CONNECT_RETRY_MS = 1_000

// Hard ceiling on how long a single bridge request waits for the host's
// REQUEST_RESULT. Without it, a host that never responds (a hung cloud call, a
// GPS fix that never arrives, a native handler that stalls) leaves the request
// promise pending FOREVER — which is what stalled navigation at "Starting…"
// (the controller's `starting` guard never reset because start() never settled).
// 60s is generous: it covers a slow route computation while still guaranteeing
// the promise eventually rejects so callers can roll back / surface an error.
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000

type SessionEmitterEvents = {
  ready: () => void
  error: (error: Error) => void
  /**
   * Last-chance hook before the transport closes. Fires when the phone
   * sends WILL_DISCONNECT, or when this session calls `disconnect()`
   * locally. Handlers run synchronously and may issue one final
   * `sendOneShot`/`sendRequest` (e.g. `display.render([])`); async work won't complete
   * before the socket closes.
   */
  beforeDisconnect: (reason: string) => void
  disconnect: (reason: string) => void
  visibility: (v: MiniappVisibility) => void
  capabilities: (cap: GlassesCapabilities | null) => void
  colorScheme: (scheme: MiniappColorScheme) => void
  language: (language: TranscriptionLanguage) => void
  permissions: (perms: PermissionRecord) => void
  speakerState: (event: import("./modules/speaker").SpeakerStateEvent) => void
  meetingState: (event: import("./modules/meeting").MeetingState) => void
  meetingVideoPublisher: (event: import("./modules/meeting").MeetingVideoPublisherEvent) => void
  meetingStill: (event: import("./modules/meeting").MeetingStillProgressEvent) => void
  auth: (auth: MiniappAuthState) => void
  configuration: (changed: string[]) => void
}

// The default preserves the pre-channel-registry behavior for code that creates
// or accepts a bare MiniappSession. `registerMiniapp<Channels>` supplies the
// concrete mapping for scaffolded miniapps.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export class MiniappSession<TChannels extends object = any> {
  public readonly auth: AuthModule
  public readonly configuration: ConfigurationModule
  public readonly display: DisplayManager
  /**
   * Internal subscription registry + escape hatch.
   *
   * Domain modules (`session.mic`, `session.input`, etc.) are the canonical
   * surface for typed event subscriptions. `events.subscribe(...)` remains as
   * a forward-compat escape hatch for new event types not yet wrapped on a
   * domain module.
   */
  public readonly events: EventManager
  public readonly speaker: SpeakerModule
  public readonly meeting: MeetingModule
  public readonly camera: CameraModule
  /** The links to the glasses, and the fast link: open it for fast photos ({@link LinkModule}). */
  public readonly link: LinkModule
  public readonly cloud: CloudModule
  public readonly dashboard: DashboardAPI
  public readonly glasses: GlassesModule
  public readonly heading: HeadingModule
  public readonly imu: ImuModule
  public readonly input: InputModule
  public readonly led: LedModule
  public readonly location: LocationModule
  public readonly mic: MicModule
  public readonly navigation: NavigationModule
  public readonly permissions: PermissionsModule
  public readonly phone: PhoneModule
  /** People and roles of the person's work directory, to call or pick. Needs CONTACTS. */
  public readonly contacts: ContactsModule
  /** The signed-in person's name, as their account has it. Needs PROFILE. */
  public readonly profile: ProfileModule
  public readonly storage: SimpleStorage
  /**
   * Phone-local persistent BINARY storage (`session.blob`) — the binary
   * counterpart to `session.storage`. Files on disk, scoped to this miniapp.
   * Writes/reads are chunked so large payloads (e.g. captured audio fed in via
   * `session.mic.onAudioChunk`) never cross the bridge in one message.
   */
  public readonly blob: BlobModule
  public readonly stream: StreamModule
  public readonly system: SystemModule
  public readonly transcription: TranscriptionModule
  public readonly translation: TranslationModule
  /**
   * UI message bus to the bound WebView (when one is open).
   * Background-only API surface; mirrors the WebView's `mentra` global
   * with inverted buffering policy (background drops when no WebView is
   * bound; the WebView buffers until ready).
   */
  public readonly ui: UIModule<TChannels>
  /**
   * Inter-miniapp lifecycle + discovery (list / start / stop). SYSTEM-only —
   * calls reject with NOT_PERMITTED unless this miniapp is a system app.
   */
  public readonly miniapps: MiniappsModule
  /**
   * Inter-miniapp action layer. `invoke` (SYSTEM-only) calls another miniapp's
   * declared action; `handle` (open to all) exposes one of your own.
   */
  public readonly actions: ActionsModule
  /** The miniapp's own analytics, shown in its organization's Fleet Management (see {@link TelemetryModule}). */
  public readonly telemetry: TelemetryModule

  /** Phone-declared glasses capabilities. Null until CONNECT_ACK arrives. */
  public capabilities: GlassesCapabilities | null = null
  /**
   * Host-advertised optional features. Null until CONNECT_ACK. Older Mentra Apps
   * omit this, so miniapps must not assume `captureAudio` is honored.
   */
  public hostFeatures: HostFeatures | null = null
  public userId = ""
  public packageName = ""
  public visibility: MiniappVisibility = "foreground"
  /** Host color scheme. Seeded from window.MentraOS, updated via session events. */
  public colorScheme: MiniappColorScheme = "light"
  /**
   * The person's preferred language in the Mentra App, a registry BCP-47 tag such as `"es-ES"`, set by the time the
   * session is ready. It follows the phone's language unless the person picked another. `null` on Mentra Apps before
   * 3.5, which don't send it: use your own default then. Follow changes with `onLanguageChange`. Transcription and
   * speech already use it when you name no language.
   */
  public language: TranscriptionLanguage | null = null

  /** True after CONNECT_ACK. Observe with waitForReady() or the "ready" event. */
  public ready = false

  private readonly transport: Transport
  private readonly connectTimeoutMs: number
  private readonly emitter = new EventEmitter<SessionEmitterEvents>()
  private authState: MiniappAuthState | null = null
  private configurationState: Readonly<Record<string, unknown>> = {}
  private configurationSources: Readonly<Record<string, ConfigurationSource>> = {}
  private configurationUnsupported: ReadonlySet<string> = new Set()
  /** The request types the host implements (CONNECT_ACK `requestTypes`), or null when it doesn't say. */
  private hostRequestTypes: ReadonlySet<string> | null = null
  private readonly authWaiters = new Set<{
    minTtlMs: number
    resolve: (auth: MiniappAuthState) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
  }>()
  private authRefreshPromise: Promise<MiniappAuthState | null> | null = null

  /**
   * Outbound queue for anything sent before CONNECT_ACK. Flushed in FIFO order
   * once the phone responds with CONNECT_ACK. A queued request carries its id so
   * one that has already been rejected is dropped instead of sent.
   */
  private readonly outboundQueue: Array<{raw: string; requestId?: string; type?: unknown}> = []
  private readonly pendingRequests = new Map<string, PendingRequest>()
  /** In flight or succeeded. A failed attempt clears it so `connect()` can send CONNECT again. */
  private connectPromise: Promise<void> | null = null
  /**
   * Set by the first CONNECT_ACK and never cleared: the handshake completes once
   * per session. The host answers every CONNECT, so after a retry the ACK for
   * another CONNECT of this session can still arrive, in either order. Unlike
   * `ready`, this survives a transport drop, which a session does not recover from.
   */
  private handshakeComplete = false
  /** Rejects the handshake in flight. Set only while waiting for CONNECT_ACK. */
  private failHandshake: ((error: Error) => void) | null = null
  /** Set by `registerMiniapp`: a CONNECT_ACK timeout sends CONNECT again instead of failing `connect()`. */
  private retryHandshake = false
  /** Ends the pause before CONNECT is sent again, with the failure that ended it if any. Set only during that pause. */
  private endRetryPause: ((failure?: Error) => void) | null = null
  private disposed = false
  /**
   * Set by `registerMiniapp` to the host's id for this spawn: CONNECT tells the
   * host to wait for READY, and both carry the id so the host can ignore
   * frames from a previous context.
   */
  private initSessionId: string | null = null

  /** Manifest-declared permission cache. Updated on CONNECT_ACK / PERMISSIONS_UPDATE. */
  private _permissions: PermissionRecord = {
    location: false,
    microphone: false,
    camera: false,
    notifications: false,
    calendar: false,
    contacts: false,
    profile: false,
  }

  constructor(options: MiniappSessionOptions = {}) {
    this.transport = createTransport(options)
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS

    const injected = getMentraOSGlobals()
    this.packageName = options.packageName ?? injected.packageName ?? ""
    if (injected.colorScheme === "light" || injected.colorScheme === "dark") {
      this.colorScheme = injected.colorScheme
    }

    this.auth = new AuthModule(this)
    this.configuration = new ConfigurationModule(this)
    this.events = new EventManager(this)
    this.speaker = new SpeakerModule(this)
    this.meeting = new MeetingModule(this)
    this.camera = new CameraModule(this)
    this.link = new LinkModule(this)
    this.cloud = new CloudModule(this)
    this.dashboard = new DashboardAPI(this)
    this.display = new DisplayManager(this)
    this.glasses = new GlassesModule(this)
    this.heading = new HeadingModule(this)
    this.imu = new ImuModule(this)
    this.input = new InputModule(this)
    this.led = new LedModule(this)
    this.location = new LocationModule(this)
    this.mic = new MicModule(this)
    this.navigation = new NavigationModule(this)
    this.permissions = new PermissionsModule(this)
    this.phone = new PhoneModule(this)
    this.contacts = new ContactsModule(this)
    this.profile = new ProfileModule(this)
    this.storage = new SimpleStorage(this)
    this.blob = new BlobModule(this)
    this.stream = new StreamModule(this)
    this.system = new SystemModule(this)
    this.transcription = new TranscriptionModule(this)
    this.translation = new TranslationModule(this)
    this.ui = new UIModuleImpl<TChannels>(this)
    this.miniapps = new MiniappsModule(this)
    this.actions = new ActionsModule(this)
    this.telemetry = new TelemetryModule(this)
  }

  /** @internal Whether CONNECT_ACK arrived, so `hostFeatures` is the host's answer and not just unknown. */
  get handshakeDone(): boolean {
    return this.handshakeComplete
  }

  /**
   * @internal — synchronous lookup against the cached manifest-declared
   * permission record from CONNECT_ACK / PERMISSIONS_UPDATE. Domain modules
   * use this to expose their `hasPermission` getters without going to the
   * wire. Returns false until CONNECT_ACK arrives.
   *
   * `manifestKey` is the manifest's UPPER_CASE permission name
   * (MICROPHONE, CAMERA, LOCATION, READ_NOTIFICATIONS, etc.). Maps to v3's
   * lowercase canonical keys internally.
   */
  _hasManifestPermission(manifestKey: string): boolean {
    const canonical = manifestKeyToCanonical(manifestKey)
    if (!canonical) return false
    return this._permissions[canonical] === true
  }

  /**
   * @internal — read the current manifest-declared permission record.
   * Powers session.permissions.getAll(). Returns a fresh shallow copy so
   * callers can't mutate internal state.
   */
  _getPermissions(): PermissionRecord {
    return {...this._permissions}
  }

  /** @internal — current miniapp-scoped backend auth, if the host provided one. */
  _getAuth(): MiniappAuthState | null {
    return this.authState ? {...this.authState} : null
  }

  /** @internal — immutable package configuration received in CONNECT_ACK. */
  _getConfiguration(): Readonly<Record<string, unknown>> {
    return {...this.configurationState}
  }

  /** @internal — configured keys whose value the host doesn't understand. */
  _getConfigurationUnsupported(): ReadonlySet<string> {
    return this.configurationUnsupported
  }

  /** @internal — the layer each configuration key came from. */
  _getConfigurationSources(): Readonly<Record<string, ConfigurationSource>> {
    return {...this.configurationSources}
  }

  /**
   * @internal — wait for a scoped miniapp token. Used by session.auth; not part
   * of the public SDK surface because authors should never manage wire events.
   */
  _waitForAuth(minTtlMs: number, timeoutMs = 10_000): Promise<MiniappAuthState> {
    const current = this.authState
    if (current && this.authHasTtl(current, minTtlMs)) {
      return Promise.resolve({...current})
    }

    void this.requestAuthRefresh(minTtlMs)

    return new Promise((resolve, reject) => {
      const waiter = {
        minTtlMs,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.authWaiters.delete(waiter)
          reject(new NotConnectedError("Miniapp auth token is not available"))
        }, timeoutMs),
      }
      this.authWaiters.add(waiter)
    })
  }

  /**
   * @internal — subscribe to a raw stream type. Domain modules call this; it
   * delegates to the EventManager registry. Underscore prefix signals "not
   * part of the public SDK surface — use session.mic.onAudioChunk /
   * session.transcription.on(...)
   * etc. instead."
   */
  _subscribe(
    streamType: string,
    handler: (data: unknown) => void,
    options: SpeechProcessingOptions = {},
  ): UnsubscribeFn {
    return this.events.subscribe(streamType, handler, options)
  }

  // -------------------------------------------------------------------------
  // Connection lifecycle
  // -------------------------------------------------------------------------

  /**
   * Connect to LocalMiniappRuntime. Idempotent while a handshake is in flight
   * or has succeeded: repeat calls return the same Promise. A failed attempt
   * (CONNECT_ACK timeout, transport failure) does not stick, so a later call
   * sends CONNECT again. A session started by `registerMiniapp` keeps sending
   * CONNECT after a timeout, so this Promise (and `waitForReady()`) settles
   * only when the host answers, the transport fails, or the session ends.
   */
  connect(): Promise<void> {
    if (this.disposed) {
      return Promise.reject(new NotConnectedError("MiniappSession was disposed"))
    }
    if (this.connectPromise) return this.connectPromise
    // A CONNECT_ACK that arrived after an earlier attempt timed out still completed the handshake.
    if (this.handshakeComplete) {
      this.connectPromise = Promise.resolve()
      return this.connectPromise
    }

    const attempt = this.retryHandshake ? this.connectUntilAcknowledged() : this.sendConnect()
    this.connectPromise = attempt
    attempt.catch(() => {
      // Registered before the caller's handlers, so a retry from a rejection handler sends CONNECT again.
      if (this.connectPromise === attempt) this.connectPromise = null
    })
    return attempt
  }

  /**
   * @internal — called by `registerMiniapp` before its handler runs. The host
   * owns this context's lifetime, so a host that has not answered CONNECT is
   * stalled rather than gone: send CONNECT again instead of failing.
   */
  retryHandshakeOnTimeout(): void {
    this.retryHandshake = true
  }

  private async connectUntilAcknowledged(): Promise<void> {
    for (;;) {
      try {
        await this.sendConnect()
        return
      } catch (err) {
        if (this.disposed || !(err instanceof ConnectAckTimeoutError)) throw err
      }
      // eslint-disable-next-line no-console
      console.warn("[mentra-miniapp] CONNECT_ACK timed out; sending CONNECT again")
      const failure = await this.pauseBeforeRetry()
      if (failure) throw failure
      // The CONNECT_ACK for an earlier CONNECT can still land during the pause.
      if (this.handshakeComplete) return
      if (this.disposed) throw new NotConnectedError("MiniappSession: connect aborted")
    }
  }

  /**
   * Resolves after CONNECT_RETRY_MS, or as soon as CONNECT_ACK lands or the
   * session ends. Resolves with the error when the transport failed meanwhile.
   */
  private pauseBeforeRetry(): Promise<Error | undefined> {
    return new Promise<Error | undefined>((resolve) => {
      const end = (failure?: Error) => {
        clearTimeout(timer)
        this.emitter.off("ready", onReady)
        if (this.endRetryPause === end) this.endRetryPause = null
        resolve(failure)
      }
      const onReady = () => end()
      const timer = setTimeout(end, CONNECT_RETRY_MS)
      this.emitter.on("ready", onReady)
      this.endRetryPause = end
    })
  }

  /** Send one CONNECT and wait for its CONNECT_ACK. */
  private sendConnect(): Promise<void> {
    // Only a host that received CONNECT can be waited out. Before that, the transport is what failed.
    let connectSent = false
    // This attempt's own outcome. A slow open() can finish after a newer attempt
    // took over, so nothing below acts through the session-wide failHandshake.
    let attemptSettled = false
    let failAttempt: (error: Error) => void = () => {}
    // Register the readiness listener BEFORE any awaits so that a synchronous
    // CONNECT_ACK delivery in tests (or the phone) can't race the subscription.
    const readyPromise = new Promise<void>((resolve, reject) => {
      const settle = (error?: Error) => {
        if (attemptSettled) return
        attemptSettled = true
        clearTimeout(timer)
        this.emitter.off("ready", onReady)
        this.emitter.off("error", onError)
        if (this.failHandshake === onError) this.failHandshake = null
        if (error) reject(error)
        else resolve()
      }
      const onReady = () => settle()
      const onError = (error: Error) => settle(error)
      const timer = setTimeout(() => {
        const err = connectSent
          ? new ConnectAckTimeoutError()
          : new Error("MiniappSession: transport did not open before the CONNECT_ACK timeout")
        // Settled before the public emit, so a throwing "error" listener cannot leave it pending.
        settle(err)
        // Requests queued for a retried handshake wait for it, bounded by their own timeouts.
        if (connectSent && this.retryHandshake) return
        this.failAllPending({code: MiniappErrorCode.NOT_CONNECTED, message: err.message})
        this.emitter.emit("error", err)
      }, this.connectTimeoutMs)
      this.emitter.on("ready", onReady)
      this.emitter.on("error", onError)
      this.failHandshake = onError
      failAttempt = onError
    })
    // Settles once CONNECT is sent, or rejects if opening or sending fails.
    const sent = (async () => {
      try {
        this.transport.onMessage((raw) => this.handleIncoming(raw))
        this.transport.onDisconnect((reason) => this.handleTransportDisconnect(reason))
        // An open transport stays as it is: a retried handshake only sends CONNECT again.
        const opening = this.transport.isOpen() ? Promise.resolve() : this.transport.open()
        // An open that finishes after disconnect() must not leave the transport open.
        opening.then(
          () => {
            if (this.disposed) this.transport.close()
          },
          () => {},
        )
        await opening
        // Settled while opening: failed (the timeout, disconnect(), a transport drop),
        // or completed by an earlier CONNECT's ACK. Either way, send nothing.
        if (attemptSettled) return
        if (this.disposed) throw new NotConnectedError("MiniappSession: connect aborted")

        const requestId = makeRequestId()
        const connectPayload = {
          type: MiniappRequestType.CONNECT,
          packageName: this.packageName,
          ...(this.initSessionId !== null ? {initReady: true, sessionId: this.initSessionId} : {}),
        }
        connectSent = true
        this.transport.send(serializeEnvelope({payload: connectPayload, requestId}))
      } catch (err) {
        // Already reported through readyPromise; a newer attempt may own the session now.
        if (attemptSettled) return
        const error = err instanceof Error ? err : new Error(String(err))
        if (!this.disposed) this.failAllPending({code: MiniappErrorCode.NOT_CONNECTED, message: error.message})
        failAttempt(error)
        throw error
      }
    })()
    // The handshake can fail while the transport is still opening (disconnect(),
    // the timeout): the attempt settles then, without waiting for open().
    return Promise.all([sent, readyPromise]).then(() => undefined)
  }

  /**
   * @internal — called by `registerMiniapp` before `connect()`. The host then
   * keeps the UI closed until {@link reportInitReady}, so UI requests cannot
   * reach the background before its `session.ui.handle` handlers exist.
   */
  announceInitReady(sessionId: string): void {
    this.initSessionId = sessionId
  }

  /** @internal — the `registerMiniapp` handler settled; let the host open the UI. */
  reportInitReady(): void {
    if (this.initSessionId === null || this.disposed || !this.hostFeatures?.initReady) return
    this.sendOneShot({type: MiniappRequestType.READY, sessionId: this.initSessionId})
  }

  /** Resolves when `ready` becomes true, or rejects if connect failed. */
  waitForReady(): Promise<void> {
    if (this.ready) return Promise.resolve()
    return this.connect()
  }

  isConnected(): boolean {
    return this.ready && this.transport.isOpen()
  }

  disconnect(): void {
    if (this.disposed) return
    this.disposed = true
    // End a handshake still waiting for CONNECT_ACK. Its timer would otherwise
    // report a timeout for a session that no longer exists.
    this.failHandshake?.(new NotConnectedError("MiniappSession: connect aborted"))
    this.endRetryPause?.()
    // Give listeners one synchronous chance to flush final messages
    // (e.g. display.render([])) before we tear down the transport.
    try {
      this.emitter.emit("beforeDisconnect", "disconnect called")
    } catch (err) {
      // A throwing handler must not block teardown.
      console.warn("[MiniappSession] beforeDisconnect handler threw:", err)
    }
    this.failAllPending({code: MiniappErrorCode.REQUEST_ABORTED, message: "Session disconnected"})
    try {
      this.transport.close()
    } catch {
      // ignore
    }
    this.ready = false
    this.emitter.emit("disconnect", "disconnect called")
  }

  // -------------------------------------------------------------------------
  // Outbound traffic — modules call these
  // -------------------------------------------------------------------------

  /** Send a fire-and-forget request that does not need a response. */
  sendOneShot(payload: object): void {
    const type = (payload as {type?: unknown}).type
    if (!this.hostImplements(type)) {
      needsNewerMentraApp(String(type))
      return
    }
    const envelope: MiniappEnvelope = {payload}
    this.enqueueOrSend(serializeEnvelope(envelope), undefined, type)
  }

  /**
   * Whether the host implements a request type; true until CONNECT_ACK says, and on hosts that don't say. Only
   * `MiniappRequestType`s are checked: the host's list names those, and other frames (the UI channel's `UI_SEND`)
   * are relayed by every host.
   */
  private hostImplements(type: unknown): boolean {
    return (
      this.hostRequestTypes === null || !REQUEST_TYPES.has(type as string) || this.hostRequestTypes.has(type as string)
    )
  }

  /**
   * Send a request and get a Promise that resolves with the REQUEST_RESULT payload.
   * Rejects with a MiniappRequestError if the phone returns an error result.
   *
   * `opts.timeoutMs` overrides the default request timeout. Pass `0` to disable
   * it entirely for inherently long-running requests whose duration is unbounded
   * (e.g. audio playback that resolves only when the clip finishes, or a picker,
   * share sheet or permission prompt that waits for the person; work that follows a
   * prompt is limited by the host, which knows when it was answered) — those still
   * settle via REQUEST_RESULT or `failAllPending` on disconnect, so they can't
   * leak. Most requests should keep the default ceiling.
   */
  sendRequest<TResult = unknown>(payload: object, opts?: {timeoutMs?: number}): Promise<TResult> {
    if (this.disposed) {
      return Promise.reject(new NotConnectedError())
    }
    const type = (payload as {type?: unknown}).type
    if (!this.hostImplements(type)) return Promise.reject(needsNewerMentraApp(String(type)))
    const requestId = makeRequestId()
    const envelope: MiniappEnvelope = {payload, requestId}
    const timeoutMs = opts?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    return new Promise<TResult>((resolve, reject) => {
      // Reject (and drop) the request if the host never sends a REQUEST_RESULT,
      // so the promise can't hang forever. The REQUEST_RESULT / failAllPending
      // paths clear this timer before settling. A non-positive timeout opts out
      // (long-running requests rely on the host result / disconnect to settle).
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              const pending = this.pendingRequests.get(requestId)
              if (!pending) return
              this.pendingRequests.delete(requestId)
              pending.reject({
                code: MiniappErrorCode.ACTION_TIMEOUT,
                message: "Request timed out waiting for a response from the host",
              })
            }, timeoutMs)
          : undefined
      this.pendingRequests.set(requestId, {
        requestId,
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      })
      this.enqueueOrSend(serializeEnvelope(envelope), requestId, type)
    })
  }

  // -------------------------------------------------------------------------
  // Event emitter — external API
  // -------------------------------------------------------------------------

  on<K extends keyof SessionEmitterEvents>(event: K, handler: SessionEmitterEvents[K]): () => void {
    this.emitter.on(event, handler as (...args: unknown[]) => void)
    return () => this.emitter.off(event, handler as (...args: unknown[]) => void)
  }

  off<K extends keyof SessionEmitterEvents>(event: K, handler: SessionEmitterEvents[K]): void {
    this.emitter.off(event, handler as (...args: unknown[]) => void)
  }

  /**
   * Last-chance hook before the transport closes. Fires either when the
   * phone notifies the session of an imminent disconnect (~50ms grace
   * window before the socket is torn down) or when this session's
   * `disconnect()` is called locally. Use it to flush final cleanup
   * messages — e.g. `display.render([])` — synchronously. Async work
   * started here will not complete before the socket closes.
   */
  onBeforeDisconnect(handler: (reason: string) => void): () => void {
    return this.on("beforeDisconnect", handler)
  }

  onVisibilityChange(handler: (v: MiniappVisibility) => void): () => void {
    return this.on("visibility", handler)
  }

  onCapabilitiesChange(handler: (cap: GlassesCapabilities | null) => void): () => void {
    return this.on("capabilities", handler)
  }

  onColorSchemeChange(handler: (scheme: MiniappColorScheme) => void): () => void {
    return this.on("colorScheme", handler)
  }

  /**
   * Called with the person's preferred language when the handshake brings it, and again whenever they change it in the
   * Mentra App. See `language`.
   */
  onLanguageChange(handler: (language: TranscriptionLanguage) => void): () => void {
    return this.on("language", handler)
  }

  // -------------------------------------------------------------------------
  // Internal — transport glue
  // -------------------------------------------------------------------------

  private enqueueOrSend(raw: string, requestId?: string, type?: unknown): void {
    if (this.ready) {
      try {
        this.transport.send(raw)
      } catch (err) {
        // If send fails post-ready, treat as transport error.
        this.emitter.emit("error", err as Error)
      }
      return
    }
    this.outboundQueue.push(requestId === undefined ? {raw, type} : {raw, requestId, type})
  }

  private flushQueue(): void {
    const queue = this.outboundQueue.splice(0)
    for (const {raw, requestId, type} of queue) {
      // Rejected while waiting for the handshake (a CONNECT_ACK timeout or its own
      // timeout). Its caller has seen the failure, so the host must not run it.
      if (requestId !== undefined && !this.pendingRequests.has(requestId)) continue
      // Queued before CONNECT_ACK named what the host implements.
      if (!this.hostImplements(type)) {
        const error = needsNewerMentraApp(String(type))
        const pending = requestId === undefined ? undefined : this.pendingRequests.get(requestId)
        if (pending) {
          clearTimeout(pending.timer)
          this.pendingRequests.delete(pending.requestId)
          pending.reject(error)
        }
        continue
      }
      try {
        this.transport.send(raw)
      } catch (err) {
        this.emitter.emit("error", err as Error)
      }
    }
  }

  private handleIncoming(raw: string): void {
    const envelope = parseEnvelope(raw)
    if (!envelope) return

    const payload = envelope.payload as {type?: string} & Record<string, unknown>
    const type = payload?.type

    switch (type) {
      case MiniappResponseType.CONNECT_ACK: {
        // The answer to another CONNECT of this session (a retry, or one whose
        // attempt timed out). Applying it would run the handshake again: emit
        // "ready" twice and replace state that later updates may have changed.
        if (this.handshakeComplete) return
        const ack = payload as unknown as ConnectAckPayload
        this.userId = ack.userId ?? ""
        if (ack.packageName) this.packageName = ack.packageName
        this.capabilities = ack.capabilities ?? null
        this.hostFeatures = ack.hostFeatures ?? null
        this.hostRequestTypes = Array.isArray(ack.requestTypes) ? new Set(ack.requestTypes) : null
        if (ack.visibility) this.visibility = ack.visibility
        if (ack.colorScheme === "light" || ack.colorScheme === "dark") {
          this.colorScheme = ack.colorScheme
        }
        // A handler registered before the handshake (registerMiniapp runs it first) hears the language it brings.
        const sent = typeof ack.language === "string" && isTranscriptionLanguage(ack.language) ? ack.language : null
        const newLanguage = sent !== this.language ? sent : null
        if (newLanguage) this.language = newLanguage
        if (ack.auth) {
          this.applyAuth(ack.auth)
          if (!this.userId) this.userId = ack.auth.mentraUserId
        }
        this.applyConfiguration(ack.configuration, ack.configurationSources, false, [], ack.configurationUnsupported)
        // Populate the manifest-declared permission cache. Older runtimes
        // that don't send `permissions` leave the all-false default in place
        // — `hasPermission` getters will simply return false.
        if (ack.permissions) this.applyPermissions(ack.permissions)
        this.handshakeComplete = true
        this.ready = true
        this.flushQueue()
        this.emitter.emit("ready")
        if (newLanguage) this.emitter.emit("language", newLanguage)
        // Don't resolve request correlation here — CONNECT_ACK has no requestId.
        return
      }

      case MiniappResponseType.AUTH_UPDATE: {
        const next = (payload as unknown as AuthUpdatePayload).auth
        if (next) {
          this.applyAuth(next)
          if (!this.userId) this.userId = next.mentraUserId
        }
        return
      }

      case MiniappResponseType.CONFIGURATION_UPDATE: {
        this.applyConfiguration(
          payload.configuration as Record<string, unknown> | undefined,
          payload.configurationSources as Record<string, ConfigurationSource> | undefined,
          true,
          payload.configurationFiles as string[] | undefined,
          payload.configurationUnsupported as string[] | undefined,
        )
        return
      }

      case MiniappResponseType.PERMISSIONS_UPDATE: {
        const next = payload.permissions as PermissionRecord | undefined
        if (next) this.applyPermissions(next)
        return
      }

      case MiniappResponseType.SPEAKER_STATE: {
        const state = payload.state as "idle" | "loading" | "playing" | "stopped" | "error" | undefined
        if (!state) return
        const event = {
          state,
          errorCode: payload.errorCode as string | undefined,
          errorMessage: payload.errorMessage as string | undefined,
          durationMs: payload.durationMs as number | undefined,
        }
        this.speaker._applyState(event)
        this.emitter.emit("speakerState", event)
        return
      }

      case MiniappResponseType.MEETING_STATE: {
        const state = payload.state as import("./modules/meeting").MeetingPhase | undefined
        if (!state) return
        const identityMode =
          payload.identityMode === "guest" || payload.identityMode === "teams-user" ? payload.identityMode : undefined
        const event: import("./modules/meeting").MeetingState = {
          state,
          identityMode,
          guestReason:
            identityMode === "guest"
              ? (payload.guestReason as import("./modules/meeting").MeetingState["guestReason"])
              : undefined,
          muted: Boolean(payload.muted),
          videoEnabled: typeof payload.videoEnabled === "boolean" ? payload.videoEnabled : undefined,
          error: payload.error as string | undefined,
          meetingUrl: payload.meetingUrl as string | undefined,
          provider: payload.provider as import("./modules/meeting").MeetingProvider | undefined,
          audioSource: payload.audioSource as import("./modules/meeting").MeetingState["audioSource"],
          audioSourceReason: payload.audioSourceReason as import("./modules/meeting").MeetingState["audioSourceReason"],
          activeStream: payload.activeStream as import("./modules/meeting").MeetingState["activeStream"],
          audioSafety: payload.audioSafety as import("./modules/meeting").MeetingState["audioSafety"],
          mediaSource: parseMeetingMediaSource(payload.mediaSource),
          endReason: parseMeetingEndReason(payload.endReason),
          unanswered: parseMeetingUnansweredReason(payload.unanswered),
          canAddContact: payload.canAddContact === true ? true : undefined,
          participants: parseMeetingParticipants(payload.participants),
          capabilities: parseMeetingCapabilities(payload.capabilities),
          softap: parseMeetingSoftApProgress(payload.softap),
          recovery: parseMeetingRecovery(payload.recovery),
        }
        this.meeting._applyState(event)
        this.emitter.emit("meetingState", event)
        return
      }

      case MiniappResponseType.MEETING_VIDEO_PUBLISHER: {
        const pauseId = typeof payload.pauseId === "string" ? payload.pauseId : ""
        if (!pauseId || payload.status !== "expired") return
        const event = {pauseId, status: "expired" as const}
        this.emitter.emit("meetingVideoPublisher", event)
        return
      }

      case MiniappResponseType.MEETING_STILL: {
        const stillId = typeof payload.stillId === "string" ? payload.stillId : ""
        const phase = payload.phase
        if (!stillId || (phase !== "card" && phase !== "uploading" && phase !== "shown")) return
        this.emitter.emit("meetingStill", {stillId, phase})
        return
      }

      case MiniappResponseType.STREAM_PREVIEW_STATUS: {
        this.stream._applyPreviewStatus(payload)
        return
      }

      case MiniappRequestType.PING: {
        // Phone → miniapp keepalive ping. Auto-reply with PONG.
        const pong: object = {type: MiniappResponseType.PONG}
        const env: MiniappEnvelope = {
          payload: pong,
          ...(envelope.requestId ? {requestId: envelope.requestId} : {}),
        }
        try {
          this.transport.send(serializeEnvelope(env))
        } catch {
          // Ignore; next ping will fail too and runtime will unregister.
        }
        return
      }

      case MiniappResponseType.EVENT: {
        const streamType = payload.streamType as string | undefined
        if (!streamType) return
        this.events._forwardEvent(
          streamType,
          payload.data,
          payload.transcriptionRoute as TranscriptionEventRoute | undefined,
          payload.listenerId as string | undefined,
        )
        return
      }

      case MiniappResponseType.ACTION_CALL: {
        // Another miniapp invoked one of our declared actions. Route to the
        // registered handler (or buffer briefly for one to register). The SDK
        // replies with an ACTION_RESULT request keyed by callId.
        const callId = payload.callId as string | undefined
        const actionId = payload.actionId as string | undefined
        if (!callId || !actionId) return
        const params = (payload.params as Record<string, unknown> | undefined) ?? {}
        const callerPackageName = (payload.callerPackageName as string | undefined) ?? ""
        this.actions._deliver(callId, actionId, params, {callerPackageName})
        return
      }

      case MiniappResponseType.CAPABILITIES_UPDATE: {
        const cap = (payload.capabilities as GlassesCapabilities | null) ?? null
        this.capabilities = cap
        this.emitter.emit("capabilities", cap)
        return
      }

      case MiniappResponseType.VISIBILITY_CHANGE: {
        const next = payload.visibility as MiniappVisibility | undefined
        if (next === "foreground" || next === "background") {
          this.visibility = next
          this.emitter.emit("visibility", next)
        }
        return
      }

      case MiniappResponseType.COLOR_SCHEME_CHANGE: {
        const next = payload.colorScheme as MiniappColorScheme | undefined
        if (next === "light" || next === "dark") {
          this.colorScheme = next
          this.emitter.emit("colorScheme", next)
        }
        return
      }

      case MiniappResponseType.LANGUAGE_CHANGE: {
        const next = payload.language
        if (typeof next === "string" && isTranscriptionLanguage(next) && next !== this.language) {
          this.language = next
          this.emitter.emit("language", next)
        }
        return
      }

      case MiniappResponseType.REQUEST_RESULT: {
        const requestId = envelope.requestId
        if (!requestId) return
        const pending = this.pendingRequests.get(requestId)
        if (!pending) return
        this.pendingRequests.delete(requestId)
        if (pending.timer) clearTimeout(pending.timer)
        if (payload.ok === false) {
          const err = (payload.error as MiniappRequestError | undefined) ?? {
            code: MiniappErrorCode.INTERNAL,
            message: "Unknown error",
          }
          pending.reject(err)
        } else {
          pending.resolve(payload.data ?? null)
        }
        return
      }

      case MiniappResponseType.WILL_DISCONNECT: {
        const reason = (payload.reason as string | undefined) ?? "phone unregistering"
        try {
          this.emitter.emit("beforeDisconnect", reason)
        } catch (err) {
          console.warn("[MiniappSession] beforeDisconnect handler threw:", err)
        }
        return
      }

      case MiniappResponseType.ERROR: {
        const err = new Error((payload.message as string | undefined) ?? "MiniappSession error")
        this.emitter.emit("error", err)
        return
      }

      default:
        // Unknown type — drop silently. Forward-compat.
        return
    }
  }

  private handleTransportDisconnect(reason: string): void {
    this.ready = false
    // A transport that drops during the handshake has failed it. Sending CONNECT
    // again over a dead bridge would keep that failure from the host.
    const failure = new Error(`MiniappSession: transport disconnected: ${reason}`)
    this.failHandshake?.(failure)
    this.endRetryPause?.(failure)
    this.failAllPending({code: MiniappErrorCode.NOT_CONNECTED, message: `Transport disconnected: ${reason}`})
    this.emitter.emit("disconnect", reason)
  }

  private failAllPending(error: MiniappRequestError): void {
    for (const pending of this.pendingRequests.values()) {
      if (pending.timer) clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pendingRequests.clear()
    // Auth waiters live outside pendingRequests — they're resolved by an
    // AUTH_UPDATE push, not a correlated REQUEST_RESULT — so a transport drop,
    // dispose, or CONNECT_ACK timeout must reject them here too. Otherwise an
    // in-flight session.auth.getToken()/fetch() hangs until its 10s waiter
    // timeout instead of failing fast with the disconnect error.
    for (const waiter of Array.from(this.authWaiters)) {
      clearTimeout(waiter.timer)
      this.authWaiters.delete(waiter)
      waiter.reject(new NotConnectedError(error.message))
    }
  }

  private authHasTtl(auth: MiniappAuthState, minTtlMs: number): boolean {
    return auth.expiresAt - Date.now() > minTtlMs
  }

  private requestAuthRefresh(minTtlMs: number): Promise<MiniappAuthState | null> {
    if (this.authRefreshPromise) return this.authRefreshPromise
    if (!this.ready || !this.transport.isOpen()) return Promise.resolve(null)

    this.authRefreshPromise = this.sendRequest<AuthRefreshResult>({
      type: MiniappRequestType.AUTH_REFRESH,
      minTtlMs,
    })
      .then((result) => {
        const auth = result?.auth
        if (auth) this.applyAuth(auth)
        return auth ?? null
      })
      .catch((err) => {
        console.warn("[MiniappSession] auth refresh failed:", err)
        return null
      })
      .finally(() => {
        this.authRefreshPromise = null
      })

    return this.authRefreshPromise
  }

  private applyAuth(next: MiniappAuthState): void {
    this.authState = {...next}
    for (const waiter of Array.from(this.authWaiters)) {
      if (!this.authHasTtl(next, waiter.minTtlMs)) continue
      clearTimeout(waiter.timer)
      this.authWaiters.delete(waiter)
      waiter.resolve({...next})
    }
    this.emitter.emit("auth", {...next})
  }

  /**
   * Update the cached permission record. Idempotent: emits "permissions"
   * only when the record actually changed. Sanitizes incoming objects to
   * the v3 PermissionType union.
   */
  /** Keep the host's configuration; on a push, name the keys whose value or layer changed to `configuration` handlers. */
  private applyConfiguration(
    next: Record<string, unknown> | undefined,
    sources: Record<string, ConfigurationSource> | undefined,
    notify: boolean,
    recovered: string[] = [],
    unsupported: string[] = [],
  ): void {
    const before = this.configurationState
    const beforeSources = this.configurationSources
    const beforeUnsupported = this.configurationUnsupported
    this.configurationState = Object.freeze({...next})
    this.configurationSources = Object.freeze({...sources})
    this.configurationUnsupported = new Set(Array.isArray(unsupported) ? unsupported : [])
    if (!notify) return
    const keys = new Set([
      ...Object.keys(before),
      ...Object.keys(this.configurationState),
      ...beforeUnsupported,
      ...this.configurationUnsupported,
    ])
    const changed = [...keys].filter(
      (key) =>
        JSON.stringify(before[key]) !== JSON.stringify(this.configurationState[key]) ||
        beforeSources[key] !== this.configurationSources[key] ||
        beforeUnsupported.has(key) !== this.configurationUnsupported.has(key) ||
        // A file this key names is back in the blob store: `file()` has it now.
        recovered.some((sha256) => JSON.stringify(this.configurationState[key] ?? null).includes(sha256)),
    )
    if (changed.length > 0) this.emitter.emit("configuration", changed)
  }

  private applyPermissions(next: Partial<PermissionRecord>): void {
    let changed = false
    const updated: PermissionRecord = {...this._permissions}
    for (const k of ALL_PERMISSION_TYPES) {
      const v = next[k] === true
      if (updated[k] !== v) {
        updated[k] = v
        changed = true
      }
    }
    if (changed) {
      this._permissions = updated
      this.emitter.emit("permissions", {...updated})
    }
  }
}

/**
 * Map a manifest UPPER_CASE permission name to the lowercase canonical key
 * used by `session.permissions`. Returns null for unknown manifest keys.
 *
 * BACKGROUND_LOCATION + POST_NOTIFICATIONS map onto the same canonical keys
 * as their non-suffixed counterparts (location / notifications) since
 * `has()` is "do I have *any* form of this permission declared".
 */
function manifestKeyToCanonical(manifestKey: string): PermissionType | null {
  switch (manifestKey.toUpperCase()) {
    case "MICROPHONE":
      return "microphone"
    case "CAMERA":
      return "camera"
    case "LOCATION":
    case "BACKGROUND_LOCATION":
      return "location"
    case "READ_NOTIFICATIONS":
    case "POST_NOTIFICATIONS":
      return "notifications"
    case "CALENDAR":
      return "calendar"
    case "CONTACTS":
      return "contacts"
    case "PROFILE":
      return "profile"
    default:
      return null
  }
}

/** @internal — for the permissions module's onUpdate plumbing. */
export function _allPermissionTypes(): readonly PermissionType[] {
  return ALL_PERMISSION_TYPES
}
