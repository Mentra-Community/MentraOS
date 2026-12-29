import {HotspotOtaTransportError, hotspotOtaTransport} from "../../modules/engine/src/services/HotspotOtaTransport"
import {startOtaDeviceSession, stopOtaDeviceSession} from "../../modules/engine/src/services/OtaDeviceSession"
import type {OtaCheckCurrentGlassesResult} from "../../modules/engine/src/services/OtaUpdateCheckService"
import {bluetoothSdkMock, emitBluetoothSdkEvent, resetBluetoothSdkMock} from "../test-utils/mockBluetoothSdk"

jest.mock("../../modules/engine/src/services/OtaArtifactDownloader", () => ({
  planArtifacts: jest.fn(() => []),
  prepareArtifacts: jest.fn(async () => []),
  cleanupArtifacts: jest.fn(async () => {}),
  rewriteManifestForLocalServer: jest.fn(() => "{}"),
  OtaArtifactError: class extends Error {},
}))
jest.mock("../../modules/engine/src/services/asg/localNetworkTransport", () => ({
  localNetworkErrorDetails: jest.fn(() => ({code: "ERR_HOTSPOT_JOIN", message: "Hotspot join timed out"})),
}))
// The glasses Wi-Fi service (the Bluetooth SDK's, mocked in jest.setup) owns the hotspot and the join.
jest.mock("../../modules/engine/src/services/HotspotGlassesIdentity", () => ({
  joinedGlassesIdentity: jest.fn(async () => "same_glasses"),
}))
jest.mock("@mentra/bluetooth-sdk/ota-transport", () => ({
  otaServer: {
    start: jest.fn(async () => ({
      host: "192.168.43.2",
      baseUrl: "http://192.168.43.2",
      manifestUrl: "http://192.168.43.2/version.json",
    })),
    stop: jest.fn(async () => {}),
  },
}))
const downloader = jest.requireMock("../../modules/engine/src/services/OtaArtifactDownloader")
const service = jest.requireMock("@mentra/bluetooth-sdk/glasses-wifi")
const identity = jest.requireMock("../../modules/engine/src/services/HotspotGlassesIdentity")
const localNetworkMock = jest.requireMock("../../modules/engine/src/services/asg/localNetworkTransport")
const server = jest.requireMock("@mentra/bluetooth-sdk/ota-transport").otaServer
const pair = (address: string) => ({id: address, address, model: "Mentra Live", name: address})
const check = {manifestBody: "{}"} as OtaCheckCurrentGlassesResult
const binding = {ssid: "A", password: "password", gateway: "192.168.43.1", phoneIpv4: "192.168.43.2"}
let release: jest.Mock

beforeEach(async () => {
  resetBluetoothSdkMock()
  stopOtaDeviceSession()
  ;(bluetoothSdkMock.getDefaultDevice as jest.Mock).mockResolvedValue(pair("A"))
  await startOtaDeviceSession()
  downloader.prepareArtifacts.mockReset().mockResolvedValue([])
  downloader.cleanupArtifacts.mockClear()
  release = jest.fn(async () => {})
  service.openFastLink.mockReset().mockImplementation(async () => ({
    binding,
    onChange: () => () => {},
    ready: async () => binding,
    close: release,
  }))
  identity.joinedGlassesIdentity.mockReset().mockResolvedValue("same_glasses")
  server.start.mockClear()
  server.stop.mockReset().mockResolvedValue(undefined)
})
afterEach(async () => {
  await hotspotOtaTransport.teardown()
  stopOtaDeviceSession()
})

it("cancels after download without holding the replacement pair's link", async () => {
  let resolve!: (artifacts: unknown[]) => void
  downloader.prepareArtifacts.mockReturnValueOnce(new Promise((r) => (resolve = r)))
  const outcome = hotspotOtaTransport.prepare(check).catch((error: Error) => error)
  await Promise.resolve()
  await Promise.resolve()
  emitBluetoothSdkEvent("default_device_changed", {device: pair("B")})
  const cleanup = hotspotOtaTransport.teardown()
  resolve([])
  expect(await outcome).toEqual(expect.objectContaining({message: expect.stringContaining("glasses have changed")}))
  await cleanup
  expect(service.openFastLink).not.toHaveBeenCalled()
  expect(server.start).not.toHaveBeenCalled()
  expect(downloader.cleanupArtifacts).toHaveBeenCalled()
})

