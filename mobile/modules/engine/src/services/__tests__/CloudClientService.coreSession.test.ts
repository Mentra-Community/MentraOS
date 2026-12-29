/// <reference types="bun-types" />

import {afterEach, beforeEach, describe, expect, mock, test} from "bun:test"
import {
  AuthExpiredError,
  AuthUnavailableError,
  CoreRequestError,
  CoreResponseError,
  HttpError,
  SessionChangedError,
  SessionRevocationError,
} from "@mentra/cloud-client"
import type {FleetReport} from "@mentra/cloud-protocol"

import {Fleet} from "../../../../../../cloud-v2/packages/cloud-client/src/modules/core/fleet"
import {Registry} from "../../../../../../cloud-v2/packages/cloud-client/src/modules/core/registry"
import {createHttpClient} from "../../../../../../cloud-v2/packages/cloud-client/src/http"
import type {FleetSendOutcome} from "../CloudClientService"

import {bluetoothSdk} from "./bluetoothSdkTestMock"
import {reactNative} from "./reactNativeTestMock"

// The Core session the Fleet reporter relies on: which Core the client was built for, whose token it holds, when
// that changes, and the guard that sends a Fleet batch only as the account and Core it was queued for.
;(globalThis as {__DEV__?: boolean}).__DEV__ = false
reactNative.Platform = {OS: "ios", Version: "26.0"}
bluetoothSdk.updateBluetoothSettings = mock(async () => {})
/** The native events the service listens to, by name. */
const nativeListeners = new Map<string, Set<(event: unknown) => void>>()
bluetoothSdk.addListener = (name: string, listener: (event: unknown) => void) => {
  const set = nativeListeners.get(name) ?? new Set()
  set.add(listener)
  nativeListeners.set(name, set)
  return {remove: () => set.delete(listener)}
}
const emitNative = (name: string, event: unknown) => {
  for (const listener of nativeListeners.get(name) ?? []) listener(event)
}

const CORE_X = "https://core.x.example"
const CORE_Y = "https://core.y.example"
const RUNTIME = "https://runtime.example"
const A = "user-a"
const B = "user-b"

type TokenMode = "ok" | "hang" | Error

/** A Core access token for an account: a JWT whose `sub` is the account (unsigned; the client never verifies it). */
function tokenFor(account: string | null): string {
  const claims = Buffer.from(JSON.stringify({sub: account ?? "", tenant_id: "tenant", exp: 4_102_444_800}))
  return `eyJhbGciOiJub25lIn0.${claims.toString("base64url")}.signature`
}

/**
 * A Core token source: whose token it hands out, and how the next request for one goes. Like the real client it
 * persists the refresh token, so a client built later resumes the stored account's Core session instead of
 * exchanging the host's current subject token; `clearSession` removes it and leaves the client inert.
 */
class FakeAuth {
  /** The account the client's stored token belongs to (what `identity` reads). */
  account: string | null = storedAccount ?? nextAccount
  /** Hands out another account's token than `identity` reports, to tell the two apart. */
  issueAs: string | null | undefined = undefined
  mode: TokenMode = nextTokenMode
  /** How the next `clearSession` goes: at once, held until `releaseClear`, or failing to revoke. */
  clearMode: TokenMode = "ok"
  private holding = false
  private cleared = false
  private pending: Array<() => void> = []
  private pendingClears: Array<() => void> = []

  readonly getCoreToken = mock(async (opts?: {forceRefresh?: boolean}): Promise<string> => {
    void opts
    if (this.cleared) throw new AuthExpiredError("auth session was cleared")
    if (this.mode === "hang") await new Promise<void>((resolve) => this.pending.push(resolve))
    if (this.cleared) throw new AuthExpiredError("auth session was cleared")
    if (this.mode instanceof Error) throw this.mode
    this.holding = true
    storedAccount = this.account
    return tokenFor(this.issueAs === undefined ? this.account : this.issueAs)
  })

  readonly getMiniappToken = mock(async (_packageName: string, _opts?: {minTtlMs?: number; fresh?: boolean}) => ({
    token: "miniapp-token",
    expiresAt: 1_900_000_000,
  }))

  /** Local credentials go at once (the stored one included); the revocation that follows may be held or fail. */
  readonly clearSession = mock(async (): Promise<void> => {
    this.cleared = true
    this.holding = false
    storedAccount = null
    if (this.clearMode === "hang") await new Promise<void>((resolve) => this.pendingClears.push(resolve))
    if (this.clearMode instanceof Error) throw this.clearMode
  })

  private readonly expiredHandlers = new Set<(expiry: {code?: string}) => void>()

  onExpired(handler: (expiry: {code?: string}) => void): () => void {
    this.expiredHandlers.add(handler)
    return () => this.expiredHandlers.delete(handler)
  }

  /** Core refused this client's sign-in, as the real client reports it. */
  expire(expiry: {code?: string}): void {
    for (const handler of this.expiredHandlers) handler(expiry)
  }

  /** Lets the token requests waiting in "hang" mode finish, in the mode now set. */
  release(): void {
    for (const resolve of this.pending.splice(0)) resolve()
  }

  /** Lets a held `clearSession` finish, in the clear mode now set. */
  releaseClear(): void {
    for (const resolve of this.pendingClears.splice(0)) resolve()
  }

  get identity(): {mentraUserId: string; tenantId: string} {
    if (!this.holding || !this.account)
      throw new AuthExpiredError("Core identity is unavailable before first Core sign-in")
    return {mentraUserId: this.account, tenantId: "tenant"}
  }
}

const ACK: FleetSendOutcome = {kind: "results", ack: {schemaVersion: 1, results: []}}

/**
 * Core's answer to `GET /api/client/fleet/desired-state`, through the real cloud-client HTTP client and `Fleet` (the
 * production status, body and account checks): a response, a transport failure, or a request held until released.
 */
