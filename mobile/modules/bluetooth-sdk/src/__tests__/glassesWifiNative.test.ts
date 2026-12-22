import {beforeEach, describe, expect, it, jest} from "@jest/globals"

import {PermissionsAndroid, Platform} from "react-native"

// The native glasses Wi-Fi service's bridge, faked; its own logic runs in the shared native cases
// (test-cases/glasses-wifi.json). These cover the JavaScript wrapper over it.
const mockPlatform = Platform as {OS: string}

type Listener = (event: never) => void
const mockListeners = new Map<string, Set<Listener>>()
const binding = {
  ssid: "MentraLive_abc123",
  password: "pw",
  gateway: "192.168.43.1",
  phoneIpv4: "192.168.43.20",
  kind: "hotspot",
}
const mockNative = {
  glassesWifiLink: jest.fn((): typeof binding | null => null),
  glassesWifiHold: jest.fn(async (..._args: unknown[]): Promise<unknown> => ({ok: true, binding})),
  glassesWifiBeforeJoinDone: jest.fn(async (_id: string, _error: string | null) => {}),
  glassesWifiRelease: jest.fn(async (_id: string) => {}),
  cacheDirectory: jest.fn(() => "/data/cache/"),
  download: jest.fn(async (..._args: unknown[]) => ({statusCode: 200, bytesWritten: 3, headers: {}})),
  addListener: jest.fn((event: string, listener: Listener) => {
    if (!mockListeners.has(event)) mockListeners.set(event, new Set())
    mockListeners.get(event)!.add(listener)
    return {remove: () => mockListeners.get(event)?.delete(listener)}
  }),
}
jest.mock("../_private/MentraLocalNetworkModule", () => ({__esModule: true, default: mockNative}))
const emit = (event: string, payload: unknown) => mockListeners.get(event)?.forEach((l) => l(payload as never))

const link = jest.requireActual<typeof import("../glasses-wifi/native")>("../glasses-wifi/native")
const service = jest.requireActual<typeof import("../glasses-wifi/service")>("../glasses-wifi/service")

const pending = <T>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return {promise, resolve}
}
const holdIdOf = (call = 0) => mockNative.glassesWifiHold.mock.calls[call][0] as string

beforeEach(() => {
  mockPlatform.OS = "ios"
  jest.clearAllMocks()
  mockNative.glassesWifiLink.mockReturnValue(null)
  mockNative.glassesWifiHold.mockImplementation(async () => ({ok: true, binding}))
})

