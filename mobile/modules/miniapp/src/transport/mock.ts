/**
 * @fileoverview MockTransport — browser-tab fallback so the SDK doesn't hang.
 *
 * Activates when:
 *   - `window.ReactNativeWebView` is undefined (not in MentraOS WebView), AND
 *   - The first LocalSocketTransport connection attempt fails fast, OR
 *   - The author opts in via `?mentra=mock` query param / `localStorage.MENTRA_MOCK = "1"`.
 *
 * Behaviors:
 *   - On `open()`: synthesize a CONNECT_ACK envelope so `session.connect()` resolves.
 *   - On `send(envelope)`: parse, log to console with `[mock-transport]` prefix,
 *     auto-reply with synthetic results for any request that needs one.
 *   - Does NOT emit any glasses events. Subscribing succeeds silently.
 *
 * This is the Stage-1 stopgap from `agents/miniapp-quick-fixes-spec.md` #6.
 * The full simulator (event injection, glasses-display preview, hardware bridge)
 * is Stage 2 — see `agents/miniapp-browser-testing-simulator-spec.md`.
 */

import {parseEnvelope, serializeEnvelope, type MiniappEnvelope} from "../envelope"
import {MiniappRequestType, MiniappResponseType} from "../protocol"
import type {Transport, TransportDisconnectHandler, TransportMessageHandler} from "./types"

const LOG_PREFIX = "[mock-transport]"

/** The one photo the mock ever takes: a 1×1 transparent PNG, so consumers that render it don't 404. */
const MOCK_PHOTO_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII="
const MOCK_PHOTO_KEY = "photo/mock-photo"
const MOCK_PHOTO_HANDLE = "mock-photo-read"
const MOCK_PHOTO_BYTES = 68

/**
 * Returns true if the current environment requested the mock transport
 * explicitly. Checks `?mentra=mock` query param and `localStorage.MENTRA_MOCK`.
 */
export function isMockExplicitlyRequested(): boolean {
  if (typeof window === "undefined") return false
  try {
    if (typeof window.location !== "undefined" && window.location.search) {
      const params = new URLSearchParams(window.location.search)
      if (params.get("mentra") === "mock") return true
    }
  } catch {
    // ignore
  }
  try {
    if (typeof localStorage !== "undefined" && localStorage.getItem("MENTRA_MOCK") === "1") {
      return true
    }
  } catch {
    // localStorage may throw in some embedded contexts; ignore
  }
  return false
}

export interface MockTransportOptions {
  /** Override the synthetic userId. Default "mock-user". */
  userId?: string
  /** Override the synthetic miniapp auth token. Default "mock-miniapp-token". */
  authToken?: string
  /** Override the synthetic packageName when window.MentraOS isn't set. */
  packageName?: string
  /** Suppress the [mock-transport] console logs. Default false. */
  silent?: boolean
  /** Package-scoped host configuration returned in CONNECT_ACK. */
  configuration?: Readonly<Record<string, unknown>>
  /** The layer each configuration key came from, returned in CONNECT_ACK. */
  configurationSources?: Readonly<Record<string, string>>
}

export class MockTransport implements Transport {
  private messageHandler: TransportMessageHandler | null = null
  private disconnectHandler: TransportDisconnectHandler | null = null
  private open_ = false
  private readonly userId: string
  private readonly authToken: string
  private readonly packageName: string | null
  private readonly silent: boolean
  private readonly configuration: Readonly<Record<string, unknown>>
  private readonly configurationSources: Readonly<Record<string, string>>

  constructor(options: MockTransportOptions = {}) {
    this.userId = options.userId ?? "mock-user"
    this.authToken = options.authToken ?? "mock-miniapp-token"
    this.packageName = options.packageName ?? null
    this.silent = options.silent === true
    this.configuration = {...(options.configuration ?? {})}
    this.configurationSources = {...(options.configurationSources ?? {})}
  }

  async open(): Promise<void> {
    if (this.open_) return
    this.open_ = true
    this.log("transport opened (no real host; synthetic responses only)")
  }

  send(raw: string): void {
    if (!this.open_) {
      throw new Error("MockTransport: send() before open()")
    }
    const envelope = parseEnvelope(raw)
    if (!envelope) {
      this.log("dropped unparseable envelope:", raw.slice(0, 200))
      return
    }
    const payload = envelope.payload as {type?: string} & Record<string, unknown>
    const type = payload?.type
    this.log(`recv ${type ?? "<unknown>"}${envelope.requestId ? ` (rid=${envelope.requestId})` : ""}`)

    // Handle the protocol's synchronous handshake/responses.
    switch (type) {
      case MiniappRequestType.CONNECT:
        this.deliverConnectAck(payload)
        return

      case MiniappRequestType.PING:
        // Real phone sends PING. We never do — but if app code somehow does,
        // ignore it. The SDK auto-replies to inbound PINGs, not vice versa.
        return

      case MiniappRequestType.SUBSCRIBE:
        // Subscribe is fire-and-forget; no response expected. Stage 1 emits no
        // events. Future Stage 2 simulator can synthesize events here.
        return

      default:
        // Anything that has a requestId expects a REQUEST_RESULT. Reply with a
        // synthetic empty success so app code that awaits the promise resolves.
        if (envelope.requestId) {
          this.deliverSyntheticResult(envelope.requestId, type ?? "<unknown>", payload)
        }
        return
    }
  }

  onMessage(handler: TransportMessageHandler): void {
    this.messageHandler = handler
  }

  onDisconnect(handler: TransportDisconnectHandler): void {
    this.disconnectHandler = handler
  }

  close(): void {
    if (!this.open_) return
    this.open_ = false
    this.disconnectHandler?.("MockTransport.close()")
  }

  isOpen(): boolean {
    return this.open_
  }

