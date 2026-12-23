import {describe, expect, mock, test} from "bun:test"
import {readFileSync} from "node:fs"

import {TransientActionWakeCoordinator} from "../TransientActionWakeCoordinator"
import {MentraJSRouter, type MentraJSCrustBinding} from "../MentraJSRouter"
import {MentraJSCrashController} from "../MentraJSCrashController"
import {advanceMiniappPingLiveness, shouldHoldMiniappPingLiveness} from "../MiniappLiveness"
import {isDevelopmentApp, packageNameOfApp} from "../miniappAppId"
import {preferDevCopy} from "../devCopyRouting"
import type localMiniappRuntime from "../LocalMiniappRuntime"
import type {ClientApp} from "../../types"

mock.module("../../utils/timers", () => ({BgTimer: {setTimeout, clearTimeout}}))
const {MiniappRequests} = await import("../MiniappRequests")

// Exercise the actual broker methods without booting native audio/Bluetooth,
// following the runtime's other isolated handler suites.
const source = readFileSync(new URL("../LocalMiniappRuntime.ts", import.meta.url), "utf8")
const methods = [
  "actionError",
  "invokeDeclaredAction",
  "invokeRoutedAction",
  "requestMiniappAuth",
  "invokeActionFromHost",
  "resolveInteropTarget",
  "clearActionState",
  "finalizeActionCall",
  "doPingRound",
  "hasLiveMeetingAttempt",
]
  .map((name) => {
    const start = source.search(new RegExp(`^  (?:private|public) (?:async )?${name}\\(`, "m"))
    if (start < 0) throw new Error(`Missing runtime method ${name}`)
    const rest = source.slice(start)
    const end = rest.search(/^ {2}}$/m)
    if (end < 0) throw new Error(`Missing end of runtime method ${name}`)
    return rest.slice(0, end + 3)
  })
  .join("\n")
const compiled = new Bun.Transpiler({loader: "ts"}).transformSync(`class Host { ${methods} }`)

type Action = NonNullable<ClientApp["actions"]>[number]
interface Host {
  requests: InstanceType<typeof MiniappRequests>
  actionPayloadTooLarge: () => boolean
  interopApps: () => ClientApp[]
  connectedApps: Map<string, object>
  onLivenessTimeout: ((packageName: string) => void) | null
  unregisterApp: (packageName: string) => void
  clearActionState: (packageName: string) => void
  doPingRound: () => void
  transientActionWakes: TransientActionWakeCoordinator
  actionCalls: Map<string, unknown>
  actionCallSeq: number
  sendToMiniapp: (target: string, message: {callId: string; actionId: string}) => void
  invokeActionFromHost: (target: string, action: string) => Promise<unknown>
  resolveInteropTarget: (target: string) => string
  invokeDeclaredAction: (
    caller: string,
    target: string,
    action: string,
    params: object,
    timeout: number,
    host: boolean,
  ) => Promise<unknown>
  finalizeActionCall: (callId: string, ok: boolean, result: unknown) => void
}

const packageName = "com.mentra.store"
const maintenance: Action = {
  id: "reconcile_updates",
  description: "Update installed miniapps",
  audience: "host",
  lifecycle: "transient",
}

/** The Core client the routed actions mint through: which tokens were asked for. */
const minted: Array<{packageName: string; opts: unknown}> = []
let activeVersion = "1.0.0"
const cloudClient = {
  hasCore: () => true,
  getMiniappAuthToken: async (packageName: string, opts: unknown) => {
    minted.push({packageName, opts})
    return {token: "miniapp-token", mentraUserId: "mu_1", expiresAt: 0}
  },
}

