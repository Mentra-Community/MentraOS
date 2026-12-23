/* eslint-disable no-restricted-imports, import/first */
import {
  MiniappErrorCode,
  MiniappRequestType,
  MiniappResponseType,
  parseEnvelope,
  serializeEnvelope,
} from "@mentra/miniapp"
import * as DocumentPicker from "expo-document-picker"
import * as Location from "expo-location"
import {AppState} from "react-native"
import Share from "react-native-share"

jest.mock("react-native-share", () => ({__esModule: true, default: {open: jest.fn()}}))
jest.mock("expo-document-picker", () => ({getDocumentAsync: jest.fn()}))
jest.mock("expo-location", () => ({
  Accuracy: {Low: 2},
  getForegroundPermissionsAsync: jest.fn(),
  requestForegroundPermissionsAsync: jest.fn(),
  getLastKnownPositionAsync: jest.fn(),
  enableNetworkProviderAsync: jest.fn(),
  getCurrentPositionAsync: jest.fn(),
}))
// Every file exists, so that a blob can be shared.
jest.mock("expo-file-system", () => {
  class Entry {
    uri: string
    exists = true
    constructor(...parts: Array<string | {uri: string}>) {
      this.uri = parts.map((part) => (typeof part === "string" ? part : part.uri)).join("/")
    }
    delete() {}
    writeSync() {}
    list() {
      return []
    }
  }
  return {File: Entry, Directory: Entry, Paths: {cache: {uri: "file:///cache"}, document: {uri: "file:///document"}}}
})
jest.mock("@mentra/crust", () => ({
  __esModule: true,
  default: {addListener: jest.fn(() => ({remove: jest.fn()})), canonicalFilePath: (path: string) => path},
}))
jest.unmock("../../../modules/engine/src/services/LocalMiniappRuntime")

import {cloudClientService} from "../../../modules/engine/src/services/CloudClientService"
import * as bootstrap from "../../../modules/engine/src/runtime/bootstrap"
import localMiniappRuntime from "../../../modules/engine/src/services/LocalMiniappRuntime"
import {miniappLauncher} from "../../../modules/engine/src/services/MiniappLauncher"
import {REQUEST_LIMITS} from "../../../modules/engine/src/services/MiniappRequests"
import * as apps from "../../../modules/engine/src/stores/apps"

/** The whole runtime: what a miniapp that stops or respawns leaves of a request that isn't answered yet. */
describe("LocalMiniappRuntime requests", () => {
  const packageName = "com.example.requests"
  let accountKnown: (id: string) => void
  let warnings: jest.SpyInstance

  beforeEach(() => {
    jest.useFakeTimers()
    warnings = jest.spyOn(console, "warn").mockImplementation(() => {})
    jest
      .spyOn(cloudClientService, "resolveMentraUserId")
      .mockImplementation(() => new Promise((resolve) => (accountKnown = resolve)))
  })

  afterEach(async () => {
    localMiniappRuntime.unregisterApp(packageName)
    await jest.runOnlyPendingTimersAsync()
    jest.restoreAllMocks()
    jest.useRealTimers()
  })

  /** Registers the miniapp and returns the request results it is sent. */
  function register() {
    const results: Array<Record<string, unknown>> = []
    localMiniappRuntime.registerApp(packageName, (raw) => {
      const payload = parseEnvelope(raw)?.payload as Record<string, unknown> | undefined
      if (payload?.type === MiniappResponseType.REQUEST_RESULT) results.push(payload)
    })
    return results
  }
  const ask = () =>
    localMiniappRuntime.handleRawMessage(
      packageName,
      serializeEnvelope({payload: {type: MiniappRequestType.STORAGE_GET, key: "k"}, requestId: "r1"}),
    )
  const timeouts = () => warnings.mock.calls.filter(([line]) => String(line).includes("didn't finish")).length
  /** Keeps the miniapp alive for the runtime's own watchdog, as any message from it does. */
  const passes = async (ms: number) => {
    for (let left = ms; left > 0; left -= 20_000) {
      await jest.advanceTimersByTimeAsync(Math.min(left, 20_000))
      localMiniappRuntime.handleRawMessage(
        packageName,
        serializeEnvelope({payload: {type: MiniappResponseType.PONG}} as never),
      )
    }
  }

  it("answers a stuck request after 60 seconds", async () => {
    const results = register()
    ask()
    await passes(59_000)
    expect(results).toEqual([])
    await passes(1_000)
    expect(results).toEqual([
      expect.objectContaining({
        requestId: "r1",
        ok: false,
        error: expect.objectContaining({code: MiniappErrorCode.ACTION_TIMEOUT}),
      }),
    ])
    expect(timeouts()).toBe(1)
  })

  it("answers neither the old nor the new context once the miniapp respawned", async () => {
    const before = register()
    ask()
    await passes(30_000)
    const after = register()
    await passes(60_000)
    accountKnown("mu_1")
    await passes(1_000)
    expect([...before, ...after]).toEqual([])
    expect(timeouts()).toBe(0)
  })

  it("stops the clock of a miniapp that stopped", async () => {
    register()
    ask()
    localMiniappRuntime.unregisterApp(packageName)
    await jest.advanceTimersByTimeAsync(120_000)
    expect(timeouts()).toBe(0)
  })
})