it.each(["client", "system"] as const)(
  "keeps Live 2 %s transfers outbound without starting a listener",
  async (mode) => {
    expect(await hotspotOtaTransport.prepare(check, undefined, undefined, mode)).toBeNull()
    expect(service.openFastLink).toHaveBeenCalledWith(expect.objectContaining({purpose: "outgoing-client"}))
    await hotspotOtaTransport.waitForUpload(check)
    expect(await hotspotOtaTransport.endpoint(check, () => true)).toBeNull()
    await hotspotOtaTransport.teardown()
    expect(server.start).not.toHaveBeenCalled()
    expect(server.stop).not.toHaveBeenCalled()
    expect(release).toHaveBeenCalledTimes(1)
  },
)

it("restarts the link for a Live 2 update once the old one is down, keeping the phone's files", async () => {
  jest.useFakeTimers()
  try {
    let fast = "up"
    service.linkState = jest.fn(() => ({fast}))
    service.backgroundDelay = jest.fn((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)))
    await hotspotOtaTransport.prepare(check, undefined, undefined, "system")
    downloader.cleanupArtifacts.mockClear()
    const restart = hotspotOtaTransport.restartLink(check, "system")
    await jest.advanceTimersByTimeAsync(5_000)
    expect(release).toHaveBeenCalledTimes(1)
    expect(service.openFastLink).toHaveBeenCalledTimes(1)
    fast = "down"
    await jest.advanceTimersByTimeAsync(500)
    await restart
    expect(service.openFastLink).toHaveBeenCalledTimes(2)
    expect(downloader.prepareArtifacts).toHaveBeenCalledTimes(2)
    expect(downloader.cleanupArtifacts).not.toHaveBeenCalled()
    expect(hotspotOtaTransport.serves(check)).toBe(true)
  } finally {
    jest.useRealTimers()
  }
})

it("a teardown during a link restart ends it and removes the files", async () => {
  service.linkState = jest.fn(() => ({fast: "up"}))
  service.backgroundDelay = jest.fn(() => new Promise((resolve) => setImmediate(resolve)))
  await hotspotOtaTransport.prepare(check, undefined, undefined, "system")
  downloader.cleanupArtifacts.mockClear()
  const restart = hotspotOtaTransport.restartLink(check, "system").catch((error: Error) => error)
  await new Promise((resolve) => setImmediate(resolve))
  await hotspotOtaTransport.teardown()
  expect(await restart).toEqual(expect.objectContaining({message: expect.stringContaining("torn down")}))
  expect(downloader.cleanupArtifacts).toHaveBeenCalled()
  expect(service.openFastLink).toHaveBeenCalledTimes(1)
})

it("holds the link for the glasses to download from, serves on the phone's address, and releases it", async () => {
  expect(await hotspotOtaTransport.prepare(check)).toBe("http://192.168.43.2/version.json")
  expect(service.openFastLink).toHaveBeenCalledWith(
    expect.objectContaining({consumer: "hotspot-ota", purpose: "incoming-server"}),
  )
  expect(server.start).toHaveBeenCalledWith("{}", {}, "192.168.43.2")
  await hotspotOtaTransport.teardown()
  expect(server.stop).toHaveBeenCalledTimes(1)
  expect(release).toHaveBeenCalledTimes(1)
})

it("teardown gives back a hold still waiting on the person", async () => {
  service.openFastLink.mockImplementationOnce(
    ({signal}: {signal: AbortSignal}) =>
      new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("hold cancelled")))),
  )
  const outcome = hotspotOtaTransport.prepare(check).catch((error: Error) => error)
  for (let i = 0; i < 10; i++) await Promise.resolve()
  expect(service.openFastLink).toHaveBeenCalled()
  await hotspotOtaTransport.teardown()
  expect(await outcome).toEqual(expect.objectContaining({message: expect.stringContaining("cancelled")}))
  expect(server.start).not.toHaveBeenCalled()
})

