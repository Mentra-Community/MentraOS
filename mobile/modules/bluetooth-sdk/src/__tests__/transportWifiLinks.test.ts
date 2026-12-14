import {beforeEach, describe, expect, it, jest} from "@jest/globals"

// The glasses Wi-Fi service and its native uploads, faked.
const mockState = {
  binding: null as {ssid: string; password: string; gateway: string} | null,
  upListeners: new Set<(up: boolean) => void>(),
  held: 0,
  released: 0,
  uploads: [] as Array<{url: string; source: string; headers: Record<string, string>}>,
  statusCode: 200,
}
// The glasses' status: what they announce in version_info.
const mockStatusListeners = new Set<(changed: {transportVersion?: number}) => void>()
jest.mock("../_private/BluetoothSdkModule", () => ({
  __esModule: true,
  default: {
    onGlassesStatus: (listener: (changed: {transportVersion?: number}) => void) => {
      mockStatusListeners.add(listener)
      return () => mockStatusListeners.delete(listener)
    },
    getGlassesStatus: async () => ({}),
  },
}))
jest.mock("../glasses-wifi/service", () => ({
  glassesWifiBinding: () => mockState.binding,
  onGlassesWifiUp: (listener: (up: boolean) => void) => {
    mockState.upListeners.add(listener)
    return () => mockState.upListeners.delete(listener)
  },
  holdGlassesWifiIfUp: async () => {
    if (!mockState.binding) return null
    mockState.held++
    return {
      binding: mockState.binding,
      release: async () => {
        mockState.released++
      },
    }
  },
}))
jest.mock("../glasses-wifi/native", () => ({
  upload: async (_id: string, url: string, source: string, headers: Record<string, string>) => {
    mockState.uploads.push({url, source, headers})
    return {statusCode: mockState.statusCode, body: mockState.statusCode === 200 ? "" : "no room"}
  },
  onUploadProgress: () => () => undefined,
}))

// Links live as long as the app, so each test loads them, and what the glasses serve, afresh.
let wifiFileLink: typeof import("../transport/links/wifi").wifiFileLink

function linkUp(): void {
  mockState.binding = {ssid: "glasses", password: "", gateway: "192.168.43.1"}
  mockState.upListeners.forEach((listener) => listener(true))
}
/** The glasses' version_info says this; `undefined` is a status that dropped it, as Bluetooth going down does. */
function announce(transportVersion: number | undefined): void {
  mockStatusListeners.forEach((listener) => listener({transportVersion}))
}
const file = {path: "/cache/asg.apk", name: "asg.apk", size: 10, sha256: "ab"}

describe("the transport's Wi-Fi file link", () => {
  beforeEach(() => {
    Object.assign(mockState, {
      binding: null,
      upListeners: new Set(),
      held: 0,
      released: 0,
      uploads: [],
      statusCode: 200,
    })
    jest.resetModules()
    mockStatusListeners.clear()
    ;({wifiFileLink} = jest.requireActual<typeof import("../transport/links/wifi")>("../transport/links/wifi"))
    jest.requireActual<typeof import("../transport/links/served")>("../transport/links/served").transportServed()
    announce(1)
  })

  it("is down for glasses that don't announce the transport, such as Mentra Live", () => {
    announce(0)
    const files = wifiFileLink()
    linkUp()
    expect(files.up()).toBe(false)
  })

  it("comes up once the glasses announce it, and goes down when other glasses say they don't", () => {
    announce(0)
    const files = wifiFileLink()
    const changes: boolean[] = []
    files.onChange((up) => changes.push(up))
    linkUp()
    announce(1)
    expect(files.up()).toBe(true)
    announce(0)
    expect(files.up()).toBe(false)
    expect(changes).toEqual([true, false])
  })

  it("stays up when the glasses' status drops the version, as it does when Bluetooth goes down", () => {
    const link = wifiFileLink()
    linkUp()
    announce(undefined)
    expect(link.up()).toBe(true)
  })

  it("posts a file to the camera server, holding the link for the upload", async () => {
    const link = wifiFileLink()
    linkUp()
    await link.send("asg", file)
    expect(mockState.uploads).toEqual([
      {
        url: "http://192.168.43.1:8089/transport/file",
        source: "/cache/asg.apk",
        headers: {"X-Transport-Endpoint": "asg", "X-File-Name": "asg.apk", "X-File-Sha256": "ab"},
      },
    ])
    expect([mockState.held, mockState.released]).toEqual([1, 1])
  })

  it("fails a file the glasses refuse, and when the link is down", async () => {
    const link = wifiFileLink()
    await expect(link.send("asg", file)).rejects.toThrow("went down")
    linkUp()
    mockState.statusCode = 507
    await expect(link.send("asg", file)).rejects.toThrow("507")
    expect(mockState.released).toBe(1)
  })
})