let desiredStateAnswer: () => Response | Promise<Response> = () => new Response(null, {status: 204})
const desiredStateRequests: string[] = []
const desiredStateHttp = createHttpClient({
  baseUrl: CORE_X,
  logger: {debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined},
  fetch: (async (input: unknown, init?: RequestInit) => {
    desiredStateRequests.push(String((init?.headers as Record<string, string>)?.Authorization ?? ""))
    void input
    return desiredStateAnswer()
  }) as unknown as Parameters<typeof createHttpClient>[0]["fetch"],
  timers: {
    setTimeout(callback: () => void) {
      queueMicrotask(callback)
      return 0
    },
    clearTimeout: () => undefined,
    setInterval: () => 0,
    clearInterval: () => undefined,
  },
})

/** Core's answer to `POST /api/client/registry/register`, through the real cloud-client HTTP client and `Registry`. */
let registryAnswer: () => Response | Promise<Response> = () => Response.json({result: "archived"})
const registryRequests: Array<{url: string; method: string; authorization: string; body: unknown}> = []
const registryHttp = createHttpClient({
  baseUrl: CORE_X,
  logger: {debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined},
  fetch: (async (input: unknown, init?: RequestInit) => {
    registryRequests.push({
      url: String(input),
      method: String(init?.method),
      authorization: String((init?.headers as Record<string, string>)?.Authorization ?? ""),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
    })
    return registryAnswer()
  }) as unknown as Parameters<typeof createHttpClient>[0]["fetch"],
  timers: {
    setTimeout(callback: () => void) {
      queueMicrotask(callback)
      return 0
    },
    clearTimeout: () => undefined,
    setInterval: () => 0,
    clearInterval: () => undefined,
  },
})

class FakeCloudClient {
  static built: FakeCloudClient[] = []
  private readonly connectedHandlers: Array<() => void> = []
  readonly auth = new FakeAuth()
  readonly core?: {
    fleet: {report: ReturnType<typeof mock>; desiredState: Fleet["desiredState"]}
    registry: {registerMiniappUrl: Registry["registerMiniappUrl"]; registryStatus: Registry["registryStatus"]}
  }
  readonly runtime = {
    onStatusChanged: () => () => {},
    onTranscript: () => () => {},
    onTranslation: () => () => {},
    getStatus: () => ({status: "idle", audioTransport: null}),
    onConnected: (handler: () => void) => {
      this.connectedHandlers.push(handler)
    },
    onDisconnected: () => {},
    onError: () => {},
    connect: async () => {},
    close: () => {},
    reconnectNow: mock((_reason: string) => {}),
    setSubscriptions: async () => {},
  }

  constructor(
    readonly config: {
      endpoints: {core?: string; runtime: string}
      auth?: {core?: {getSubjectToken?: () => Promise<{token: string; type: string}>}}
    },
  ) {
    FakeCloudClient.built.push(this)
    if (config.endpoints.core) {
      const fleet = new Fleet(desiredStateHttp, this.auth)
      const registry = new Registry(registryHttp, this.auth)
      this.core = {
        fleet: {report: mock(async () => ACK), desiredState: fleet.desiredState.bind(fleet)},
        registry: {
          registerMiniappUrl: registry.registerMiniappUrl.bind(registry),
          registryStatus: registry.registryStatus.bind(registry),
        },
      }
    }
  }

  /** The Runtime's live session comes up. */
  connectRuntime(): void {
    for (const handler of this.connectedHandlers) handler()
  }
}
/** The account of the Core refresh token in the secure store, which a new client resumes. */
let storedAccount: string | null = null
let nextAccount: string | null = A
let nextTokenMode: TokenMode = "ok"
const latest = () => FakeCloudClient.built[FakeCloudClient.built.length - 1]

mock.module("@mentra/cloud-client/react-native", () => ({
  CloudClient: FakeCloudClient,
  setNativeHttp: () => {},
  setNativeUdp: () => {},
  setSecureStorage: () => {},
}))
mock.module("@mentra/crust", () => ({default: {}, nativeHttpRequest: async () => ({})}))

let authCallback: ((event: string, session: {token?: string | null} | null) => void) | null = null
const endpoints = {current: {core: CORE_X, runtime: RUNTIME} as {core?: string; runtime: string}}
/** An app that never signs in, like Mentra QC, configures an empty auth. */
let signedOut = false
/** The host's `SignInEndedError`, as `runtime/bootstrap` exports it. */
class SignInEndedError extends Error {
  constructor(readonly code: string) {
    super("The sign-in has ended: the person has to sign in again")
  }
}
/** How the host's `getSubjectToken` answers. */
let hostSubject: () => Promise<{token: string; type: string}> = async () => ({token: "subject", type: "mentra"})
mock.module("../../runtime/bootstrap", () => ({
  SignInEndedError,
  getAuth: () =>
    signedOut
      ? {}
      : {
          getSubjectToken: () => hostSubject(),
          getRuntimeToken: async () => "runtime-token",
          onStateChange: (callback: typeof authCallback) => {
            authCallback = callback
            return {unsubscribe: () => (authCallback = null)}
          },
        },
  getConfigValues: () => ({runtimeRealtimeSession: false, resolveCloudEndpoints: () => ({...endpoints.current})}),
  isFeatureEnabled: () => true,
}))
mock.module("../../stores/settings", () => ({
  SETTINGS: {core_token: {key: "core_token"}, lc3_frame_size: {key: "lc3_frame_size"}},
  useSettingsStore: {
    getState: () => ({
      getSetting: () => null,
      setSetting: async () => ({is_error: () => false}),
    }),
    subscribe: () => () => {},
  },
}))