it("does not publish an OTA URL when the incoming listener fails, and releases the link", async () => {
  server.start.mockRejectedValueOnce(new Error("Listener could not bind"))
  await expect(hotspotOtaTransport.prepare(check)).rejects.toMatchObject({code: "hotspot_server_failed"})
  expect(server.start).toHaveBeenCalledTimes(1)
  expect(release).toHaveBeenCalledTimes(1)
})

it("names a hotspot failure and a join failure apart, keeping the native join's facts", async () => {
  const {GlassesWifiError} = service
  service.openFastLink.mockRejectedValueOnce(new GlassesWifiError("enable", new Error("hotspot did not start")))
  await expect(hotspotOtaTransport.prepare(check)).rejects.toMatchObject({code: "hotspot_start_failed"})

  const nativeFailure = Object.assign(new Error("Hotspot join timed out"), {code: "ERR_HOTSPOT_JOIN"})
  service.openFastLink.mockRejectedValueOnce(new GlassesWifiError("join", nativeFailure))
  const failure = await hotspotOtaTransport.prepare(check).catch((error) => error)
  expect(failure).toBeInstanceOf(HotspotOtaTransportError)
  expect(JSON.parse(JSON.stringify(failure))).toMatchObject({
    code: "hotspot_join_failed",
    nativeError: {code: "ERR_HOTSPOT_JOIN", message: "Hotspot join timed out"},
  })
  expect(downloader.prepareArtifacts).toHaveBeenCalledTimes(2)
  expect(server.start).not.toHaveBeenCalled()
})

it("names Mac Location access when it blocks identifying the glasses hotspot", async () => {
  localNetworkMock.localNetworkErrorDetails.mockReturnValueOnce({
    code: "ERR_HOTSPOT_JOIN",
    message: "Location access is required to identify the glasses hotspot on Mac [location raw=2]",
  })
  service.openFastLink.mockRejectedValueOnce(
    new service.GlassesWifiError("join", new Error("Location access is required")),
  )
  await expect(hotspotOtaTransport.prepare(check)).rejects.toMatchObject({code: "hotspot_location_denied"})
})

it("leaves another pair's network and holds again, then gives up", async () => {
  identity.joinedGlassesIdentity.mockResolvedValue("other_glasses")
  await expect(hotspotOtaTransport.prepare(check)).rejects.toMatchObject({code: "hotspot_other_glasses"})
  expect(service.openFastLink).toHaveBeenCalledTimes(3)
  expect(release).toHaveBeenCalledTimes(3)
})

it("retains a failed server stop, and releases the link only once the server stops", async () => {
  await hotspotOtaTransport.prepare(check)
  const failure = new Error("server stop refused")
  server.stop.mockRejectedValueOnce(failure)
  await expect(hotspotOtaTransport.teardown()).rejects.toBe(failure)
  expect(release).not.toHaveBeenCalled()
  expect(downloader.cleanupArtifacts).not.toHaveBeenCalled()
  // The next attempt finishes the leftover cleanup first, then prepares normally.
  expect(await hotspotOtaTransport.prepare(check)).toBe("http://192.168.43.2/version.json")
  expect(server.stop).toHaveBeenCalledTimes(2)
  expect(release).toHaveBeenCalledTimes(1)
  expect(downloader.cleanupArtifacts).toHaveBeenCalledTimes(1)
})