function harness(action = maintenance, deploymentAllows = true, available = false, appId = packageName) {
  const app = {packageName: appId, local: true, actions: [action]} as ClientApp
  const installed = mock(async () => (deploymentAllows ? [app] : []))
  const errors = Object.fromEntries(
    [
      "APP_NOT_FOUND",
      "ACTION_NOT_FOUND",
      "WAKE_FAILED",
      "INTERNAL",
      "NOT_CONNECTED",
      "ACTION_TIMEOUT",
      "PAYLOAD_TOO_LARGE",
    ].map((code) => [code, code]),
  )
  const HostClass = new Function(
    "appRegistry",
    "isMiniappAvailable",
    "islandNotifications",
    "MiniappErrorCode",
    "MiniappResponseType",
    "HOST_ACTION_CALLER",
    "BgTimer",
    "advanceMiniappPingLiveness",
    "shouldHoldMiniappPingLiveness",
    "PING_TIMEOUT_THRESHOLD",
    "MiniappRequestType",
    "LOG_TAG",
    "cloudClientService",
    "isDevelopmentApp",
    "packageNameOfApp",
    "preferDevCopy",
    `${compiled}; return Host`,
  )(
    {getInstalledMiniapps: installed, getActiveVersion: async () => activeVersion, getMiniappManifest: () => ({})},
    () => available,
    {emit: () => {}},
    errors,
    {ACTION_CALL: "action"},
    "host",
    {setTimeout, clearTimeout},
    advanceMiniappPingLiveness,
    shouldHoldMiniappPingLiveness,
    6,
    {PING: "ping"},
    "TEST",
    cloudClient,
    isDevelopmentApp,
    packageNameOfApp,
    preferDevCopy,
  ) as new () => Host
  const host = new HostClass()
  host.requests = new MiniappRequests(() => {})
  host.actionPayloadTooLarge = () => false
  host.interopApps = () => (available ? [app] : [])
  host.connectedApps = new Map()
  host.actionCalls = new Map()
  host.actionCallSeq = 0
  const wake = mock(async () => {
    host.connectedApps.set(packageName, {})
  })
  const stop = mock(async () => {
    host.connectedApps.delete(packageName)
  })
  host.transientActionWakes = new TransientActionWakeCoordinator({
    isContextRunning: () => host.connectedApps.has(packageName),
    isProjectedRunning: () => false,
    ensureConnectedHidden: wake,
    stopContext: stop,
  })
  const delivered = mock((_target: string, message: {callId: string; actionId: string}) => {
    host.finalizeActionCall(message.callId, true, {updated: 1})
  })
  host.sendToMiniapp = delivered
  return {host, installed, wake, stop, delivered}
}

describe("actions on listed miniapps", () => {
  test("a miniapp cannot call another miniapp's host-only action", async () => {
    const h = harness(maintenance, true, true)
    await expect(
      h.host.invokeDeclaredAction("com.mentra.ai", packageName, maintenance.id, {}, 6000, false),
    ).rejects.toMatchObject({code: "ACTION_NOT_FOUND"})
    expect(h.wake).not.toHaveBeenCalled()
  })

  test("a persistent action is refused while its miniapp cannot start (for example, while updating)", async () => {
    const h = harness({...maintenance, audience: "system", lifecycle: "persistent"}, true, true)
    const host = h.host as unknown as {startInteropApp: (target: string) => Promise<boolean>}
    host.startInteropApp = async () => false
    await expect(
      h.host.invokeDeclaredAction("com.mentra.ai", packageName, maintenance.id, {}, 6000, false),
    ).rejects.toMatchObject({code: "WAKE_FAILED"})
    expect(h.delivered).not.toHaveBeenCalled()
  })
})

