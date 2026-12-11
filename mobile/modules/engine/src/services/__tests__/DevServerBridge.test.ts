import {afterEach, beforeEach, describe, expect, it, jest, mock, spyOn} from "bun:test"

import {cloudClientService} from "./cloudClientServiceTestMock"

/** The host's capture of a miniapp's screen, as the Mentra App provides it. */
const seams: {captureMiniappScreen?: (appId: string) => Promise<string>} = {}
mock.module("../../runtime/bootstrap", () => ({getUiSeams: () => seams}))

const {default: devServerBridge} = await import("../DevServerBridge")

/** A stand-in for the dev server's socket: the test plays the laptop's side. */
class FakeWebSocket {
  static last: FakeWebSocket | null = null
  static opened: string[] = []
  static options: unknown[] = []
  onopen: (() => void) | null = null
  onmessage: ((event: {data: string}) => void) | null = null
  onerror: (() => void) | null = null
  onclose: (() => void) | null = null
  sent: string[] = []
  closed = false
  constructor(
    readonly url: string,
    _protocols?: unknown,
    options?: unknown,
  ) {
    FakeWebSocket.options.push(options)
    FakeWebSocket.last = this
    FakeWebSocket.opened.push(url)
  }
  send(data: string) {
    this.sent.push(data)
  }
  close() {
    this.closed = true
  }
  /** A text frame as it arrives. */
  receive(data: string) {
    this.onmessage?.({data})
  }
  /** The laptop sends a frame. */
  serve(frame: object) {
    this.onmessage?.({data: JSON.stringify(frame)})
  }
}

const realWebSocket = globalThis.WebSocket
let logSpy: ReturnType<typeof spyOn>
let warnSpy: ReturnType<typeof spyOn>
const PACKAGE = "com.example.dev"
const CONSOLE = "ws://192.168.1.20:3001/__mentra_dev"
let checks: string[]

/** Open the connection; the server answers hello unless `answer` is false. */
function connect(answer = true): FakeWebSocket {
  devServerBridge.connect(PACKAGE, CONSOLE)
  const ws = FakeWebSocket.last!
  ws.onopen?.()
  if (answer) ws.serve({type: "hello-ack", protocol: "mentra-dev/1"})
  return ws
}

/** Settle queued promise callbacks. */
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

beforeEach(() => {
  ;(globalThis as {WebSocket: unknown}).WebSocket = FakeWebSocket
  FakeWebSocket.opened = []
  FakeWebSocket.options = []
  logSpy = spyOn(console, "log").mockImplementation(() => {})
  warnSpy = spyOn(console, "warn").mockImplementation(() => {})
  checks = []
  devServerBridge.onCheck((pkg) => {
    checks.push(pkg)
  })
})

afterEach(() => {
  jest.useRealTimers()
  devServerBridge.disconnect(PACKAGE)
  devServerBridge.onCheck(null)
  ;(globalThis as {WebSocket: unknown}).WebSocket = realWebSocket
  logSpy.mockRestore()
  warnSpy.mockRestore()
})

describe("DevServerBridge: a new build", () => {
  it("connects to the console URL the build recorded", () => {
    connect()
    expect(FakeWebSocket.opened).toEqual([CONSOLE])
    expect(JSON.parse(FakeWebSocket.last!.sent[0]!)).toEqual({type: "hello", protocol: "mentra-dev/1"})
  })

  it("asks for a check when the connection opens: builds made while nobody listened", async () => {
    connect()
    await flush()
    expect(checks).toEqual([PACKAGE])
  })

  it("asks for a check on reload and on respawn-bg alike: both mean a new build is ready", async () => {
    const ws = connect()
    await flush()
    checks = []
    ws.serve({type: "reload"})
    ws.serve({type: "respawn-bg"})
    await flush()
    expect(checks).toEqual([PACKAGE, PACKAGE])
  })

  it("asks for nothing before the server answers, or from a server that speaks another protocol", async () => {
    const ws = connect(false)
    await flush()
    expect(checks).toEqual([])
    ws.serve({type: "hello-ack", protocol: "mentra-dev/2"})
    await flush()
    expect(checks).toEqual([])
  })

  it("a failed check is logged and the connection keeps going", async () => {
    devServerBridge.onCheck(async () => {
      throw new Error("the address didn't answer")
    })
    const ws = connect()
    await flush()
    expect(warnSpy).toHaveBeenCalled()
    devServerBridge.onCheck((pkg) => {
      checks.push(pkg)
    })
    ws.serve({type: "reload"})
    await flush()
    expect(checks).toEqual([PACKAGE])
  })
})