describe("the address the glasses can reach", () => {
  type LinkEvent =
    | {type: "lost"; reason: string}
    | {type: "restored"; binding: typeof binding}
  let expire: () => void
  let emitLink: (event: LinkEvent) => void
  const servedAt = (address: string) => ({
    host: address,
    baseUrl: `http://${address}`,
    manifestUrl: `http://${address}/version.json`,
  })
  const settle = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve()
  }

  beforeEach(() => {
    service.backgroundDelay = jest.fn(() => new Promise<void>((resolve) => (expire = resolve)))
    service.openFastLink.mockReset().mockImplementation(async () => ({
      binding,
      onChange: (listener: (event: LinkEvent) => void) => {
        emitLink = listener
        return () => {}
      },
      ready: async () => binding,
      close: release,
    }))
    server.start.mockImplementation(async (_manifest: string, _paths: unknown, address: string) => servedAt(address))
  })

  it("gives the current address, and only for the update it serves", async () => {
    await hotspotOtaTransport.prepare(check)
    expect(await hotspotOtaTransport.endpoint(check, () => true)).toBe("http://192.168.43.2/version.json")
    expect(await hotspotOtaTransport.endpoint({manifestBody: "{}"} as OtaCheckCurrentGlassesResult, () => true)).toBe(
      null,
    )
  })

  it("while the link is down, a start waits and gets the restored address instead of onEndpoint", async () => {
    const onEndpoint = jest.fn()
    await hotspotOtaTransport.prepare(check, undefined, onEndpoint)
    emitLink({type: "lost", reason: "glasses rebooted"})
    let answer: string | null | undefined
    void hotspotOtaTransport.endpoint(check, () => true).then((url) => (answer = url))
    await settle()
    expect(answer).toBeUndefined()

    emitLink({type: "restored", binding: {...binding, phoneIpv4: "192.168.43.47"}})
    await settle()
    expect(answer).toBe("http://192.168.43.47/version.json")
    expect(onEndpoint).not.toHaveBeenCalled()
    expect(await hotspotOtaTransport.endpoint(check, () => true)).toBe("http://192.168.43.47/version.json")
  })

  it("with no start waiting, hands the restored address to onEndpoint", async () => {
    const onEndpoint = jest.fn()
    await hotspotOtaTransport.prepare(check, undefined, onEndpoint)
    emitLink({type: "lost", reason: "glasses rebooted"})
    emitLink({type: "restored", binding: {...binding, phoneIpv4: "192.168.43.47"}})
    await settle()
    expect(onEndpoint).toHaveBeenCalledWith("http://192.168.43.47/version.json")
  })

  it("rejects a waiting start and releases the update hold after three minutes", async () => {
    await hotspotOtaTransport.prepare(check)
    emitLink({type: "lost", reason: "glasses rebooted"})
    const ended = hotspotOtaTransport.endpoint(check, () => true)
    expect(service.backgroundDelay).toHaveBeenCalledWith(180_000)
    expire()
    await expect(ended).rejects.toThrow("did not return")
    await settle()
    expect(release).toHaveBeenCalledTimes(1)
    expect(hotspotOtaTransport.isServing()).toBe(false)
  })

  it("times an outbound upload even when the link drops during the identity check", async () => {
    identity.joinedGlassesIdentity.mockImplementationOnce(async () => {
      emitLink({type: "lost", reason: "glasses rebooted"})
      return "same_glasses"
    })
    await hotspotOtaTransport.prepare(check, undefined, undefined, "client")
    expire()
    await settle()
    expect(release).toHaveBeenCalledTimes(1)
    expect(hotspotOtaTransport.isServing()).toBe(false)
  })

  it("ignores an old timeout and republishes if the address changes during setup", async () => {
    server.start.mockImplementationOnce(async () => {
      emitLink({type: "lost", reason: "glasses rebooted"})
      emitLink({type: "restored", binding: {...binding, phoneIpv4: "192.168.43.47"}})
      return servedAt(binding.phoneIpv4)
    })
    expect(await hotspotOtaTransport.prepare(check)).toBe("http://192.168.43.47/version.json")
    expire()
    await settle()
    expect(release).not.toHaveBeenCalled()
  })

  it("rejects a waiting start when the transport is torn down", async () => {
    await hotspotOtaTransport.prepare(check)
    emitLink({type: "lost", reason: "glasses rebooted"})
    const tornDown = hotspotOtaTransport.endpoint(check, () => true)
    await hotspotOtaTransport.teardown()
    await expect(tornDown).rejects.toThrow("torn down")
    expect(await hotspotOtaTransport.endpoint(check, () => true)).toBe(null)
  })
})