describe("actions go to the dev copy when one is installed", () => {
  const startCall: Action = {id: "start_call", description: "Start a call", audience: "system", lifecycle: "persistent"}

  /** The release (`releaseHasAction` says whether it declares start_call) and, optionally, its dev copy, which does. */
  function withCopies(devCopy: boolean, releaseHasAction = false) {
    const h = harness(startCall, true, true)
    const release = {packageName, local: true, actions: releaseHasAction ? [startCall] : []} as ClientApp
    const dev = {packageName: `${packageName}@dev`, local: true, actions: [startCall]} as ClientApp
    h.host.interopApps = () => (devCopy ? [release, dev] : [release])
    const started: string[] = []
    Object.assign(h.host, {
      startInteropApp: async (target: string) => {
        started.push(target)
        h.host.connectedApps.set(target, {})
        return true
      },
    })
    return {...h, started}
  }

  test("a call by package name reaches the installed dev copy", async () => {
    const h = withCopies(true)
    expect(await h.host.invokeDeclaredAction("com.mentra.ai", packageName, startCall.id, {}, 6000, false)).toEqual({
      updated: 1,
    })
    expect(h.started).toEqual([`${packageName}@dev`])
    expect(h.delivered.mock.calls[0]?.[0]).toBe(`${packageName}@dev`)
  })

  test("the dev copy wins even when the release declares the action too", async () => {
    const h = withCopies(true, true)
    await h.host.invokeDeclaredAction("com.mentra.ai", packageName, startCall.id, {}, 6000, false)
    expect(h.delivered.mock.calls[0]?.[0]).toBe(`${packageName}@dev`)
  })

  test("the host's own calls are routed the same way", async () => {
    const h = withCopies(true)
    await h.host.invokeActionFromHost(packageName, startCall.id)
    expect(h.delivered.mock.calls[0]?.[0]).toBe(`${packageName}@dev`)
  })

  test("with no dev copy the release answers, as before", async () => {
    const h = withCopies(false, true)
    await h.host.invokeDeclaredAction("com.mentra.ai", packageName, startCall.id, {}, 6000, false)
    expect(h.started).toEqual([packageName])
    expect(h.delivered.mock.calls[0]?.[0]).toBe(packageName)
  })

  test("a call that names a copy reaches that copy", async () => {
    const h = withCopies(true, true)
    expect(h.host.resolveInteropTarget(`${packageName}@dev`)).toBe(`${packageName}@dev`)
    expect(h.host.resolveInteropTarget(packageName)).toBe(`${packageName}@dev`)
  })
})