/** The default MMKV instance's values, where the engine keeps the verified identity of the signed-in account. */
const kept = new Map<string, unknown>()
const ok = (value?: unknown) => ({is_ok: () => true, is_error: () => false, value})
mock.module("../../utils/storage", () => ({
  storage: {
    load: (key: string) =>
      kept.has(key) ? ok(kept.get(key)) : {is_ok: () => false, is_error: () => true, error: new Error("missing")},
    save: (key: string, value: unknown) => {
      kept.set(key, value)
      return ok()
    },
    remove: (key: string) => {
      kept.delete(key)
      return ok()
    },
  },
}))
mock.module("../../utils/cloudClient/RnUdpAdapter", () => ({createCloudUdpSocket: () => ({})}))
mock.module("../../utils/cloudClient/cloudSecureStore", () => ({cloudSecureStore: {delete: async () => {}}}))
mock.module("../../stores/cloudClientStatus", () => ({
  useCloudClientStatusStore: {
    getState: () => ({setSnapshot: () => {}, reset: () => {}, status: "idle", audioTransport: null}),
  },
}))
mock.module("../NotificationsEmitter", () => ({islandNotifications: {emit: () => {}}}))
mock.module("../CloudTranscriptE2EMetrics", () => ({logCloudV2TranscriptMetric: () => {}}))
const timers: Array<{run: () => void; ms: number}> = []
mock.module("../../utils/timers", () => ({
  BgTimer: {
    setTimeout: (run: () => void, ms: number) => timers.push({run, ms}),
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
  },
}))

const {cloudClientService, fleetDesiredStateClient} = await import("../CloudClientService")
type CoreSessionChange = Parameters<Parameters<typeof cloudClientService.onCoreSessionChanged>[0]>[0]

const IDENTITY_KEY = "mentra.localMiniapp.userId"
const BATCH: FleetReport = {schemaVersion: 1, records: []}

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

function reportOf(client: FakeCloudClient) {
  if (!client.core) throw new Error("this client has no Core")
  return client.core.fleet.report
}

beforeEach(() => {
  FakeCloudClient.built = []
  storedAccount = null
  nextAccount = A
  nextTokenMode = "ok"
  endpoints.current = {core: CORE_X, runtime: RUNTIME}
  hostSubject = async () => ({token: "subject", type: "mentra"})
  kept.clear()
})

afterEach(async () => {
  // Nothing a test held may outlive it: a token request left hanging would keep the engine's Bluetooth token sync
  // (one at a time, process-wide) waiting into the next test.
  nextTokenMode = "ok"
  for (const built of FakeCloudClient.built) {
    built.auth.mode = "ok"
    built.auth.clearMode = "ok"
    built.auth.release()
    built.auth.releaseClear()
  }
  cloudClientService.reconnect(null)
  cloudClientService.stop()
  // Token requests the teardown started must not land in the next test's secure store.
  await settle()
})

describe("an iOS network path change", () => {
  test("replaces the current client's runtime socket at once, and stops after stop()", () => {
    cloudClientService.init()
    const runtime = latest().runtime
    emitNative("network_path_changed", {
      type: "network_path_changed",
      from: "satisfied primary=cellular",
      to: "satisfied primary=wifi",
    })
    expect(runtime.reconnectNow).toHaveBeenCalledTimes(1)
    expect(runtime.reconnectNow.mock.calls[0]?.[0]).toContain("primary=cellular -> satisfied primary=wifi")

    cloudClientService.stop()
    emitNative("network_path_changed", {type: "network_path_changed", from: "a", to: "b"})
    expect(runtime.reconnectNow).toHaveBeenCalledTimes(1)
    expect(nativeListeners.get("network_path_changed")?.size ?? 0).toBe(0)
  })
})

describe("the account a miniapp's storage waits for", () => {
  test("fails after 60 seconds without an answer, and the next request gets it", async () => {
    nextTokenMode = "hang"
    cloudClientService.init()
    timers.length = 0
    const waiting = cloudClientService.resolveMentraUserId()
    const limit = timers.find(({ms}) => ms === 60_000)
    limit!.run()
    await expect(waiting).rejects.toThrow("Sign-in did not answer in time")

    latest().auth.mode = "ok"
    latest().auth.release()
    expect(await cloudClientService.resolveMentraUserId()).toBe(A)
  })
})

describe("an app that never signs in", () => {
  test("starts without a cloud client instead of failing", () => {
    signedOut = true
    try {
      const built = FakeCloudClient.built.length
      expect(() => cloudClientService.init()).not.toThrow()
      expect(FakeCloudClient.built.length).toBe(built)
      expect(cloudClientService.getCoreSession()).toBeNull()
    } finally {
      signedOut = false
    }
  })
})