describe("DevServerBridge: the connection", () => {
  it("connecting again to the same console while it is open keeps the one connection", () => {
    connect()
    devServerBridge.connect(PACKAGE, CONSOLE)
    expect(FakeWebSocket.opened).toEqual([CONSOLE])
  })

  it("a build from another console replaces the connection", () => {
    const first = connect()
    devServerBridge.connect(PACKAGE, "ws://192.168.1.21:3001/__mentra_dev")
    expect(first.closed).toBe(true)
    expect(FakeWebSocket.opened).toEqual([CONSOLE, "ws://192.168.1.21:3001/__mentra_dev"])
  })

  it("forwards logs once connected, keeps them while not, and drops them once disconnected", async () => {
    const ws = connect(false)
    devServerBridge.forwardLog(PACKAGE, "log", ["early"], 1, "background")
    expect(ws.sent).toHaveLength(1) // hello only
    ws.serve({type: "hello-ack", protocol: "mentra-dev/1"})
    expect(ws.sent.slice(1).map((frame) => JSON.parse(frame).args)).toEqual([["early"]])
    devServerBridge.forwardLog(PACKAGE, "warn", ["live"], 2, "ui")
    expect(JSON.parse(ws.sent.at(-1)!)).toMatchObject({type: "log", level: "warn", args: ["live"], source: "ui"})

    devServerBridge.disconnect(PACKAGE)
    expect(ws.closed).toBe(true)
    devServerBridge.forwardLog(PACKAGE, "log", ["after"], 3, "ui")
    expect(ws.sent.some((frame) => frame.includes("after"))).toBe(false)
    ws.serve({type: "reload"})
    await flush()
    // The socket's last frames after a disconnect check nothing.
    expect(checks).toEqual([PACKAGE])
  })
})

describe("DevServerBridge: whether the dev server is away", () => {
  it("is away once a connection that answered drops, and back when it answers again", () => {
    let changes = 0
    const unsubscribe = devServerBridge.onServerChanged(() => changes++)
    try {
      const ws = connect()
      expect(devServerBridge.isServerAway(PACKAGE)).toBe(false)
      ws.onclose?.()
      expect(devServerBridge.isServerAway(PACKAGE)).toBe(true)
      expect(changes).toBeGreaterThan(0)
      devServerBridge.disconnect(PACKAGE)
      expect(devServerBridge.isServerAway(PACKAGE)).toBe(false)
    } finally {
      unsubscribe()
    }
  })
})

describe("DevServerBridge: a connection that never answers", () => {
  it("is dropped once, counted from its creation, and opened again", () => {
    jest.useFakeTimers()
    devServerBridge.connect(PACKAGE, CONSOLE)
    const first = FakeWebSocket.last!
    // It never opens, and never closes on its own.
    jest.advanceTimersByTime(1_000)
    expect(first.closed).toBe(true)
    first.onclose?.()
    expect(devServerBridge.isServerAway(PACKAGE)).toBe(true)
    expect(logSpy.mock.calls.filter(([line]) => String(line).includes("reconnect in"))).toHaveLength(1)
    jest.advanceTimersByTime(2_000)
    expect(FakeWebSocket.opened).toEqual([CONSOLE, CONSOLE])
  })
})

