import {beforeEach, describe, expect, it, jest} from "@jest/globals"

// The glasses Wi-Fi service and its native sockets and uploads, faked.
type FakeSocket = {
  url: string
  sent: string[]
  closed: boolean
  onText: (t: string) => void
  onClosed: (r: string) => void
}
const mockState = {
  binding: null as {ssid: string; password: string; gateway: string} | null,
  upListeners: new Set<(up: boolean) => void>(),
  sockets: [] as FakeSocket[],
  refuseSockets: false,
  attempts: 0,
  held: 0,
  released: 0,
  uploads: [] as Array<{url: string; source: string; headers: Record<string, string>}>,
  statusCode: 200,
}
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
  openSocket: async (url: string, _timeoutMs: number, onText: (t: string) => void, onClosed: (r: string) => void) => {
    mockState.attempts++
    if (mockState.refuseSockets) throw new Error("refused")
    const socket: FakeSocket = {url, sent: [], closed: false, onText, onClosed}
    mockState.sockets.push(socket)
    return {
      send: async (text: string) => {
        if (socket.closed) return false
        socket.sent.push(text)
        return true
      },
      close: async () => {
        socket.closed = true
      },
    }
  },
  upload: async (_id: string, url: string, source: string, headers: Record<string, string>) => {
    mockState.uploads.push({url, source, headers})
    return {statusCode: mockState.statusCode, body: mockState.statusCode === 200 ? "" : "no room"}
  },
  onUploadProgress: () => () => undefined,
}))

const {wifiFileLink, wifiMessageLink} =
  jest.requireActual<typeof import("../transport/links/wifi")>("../transport/links/wifi")

const flush = () => new Promise((resolve) => setImmediate(resolve))
function linkUp(): void {
  mockState.binding = {ssid: "glasses", password: "", gateway: "192.168.43.1"}
  mockState.upListeners.forEach((listener) => listener(true))
}
function linkDown(): void {
  mockState.binding = null
  mockState.upListeners.forEach((listener) => listener(false))
}

const file = {path: "/cache/asg.apk", name: "asg.apk", size: 10, sha256: "ab"}

describe("the transport's Wi-Fi links", () => {
  beforeEach(() => {
    Object.assign(mockState, {
      binding: null,
      upListeners: new Set(),
      sockets: [],
      refuseSockets: false,
      attempts: 0,
      held: 0,
      released: 0,
      uploads: [],
      statusCode: 200,
    })
  })

  it("opens one socket to the camera server once the link is up, without holding the link", async () => {
    const link = wifiMessageLink()
    const changes: boolean[] = []
    link.onChange((up) => changes.push(up))
    expect(link.up()).toBe(false)
    linkUp()
    await flush()
    expect(mockState.sockets.map((s) => s.url)).toEqual(["ws://192.168.43.1:8089/transport"])
    expect(link.up()).toBe(true)
    expect(changes).toEqual([true])
    expect(mockState.held).toBe(0)
  })

  it("carries frames both ways on the socket", async () => {
    const link = wifiMessageLink()
    const frames: string[] = []
    link.onFrame((frame) => frames.push(frame))
    linkUp()
    await flush()
    await link.send("out")
    mockState.sockets[0].onText("in")
    expect(mockState.sockets[0].sent).toEqual(["out"])
    expect(frames).toEqual(["in"])
  })

  it("closes the socket when the link goes down, and refuses sends", async () => {
    const link = wifiMessageLink()
    linkUp()
    await flush()
    linkDown()
    expect(mockState.sockets[0].closed).toBe(true)
    expect(link.up()).toBe(false)
    await expect(link.send("out")).rejects.toThrow("not open")
  })

  it("opens a new socket when the glasses close it while the link stays up", async () => {
    jest.useFakeTimers()
    try {
      const link = wifiMessageLink()
      linkUp()
      await jest.advanceTimersByTimeAsync(0)
      mockState.sockets[0].onClosed("closed by the glasses")
      expect(link.up()).toBe(false)
      await jest.advanceTimersByTimeAsync(5_000)
      expect(mockState.sockets).toHaveLength(2)
      expect(link.up()).toBe(true)
    } finally {
      jest.useRealTimers()
    }
  })

  it("keeps trying while the link is up, and opens once the camera server is back", async () => {
    jest.useFakeTimers()
    try {
      const link = wifiMessageLink()
      mockState.refuseSockets = true
      linkUp()
      await jest.advanceTimersByTimeAsync(5_000 + 10_000 + 20_000 + 40_000)
      expect(mockState.attempts).toBeGreaterThan(3)
      expect(link.up()).toBe(false)
      mockState.refuseSockets = false
      await jest.advanceTimersByTimeAsync(60_000)
      expect(link.up()).toBe(true)
      linkDown()
      const attempts = mockState.attempts
      await jest.advanceTimersByTimeAsync(120_000)
      expect(mockState.attempts).toBe(attempts)
    } finally {
      jest.useRealTimers()
    }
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