describe("the Core session", () => {
  test("is null before the client exists, and without a Core", () => {
    expect(cloudClientService.getCoreSession()).toBeNull()
    endpoints.current = {runtime: RUNTIME}
    cloudClientService.init()
    expect(cloudClientService.hasCore()).toBe(false)
    expect(cloudClientService.getCoreSession()).toBeNull()
  })

  test("names the Core URL the client was built with, not the one the resolver gives now", async () => {
    cloudClientService.init()
    await settle()
    endpoints.current = {core: CORE_Y, runtime: RUNTIME}
    expect(cloudClientService.getCoreUrl()).toBe(CORE_Y)
    expect(cloudClientService.getCoreSession()).toEqual({coreUrl: CORE_X, mentraUserId: A})
  })

  test("names the account of the client's token, before the identity kept for the signed-in account", async () => {
    kept.set(IDENTITY_KEY, "kept-account")
    cloudClientService.init()
    await settle()
    expect(cloudClientService.getCoreSession()).toEqual({coreUrl: CORE_X, mentraUserId: A})
  })

  test("falls back to the kept identity while there is no token (offline), else to no account", async () => {
    nextTokenMode = new Error("offline")
    kept.set(IDENTITY_KEY, "kept-account")
    cloudClientService.init()
    await settle()
    expect(cloudClientService.getCoreSession()).toEqual({coreUrl: CORE_X, mentraUserId: "kept-account"})
    kept.clear()
    cloudClientService.stop()
    cloudClientService.init()
    await settle()
    expect(cloudClientService.getCoreSession()).toEqual({coreUrl: CORE_X, mentraUserId: null})
  })

  test("resolveCoreSession makes the token current first", async () => {
    nextTokenMode = new Error("offline")
    cloudClientService.init()
    await settle()
    expect(cloudClientService.getCoreSession()?.mentraUserId).toBeNull()
    latest().auth.mode = "ok"
    expect(await cloudClientService.resolveCoreSession()).toEqual({coreUrl: CORE_X, mentraUserId: A})
  })

  test.each([
    ["Core is unavailable", () => new AuthUnavailableError("refresh could not be completed; try again later")],
    ["the network failed", () => new HttpError("network", 0)],
    ["the host could not hand over a subject token", () => new Error("engine.configure: no subject token available")],
  ])(
    "resolveCoreSession rejects when no account is known and the token cannot be had because %s",
    async (_why, error) => {
      nextTokenMode = error()
      cloudClientService.init()
      await settle()
      // The account is not known, which is not the same as there being none.
      await expect(cloudClientService.resolveCoreSession()).rejects.toBeDefined()
    },
  )

  test("resolveCoreSession answers with the kept identity when the token cannot be had for now", async () => {
    nextTokenMode = new AuthUnavailableError("refresh could not be completed; try again later")
    kept.set(IDENTITY_KEY, "kept-account")
    cloudClientService.init()
    await settle()
    expect(await cloudClientService.resolveCoreSession()).toEqual({coreUrl: CORE_X, mentraUserId: "kept-account"})
  })

  test("signInToCore says Core took the credentials", async () => {
    cloudClientService.init()
    await settle()
    expect(await cloudClientService.signInToCore()).toEqual({kind: "signed_in"})
  })

  test("signInToCore passes on Core's refusal code", async () => {
    nextTokenMode = new AuthExpiredError("exchange request failed with status 401", {code: "unauthorized_client"})
    cloudClientService.init()
    await settle()
    expect(await cloudClientService.signInToCore()).toEqual({kind: "refused", code: "unauthorized_client"})
  })

  test.each([
    ["Core is unavailable", () => new AuthUnavailableError("exchange could not be completed; try again later")],
    ["the host could not hand over a subject token", () => new Error("engine.configure: no subject token available")],
    ["the session was cleared, which is no verdict from Core", () => new AuthExpiredError("auth session was cleared")],
  ])("signInToCore is unavailable, not refused, when %s", async (_why, error) => {
    nextTokenMode = error()
    cloudClientService.init()
    await settle()
    expect(await cloudClientService.signInToCore()).toEqual({kind: "unavailable"})
  })

  test("the host hears that the sign-in ended, with Core's code, from the current client only", async () => {
    const heard: Array<{code: string | null}> = []
    const unsubscribe = cloudClientService.onSignInEnded((ended) => heard.push(ended))
    try {
      cloudClientService.init()
      const first = latest()
      first.auth.expire({code: "unauthorized_client"})
      expect(heard).toEqual([{code: "unauthorized_client"}])

      // A client the engine replaced speaks for a session that is gone.
      cloudClientService.reconnect()
      expect(latest()).not.toBe(first)
      first.auth.expire({code: "invalid_grant"})
      latest().auth.expire({})
      expect(heard).toEqual([{code: "unauthorized_client"}, {code: null}])
    } finally {
      unsubscribe()
    }
  })

  test("an end heard before the app listens (Android's headless start) is told when it does, until the session is replaced", async () => {
    // Background recovery starts Engine with no Activity: Core refuses the session before anything listens.
    cloudClientService.init()
    latest().auth.expire({code: "unauthorized_client"})

    const late: Array<{code: string | null}> = []
    const unsubscribe = cloudClientService.onSignInEnded((ended) => late.push(ended))
    try {
      expect(late).toEqual([{code: "unauthorized_client"}])

      // A sign-out replaces the session that ended: a listener after it hears nothing.
      await settle()
      authCallback?.("SIGNED_OUT", null)
      const after: Array<{code: string | null}> = []
      cloudClientService.onSignInEnded((ended) => after.push(ended))()
      expect(after).toEqual([])
    } finally {
      unsubscribe()
    }

    // So does Engine stopping.
    latest().auth.expire({code: "invalid_grant"})
    cloudClientService.stop()
    const stopped: Array<{code: string | null}> = []
    cloudClientService.onSignInEnded((ended) => stopped.push(ended))()
    expect(stopped).toEqual([])
  })

  test("the host's SignInEndedError reaches the Cloud Client as a refusal with its code; other failures don't", async () => {
    cloudClientService.init()
    const getSubjectToken = latest().config.auth?.core?.getSubjectToken
    if (!getSubjectToken) throw new Error("the client was built without the host's subject token")

    hostSubject = async () => {
      throw new SignInEndedError("ENTRA_INTERACTION_REQUIRED")
    }
    const ended = await getSubjectToken().catch((e) => e)
    expect(ended).toBeInstanceOf(AuthExpiredError)
    expect((ended as AuthExpiredError).code).toBe("ENTRA_INTERACTION_REQUIRED")

    // Offline, or MSAL failing for any other reason: retried, never a reason to sign the person out.
    const offline = new Error("device_network_not_available")
    hostSubject = async () => {
      throw offline
    }
    expect(await getSubjectToken().catch((e) => e)).toBe(offline)
  })

  test("signInToCore is unavailable without a Core", async () => {
    endpoints.current = {runtime: RUNTIME}
    expect(await cloudClientService.signInToCore()).toEqual({kind: "unavailable"})
  })

  test("resolveCoreSession answers with no account when Core refused the credentials", async () => {
    nextTokenMode = new AuthExpiredError()
    cloudClientService.init()
    await settle()
    expect(await cloudClientService.resolveCoreSession()).toEqual({coreUrl: CORE_X, mentraUserId: null})
  })
})