  // ---------------------------------------------------------------------------

  private deliverConnectAck(connectPayload: Record<string, unknown>): void {
    const incomingPackage = (connectPayload.packageName as string | undefined) ?? this.packageName ?? "com.mock.app"
    const ackPayload = {
      type: MiniappResponseType.CONNECT_ACK,
      userId: this.userId,
      packageName: incomingPackage,
      capabilities: null,
      visibility: "foreground",
      colorScheme: "light",
      language: "en-US",
      configuration: {...this.configuration},
      configurationSources: {...this.configurationSources},
      auth: {
        mentraUserId: this.userId,
        oemId: "mock",
        token: this.authToken,
        expiresAt: Date.now() + 60 * 60 * 1000,
      },
    }
    const envelope: MiniappEnvelope = {payload: ackPayload}
    this.log(`-> CONNECT_ACK userId=${this.userId} pkg=${incomingPackage}`)
    // Deliver asynchronously so it doesn't fire during the same tick as send().
    queueMicrotask(() => this.messageHandler?.(serializeEnvelope(envelope)))
  }

  /** Deliver a push from the host, as the Mentra App sends one with no requestId (tests). */
  push(payload: Record<string, unknown>): void {
    const envelope: MiniappEnvelope = {payload}
    queueMicrotask(() => this.messageHandler?.(serializeEnvelope(envelope)))
  }

  private deliverSyntheticResult(
    requestId: string,
    requestType: string,
    requestPayload: Record<string, unknown>,
  ): void {
    const data = syntheticDataFor(requestId, requestType, requestPayload)
    const responsePayload = {
      type: MiniappResponseType.REQUEST_RESULT,
      ok: true,
      data,
    }
    const envelope: MiniappEnvelope = {payload: responsePayload, requestId}
    this.log(`-> REQUEST_RESULT (rid=${requestId}) synthetic ${requestType}`)
    queueMicrotask(() => this.messageHandler?.(serializeEnvelope(envelope)))
  }

  private log(...args: unknown[]): void {
    if (this.silent) return

    console.log(LOG_PREFIX, ...args)
  }
}

/**
 * Synthetic payload for an unrecognized request that nonetheless awaits a
 * REQUEST_RESULT. Returns enough shape to satisfy callers without crashing.
 */
function syntheticDataFor(requestId: string, requestType: string, requestPayload: Record<string, unknown>): unknown {
  switch (requestType) {
    case MiniappRequestType.CAMERA_FOV: {
      const presetFov =
        requestPayload.preset === "narrow"
          ? 82
          : requestPayload.preset === "wide"
            ? 118
            : requestPayload.preset === "standard"
              ? 102
              : undefined
      const fov = typeof requestPayload.fov === "number" ? requestPayload.fov : (presetFov ?? 102)
      const roi = requestPayload.roiPosition
      const roiPosition = roi === "bottom" ? "bottom" : roi === "top" ? "top" : "center"
      return {
        requestId,
        fov,
        roiPosition,
        timestamp: Date.now(),
      }
    }

    case MiniappRequestType.PHOTO_V2:
    case MiniappRequestType.PHOTO: {
      const dataUrl = `data:image/png;base64,${MOCK_PHOTO_BASE64}`
      // `takePhoto()` asks for the photo on the phone; `takeCloudPhoto()` still expects a download URL.
      if (requestType === MiniappRequestType.PHOTO && requestPayload.delivery !== "local") {
        return {photoUrl: dataUrl, requestId: "mock-photo"}
      }
      return {
        requestId: "mock-photo",
        key: MOCK_PHOTO_KEY,
        url: dataUrl,
        mimeType: "image/png",
        size: MOCK_PHOTO_BYTES,
      }
    }

    // Enough of `session.blob` to read the mock photo back: `session.blob.bytes(photo.key)`.
    case MiniappRequestType.BLOB_OPEN_READ: {
      if (requestPayload.key !== MOCK_PHOTO_KEY) return null
      const now = Date.now()
      return {
        handle: MOCK_PHOTO_HANDLE,
        meta: {
          key: MOCK_PHOTO_KEY,
          mimeType: "image/png",
          bytes: MOCK_PHOTO_BYTES,
          createdAt: now,
          updatedAt: now,
          uri: `data:image/png;base64,${MOCK_PHOTO_BASE64}`,
        },
      }
    }

    case MiniappRequestType.BLOB_READ:
      return requestPayload.handle === MOCK_PHOTO_HANDLE ? {base64: MOCK_PHOTO_BASE64, done: true} : null

    case MiniappRequestType.RGB_LED:
      return {type: "rgb_led_control_response", state: "success", requestId}

    case MiniappRequestType.LOCATION_POLL:
      // San Francisco fallback — using 0,0 puts dev sessions in the
      // Atlantic, which makes maps/navigation unusable in the WebView.
      return {lat: 37.7956, lng: -122.3933, accuracy: 0, timestamp: Date.now()}

    case MiniappRequestType.CALENDAR_LIST_EVENTS:
      return {events: [], truncated: false}

    case MiniappRequestType.STORAGE_GET:
      return {value: null}

    case MiniappRequestType.STORAGE_LIST:
      return {keys: []}

    case MiniappRequestType.SPEAK:
      return {audioUrl: null, durationMs: 0}

    case MiniappRequestType.SHARE:
    case MiniappRequestType.OPEN_URL:
    case MiniappRequestType.COPY_CLIPBOARD:
    case MiniappRequestType.DOWNLOAD:
    case MiniappRequestType.REQUEST_WIFI_SETUP:
    case MiniappRequestType.SET_WIFI_ADB_STATE:
      return {ok: true}

    case MiniappRequestType.SCAN_CODE:
      return {cancelled: true}

    default:
      return null
  }
}