/** Every request that may ask the person something, with the prompt held open: its answer comes after ten minutes. */
describe("LocalMiniappRuntime prompts", () => {
  const packageName = "com.example.prompts"
  let answer: (value: unknown) => void
  let opened: number
  /** What the person is shown. */
  const prompt = () => {
    opened++
    return new Promise<any>((resolve) => (answer = resolve))
  }
  const own = localMiniappRuntime as any
  const action = {id: "run", description: "Run", audience: "system", lifecycle: "persistent"}
  const settings = {packageName: "com.mentra.settings", name: "Settings", local: true, actions: [action]}
  const launch = () => {
    jest.spyOn(own, "isSystemPackage").mockReturnValue(true)
    jest.spyOn(own, "interopApps").mockReturnValue([settings])
    // The launch passes this on to the age question: MiniappLauncher.test.ts.
    jest
      .spyOn(miniappLauncher, "ensureConnected")
      .mockImplementation((_app, _ms, _hints, options) => options!.whileAsking!(prompt))
  }
  const seam = (name: string) =>
    jest.spyOn(bootstrap, "getUiSeams").mockReturnValue({[name]: prompt} as ReturnType<typeof bootstrap.getUiSeams>)
  const allowed = {status: "granted"} as never

  const PROMPTS: Array<[name: string, type: MiniappRequestType, payload: object, show: () => void, answer: unknown]> = [
    [
      "the file picker",
      MiniappRequestType.BLOB_IMPORT,
      {},
      () => jest.spyOn(DocumentPicker, "getDocumentAsync").mockImplementation(prompt),
      {canceled: true},
    ],
    [
      "why the company's policy keeps the phone's files out",
      MiniappRequestType.BLOB_IMPORT,
      {},
      () =>
        jest
          .spyOn(bootstrap, "getDataProtection")
          .mockReturnValue({canOpenFrom: async () => false, showBlocked: prompt} as never),
      undefined,
    ],
    [
      "a blob's share sheet",
      MiniappRequestType.BLOB_SHARE,
      {key: "k"},
      () => {
        const file = {uri: "file:///document/k.txt", exists: true, copySync: () => {}}
        jest.spyOn(own.blobStore, "readMeta").mockReturnValue({key: "k", fileName: "k.txt", mimeType: "text/plain"})
        jest.spyOn(own.blobStore, "fileFor").mockReturnValue(file)
        jest.spyOn(Share, "open").mockImplementation(prompt)
      },
      undefined,
    ],
    [
      "the share sheet",
      MiniappRequestType.SHARE,
      {text: "hi"},
      () => jest.spyOn(Share, "open").mockImplementation(prompt),
      undefined,
    ],
    ["the scanner", MiniappRequestType.SCAN_CODE, {types: ["qr"]}, () => seam("scanCode"), {data: "code"}],
    ["the QR scanner", MiniappRequestType.SCAN_QR, {}, () => seam("scanCode"), {data: "code"}],
    [
      "the phone's Wi-Fi",
      MiniappRequestType.PHONE_REQUEST_WIFI_ENABLE,
      {},
      () => seam("requestPhoneWifiEnable"),
      {enabled: true, cancelled: false},
    ],
    ["the glasses' Wi-Fi setup", MiniappRequestType.REQUEST_WIFI_SETUP, {}, () => seam("requestWifiSetup"), undefined],
    [
      "the location permission",
      MiniappRequestType.LOCATION_POLL,
      {},
      () => {
        jest.spyOn(Location, "getForegroundPermissionsAsync").mockResolvedValue({status: "undetermined"} as never)
        jest.spyOn(Location, "requestForegroundPermissionsAsync").mockImplementation(prompt)
      },
      {status: "denied"},
    ],
    [
      "Android's location accuracy",
      MiniappRequestType.LOCATION_POLL,
      {},
      () => {
        jest.spyOn(Location, "getForegroundPermissionsAsync").mockResolvedValue(allowed)
        jest.spyOn(Location, "getLastKnownPositionAsync").mockResolvedValue(null)
        jest.spyOn(Location, "enableNetworkProviderAsync").mockImplementation(prompt)
        jest.spyOn(Location, "getCurrentPositionAsync").mockResolvedValue({coords: {}, timestamp: 1} as never)
      },
      undefined,
    ],
    ["the age question", MiniappRequestType.MINIAPPS_START, {packageName: settings.packageName}, launch, undefined],
    [
      "the age question",
      MiniappRequestType.ACTION_INVOKE,
      {targetPackageName: settings.packageName, actionId: action.id},
      launch,
      undefined,
    ],
    ["the age question", MiniappRequestType.HOST_SCREEN_OPEN, {screen: "settings"}, launch, undefined],
    [
      "the age question",
      MiniappRequestType.SETTINGS_PAGE_OPEN,
      {route: "/r"},
      () => {
        launch()
        jest
          .spyOn(apps, "appStoreHooks")
          .mockReturnValue({openSettingsPage: () => ({hosted: settings.packageName})} as never)
      },
      undefined,
    ],
  ]

  beforeEach(() => {
    jest.useFakeTimers()
    opened = 0
    // The person is in front of the app. (React Native's own mock makes this a function.)
    ;(AppState as {currentState: unknown}).currentState = "active"
    jest.spyOn(console, "warn").mockImplementation(() => {})
    jest.spyOn(cloudClientService, "resolveMentraUserId").mockResolvedValue("mu_1")
  })

  afterEach(async () => {
    localMiniappRuntime.unregisterApp(packageName)
    await jest.runOnlyPendingTimersAsync()
    jest.restoreAllMocks()
    jest.useRealTimers()
  })

  it("covers every request that asks the person something", () => {
    const asks = Object.values(MiniappRequestType).filter((type) => REQUEST_LIMITS[type].asksPerson)
    expect([...new Set(PROMPTS.map(([, type]) => type))].sort()).toEqual(asks.sort())
  })

  it.each(PROMPTS)("%s, open for ten minutes: %s", async (_name, type, payload, show, answered) => {
    const results: Array<Record<string, unknown>> = []
    show()
    localMiniappRuntime.registerApp(packageName, (raw) => {
      const sent = parseEnvelope(raw)?.payload as Record<string, unknown> | undefined
      if (sent?.type === MiniappResponseType.REQUEST_RESULT) results.push(sent)
    })
    const send = (message: object, requestId?: string) =>
      localMiniappRuntime.handleRawMessage(packageName, serializeEnvelope({payload: message, requestId} as never))
    send({type, ...payload}, "r1")
    await jest.advanceTimersByTimeAsync(0)
    expect(opened).toBe(1)
    for (let left = 10 * 60_000; left > 0; left -= 20_000) {
      await jest.advanceTimersByTimeAsync(20_000)
      send({type: MiniappResponseType.PONG})
    }
    expect(results).toEqual([])
    answer(answered)
    await jest.advanceTimersByTimeAsync(0)
    expect(results).toHaveLength(1)
    expect((results[0]!.error as {code?: string} | undefined)?.code).not.toBe(MiniappErrorCode.ACTION_TIMEOUT)
  })
})