describe("a miniapp auth token", () => {
  test("is requested from the client with the caller's options, a fresh mint included", async () => {
    cloudClientService.init()
    await settle()
    const {getMiniappToken} = latest().auth

    await cloudClientService.getMiniappAuthToken("com.mentra.call")
    await cloudClientService.getMiniappAuthToken("com.mentra.call", {minTtlMs: 60_000})
    const token = await cloudClientService.getMiniappAuthToken("com.mentra.call", {fresh: true})

    expect(getMiniappToken.mock.calls).toEqual([
      ["com.mentra.call", undefined],
      ["com.mentra.call", {minTtlMs: 60_000}],
      ["com.mentra.call", {fresh: true}],
    ])
    // Seconds from Core become the milliseconds the runtime schedules by.
    expect(token).toEqual({mentraUserId: A, tenantId: "tenant", token: "miniapp-token", expiresAt: 1_900_000_000_000})
  })
})

describe("sending a Fleet batch as an account", () => {
  test("sends as the expected account to the expected Core", async () => {
    cloudClientService.init()
    await settle()
    const signal = new AbortController().signal
    const outcome = await cloudClientService.core.fleet.reportAs({coreUrl: CORE_X, mentraUserId: A}, BATCH, {signal})
    expect(outcome).toEqual(ACK)
    // The token whose account was checked is the token sent.
    expect(reportOf(latest())).toHaveBeenCalledWith(BATCH, {signal, bearer: tokenFor(A)})
  })

  test("checks the account of the very token it sends, not what the client reports afterwards", async () => {
    cloudClientService.init()
    await settle()
    latest().auth.issueAs = B
    expect(await cloudClientService.core.fleet.reportAs({coreUrl: CORE_X, mentraUserId: A}, BATCH)).toEqual({
      kind: "session_changed",
    })
    expect(reportOf(latest())).not.toHaveBeenCalled()
  })

  test("an equivalent spelling of the Core URL is the same Core", async () => {
    cloudClientService.init()
    await settle()
    const sameCore = "HTTPS://Core.X.Example:443/"
    expect(await cloudClientService.core.fleet.reportAs({coreUrl: sameCore, mentraUserId: A}, BATCH)).toEqual(ACK)
    expect(reportOf(latest())).toHaveBeenCalledTimes(1)
  })

  test("refuses, sending nothing, for another Core", async () => {
    cloudClientService.init()
    await settle()
    expect(await cloudClientService.core.fleet.reportAs({coreUrl: CORE_Y, mentraUserId: A}, BATCH)).toEqual({
      kind: "session_changed",
    })
    expect(reportOf(latest())).not.toHaveBeenCalled()
  })

  test("refuses, sending nothing, when the client's token belongs to another account", async () => {
    cloudClientService.init()
    await settle()
    latest().auth.account = B
    expect(await cloudClientService.core.fleet.reportAs({coreUrl: CORE_X, mentraUserId: A}, BATCH)).toEqual({
      kind: "session_changed",
    })
    expect(reportOf(latest())).not.toHaveBeenCalled()
  })

  test("refuses, sending nothing, when the client is rebuilt while the token is fetched", async () => {
    cloudClientService.init()
    await settle()
    const old = latest()
    old.auth.mode = "hang"
    const sending = cloudClientService.core.fleet.reportAs({coreUrl: CORE_X, mentraUserId: A}, BATCH)
    cloudClientService.reconnect()
    old.auth.mode = "ok"
    old.auth.release()
    expect(await sending).toEqual({kind: "session_changed"})
    expect(reportOf(old)).not.toHaveBeenCalled()
    expect(reportOf(latest())).not.toHaveBeenCalled()
  })

  test("never builds a client of its own", async () => {
    expect(await cloudClientService.core.fleet.reportAs({coreUrl: CORE_X, mentraUserId: A}, BATCH)).toEqual({
      kind: "session_changed",
    })
    expect(FakeCloudClient.built).toEqual([])
  })

  test("a 401 force-refreshes the token once and answers unauthorized", async () => {
    cloudClientService.init()
    await settle()
    const client = latest()
    reportOf(client).mockImplementationOnce(async () => {
      throw new HttpError("unauthorized", 401)
    })
    client.auth.getCoreToken.mockClear()
    expect(await cloudClientService.core.fleet.reportAs({coreUrl: CORE_X, mentraUserId: A}, BATCH)).toEqual({
      kind: "unauthorized",
    })
    const forced = client.auth.getCoreToken.mock.calls.filter(([opts]) => opts?.forceRefresh === true)
    expect(forced).toHaveLength(1)
  })

  test("credentials that cannot be refreshed answer unauthorized after one forced refresh, sending nothing", async () => {
    cloudClientService.init()
    await settle()
    const client = latest()
    client.auth.mode = new AuthExpiredError()
    client.auth.getCoreToken.mockClear()
    expect(await cloudClientService.core.fleet.reportAs({coreUrl: CORE_X, mentraUserId: A}, BATCH)).toEqual({
      kind: "unauthorized",
    })
    expect(client.auth.getCoreToken.mock.calls.filter(([opts]) => opts?.forceRefresh === true)).toHaveLength(1)
    expect(reportOf(client)).not.toHaveBeenCalled()
  })

  test("a token failure that is not about credentials is unavailable, sending nothing", async () => {
    cloudClientService.init()
    await settle()
    latest().auth.mode = new HttpError("network", 0)
    expect(await cloudClientService.core.fleet.reportAs({coreUrl: CORE_X, mentraUserId: A}, BATCH)).toEqual({
      kind: "unavailable",
      retryAfterSeconds: null,
    })
    expect(reportOf(latest())).not.toHaveBeenCalled()
  })

  test("an aborted request is never sent", async () => {
    cloudClientService.init()
    await settle()
    const controller = new AbortController()
    controller.abort()
    await expect(
      cloudClientService.core.fleet.reportAs({coreUrl: CORE_X, mentraUserId: A}, BATCH, {signal: controller.signal}),
    ).rejects.toBeDefined()
    expect(reportOf(latest())).not.toHaveBeenCalled()
  })
})