describe("background-only miniapp actions", () => {
  test("host maintenance resolves a hidden installation, runs, and releases its context", async () => {
    const h = harness()
    expect(await h.host.invokeActionFromHost(packageName, maintenance.id)).toEqual({updated: 1})
    expect(h.installed).toHaveBeenCalledWith({includeBackgroundOnly: true})
    expect(h.wake).toHaveBeenCalledTimes(1)
    expect(h.delivered).toHaveBeenCalledTimes(1)
    expect(h.stop).toHaveBeenCalledTimes(1)
    expect(h.host.connectedApps.size).toBe(0)
    expect(h.host.interopApps()).toEqual([])
  })

  test("another miniapp cannot resolve or invoke the hidden worker", async () => {
    const h = harness()
    await expect(
      h.host.invokeDeclaredAction("com.other", packageName, maintenance.id, {}, 6000, false),
    ).rejects.toMatchObject({code: "APP_NOT_FOUND"})
    expect(h.installed).not.toHaveBeenCalled()
    expect(h.wake).not.toHaveBeenCalled()
  })

  test.each([
    {...maintenance, audience: "system"},
    {...maintenance, lifecycle: "persistent"},
  ] as Action[])(
    "background-only execution requires both host audience and transient lifecycle (%j)",
    async (action) => {
      const h = harness(action)
      await expect(h.host.invokeActionFromHost(packageName, maintenance.id)).rejects.toMatchObject({
        code: "ACTION_NOT_FOUND",
      })
      expect(h.wake).not.toHaveBeenCalled()
    },
  )

  test("host maintenance respects the deployment-filtered inventory", async () => {
    const h = harness(maintenance, false)
    await expect(h.host.invokeActionFromHost(packageName, maintenance.id)).rejects.toMatchObject({
      code: "APP_NOT_FOUND",
    })
    expect(h.wake).not.toHaveBeenCalled()
  })

  test("a target whose teardown hangs still answers, and takes the next call", async () => {
    const {host} = harness()
    const spawn = mock(() => true)
    const kill = mock(() => new Promise<void>(() => {}))
    host.unregisterApp = (pkg) => {
      host.clearActionState(pkg)
      host.connectedApps.delete(pkg)
    }
    Object.assign(host, {
      registerApp: (pkg: string) => host.connectedApps.set(pkg, {unansweredPingRounds: 0}),
      resetHandshake: () => {},
    })
    const router = new MentraJSRouter(
      host as unknown as typeof localMiniappRuntime,
      {
        mentraJsSpawn: spawn,
        mentraJsKill: kill,
        mentraJsLoadPolyfillBundle: () => "polyfill",
        mentraJsDispatchToJs: () => {},
        addListener: () => ({remove: () => {}}),
      } as unknown as MentraJSCrustBinding,
    )
    host.transientActionWakes = new TransientActionWakeCoordinator({
      isContextRunning: (pkg) => router.registeredPackages().includes(pkg),
      isProjectedRunning: (pkg) => router.isProjectedRunning(pkg),
      ensureConnectedHidden: async (pkg) => {
        await router.spawnAndRegister(pkg, "worker", {projectRunning: false})
      },
      stopContext: (pkg) => router.unregister(pkg),
    })
    expect(await host.invokeActionFromHost(packageName, maintenance.id)).toEqual({updated: 1})
    expect(await host.invokeActionFromHost(packageName, maintenance.id)).toEqual({updated: 1})
    expect(spawn).toHaveBeenCalledTimes(2)
    expect(kill).toHaveBeenCalledTimes(2)
    expect(router.registeredPackages()).toEqual([])
  })

  test.each([false, true])(
    "a missed-ping worker is torn down and the next invocation cleans up (promoted=%s)",
    async (promoted) => {
      const {host} = harness()
      const spawn = mock(() => true)
      const kill = mock(() => {})
      host.unregisterApp = (pkg) => {
        host.clearActionState(pkg)
        host.connectedApps.delete(pkg)
      }
      Object.assign(host, {
        registerApp: (pkg: string) => host.connectedApps.set(pkg, {unansweredPingRounds: 0}),
        resetHandshake: () => {},
        onUserActivated: () => {},
      })
      const router = new MentraJSRouter(
        host as unknown as typeof localMiniappRuntime,
        {
          mentraJsSpawn: spawn,
          mentraJsKill: kill,
          mentraJsLoadPolyfillBundle: () => "polyfill",
          mentraJsDispatchToJs: () => {},
          addListener: () => ({remove: () => {}}),
        } as unknown as MentraJSCrustBinding,
      )
      router.crashController = new MentraJSCrashController({maxRetries: 3, backoffMs: [1]})
      host.transientActionWakes = new TransientActionWakeCoordinator({
        isContextRunning: (pkg) => router.registeredPackages().includes(pkg),
        isProjectedRunning: (pkg) => router.isProjectedRunning(pkg),
        ensureConnectedHidden: async (pkg) => {
          if (!router.registeredPackages().includes(pkg)) {
            await router.spawnAndRegister(pkg, "worker", {projectRunning: false})
          }
        },
        stopContext: (pkg) => router.unregister(pkg),
      })
      let actionDelivered!: () => void
      const delivered = new Promise<void>((resolve) => {
        actionDelivered = resolve
      })
      host.sendToMiniapp = (_pkg, message) => {
        if (message.actionId) actionDelivered()
      }
      router.start()
      try {
        const pending = host.invokeActionFromHost(packageName, maintenance.id)
        const failure = pending.catch((error: unknown) => error)
        await delivered
        if (promoted) router.projectRunning(packageName)
        for (let i = 0; i <= 6; i++) host.doPingRound()
        expect(await failure).toMatchObject({code: "WAKE_FAILED"})
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(host.actionCalls.size).toBe(0)
        expect(spawn).toHaveBeenCalledTimes(promoted ? 2 : 1)
        expect(router.registeredPackages()).toEqual(promoted ? [packageName] : [])
        expect(host.connectedApps.has(packageName)).toBe(promoted)
        expect(kill).toHaveBeenCalledTimes(1)
        if (promoted) return

        host.sendToMiniapp = (_pkg, message) => {
          if (message.actionId) host.finalizeActionCall(message.callId, true, {updated: 1})
        }
        expect(await host.invokeActionFromHost(packageName, maintenance.id)).toEqual({updated: 1})
        expect(spawn).toHaveBeenCalledTimes(2)
        expect(kill).toHaveBeenCalledTimes(2)
        expect(router.registeredPackages()).toEqual([])
        expect(host.connectedApps.size).toBe(0)
      } finally {
        await router.unregister(packageName)
        router.stop()
      }
    },
  )
})