/** The app limits what comes before the action; the action itself has the limit the calling miniapp chose. */
describe("LocalMiniappRuntime actions.invoke", () => {
  const caller = "com.example.caller"
  const target = "com.example.target"
  const own = localMiniappRuntime as any
  let woken: () => void
  let results: Array<Record<string, any>>
  let calls: Array<Record<string, unknown>>

  const send = (from: string, message: object, requestId?: string) =>
    localMiniappRuntime.handleRawMessage(from, serializeEnvelope({payload: message, requestId} as never))
  /** The target answers its host, as any running miniapp does. */
  const passes = async (ms: number) => {
    for (let left = ms; left > 0; left -= 20_000) {
      await jest.advanceTimersByTimeAsync(Math.min(left, 20_000))
      for (const running of [caller, target]) send(running, {type: MiniappResponseType.PONG})
    }
  }
  const invoke = (lifecycle: "persistent" | "transient", timeoutMs: number) => {
    const action = {id: "run", description: "Run", audience: "system", lifecycle}
    jest.spyOn(own, "interopApps").mockReturnValue([{packageName: target, local: true, actions: [action]}])
    send(caller, {type: MiniappRequestType.ACTION_INVOKE, targetPackageName: target, actionId: "run", timeoutMs}, "r1")
  }

  beforeEach(() => {
    jest.useFakeTimers()
    results = []
    calls = []
    jest.spyOn(console, "warn").mockImplementation(() => {})
    jest.spyOn(own, "isSystemPackage").mockReturnValue(true)
    jest.spyOn(miniappLauncher, "ensureConnected").mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          woken = () => {
            localMiniappRuntime.registerApp(target, (raw) => {
              const sent = parseEnvelope(raw)?.payload as Record<string, unknown> | undefined
              if (sent?.type === MiniappResponseType.ACTION_CALL) calls.push(sent)
            })
            resolve()
          }
        }),
    )
    localMiniappRuntime.registerApp(caller, (raw) => {
      const sent = parseEnvelope(raw)?.payload as Record<string, unknown> | undefined
      if (sent?.type === MiniappResponseType.REQUEST_RESULT) results.push(sent)
    })
  })

  afterEach(async () => {
    localMiniappRuntime.unregisterApp(caller)
    localMiniappRuntime.unregisterApp(target)
    await jest.runOnlyPendingTimersAsync()
    jest.restoreAllMocks()
    jest.useRealTimers()
  })

  it.each(["persistent", "transient"] as const)(
    "a miniapp that doesn't start fails the call after 60 seconds, and never runs its %s action",
    async (lifecycle) => {
      const stop = jest.spyOn(miniappLauncher, "stop").mockResolvedValue()
      jest.spyOn(miniappLauncher, "isRunning").mockImplementation(() => own.connectedApps.has(target))
      invoke(lifecycle, 120_000)
      await passes(59_000)
      expect(results).toEqual([])
      await passes(1_000)
      expect(results.map(({error}) => error.code)).toEqual([MiniappErrorCode.ACTION_TIMEOUT])
      woken()
      await passes(1_000)
      expect(calls).toEqual([])
      expect(results).toHaveLength(1)
      // The one started for this call alone stops again.
      expect(stop).toHaveBeenCalledTimes(lifecycle === "transient" ? 1 : 0)
    },
  )

  it("an action takes the time the caller gave it, after a slow start", async () => {
    invoke("persistent", 120_000)
    await passes(50_000)
    woken()
    await passes(110_000)
    expect(results).toEqual([])
    send(target, {type: MiniappRequestType.ACTION_RESULT, callId: calls[0]!.callId, ok: true, result: "done"})
    await passes(1_000)
    expect(results).toEqual([expect.objectContaining({requestId: "r1", ok: true, data: "done"})])
  })

  it("the action's answer doesn't wait for its target to stop", async () => {
    jest.spyOn(miniappLauncher, "isRunning").mockImplementation(() => own.connectedApps.has(target))
    const stop = jest.spyOn(miniappLauncher, "stop").mockReturnValue(new Promise(() => {}))
    invoke("transient", 6_000)
    // It wasn't running when the call came, so it is this call's to stop.
    woken()
    await passes(1_000)
    send(target, {type: MiniappRequestType.ACTION_RESULT, callId: calls[0]!.callId, ok: true, result: "done"})
    await passes(1_000)
    expect(stop).toHaveBeenCalledTimes(1)
    expect(results).toEqual([expect.objectContaining({requestId: "r1", ok: true, data: "done"})])
    await passes(60_000)
    expect(results).toHaveLength(1)
  })

  it("an action that takes longer fails at the caller's limit", async () => {
    invoke("persistent", 120_000)
    woken()
    await passes(119_000)
    expect(results).toEqual([])
    await passes(1_000)
    expect(results.map(({error}) => error.message)).toEqual(['action "run" timed out after 120000ms'])
  })
})