describe("the reconciler's desired-state client", () => {
  const T = "2026-10-21T09:30:00Z"
  const managed = {
    status: "managed",
    revision: 5,
    generatedAt: T,
    workspace: {workspaceId: "ws_1", name: "Ridgeline"},
    entries: [
      {
        assignmentId: "asg_1",
        revision: 2,
        url: "https://private.example.com/miniapp",
        packageName: "com.example.private",
        selection: "latest",
      },
    ],
  }
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {status, headers: {"Content-Type": "application/json"}})

  beforeEach(() => {
    desiredStateRequests.length = 0
    desiredStateAnswer = () => json(200, managed)
  })

  test("resolves with a complete answer, fetched as the client's account", async () => {
    cloudClientService.init()
    await settle()
    expect(await fleetDesiredStateClient.fetch()).toEqual(managed as never)
    expect(desiredStateRequests).toEqual([`Bearer ${tokenFor(A)}`])
    desiredStateAnswer = () => json(200, {status: "unmanaged", revision: 6, generatedAt: T})
    expect((await fleetDesiredStateClient.fetch()).status).toBe("unmanaged")
  })

  const failures: Array<[string, () => Response | Promise<Response>, (error: unknown) => void]> = [
    [
      "503 fleet_unavailable",
      () => json(503, {error: "fleet_unavailable"}),
      (e) => expectStatus(e, 503, "fleet_unavailable"),
    ],
    [
      "404 fleet_not_installed",
      () => json(404, {error: "fleet_not_installed"}),
      (e) => expectStatus(e, 404, "fleet_not_installed"),
    ],
    ["404 without Fleet's code", () => new Response("not found", {status: 404}), (e) => expectStatus(e, 404)],
    ["403", () => json(403, {error: "forbidden"}), (e) => expectStatus(e, 403)],
    ["429", () => json(429, {error: "rate_limited"}), (e) => expectStatus(e, 429)],
    ["500", () => json(500, {error: "internal"}), (e) => expectStatus(e, 500)],
    [
      "a network failure",
      () => {
        throw new TypeError("Network request failed")
      },
      (e) => expectStatus(e, 0, "network_error"),
    ],
    ["an unknown status", () => json(200, {...managed, status: "paused"}), (e) => expectResponse(e, "unknown_status")],
    ["a body that is not desired state", () => json(200, {hello: "world"}), (e) => expectResponse(e, "invalid_shape")],
    [
      "a partial answer",
      () => json(200, {...managed, workspace: undefined}),
      (e) => expectResponse(e, "invalid_shape"),
    ],
    [
      "an entry without its URL",
      () => json(200, {...managed, entries: [{...managed.entries[0], url: undefined}]}),
      (e) => expectResponse(e, "invalid_shape"),
    ],
    ["an empty 200", () => new Response(null, {status: 200}), (e) => expect(e).toBeInstanceOf(CoreResponseError)],
  ]

  function expectStatus(error: unknown, status: number, code?: string): void {
    expect(error).toBeInstanceOf(CoreRequestError)
    expect((error as CoreRequestError).status).toBe(status)
    if (code) expect((error as CoreRequestError).code).toBe(code)
  }

  function expectResponse(error: unknown, reason: string): void {
    expect(error).toBeInstanceOf(CoreResponseError)
    expect((error as CoreResponseError).reason).toBe(reason)
  }

  for (const [name, answer, check] of failures) {
    test(`rejects for ${name}`, async () => {
      cloudClientService.init()
      await settle()
      desiredStateAnswer = answer
      const error = await fleetDesiredStateClient.fetch().then(
        (value) => ({resolved: value}),
        (reason: unknown) => reason,
      )
      check(error)
    })
  }

  test("rejects, fetching nothing, without a client or without an account", async () => {
    await expect(fleetDesiredStateClient.fetch()).rejects.toBeInstanceOf(SessionChangedError)
    expect(FakeCloudClient.built).toEqual([])
    nextTokenMode = new AuthExpiredError()
    cloudClientService.init()
    await settle()
    await expect(fleetDesiredStateClient.fetch()).rejects.toBeDefined()
    expect(desiredStateRequests).toEqual([])
  })

  test("rejects an answer that comes back after the account changed", async () => {
    cloudClientService.init()
    await settle()
    let release!: () => void
    desiredStateAnswer = () =>
      new Promise<Response>((resolve) => {
        release = () => resolve(json(200, managed))
      })
    const fetching = fleetDesiredStateClient.fetch()
    await settle()
    latest().auth.account = B
    release()
    await expect(fetching).rejects.toBeInstanceOf(SessionChangedError)
  })

  test("rejects an answer that comes back after the client was rebuilt", async () => {
    cloudClientService.init()
    await settle()
    let release!: () => void
    desiredStateAnswer = () =>
      new Promise<Response>((resolve) => {
        release = () => resolve(json(200, managed))
      })
    const fetching = fleetDesiredStateClient.fetch()
    await settle()
    cloudClientService.reconnect()
    release()
    await expect(fetching).rejects.toBeInstanceOf(SessionChangedError)
  })

  test("desiredStateAs refuses another Core or another account before sending", async () => {
    cloudClientService.init()
    await settle()
    await expect(
      cloudClientService.core.fleet.desiredStateAs({coreUrl: CORE_Y, mentraUserId: A}),
    ).rejects.toBeInstanceOf(SessionChangedError)
    await expect(
      cloudClientService.core.fleet.desiredStateAs({coreUrl: CORE_X, mentraUserId: B}),
    ).rejects.toBeInstanceOf(SessionChangedError)
    expect(desiredStateRequests).toEqual([])
  })
})

