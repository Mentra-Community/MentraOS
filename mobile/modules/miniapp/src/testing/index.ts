/**
 * @mentra/miniapp/testing — a fake `MiniappSession` to drive a miniapp's real background code in a test or a script,
 * with no phone and no glasses.
 *
 * It fakes the whole session the SDK gives a miniapp, every module, typed against the SDK's own interface: a member
 * added to the SDK doesn't compile here until it's faked. Each fake is the thinnest stand-in for its API, in three
 * ways:
 *
 * - **Inputs the script drives.** `emit(session.glasses.onBattery, {level: 20, charging: false})` calls every handler
 *   the miniapp gave that `on…` function, typed from it. Shortcuts for the usual ones: `say`/`hear` (transcription),
 *   `show` (the camera's next photos), `connect`, `press`, `request` (the screen calling `ui.handle`), `configure`,
 *   `permit`, `invoke` (another miniapp calling an action).
 * - **Outputs it records.** Every call the miniapp makes is in `calls`; `called(session.led.blink)` gives that one's
 *   arguments. Shortcuts: `spoken`, `sent` and `last` (the screen), `taken` (photos), `storage`, `blobs`.
 * - **Sensible defaults.** Storage and blob storage are kept in memory; `auth.fetch`, `blob.upload` and
 *   `blob.setFromUrl` go to the `fetch` given (often a backend in the same process); permissions are granted; the
 *   glasses take the photos shown; lists are empty; what can only be made up (a route, a meeting)
 *   rejects until the script answers it: `answer(session.location.getOnce, async () => ({lat: 1, lng: 2}))`.
 *
 * It isn't a simulator: no timing, no Bluetooth, no glasses behavior. Handlers get every event emitted to them (no
 * filtering by language or gesture).
 *
 * ```ts
 * import {fakeSession} from "@mentra/miniapp/testing"
 *
 * const fake = fakeSession({fetch: (url, init) => app.request(url.replace(BACKEND, ""), init), photos})
 * new MyController(fake.session).start()
 * fake.connect()
 * fake.show("dent")
 * await fake.say("there's a dent in the door, take a photo")
 * await fake.settled()
 * expect(fake.spoken).toContain("Noted the dent.")
 * ```
 */
import type {GlassesCapabilities, MiniappSession, PermissionRecord, PermissionType} from "../session"
import type {CameraSession, PhotoCapture, PhotoOptions, PhotoTaken, TakePhotoOptions} from "../modules/camera"
import type {ButtonPressData, LocationData, TranscriptionData} from "../modules/events"
import type {TranscriptionLanguage} from "../modules/languages"
import type {BlobMeta, BlobReader, BlobWriter} from "../modules/blob"
import {base64ToBytes} from "../modules/base64"
import {needsNewerMentraApp} from "../needsNewerApp"
import type {ActionHandler} from "../modules/actions"
import type {SpeakerStreamWriter} from "../modules/speaker"
import {rpcErrorFromUnknown, type IsRpc, type RpcReq, type UIInboundEnvelope, type UISendEnvelope} from "../modules/ui"

export type {RpcReplyEnvelope, UIInboundEnvelope, UISendEnvelope} from "../modules/ui"

/** The fetch the session's `auth.fetch`, `blob.upload` and `blob.setFromUrl` go to. */
export type FakeFetch = (url: string, init?: RequestInit) => Promise<Response>

export interface FakeSessionOptions {
  /**
   * Answers `session.auth.fetch`, and the transfers of `session.blob.upload` (a PUT of the blob) and
   * `session.blob.setFromUrl` (a GET): usually a backend in the same process, such as Hono's `app.request`.
   * Without it they reject.
   */
  fetch?: FakeFetch
  /** The photos the camera can hand out, by name (JPEG bytes); `show(name)` puts one in front of it. */
  photos?: Record<string, Uint8Array>
  /** `session.storage` to start with. */
  storage?: Record<string, string>
  /** `session.configuration`: the values a workspace or a deployment sets. */
  configuration?: Record<string, unknown>
  /**
   * Configuration keys a workspace sets with a value this Mentra App can't read: `configuration.get` throws
   * `NeedsNewerMentraAppError` for them, as an older Mentra App does.
   */
  unsupported?: string[]
  /** Permissions denied from the start (every other one is granted). */
  denied?: PermissionType[]
  packageName?: string
  userId?: string
  /** The person's name, as their account has it (`session.profile.get()`); default null, an account with none. */
  name?: string | null
  /** The person's preferred language (`session.language`); default "en-US". `null` is a Mentra App that sends none. */
  language?: TranscriptionLanguage | null
  /** Glasses connected from the start (default false: `connect()` connects them). */
  connected?: boolean
  /**
   * What the Mentra App reports for the glasses (`session.capabilities`) while they are connected, named by the model
   * `connect` is given: their camera's stream modes, their display. Default: the model name only.
   */
  glasses?: GlassesCapabilities
  /**
   * A screen the session talks to, as the Mentra App's web view does: every frame the SDK would send it (`ui.send`, and
   * the replies to the screen's calls given with `fromScreen`). A fake host passes them to its page (the miniapp
   * harness); without it, they are only recorded.
   */
  screen?: (frame: UISendEnvelope) => void
  /** The URL a blob's `url` gives the screen (default `mentra-blob://<key>`): a fake host serves it. */
  blobUrl?: (key: string) => string
}