describe("routed actions", () => {
  const routed: Action = {
    id: "get_notes",
    description: "Read notes",
    audience: "system",
    lifecycle: "persistent",
    route: "/mcp/get_notes",
  }

  function routedHarness(
    answer: Response | Error,
    backendUrl: unknown = "https://notes.example/",
    appId = packageName,
  ) {
    const h = harness(routed, true, true, appId)
    const host = h.host as unknown as {
      configurationOf: () => {configuration: Record<string, unknown>}
    }
    host.configurationOf = () => ({configuration: {backendUrl}})
    minted.length = 0
    const fetch = mock(async (_url: string, _init: RequestInit) => {
      if (answer instanceof Error) throw answer
      return answer
    })
    const original = globalThis.fetch
    globalThis.fetch = fetch as unknown as typeof globalThis.fetch
    const restore = () => {
      globalThis.fetch = original
    }
    return {...h, fetch, restore}
  }

  test("runs at its route on the miniapp's backend, as the person, without waking the miniapp", async () => {
    const h = routedHarness(Response.json({result: {notes: [], returned: 0}}))
    try {
      expect(
        await h.host.invokeDeclaredAction("com.mentra.ai", packageName, "get_notes", {limit: 2}, 6000, false),
      ).toEqual({
        notes: [],
        returned: 0,
      })
      expect(h.fetch).toHaveBeenCalledTimes(1)
      const [url, init] = h.fetch.mock.calls[0]!
      expect(url).toBe("https://notes.example/mcp/get_notes")
      expect(init.method).toBe("POST")
      expect((init.headers as Record<string, string>).Authorization).toBe("Bearer miniapp-token")
      expect(init.body).toBe('{"limit":2}')
      expect(h.wake).not.toHaveBeenCalled()
      expect(h.delivered).not.toHaveBeenCalled()
      expect(minted).toEqual([{packageName, opts: undefined}])
    } finally {
      h.restore()
    }
  })

  test("isn't sent once the caller was told the call took too long", async () => {
    const h = routedHarness(Response.json({result: 1}))
    h.host.requests.skipLate = () => true
    try {
      await expect(
        h.host.invokeDeclaredAction("com.mentra.ai", packageName, "get_notes", {}, 6000, false),
      ).rejects.toMatchObject({code: "ACTION_TIMEOUT"})
      expect(h.fetch).not.toHaveBeenCalled()
    } finally {
      h.restore()
    }
  })

  test("a dev app's backend gets its package's local build token, though no context of it ever ran", async () => {
    const h = routedHarness(Response.json({result: 1}), undefined, `${packageName}@dev`)
    try {
      await h.host.invokeDeclaredAction("com.mentra.ai", `${packageName}@dev`, "get_notes", {}, 6000, false)
      expect(minted).toEqual([{packageName, opts: {localBuild: true}}])
    } finally {
      h.restore()
    }
  })

  test("the backend's error message comes back to the caller", async () => {
    const h = routedHarness(
      Response.json({error: {code: "invalid_arguments", message: "'query' is required"}}, {status: 400}),
    )
    try {
      await expect(
        h.host.invokeDeclaredAction("com.mentra.ai", packageName, "get_notes", {}, 6000, false),
      ).rejects.toMatchObject({code: "INTERNAL", message: "'query' is required"})
    } finally {
      h.restore()
    }
  })

  test("a miniapp that names no backend, or a backend that can't be reached, fails the call", async () => {
    const none = routedHarness(Response.json({result: 1}), "")
    try {
      await expect(
        none.host.invokeDeclaredAction("com.mentra.ai", packageName, "get_notes", {}, 6000, false),
      ).rejects.toMatchObject({
        code: "INTERNAL",
      })
      expect(none.fetch).not.toHaveBeenCalled()
    } finally {
      none.restore()
    }
    const down = routedHarness(new Error("connection refused"))
    try {
      await expect(
        down.host.invokeDeclaredAction("com.mentra.ai", packageName, "get_notes", {}, 6000, false),
      ).rejects.toMatchObject({
        code: "INTERNAL",
      })
    } finally {
      down.restore()
    }
  })
})