describe("registering a miniapp URL", () => {
  const request = {
    url: "https://tools.acme.com/app/",
    reported: {packageName: "com.acme.tools", name: "Acme Tools", version: "1.2.0", ageRating: "4+" as const},
  }

  beforeEach(() => {
    registryRequests.length = 0
    registryAnswer = () => Response.json({result: "archived"})
  })

  test("posts the URL and the phone's report to Core as the signed-in account, and answers Core's verdict", async () => {
    cloudClientService.init()
    await settle()
    await expect(cloudClientService.core.registry.register(request)).resolves.toEqual({result: "archived"})
    expect(registryRequests).toEqual([
      {
        url: `${CORE_X}/api/client/registry/register`,
        method: "POST",
        authorization: `Bearer ${tokenFor(A)}`,
        body: request,
      },
    ])
  })

  test("a refusal rejects with Core's status and code, for the installer to carry on without it", async () => {
    cloudClientService.init()
    await settle()
    registryAnswer = () =>
      Response.json(
        {error: "email_unverified", error_description: "registering a miniapp needs a verified email"},
        {
          status: 403,
        },
      )
    await expect(cloudClientService.core.registry.register(request)).rejects.toMatchObject({
      status: 403,
      code: "email_unverified",
    })
    registryAnswer = () => Response.json({result: "maybe"})
    await expect(cloudClientService.core.registry.register(request)).rejects.toBeInstanceOf(CoreResponseError)
  })

  test("without a Core it rejects and sends nothing", async () => {
    endpoints.current = {runtime: RUNTIME}
    cloudClientService.reconnect({runtime: RUNTIME})
    await settle()
    await expect(cloudClientService.core.registry.register(request)).rejects.toThrow()
    expect(registryRequests).toEqual([])
  })
})

describe("asking a Core's registry for status", () => {
  const request = {entries: [{url: "https://tools.acme.com/app/", version: "1.2.0"}]}
  const statuses = {
    statuses: [{url: "https://tools.acme.com/app/", status: "archived" as const}],
    validForSeconds: 3600,
  }

  beforeEach(() => {
    registryRequests.length = 0
    registryAnswer = () => Response.json(statuses)
  })

  test("asks that Core as the signed-in account, and answers Core's statuses", async () => {
    cloudClientService.init()
    await settle()
    await expect(cloudClientService.core.registry.statusAs(`${CORE_X}/`, request)).resolves.toEqual(statuses)
    expect(registryRequests).toEqual([
      {
        url: `${CORE_X}/api/client/registry/status`,
        method: "POST",
        authorization: `Bearer ${tokenFor(A)}`,
        body: request,
      },
    ])
  })

  test("answers null, sending nothing, for another Core or without a Core", async () => {
    cloudClientService.init()
    await settle()
    await expect(cloudClientService.core.registry.statusAs(CORE_Y, request)).resolves.toBeNull()
    endpoints.current = {runtime: RUNTIME}
    cloudClientService.reconnect({runtime: RUNTIME})
    await settle()
    await expect(cloudClientService.core.registry.statusAs(CORE_X, request)).resolves.toBeNull()
    expect(registryRequests).toEqual([])
  })

  test("drops an answer that comes back after the client was rebuilt", async () => {
    cloudClientService.init()
    await settle()
    let release!: () => void
    registryAnswer = () =>
      new Promise<Response>((resolve) => {
        release = () => resolve(Response.json(statuses))
      })
    const asking = cloudClientService.core.registry.statusAs(CORE_X, request)
    await settle()
    cloudClientService.reconnect()
    release()
    await expect(asking).resolves.toBeNull()
  })

  test("a refusal rejects with Core's status", async () => {
    cloudClientService.init()
    await settle()
    registryAnswer = () => Response.json({error: "unavailable"}, {status: 503})
    await expect(cloudClientService.core.registry.statusAs(CORE_X, request)).rejects.toMatchObject({status: 503})
  })
})