/** A photo the camera handed out: which one, its blob key, and the options it was taken with. */
export interface FakePhoto {
  name: string
  key: string
  options: PhotoOptions
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Fn = (...args: any[]) => any
/** The handler an `on…` function takes: its last function parameter. */
type HandlerOf<F extends Fn> = Extract<Parameters<F>[number], Fn>

/**
 * A module's public surface, as a miniapp sees it: its public members without the SDK's own `_` internals, modules
 * within it (`phone.notifications`) the same. Faking it in full is what the compiler checks.
 */
export type Surface<T> = {
  [K in keyof T as K extends `_${string}` ? never : K]: T[K] extends Fn
    ? T[K]
    : null extends T[K]
      ? T[K]
      : T[K] extends object
        ? Surface<T[K]>
        : T[K]
}

export interface FakeSession<TChannels extends object = any> {
  /** The session to give the miniapp's controller. */
  readonly session: MiniappSession<TChannels>

  // ── what the miniapp did ──
  /** Every call the miniapp made to the session, by its path (`"led.blink"`), in order. */
  readonly calls: Array<{api: string; args: unknown[]}>
  /** The arguments of every call to this session function, in order: `called(fake.session.led.blink)`. */
  called<F extends Fn>(fn: F): Parameters<F>[]
  /** Every line said on the glasses (`speaker.speak`), in order. */
  readonly spoken: string[]
  /** Every message sent to the miniapp's screen (`ui.send`), in order. */
  readonly sent: Array<{channel: string; payload: unknown}>
  /** The last message sent to the screen on `channel`. */
  last<C extends keyof TChannels & string>(channel: C): TChannels[C] | undefined
  /** Every photo the camera handed out. */
  readonly taken: FakePhoto[]
  /** `session.storage`, as it is now. */
  readonly storage: Map<string, string>
  /** `session.blob`, as it is now: each key's bytes. */
  readonly blobs: Map<string, Uint8Array>
  /** Which of the `photos` these bytes are (a photo read back from blob storage and sent somewhere). */
  photoName(bytes: Uint8Array | ArrayBuffer): string | undefined

  // ── driving it ──
  /** Call every handler the miniapp gave this `on…` function: `emit(fake.session.imu.onAccel, data)`. */
  emit<F extends Fn>(on: F, ...data: Parameters<HandlerOf<F>>): void
  /** A session event (`session.on(event, …)`): "visibility", "colorScheme", "permissions", … */
  emitEvent(event: Parameters<MiniappSession["on"]>[0], ...data: unknown[]): void
  /** From now on, this session function answers with `impl` (the script's route, location, meeting, …). */
  answer<F extends Fn>(fn: F, impl: F): void
  /** One transcription event: a final one unless `isFinal` is false, its speech begun at `startedAt` (now). */
  hear(text: string, isFinal?: boolean, startedAt?: number): void
  /**
   * Something said, as speech recognition delivers it: lines of more than four words are heard half-said first (a
   * partial), then whole (the final). `partial: false` sends the final only.
   */
  say(text: string, options?: {partial?: boolean}): Promise<void>
  /** The next photos the camera takes, by name, in order. A photo asked for with none left rejects. */
  show(...names: string[]): void
  /** The glasses connect (or disconnect): the connection event, and the capabilities with it. */
  connect(connected?: boolean, modelName?: string): void
  /** The camera button: a short press also gives `camera.onButtonPhoto` handlers the next photo. */
  press(pressType?: ButtonPressData["pressType"]): void
  /** A configuration value changes (`configuration.onChange` hears it). */
  configure(key: string, value: unknown): void
  /** The person picks another language in the Mentra App (`session.onLanguageChange` hears it). */
  setLanguage(language: TranscriptionLanguage): void
  /** A permission is granted or taken away (`permissions.onUpdate` hears it). */
  permit(type: PermissionType, granted: boolean): void
  /** The screen opens: `ui.onOpen` handlers run. */
  open(): void
  /** The screen calls `channel`: answered by its `ui.handle` handler, or heard by its `ui.on` handlers. */
  request<C extends keyof TChannels & string>(
    channel: C,
    payload?: IsRpc<TChannels[C]> extends true ? RpcReq<TChannels[C]> : TChannels[C],
  ): Promise<unknown>
  /**
   * A frame from the screen, as the Mentra App delivers it: it opens (`UI_OPEN`), closes, calls a channel (`UI_MESSAGE`,
   * answered to `screen` with its `requestId`) or cancels a call. For a fake host; a script calls `request` instead.
   */
  fromScreen(frame: UIInboundEnvelope): void
  /** Another miniapp calls this miniapp's action (`actions.handle`). */
  invoke(actionId: string, params?: Record<string, unknown>, callerPackageName?: string): Promise<unknown>
  /** Resolves once no fetch, blob transfer or speech has been in flight for `quietMs` (default 100). */
  settled(quietMs?: number): Promise<void>
}

/** A fake that needs the script: it rejects until `answer` gives it one. */
class Unscripted extends Error {
  readonly code = "FAKE_SESSION"
}

/** What `blob.set` stores: bytes as they are, a string as the base64 it is (as the SDK). */
const bytesOf = (data: Uint8Array | ArrayBuffer | string): Uint8Array =>
  typeof data === "string" ? base64ToBytes(data) : new Uint8Array(data)

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const data = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0))
  let at = 0
  for (const chunk of chunks) {
    data.set(chunk, at)
    at += chunk.length
  }
  return data
}