describe("holding the glasses Wi-Fi link", () => {
  it("holds through the native service and hears its own hold's events only", async () => {
    const hold = await service.openFastLink({consumer: "gallery", purpose: "incoming-server"})
    expect(mockNative.glassesWifiHold).toHaveBeenCalledWith(holdIdOf(), "gallery", "incoming-server", false, false)
    expect(hold.binding).toEqual(binding)
    const events: unknown[] = []
    hold.onChange((event) => events.push(event))
    emit("glassesWifiHoldEvent", {holdId: "another", type: "lost", reason: "no"})
    emit("glassesWifiHoldEvent", {holdId: holdIdOf(), type: "lost", reason: "gone"})
    const ready = hold.ready()
    emit("glassesWifiHoldEvent", {holdId: holdIdOf(), type: "restored", binding: {...binding, ssid: "MentraLive_new"}})
    await expect(ready).resolves.toMatchObject({ssid: "MentraLive_new"})
    expect(hold.binding.ssid).toBe("MentraLive_new")
    expect(events).toEqual([
      {type: "lost", reason: "gone"},
      {type: "restored", binding: expect.objectContaining({ssid: "MentraLive_new"})},
    ])
    await hold.close()
    await hold.close()
    expect(mockNative.glassesWifiRelease).toHaveBeenCalledTimes(1)
  })

  it("cancels a pending ready when the holder gives up", async () => {
    const hold = await service.openFastLink({consumer: "ota"})
    emit("glassesWifiHoldEvent", {holdId: holdIdOf(), type: "lost", reason: "gone"})
    const waiting = expect(hold.ready()).rejects.toThrow("cancelled")
    await hold.close()
    await waiting
    await expect(hold.ready()).rejects.toThrow("cancelled")
  })

  it("turns a native failure into a GlassesWifiError with its stage and code", async () => {
    mockNative.glassesWifiHold.mockResolvedValue({
      ok: false,
      stage: "join",
      code: "SOFTAP_UNAVAILABLE",
      message: "no",
      cancelled: false,
    })
    const error = await service.openFastLink({consumer: "gallery"}).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(service.GlassesWifiError)
    expect(error).toMatchObject({stage: "join", code: "SOFTAP_UNAVAILABLE", message: "no"})
  })

  it("runs beforeJoin, answers the native service, and rethrows its own error", async () => {
    const answered = pending<unknown>()
    mockNative.glassesWifiHold.mockImplementation(async () => {
      emit("glassesWifiBeforeJoin", {holdId: holdIdOf(), ssid: "MentraLive_abc123"})
      await answered.promise
      return {ok: false, message: "declined", cancelled: false}
    })
    mockNative.glassesWifiBeforeJoinDone.mockImplementation(async () => answered.resolve(undefined))
    const declined = Object.assign(new Error("declined"), {code: "USER_DECLINED"})
    const beforeJoin = jest.fn(async (_ssid: string) => {
      throw declined
    })
    await expect(service.openFastLink({consumer: "gallery", beforeJoin})).rejects.toBe(declined)
    expect(beforeJoin).toHaveBeenCalledWith("MentraLive_abc123")
    expect(mockNative.glassesWifiHold.mock.calls[0][3]).toBe(true)
    expect(mockNative.glassesWifiBeforeJoinDone).toHaveBeenCalledWith(holdIdOf(), "declined")
  })

  it("routes permission waits and narration to their own hold", async () => {
    const onPermissionRequired = jest.fn()
    const report = jest.fn()
    mockNative.glassesWifiHold.mockImplementation(async () => {
      emit("glassesWifiPermissionRequired", {holdId: "another", systemAnswer: "denied"})
      emit("glassesWifiPermissionRequired", {holdId: holdIdOf(), systemAnswer: "localNetworkDenied"})
      emit("glassesWifiReport", {holdId: holdIdOf(), line: "Joining"})
      return {ok: true, binding}
    })
    await service.openFastLink({consumer: "gallery", onPermissionRequired, report})
    expect(onPermissionRequired).toHaveBeenCalledTimes(1)
    expect(onPermissionRequired).toHaveBeenCalledWith("localNetworkDenied")
    expect(report).toHaveBeenCalledWith("Joining")
  })

  it("settles an aborted hold at once and gives it back to the native service", async () => {
    const answer = pending<unknown>()
    mockNative.glassesWifiHold.mockImplementation(() => answer.promise)
    const controller = new AbortController()
    const holding = service.openFastLink({consumer: "miniapp", signal: controller.signal})
    await Promise.resolve()
    controller.abort()
    await expect(holding).rejects.toThrow("Glasses Wi-Fi hold cancelled")
    expect(mockNative.glassesWifiRelease).toHaveBeenCalledWith(holdIdOf())
  })

  it("reports the link and its changes, whoever holds it", () => {
    expect(service.glassesWifiUp()).toBe(false)
    mockNative.glassesWifiLink.mockReturnValue(binding)
    expect(service.glassesWifiBinding()?.ssid).toBe("MentraLive_abc123")
    const changes: boolean[] = []
    const stop = service.onGlassesWifiUp((up) => changes.push(up))
    emit("glassesWifiLinkChanged", {binding: null})
    emit("glassesWifiLinkChanged", {binding})
    stop()
    emit("glassesWifiLinkChanged", {binding: null})
    expect(changes).toEqual([false, true])
  })

  it("only forwards explicit Android radio transitions, independent of association", () => {
    const changes: boolean[] = []
    const stopIos = service.onPhoneWifiRadioChange((enabled) => changes.push(enabled))
    emit("phoneWifiRadioChanged", {enabled: false})
    stopIos()
    mockPlatform.OS = "android"
    const stop = service.onPhoneWifiRadioChange((enabled) => changes.push(enabled))
    emit("glassesWifiLinkChanged", {binding: null})
    emit("phoneWifiRadioChanged", {enabled: false})
    emit("phoneWifiRadioChanged", {enabled: true})
    stop()
    emit("phoneWifiRadioChanged", {enabled: false})
    expect(changes).toEqual([false, true])
  })

  it("passes on Wi-Fi Direct join failures as GlassesWifiErrors", () => {
    const failures: unknown[] = []
    service.onWifiDirectJoinFailure((failure) => failures.push(failure))
    emit("glassesWifiJoinFailure", {
      stage: "join",
      code: "WIFI_DIRECT_TIMEOUT",
      message: "timed out",
      consumers: ["ota"],
    })
    expect(failures).toEqual([{error: expect.any(service.GlassesWifiError), consumers: ["ota"]}])
    expect((failures[0] as {error: {code: string}}).error.code).toBe("WIFI_DIRECT_TIMEOUT")
  })
})

describe("a hold that needs the phone's internet", () => {
  it("says so to the native service, last on both iOS and Android", async () => {
    const ios = await service.openFastLink({consumer: "call", purpose: "incoming-server", needsPhoneInternet: true})
    expect(mockNative.glassesWifiHold).toHaveBeenLastCalledWith(holdIdOf(0), "call", "incoming-server", false, true)
    await ios.close()
    mockPlatform.OS = "android"
    jest.spyOn(PermissionsAndroid, "check").mockResolvedValue(true)
    const android = await service.openFastLink({consumer: "call", purpose: "incoming-server", needsPhoneInternet: true})
    expect(mockNative.glassesWifiHold).toHaveBeenLastCalledWith(holdIdOf(1), "call", "incoming-server", false, true)
    await android.close()
  })
})

describe("requests over the link", () => {
  it("are scoped on Android while the link is up", () => {
    mockPlatform.OS = "android"
    expect(link.isScoped()).toBe(false)
    mockNative.glassesWifiLink.mockReturnValue(binding)
    expect(link.isScoped()).toBe(true)
    mockPlatform.OS = "ios"
    expect(link.isScoped()).toBe(false)
  })

  it("routes Apple LAN requests through native authentication and keeps expired aliases off system DNS", async () => {
    const lan = {...binding, kind: "lan", ssid: "", password: "", gateway: "mentra-1234.invalid"}
    mockNative.glassesWifiLink.mockReturnValue(lan)
    mockNative.glassesWifiHold.mockResolvedValueOnce({ok: true, binding: lan})
    const hold = await service.openFastLink({consumer: "gallery"})
    expect(hold.binding).toEqual(lan)
    expect(link.isScoped()).toBe(true)
    await hold.close()
    mockNative.glassesWifiLink.mockReturnValue(null)
    expect(link.isScoped("http://mentra-1234.invalid:8089/api/health")).toBe(true)
    expect(link.isScoped("http://192.168.43.1:8089/api/health")).toBe(false)
  })
})