describe("Core session changes", () => {
  function listen(): CoreSessionChange[] {
    const changes: CoreSessionChange[] = []
    cloudClientService.onCoreSessionChanged((change) => changes.push(change))
    return changes
  }

  test("a sign-out reaches listeners with no account", async () => {
    cloudClientService.init()
    await settle()
    const changes = listen()
    authCallback?.("SIGNED_OUT", null)
    expect(changes).toEqual([{reason: "signed_out", coreUrl: CORE_X, mentraUserId: null}])
    expect(kept.has(IDENTITY_KEY)).toBe(false)
  })

  test("a sign-in reaches listeners after the previous account's identity is forgotten", async () => {
    cloudClientService.init()
    await settle()
    expect(kept.get(IDENTITY_KEY)).toBe(A)
    nextAccount = B
    nextTokenMode = "hang"
    const changes = listen()
    authCallback?.("SIGNED_IN", {token: "t"})
    await settle()
    // The sign-in rebuilds the client; neither change may name the old account.
    expect(changes).toEqual([
      {reason: "reconnect", coreUrl: CORE_X, mentraUserId: null},
      {reason: "signed_in", coreUrl: CORE_X, mentraUserId: null},
    ])
    // The rebuilt client exchanges the new sign-in rather than resuming the previous account's stored session.
    latest().auth.mode = "ok"
    latest().auth.release()
    expect(await cloudClientService.resolveCoreSession()).toEqual({coreUrl: CORE_X, mentraUserId: B})
  })

  test("a sign-in while the Runtime is connected replaces the previous account's Core session too", async () => {
    cloudClientService.init()
    await settle()
    const previous = latest()
    previous.connectRuntime()
    expect(cloudClientService.isConnected()).toBe(true)
    expect(cloudClientService.getCoreSession()).toEqual({coreUrl: CORE_X, mentraUserId: A})
    nextAccount = B
    // The new client's first token is an exchange, a network round trip away.
    nextTokenMode = "hang"
    const changes = listen()
    authCallback?.("SIGNED_IN", {token: "t"})
    await settle()
    expect(previous.auth.clearSession).toHaveBeenCalledTimes(1)
    expect(latest()).not.toBe(previous)
    expect(changes).toEqual([
      {reason: "reconnect", coreUrl: CORE_X, mentraUserId: null},
      {reason: "signed_in", coreUrl: CORE_X, mentraUserId: null},
    ])
    latest().auth.mode = "ok"
    latest().auth.release()
    expect(await cloudClientService.resolveCoreSession()).toEqual({coreUrl: CORE_X, mentraUserId: B})
    // Nothing is sent as the account that signed in before.
    expect(await cloudClientService.core.fleet.reportAs({coreUrl: CORE_X, mentraUserId: A}, BATCH)).toEqual({
      kind: "session_changed",
    })
    expect(reportOf(previous)).not.toHaveBeenCalled()
    expect(reportOf(latest())).not.toHaveBeenCalled()
  })

  test("the new client is built only once the previous credentials are gone, and nothing is sent in between", async () => {
    cloudClientService.init()
    await settle()
    const previous = latest()
    previous.auth.clearMode = "hang"
    nextAccount = B
    const changes = listen()
    authCallback?.("SIGNED_IN", {token: "t"})
    await settle()
    expect(FakeCloudClient.built).toHaveLength(1)
    expect(changes).toEqual([])
    expect(cloudClientService.getCoreSession()).toEqual({coreUrl: CORE_X, mentraUserId: null})
    expect(await cloudClientService.core.fleet.reportAs({coreUrl: CORE_X, mentraUserId: A}, BATCH)).toEqual({
      kind: "unauthorized",
    })
    expect(reportOf(previous)).not.toHaveBeenCalled()
    previous.auth.releaseClear()
    await settle()
    expect(FakeCloudClient.built).toHaveLength(2)
    expect(changes.map((change) => change.reason)).toEqual(["reconnect", "signed_in"])
  })

  test("a revocation that fails still leaves a client for the new sign-in", async () => {
    cloudClientService.init()
    await settle()
    const previous = latest()
    previous.auth.clearMode = new SessionRevocationError("Core session revocation failed")
    nextAccount = B
    const warn = mock(() => {})
    const originalWarn = console.warn
    console.warn = warn
    try {
      authCallback?.("SIGNED_IN", {token: "t"})
      await settle()
    } finally {
      console.warn = originalWarn
    }
    expect(previous.auth.clearSession).toHaveBeenCalledTimes(1)
    expect(latest()).not.toBe(previous)
    expect(await cloudClientService.resolveCoreSession()).toEqual({coreUrl: CORE_X, mentraUserId: B})
  })

  test("sign-ins in a row clear the previous credentials once and rebuild once", async () => {
    cloudClientService.init()
    await settle()
    const previous = latest()
    previous.auth.clearMode = "hang"
    authCallback?.("SIGNED_IN", {token: "t"})
    authCallback?.("SIGNED_IN", {token: "t"})
    await settle()
    previous.auth.releaseClear()
    await settle()
    expect(previous.auth.clearSession).toHaveBeenCalledTimes(1)
    expect(FakeCloudClient.built).toHaveLength(2)
  })

  test("a logout while the previous credentials are being cleared builds nothing", async () => {
    cloudClientService.init()
    await settle()
    const previous = latest()
    previous.auth.clearMode = "hang"
    const changes = listen()
    authCallback?.("SIGNED_IN", {token: "t"})
    await settle()
    cloudClientService.stop()
    previous.auth.releaseClear()
    await settle()
    expect(FakeCloudClient.built).toHaveLength(1)
    expect(changes).toEqual([])
  })

  test("a sign-in that carries no session to exchange leaves the Core credentials alone", async () => {
    cloudClientService.init()
    await settle()
    const previous = latest()
    previous.connectRuntime()
    const changes = listen()
    authCallback?.("SIGNED_IN", {token: null})
    await settle()
    expect(previous.auth.clearSession).not.toHaveBeenCalled()
    expect(FakeCloudClient.built).toHaveLength(1)
    expect(changes.map((change) => change.reason)).toEqual(["signed_in"])
  })

  test("without a Core, a sign-in while the Runtime is connected leaves the client as it is", async () => {
    endpoints.current = {runtime: RUNTIME}
    cloudClientService.init()
    await settle()
    latest().connectRuntime()
    const changes = listen()
    authCallback?.("SIGNED_IN", {token: "t"})
    await settle()
    expect(FakeCloudClient.built).toHaveLength(1)
    expect(changes).toEqual([{reason: "signed_in", coreUrl: null, mentraUserId: null}])
  })

  test("a reconnect to another Core reaches listeners with that Core", async () => {
    cloudClientService.init()
    await settle()
    const changes = listen()
    cloudClientService.reconnect({core: CORE_Y, runtime: RUNTIME})
    expect(changes).toHaveLength(1)
    expect(changes[0]).toMatchObject({reason: "reconnect", coreUrl: CORE_Y})
    expect(cloudClientService.getCoreSession()?.coreUrl).toBe(CORE_Y)
  })

  test("a failing listener does not stop the others, and unsubscribing works", async () => {
    cloudClientService.init()
    await settle()
    const warn = mock(() => {})
    const originalWarn = console.warn
    console.warn = warn
    try {
      const unsubscribe = cloudClientService.onCoreSessionChanged(() => {
        throw new Error("listener failed")
      })
      const changes = listen()
      cloudClientService.reconnect()
      expect(changes).toHaveLength(1)
      unsubscribe()
      cloudClientService.reconnect()
      expect(changes).toHaveLength(2)
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      console.warn = originalWarn
    }
  })
})