/** Marks an `on…` member: `fakeSession` makes it a subscription the script drives with `emit`. */
const LISTENER = Symbol("listener")
const listener = Object.assign((() => () => {}) as (...args: never[]) => () => void, {[LISTENER]: true})

export function fakeSession<TChannels extends object = any>(options: FakeSessionOptions = {}): FakeSession<TChannels> {
  const photos = options.photos ?? {}
  const storage = new Map(Object.entries(options.storage ?? {}))
  const blobs = new Map<string, Uint8Array>()
  const meta = new Map<string, BlobMeta>()
  const configuration: Record<string, unknown> = {...options.configuration}
  const permissions = {
    location: true,
    microphone: true,
    camera: true,
    notifications: true,
    calendar: true,
    contacts: true,
    profile: true,
  }
  for (const type of options.denied ?? []) permissions[type] = false
  const calls: Array<{api: string; args: unknown[]; fn: Fn}> = []
  const spoken: string[] = []
  const sent: Array<{channel: string; payload: unknown}> = []
  const lastSent = new Map<string, unknown>()
  const taken: FakePhoto[] = []
  const shown: string[] = []
  const answers = new Map<Fn, Fn>()
  const handlers = new Map<Fn, Set<Fn>>()
  const events = new Map<string, Set<Fn>>()
  const screen = {handlers: new Map<string, Fn>(), listeners: new Map<string, Set<Fn>>()}
  /** The calls the screen made that are still running, to abort when it cancels one. */
  const screenCalls = new Map<string, AbortController>()
  let screenSeq = 0
  const actions = new Map<string, ActionHandler>()
  let lastLocation: LocationData | undefined
  let connected = options.connected ?? false
  let language: TranscriptionLanguage | null = options.language === undefined ? "en-US" : options.language
  let capabilities: MiniappSession["capabilities"] = connected ? {...options.glasses} : null

  // What's in flight, for `settled`.
  let inFlight = 0
  let quietSince = Date.now()
  const track = async <T>(work: () => Promise<T>): Promise<T> => {
    inFlight++
    try {
      return await work()
    } finally {
      if (--inFlight === 0) quietSince = Date.now()
    }
  }
  const fetch: FakeFetch = (url, init) => {
    if (!options.fetch) return Promise.reject(new Unscripted(`fakeSession has no fetch for ${url}.`))
    return track(() => options.fetch!(url, init))
  }
  const unscripted = (api: string) => () =>
    Promise.reject(new Unscripted(`fakeSession can't make up session.${api}: script it with answer().`))
  const subscribe = (set: Set<Fn>, handler: Fn) => {
    set.add(handler)
    return () => void set.delete(handler)
  }
  const fire = (on: Fn, ...data: unknown[]) => {
    for (const handler of [...(handlers.get(on) ?? [])]) handler(...data)
  }
  const fireEvent = (event: string, ...data: unknown[]) => {
    for (const handler of [...(events.get(event) ?? [])]) handler(...data)
  }

  // ── blob storage ──
  const put = (
    key: string,
    data: Uint8Array,
    mimeType = "application/octet-stream",
    name?: string,
    details?: BlobMeta["meta"],
  ): BlobMeta => {
    const now = Date.now()
    blobs.set(key, data)
    const entry = {
      key,
      ...(name ? {name} : {}),
      ...(details && Object.keys(details).length ? {meta: details} : {}),
      mimeType,
      bytes: data.length,
      createdAt: meta.get(key)?.createdAt ?? now,
      updatedAt: now,
      uri: `file:///fake/${key}`,
      url: options.blobUrl ? options.blobUrl(key) : `mentra-blob://${key}`,
    } as BlobMeta
    meta.set(key, entry)
    return entry
  }
  const found = (key: string): Uint8Array => {
    const data = blobs.get(key)
    if (!data) throw Object.assign(new Error(`No blob ${key}.`), {code: "NOT_FOUND"})
    return data
  }

  // ── the camera ──
  let shot = 0
  /** The next photo shown to the camera, kept as the camera's own blob. */
  const photo = (options: PhotoOptions): PhotoTaken => {
    const name = shown.shift()
    if (!name) throw new Unscripted("The camera was shown no photo: call show(name) first.")
    const bytes = photos[name]!
    const key = `camera/${++shot}-${name}.jpg`
    const {url} = put(key, new Uint8Array(bytes), "image/jpeg")
    taken.push({name, key, options})
    return {requestId: `photo-${shot}`, key, url, mimeType: "image/jpeg", size: bytes.length}
  }
  const capture = (options: TakePhotoOptions): PhotoCapture => {
    const done = new Promise<PhotoTaken>((resolve) => resolve(photo(options)))
    done.catch(() => undefined)
    return {
      photoId: `capture-${shot + 1}`,
      captured: done.then(() => undefined),
      photo: () => done,
      release: async () => {},
    }
  }

  const ok = async () => {}
  const surface: Surface<MiniappSession> = {
    auth: {
      get current() {
        return {mentraUserId: options.userId ?? "fake-user", token: "fake-token", expiresAt: Date.now() + 3_600_000}
      },
      get mentraUserId() {
        return options.userId ?? "fake-user"
      },
      oemId: null,
      getToken: async () => "fake-token",
      getAuthHeader: async () => "Bearer fake-token",
      fetch: (input, init) => fetch(input instanceof Request ? input.url : String(input), init),
      onUpdate: listener,
    },
    configuration: {
      get: (async (key: string) => {
        if (options.unsupported?.includes(key)) throw needsNewerMentraApp(`setting "${key}"`)
        return configuration[key]
      }) as Surface<MiniappSession>["configuration"]["get"],
      require: (async (key: string) => {
        if (configuration[key] === undefined) throw new Error(`Configuration ${key} isn't set.`)
        return configuration[key]
      }) as Surface<MiniappSession>["configuration"]["require"],
      getAll: async () => ({...configuration}),
      source: async (key) => (configuration[key] === undefined ? undefined : "deployment"),
      file: async () => null,
      onChange: listener,
    },
    display: {render: async () => ({status: "displayed"})},
    events: {subscribe: listener, unsubscribeAll: () => {}},
    speaker: {
      state: "idle",
      isPlaying: false,
      play: ok,
      speak: ((text: string | string[]) =>
        track(async () => {
          spoken.push(Array.isArray(text) ? text.join(" ") : text)
          return {completed: true}
        })) as Surface<MiniappSession>["speaker"]["speak"],
      createStream: async () => {
        const writer: Surface<SpeakerStreamWriter> = {
          streamId: "stream-1",
          write: async () => ({bufferedMs: 0}),
          writeBase64: async () => ({bufferedMs: 0}),
          close: async () => ({}),
          abort: ok,
        }
        // The SDK's writer is a class with private state: its public surface is what's checked above.
        return writer as unknown as SpeakerStreamWriter
      },
      stop: () => {},
      onStateChange: listener,
    },
    meeting: {
      state: {state: "idle", muted: false},
      join: unscripted("meeting.join"),
      call: unscripted("meeting.call"),
      addContact: unscripted("meeting.addContact"),
      getConfiguration: unscripted("meeting.getConfiguration"),
      getIdentity: unscripted("meeting.getIdentity"),
      create: unscripted("meeting.create"),
      retire: ok,
      prepare: ok,
      releasePrepared: ok,
      signIn: ok,
      signOut: ok,
      leave: ok,
      pauseVideoPublisher: async () => ({pauseId: "pause-1"}),
      resumeVideoPublisher: ok,
      showCard: ok,
      showImage: async () => ({shownAt: Date.now()}),
      showLive: ok,
      captureStill: unscripted("meeting.captureStill"),
      end: ok,
      admit: ok,
      setMuted: ok,
      setVideoEnabled: ok,
      updateVideoSource: ok,
      getState: async () => ({state: "idle", muted: false}),
      onState: listener,
      onVideoPublisher: listener,
    },
    link: {
      onChange: listener,
      openFast: ok,
      closeFast: ok,
    },
    camera: {
      get hasPermission() {
        return permissions.camera
      },
      setFov: async (request) => ({
        requestId: "fov",
        fov: "fov" in request && typeof request.fov === "number" ? request.fov : 0,
        roiPosition: ("roiPosition" in request && request.roiPosition) || "center",
        timestamp: Date.now(),
      }),
      onTransport: listener,
      onButtonPhoto: listener,
      takePhoto: async (options = {}) => photo(options),
      capture: ((options = {}) => capture(options)) as Surface<MiniappSession>["camera"]["capture"],
      open: ((opened = {}) => {
        let closed = false
        const camera: CameraSession = {
          capture: async (options = {}) => {
            if (closed) throw Object.assign(new Error("The camera session is closed."), {code: "CAMERA_CLOSED"})
            return capture({...opened, ...options})
          },
          ready: async () => {
            if (closed) throw Object.assign(new Error("The camera session is closed."), {code: "CAMERA_CLOSED"})
          },
          close: async () => void (closed = true),
        }
        return camera
      }) as Surface<MiniappSession>["camera"]["open"],
      warmUp: async () => ({release: ok}),
      light: {hold: async () => ({release: ok})} as Surface<MiniappSession>["camera"]["light"],
      startVideoRecording: async () => ({recordingId: "recording-1"}),
      stopVideoRecording: ok,
    },
    cloud: {
      status: {status: "connected", audioTransport: "ws"},
      connected: true,
      isConnected: () => true,
      onStatusChanged: listener,
    },
    dashboard: {setContent: () => {}},
    glasses: {
      onBattery: listener,
      onConnection: listener,
      onWifi: listener,
      onWearState: listener,
      requestWifiSetup: ok,
      setWifiAdbState: ok,
    },
    heading: {
      get hasPermission() {
        return permissions.location
      },
      onUpdate: listener,
    },
    imu: {onHeadPosition: listener, onAccel: listener, setEnabled: ok},
    input: {onButtonPress: listener, onTouch: listener},
    led: {
      turnOn: async () => ({state: "success", requestId: "led"}),
      turnOff: async () => ({state: "success", requestId: "led"}),
      blink: async () => ({state: "success", requestId: "led"}),
      solid: async () => ({state: "success", requestId: "led"}),
    },
    location: {
      get hasPermission() {
        return permissions.location
      },
      onUpdate: listener,
      getOnce: async () => {
        if (lastLocation) return lastLocation
        throw new Unscripted("fakeSession has no location yet: emit one, or script getOnce with answer().")
      },
    },
    mic: {
      onVoiceActivity: listener,
      onWakeWord: listener,
      onAudioChunk: listener,
      setVoiceActivityDetectionEnabled: ok,
      setLoudnessGateEnabled: ok,
      setWakeWordSensitivity: ok,
      acquire: async () => ({sessionId: 1, release: ok}),
      stop: () => {},
      get hasPermission() {
        return permissions.microphone
      },
    },
    navigation: {
      get hasPermission() {
        return permissions.location
      },
      requestPermission: async () => ({ok: true, accepted: true}),
      start: async () => ({ok: true}),
      stop: () => {},
      dev: {deviate: () => {}, setWrongSidewalkOffset: () => {}, setSkipCrossings: () => {}},
      onUpdate: listener,
      onRoute: listener,
      getState: async () => null,
      computeRoute: unscripted("navigation.computeRoute"),
      reverseGeocodeRoad: async () => ({ok: false, error: "fakeSession: script it with answer()."}),
      placeAutocomplete: async () => ({ok: true, suggestions: []}),
      placeDetails: async () => ({ok: false, error: "fakeSession: script it with answer()."}),
      onPivot: listener,
      getPivots: () => [],
      getActivePivot: () => null,
      getUpcomingPivot: () => null,
    },
    permissions: {
      has: (type) => permissions[type],
      getAll: () => ({...permissions}),
      onUpdate: listener,
      onPermissionError: listener,
    },
    phone: {
      notifications: {
        on: listener,
        onDismissed: listener,
        get hasPermission() {
          return permissions.notifications
        },
        stop: () => {},
      },
      calendar: {
        listEvents: async () => ({events: [], truncated: false}),
        get hasPermission() {
          return permissions.calendar
        },
      },
      isWifiEnabled: async () => true,
      requestWifiEnable: async () => ({enabled: true, cancelled: false}),
      onBattery: listener,
    },
    contacts: {
      // A Mentra account: no work directory. A script gives one with answer().
      getSources: async () => ({sources: []}),
      search: async () => ({directory: null, contacts: []}),
      list: async () => ({directory: null, contacts: [], next: null}),
      getPresence: async () => ({presence: {}}),
      get hasPermission() {
        return permissions.contacts
      },
    },
    profile: {
      get: async () => ({name: options.name?.trim() || null}),
      get hasPermission() {
        return permissions.profile
      },
    },
    storage: {
      get: async (key) => storage.get(key) ?? null,
      set: async (key, value) => void storage.set(key, value),
      delete: async (key) => void storage.delete(key),
      keys: async () => [...storage.keys()],
      list: async () => [...storage.keys()],
      clear: async () => storage.clear(),
      has: async (key) => storage.has(key),
      getAll: async () => Object.fromEntries(storage),
      setMultiple: async (values) => {
        for (const [key, value] of Object.entries(values)) storage.set(key, value)
      },
      flush: ok,
    },
    blob: {
      set: async (key, data, opts = {}) => put(key, bytesOf(data), opts.mimeType, opts.name, opts.meta),
      setFromUrl: (key, url, opts = {}) =>
        track(async () => {
          const response = await fetch(url)
          if (!response.ok) throw new Error(`${url} answered ${response.status}.`)
          return put(key, new Uint8Array(await response.arrayBuffer()), opts.mimeType, opts.name, opts.meta)
        }),
      upload: (key, url, opts = {}) =>
        track(async () => {
          const body = found(key) as BodyInit
          const response = await fetch(url, {method: opts.method ?? "PUT", headers: opts.headers, body})
          // As the host: a non-2xx answer rejects.
          if (!response.ok)
            throw Object.assign(new Error(`${url} answered ${response.status}.`), {code: "BLOB_UPLOAD_FAILED"})
          return {status: response.status}
        }),
      // The worker picked no file; a script picks one with answer().
      importFile: async () => null,
      createWriteStream: async (key, opts = {}) => {
        const chunks: Uint8Array[] = []
        const writer: Surface<BlobWriter> = {
          key,
          write: async (chunk) => void chunks.push(new Uint8Array(chunk)),
          writeBase64: async (b64) => void chunks.push(base64ToBytes(b64)),
          writeAt: async (offset, chunk) => {
            const joined = concat(chunks)
            const data = new Uint8Array(Math.max(joined.length, offset + chunk.byteLength))
            data.set(joined)
            data.set(new Uint8Array(chunk), offset)
            chunks.splice(0, chunks.length, data)
          },
          // As the host: what `close` is given merges into what the stream was opened with.
          close: async (more) => put(key, concat(chunks), opts.mimeType, opts.name, {...opts.meta, ...more}),
          abort: async () => void (chunks.length = 0),
        }
        return writer as unknown as BlobWriter
      },
      copy: async (from, key) => {
        const source = meta.get(from)
        return put(key, new Uint8Array(found(from)), source?.mimeType, source?.name, source?.meta)
      },
      setCached: async (key) => (found(key), meta.get(key)!),
      get: async (key) => meta.get(key) ?? null,
      stat: async (key) => meta.get(key) ?? null,
      has: async (key) => blobs.has(key),
      keys: async () => [...blobs.keys()],
      list: async () => [...meta.values()],
      createReadStream: async (key) => {
        const data = found(key)
        let at = 0
        const reader: Surface<BlobReader> = {
          handle: key,
          meta: meta.get(key)!,
          read: async (maxBytes = 256 * 1024) => {
            const bytes = data.slice(at, at + maxBytes)
            at += bytes.length
            return {bytes, done: at >= data.length}
          },
          close: ok,
        }
        return reader as unknown as BlobReader
      },
      bytes: async (key) => (blobs.has(key) ? new Uint8Array(blobs.get(key)!) : null),
      usage: async () => ({
        bytes: [...blobs.values()].reduce((total, data) => total + data.length, 0),
        count: blobs.size,
        quotaBytes: 64 * 1024 ** 3,
      }),
      delete: async (key) => void (blobs.delete(key), meta.delete(key)),
      clear: async () => void (blobs.clear(), meta.clear()),
      share: async () => ({success: true}),
    },
    stream: {
      preview: unscripted("stream.preview"),
      startStream: unscripted("stream.startStream"),
      onStatus: listener,
      stop: ok,
    },
    system: {
      share: async () => ({success: true}),
      openUrl: () => {},
      copyToClipboard: ok,
      download: async () => ({success: true}),
      scanCode: async () => ({cancelled: true}),
    },
    transcription: {
      on: listener,
      forLanguage: listener,
      configure: ok,
      onModelStatus: listener,
      onIntent: listener,
      finishUtterance: async () => null,
      stop: () => {},
      get hasPermission() {
        return permissions.microphone
      },
    },
    translation: {
      on: listener,
      to: listener,
      fromTo: listener,
      forLanguagePair: listener,
      stop: () => {},
      get hasPermission() {
        return permissions.microphone
      },
    },
    ui: {
      isOpen: () => true,
      onOpen: listener,
      onClose: listener,
      send: (channel: string, payload: unknown) => {
        sent.push({channel, payload})
        lastSent.set(channel, payload)
        options.screen?.({type: "UI_SEND", channel, payload, seq: ++screenSeq})
      },
      on: ((channel: string, handler: Fn) => {
        const set = screen.listeners.get(channel) ?? new Set()
        screen.listeners.set(channel, set)
        return subscribe(set, handler)
      }) as Surface<MiniappSession>["ui"]["on"],
      handle: ((channel: string, handler: Fn) => {
        screen.handlers.set(channel, handler)
        return () => void screen.handlers.delete(channel)
      }) as Surface<MiniappSession>["ui"]["handle"],
    },
    miniapps: {
      list: async () => [],
      start: ok,
      open: ok,
      stop: ok,
      openHostScreen: ok,
      openSettingsPage: ok,
      checkPermissions: async () => ({required: [], missing: []}),
      install: unscripted("miniapps.install"),
      checkInstallCompatibility: unscripted("miniapps.checkInstallCompatibility"),
      uninstall: ok,
    },
    actions: {
      invoke: unscripted("actions.invoke"),
      handle: (actionId, handler) => {
        actions.set(actionId, handler)
        return () => void actions.delete(actionId)
      },
    },
    telemetry: {capture: () => {}},
    get capabilities() {
      return capabilities
    },
    hostFeatures: null,
    userId: options.userId ?? "fake-user",
    packageName: options.packageName ?? "com.example.fake",
    visibility: "foreground",
    colorScheme: "light",
    get language() {
      return language
    },
    ready: true,
    handshakeDone: true,
    connect: ok,
    retryHandshakeOnTimeout: () => {},
    announceInitReady: () => {},
    reportInitReady: () => {},
    waitForReady: ok,
    isConnected: () => true,
    disconnect: () => fireEvent("beforeDisconnect", "disconnect"),
    sendOneShot: () => {
      throw new Unscripted("fakeSession has no raw protocol: use the session's modules.")
    },
    sendRequest: () => Promise.reject(new Unscripted("fakeSession has no raw protocol: use the session's modules.")),
    on: ((event: string, handler: Fn) => {
      const set = events.get(event) ?? new Set()
      events.set(event, set)
      return subscribe(set, handler)
    }) as Surface<MiniappSession>["on"],
    off: ((event: string, handler: Fn) => void events.get(event)?.delete(handler)) as Surface<MiniappSession>["off"],
    onBeforeDisconnect: (handler) => surface.on("beforeDisconnect", handler),
    onVisibilityChange: (handler) => surface.on("visibility", handler),
    onCapabilitiesChange: (handler) => surface.on("capabilities", handler),
    onColorSchemeChange: (handler) => surface.on("colorScheme", handler),
    onLanguageChange: (handler) => surface.on("language", handler),
  }

  /**
   * Every function of the surface, wrapped once: an `on…` marked `listener` keeps the handlers it's given for `emit`;
   * any other records its call and answers as the script says (`answer`), or as its default.
   */
  const wrap = (target: Record<string, unknown>, path: string) => {
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(target))) {
      const value = descriptor.value as unknown
      const api = path ? `${path}.${key}` : key
      if (typeof value === "function") {
        const impl = value as Fn
        if (LISTENER in impl) {
          const set = new Set<Fn>()
          const on: Fn = (...args: unknown[]) =>
            subscribe(set, args.filter((arg) => typeof arg === "function").pop() as Fn)
          handlers.set(on, set)
          target[key] = on
        } else {
          const wrapped: Fn = (...args: unknown[]) => {
            calls.push({api, args, fn: wrapped})
            return (answers.get(wrapped) ?? impl)(...args)
          }
          target[key] = wrapped
        }
      } else if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
        // A module, or one within a module (`phone.notifications`); a plain value (`meeting.state`) has no function.
        wrap(value as Record<string, unknown>, api)
      }
    }
  }
  wrap(surface as unknown as Record<string, unknown>, "")
  const session = surface as unknown as MiniappSession<TChannels>

  const fake: FakeSession<TChannels> = {
    session,
    get calls() {
      return calls.map(({api, args}) => ({api, args}))
    },
    called: (fn) => calls.filter((call) => call.fn === fn).map(({args}) => args as never),
    spoken,
    sent,
    last: (channel) => lastSent.get(channel) as never,
    taken,
    storage,
    blobs,
    photoName: (data) => {
      const bytes = new Uint8Array(data)
      return Object.keys(photos).find((name) => sameBytes(photos[name]!, bytes))
    },
    emit: (on, ...data) => {
      if (!handlers.has(on)) throw new Unscripted("emit() takes one of the session's on… functions.")
      if (on === session.location.onUpdate) lastLocation = data[0] as LocationData
      fire(on, ...data)
    },
    emitEvent: (event, ...data) => fireEvent(event, ...data),
    answer: (fn, impl) => void answers.set(fn, impl),
    hear: (text, isFinal = true, startedAt = Date.now()) => {
      const data: TranscriptionData = {text, isFinal, source: "cloud", startedAt}
      fire(session.transcription.on, data)
      fire(session.transcription.forLanguage, data)
    },
    say: async (text, {partial = true} = {}) => {
      const words = text.split(" ")
      if (partial && words.length > 4) {
        fake.hear(words.slice(0, Math.ceil(words.length / 2)).join(" "), false)
        // The partial's work starts before the final arrives, as on a phone.
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      fake.hear(text, true)
    },
    show: (...names) => {
      for (const name of names) if (!photos[name]) throw new Unscripted(`No photo named ${name}.`)
      shown.push(...names)
    },
    connect: (now = true, modelName) => {
      connected = now
      // What the Mentra App reports: the model's capabilities, named by its model.
      capabilities = now ? {...options.glasses, ...(modelName ? {modelName} : {})} : null
      fireEvent("capabilities", capabilities)
      fire(session.glasses.onConnection, {connected, ...(modelName ? {modelName} : {})})
    },
    press: (pressType = "short") => {
      fire(session.input.onButtonPress, {buttonId: "camera", pressType})
      if (pressType === "short" && handlers.get(session.camera.onButtonPhoto)?.size) {
        fire(session.camera.onButtonPhoto, capture({}))
      }
    },
    configure: (key, value) => {
      configuration[key] = value
      fire(session.configuration.onChange, [key])
      fireEvent("configuration", [key])
    },
    setLanguage: (next) => {
      language = next
      fireEvent("language", next)
    },
    permit: (type, granted) => {
      permissions[type] = granted
      const record: PermissionRecord = {...permissions}
      fire(session.permissions.onUpdate, record)
      fireEvent("permissions", record)
    },
    open: () => fire(session.ui.onOpen),
    request: async (channel, payload) => {
      const handler = screen.handlers.get(channel)
      if (handler) return handler(payload, {signal: new AbortController().signal})
      const heard = screen.listeners.get(channel)
      if (!heard?.size) throw new Unscripted(`The miniapp doesn't listen on ${channel}.`)
      for (const listener of [...heard]) listener(payload)
      return undefined
    },
    fromScreen: (frame) => {
      if (frame.type === "UI_OPEN") return fire(session.ui.onOpen)
      if (frame.type === "UI_CLOSE") return fire(session.ui.onClose)
      if (frame.type === "UI_CANCEL") return screenCalls.get(frame.requestId)?.abort()
      const {channel, payload, requestId} = frame
      if (requestId === undefined) {
        for (const listener of [...(screen.listeners.get(channel) ?? [])]) listener(payload)
        return
      }
      // As the SDK's `ui.handle`: the handler's result or error goes back with the call's id, unless it was cancelled.
      const reply = (answer: {ok: true; result: unknown} | {ok: false; error: unknown}) => {
        const cancelled = screenCalls.get(requestId)?.signal.aborted
        screenCalls.delete(requestId)
        if (cancelled) return
        const payload = answer.ok ? answer : {ok: false as const, error: rpcErrorFromUnknown(answer.error)}
        options.screen?.({type: "UI_SEND", channel, payload, seq: ++screenSeq, requestId})
      }
      const handler = screen.handlers.get(channel)
      if (!handler) return reply({ok: false, error: new Error(`no handler registered for "${channel}"`)})
      const controller = new AbortController()
      screenCalls.set(requestId, controller)
      Promise.resolve()
        .then(() => handler(payload, {signal: controller.signal}))
        .then(
          (result) => reply({ok: true, result}),
          (error) => reply({ok: false, error}),
        )
    },
    invoke: async (actionId, params = {}, callerPackageName = "com.example.caller") => {
      const handler = actions.get(actionId)
      if (!handler) throw new Unscripted(`The miniapp has no action ${actionId}.`)
      return handler(params, {callerPackageName})
    },
    settled: async (quietMs = 100) => {
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, 10))
        if (inFlight === 0 && Date.now() - quietSince >= quietMs) return
      }
    },
  }
  return fake
}