describe("DevServerBridge: through Mentra's dev relay", () => {
  const RELAY_CONSOLE = "wss://staging.mentra.run/abcdefghijklmnop/__mentra_dev"
  const RELAY_PACKAGE = `${PACKAGE}@dev`

  /** Connect through the relay, then switch to fake timers before the server answers hello. */
  async function connectRelay(): Promise<FakeWebSocket> {
    cloudClientService.getMiniappAuthToken = async () => ({
      token: "dev-token",
      mentraUserId: "user",
      tenantId: "mentra",
      expiresAt: 0,
    })
    devServerBridge.connect(RELAY_PACKAGE, RELAY_CONSOLE)
    for (let i = 0; i < 50 && !FakeWebSocket.opened.length; i++) await Bun.sleep(1)
    const ws = FakeWebSocket.last!
    jest.useFakeTimers()
    ws.onopen?.()
    ws.serve({type: "hello-ack", protocol: "mentra-dev/1"})
    return ws
  }

  it("pings the relay and keeps a connection that answers", async () => {
    try {
      const ws = await connectRelay()
      for (let i = 0; i < 8; i++) {
        jest.advanceTimersByTime(15_000)
        ws.receive("mentra-relay-pong")
      }
      expect(ws.sent.filter((frame) => frame === "mentra-relay-ping")).toHaveLength(8)
      expect(ws.closed).toBe(false)
      expect(devServerBridge.isServerAway(RELAY_PACKAGE)).toBe(false)
    } finally {
      devServerBridge.disconnect(RELAY_PACKAGE)
    }
  })

  it("drops a connection that went silent without closing, and opens a new one", async () => {
    try {
      const ws = await connectRelay()
      jest.advanceTimersByTime(75_000)
      expect(ws.closed).toBe(true)
      expect(devServerBridge.isServerAway(RELAY_PACKAGE)).toBe(true)
      jest.advanceTimersByTime(2_000)
      jest.useRealTimers()
      for (let i = 0; i < 100 && FakeWebSocket.opened.length < 2; i++) await Bun.sleep(25)
      expect(FakeWebSocket.opened).toEqual([RELAY_CONSOLE, RELAY_CONSOLE])
    } finally {
      devServerBridge.disconnect(RELAY_PACKAGE)
    }
  })

  it("carries the build's local-build token, which a local address never gets", async () => {
    const asked: unknown[] = []
    cloudClientService.getMiniappAuthToken = async (packageName: string, opts?: unknown) => {
      asked.push([packageName, opts])
      return {token: "dev-token", mentraUserId: "user", tenantId: "mentra", expiresAt: 0}
    }
    devServerBridge.connect(`${PACKAGE}@dev`, RELAY_CONSOLE)
    // The bridge loads the sign-in service on first use.
    for (let i = 0; i < 50 && !FakeWebSocket.opened.length; i++) await Bun.sleep(1)
    expect(asked).toEqual([[PACKAGE, {localBuild: true}]])
    expect(FakeWebSocket.opened).toEqual([RELAY_CONSOLE])
    expect(FakeWebSocket.options).toEqual([{headers: {Authorization: "Bearer dev-token"}}])
    devServerBridge.disconnect(`${PACKAGE}@dev`)

    connect()
    expect(FakeWebSocket.options.at(-1)).toBeUndefined()
  })
})

describe("DevServerBridge: the page's DevTools", () => {
  it("carries DevTools messages between the dev server and the page, and says when the page comes and goes", async () => {
    const ws = connect()
    const page: string[] = []
    devServerBridge.setInspectTarget(PACKAGE, {send: (message) => page.push(message)})
    expect(JSON.parse(ws.sent.at(-1)!)).toEqual({type: "cdp-ready"})
    ws.serve({type: "cdp", message: '{"id":1,"method":"DOM.enable"}'})
    expect(page).toEqual(['{"id":1,"method":"DOM.enable"}'])
    devServerBridge.forwardCdp(PACKAGE, '{"id":1,"result":{}}')
    expect(JSON.parse(ws.sent.at(-1)!)).toEqual({type: "cdp", message: '{"id":1,"result":{}}'})

    // A dev server that connects later learns that the page is there.
    ws.onclose?.()
    const again = connect()
    expect(again.sent.map((frame) => JSON.parse(frame).type)).toContain("cdp-ready")
    devServerBridge.setInspectTarget(PACKAGE, null)
    expect(JSON.parse(again.sent.at(-1)!)).toEqual({type: "cdp-gone"})
  })

  it("answers a screenshot with the host's capture, or why there is none", async () => {
    const ws = connect()
    seams.captureMiniappScreen = async (appId) => `jpeg of ${appId}`
    ws.serve({type: "screenshot", id: 4})
    await flush()
    expect(JSON.parse(ws.sent.at(-1)!)).toEqual({type: "screenshot", id: 4, data: `jpeg of ${PACKAGE}`})
    seams.captureMiniappScreen = async () => {
      throw new Error("not on screen")
    }
    ws.serve({type: "screenshot", id: 5})
    await flush()
    expect(JSON.parse(ws.sent.at(-1)!)).toEqual({type: "screenshot", id: 5, error: "not on screen"})
  })
})
