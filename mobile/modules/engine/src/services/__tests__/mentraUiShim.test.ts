/// <reference types="bun-types" />

import {describe, expect, test} from "bun:test"
import vm from "node:vm"

import {buildMentraUiShim, MENTRA_UI_PAGE_STARTED, MENTRA_UI_REPEAT_PAGE_LOADED_SCRIPT} from "../mentraUiShim"

interface ShimGlobals {
  mentra?: {
    send: (channel: string, payload: unknown) => void
    on: (channel: string, cb: (p: unknown) => void) => () => void
    onOpen: (cb: () => void) => () => void
    onClose: (cb: () => void) => () => void
    ready: () => void
  }
  __mentra?: {recv: (env: unknown) => void; post: (message: unknown) => void}
  ReactNativeWebView?: {postMessage: (s: string) => void}
  /** What the shim posted as it was installed. */
  announced: unknown[]
  /** What it posted since. */
  outboundQueue: string[]
  setInterval: typeof setInterval
  clearInterval: typeof clearInterval
}

function evalShim(packageName = "com.test", page: Record<string, unknown> = {}, bridge = true): ShimGlobals {
  const sandbox: Record<string, unknown> = {...page}
  sandbox.globalThis = sandbox
  sandbox.window = sandbox
  // The WebView's top document, unless the test makes it a frame.
  sandbox.self = sandbox
  if (!("top" in sandbox)) sandbox.top = sandbox
  sandbox.console = console
  // No timers needed — the shim no longer schedules anything (heartbeat
  // removed since WebViews are foreground-only).
  sandbox.setInterval = (() => 0) as typeof setInterval
  sandbox.clearInterval = (() => {}) as typeof clearInterval
  sandbox.Date = Date
  sandbox.Array = Array
  sandbox.Object = Object
  sandbox.JSON = JSON
  sandbox.String = String
  sandbox.Number = Number
  ;(sandbox as ShimGlobals).outboundQueue = []
  ;(sandbox as ShimGlobals).ReactNativeWebView = {
    postMessage: (s: string) => {
      ;(sandbox as ShimGlobals).outboundQueue.push(s)
    },
  }
  const postMessage = (sandbox as ShimGlobals).ReactNativeWebView
  if (!bridge) delete (sandbox as ShimGlobals).ReactNativeWebView
  vm.createContext(sandbox)
  vm.runInContext(buildMentraUiShim({packageName}), sandbox)
  ;(sandbox as ShimGlobals).announced = (sandbox as ShimGlobals).outboundQueue.splice(0).map((s) => JSON.parse(s))
  if (!bridge) (sandbox as ShimGlobals).ReactNativeWebView = postMessage
  return sandbox as unknown as ShimGlobals
}

describe("buildMentraUiShim", () => {
  test("installs window.mentra and window.__mentra", () => {
    const g = evalShim()
    expect(typeof g.mentra).toBe("object")
    expect(typeof g.mentra!.send).toBe("function")
    expect(typeof g.mentra!.on).toBe("function")
    expect(typeof g.mentra!.ready).toBe("function")
    expect(typeof g.__mentra).toBe("object")
    expect(typeof g.__mentra!.recv).toBe("function")
  })

  test("send() before ready() buffers and does NOT post", () => {
    const g = evalShim()
    g.mentra!.send("foo", {x: 1})
    g.mentra!.send("bar", "y")
    expect(g.outboundQueue).toHaveLength(0)
  })

  test("ready() flushes buffered messages and posts a 'ready' envelope", () => {
    const g = evalShim()
    g.mentra!.send("foo", 1)
    g.mentra!.send("bar", 2)
    g.mentra!.ready()
    // First post is the 'ready' envelope; then the two buffered sends.
    expect(g.outboundQueue).toHaveLength(3)
    expect(JSON.parse(g.outboundQueue[0]!)).toEqual({type: "ready"})
    expect(JSON.parse(g.outboundQueue[1]!).channel).toBe("foo")
    expect(JSON.parse(g.outboundQueue[2]!).channel).toBe("bar")
  })

  test("send() after ready() posts immediately with monotonic seq numbers", () => {
    const g = evalShim()
    g.mentra!.ready()
    g.mentra!.send("a", 1)
    g.mentra!.send("a", 2)
    const seqs = g.outboundQueue.slice(1).map((s) => JSON.parse(s).seq as number)
    expect(seqs).toEqual([1, 2])
  })

  test("recv routes 'msg' envelopes to subscribed handlers", () => {
    const g = evalShim()
    const got: unknown[] = []
    g.mentra!.on("greeting", (p) => got.push(p))
    g.__mentra!.recv({type: "msg", channel: "greeting", payload: "hello", seq: 1})
    expect(got).toEqual(["hello"])
  })

  test("recv 'close' fires onClose handlers", () => {
    const g = evalShim()
    const closes: number[] = []
    g.mentra!.onClose(() => closes.push(1))
    g.__mentra!.recv({type: "close"})
    expect(closes).toEqual([1])
  })

  test("ready() fires onOpen handlers registered before ready", () => {
    const g = evalShim()
    const opens: number[] = []
    g.mentra!.onOpen(() => opens.push(1))
    g.mentra!.ready()
    expect(opens).toEqual([1])
  })

  test("onOpen registered after ready fires immediately", () => {
    const g = evalShim()
    g.mentra!.ready()
    const opens: number[] = []
    g.mentra!.onOpen(() => opens.push(1))
    expect(opens).toEqual([1])
  })

  test("unsubscribe from on() stops further deliveries", () => {
    const g = evalShim()
    const got: unknown[] = []
    const off = g.mentra!.on("ch", (p) => got.push(p))
    g.__mentra!.recv({type: "msg", channel: "ch", payload: 1, seq: 1})
    off()
    g.__mentra!.recv({type: "msg", channel: "ch", payload: 2, seq: 2})
    expect(got).toEqual([1])
  })

  test("recv silently ignores unknown envelope types", () => {
    const g = evalShim()
    expect(() => g.__mentra!.recv({type: "weird"})).not.toThrow()
    expect(() => g.__mentra!.recv(null)).not.toThrow()
  })

  test("packageName is stamped on the global for diagnostics", () => {
    const g = evalShim("com.example.app")
    expect((g.mentra as unknown as {_packageName: string})._packageName).toBe("com.example.app")
  })

  // Inbound buffering — payloads arriving before a listener attaches are
  // queued and delivered to the first subscriber for that channel.
  test("recv before any subscriber buffers and delivers on first on()", () => {
    const g = evalShim()
    g.__mentra!.recv({type: "msg", channel: "snapshot", payload: {n: 1}, seq: 1})
    g.__mentra!.recv({type: "msg", channel: "snapshot", payload: {n: 2}, seq: 2})
    const got: unknown[] = []
    g.mentra!.on("snapshot", (p) => got.push(p))
    expect(got).toEqual([{n: 1}, {n: 2}])
  })

  test("buffered payloads only drain into the FIRST subscriber, not later ones", () => {
    const g = evalShim()
    g.__mentra!.recv({type: "msg", channel: "ch", payload: "buffered", seq: 1})
    const first: unknown[] = []
    g.mentra!.on("ch", (p) => first.push(p))
    expect(first).toEqual(["buffered"])
    const second: unknown[] = []
    g.mentra!.on("ch", (p) => second.push(p))
    expect(second).toEqual([])
  })

  test("re-subscribe after unsubscribe does NOT replay drained history", () => {
    const g = evalShim()
    g.__mentra!.recv({type: "msg", channel: "ch", payload: 1, seq: 1})
    const a: unknown[] = []
    const off = g.mentra!.on("ch", (p) => a.push(p))
    expect(a).toEqual([1])
    off()
    const b: unknown[] = []
    g.mentra!.on("ch", (p) => b.push(p))
    expect(b).toEqual([])
  })

  test("inbound buffer is bounded at 32 entries per channel (FIFO drop-oldest)", () => {
    const g = evalShim()
    for (let i = 0; i < 40; i++) {
      g.__mentra!.recv({type: "msg", channel: "ch", payload: i, seq: i})
    }
    const got: number[] = []
    g.mentra!.on("ch", (p) => got.push(p as number))
    // 40 sent, 32 cap → oldest 8 dropped → drained values are 8..39.
    expect(got).toHaveLength(32)
    expect(got[0]).toBe(8)
    expect(got[got.length - 1]).toBe(39)
  })

  test("buffers are per-channel — subscribing to one doesn't drain another", () => {
    const g = evalShim()
    g.__mentra!.recv({type: "msg", channel: "a", payload: "alpha", seq: 1})
    g.__mentra!.recv({type: "msg", channel: "b", payload: "beta", seq: 2})
    const a: unknown[] = []
    g.mentra!.on("a", (p) => a.push(p))
    expect(a).toEqual(["alpha"])
    const b: unknown[] = []
    g.mentra!.on("b", (p) => b.push(p))
    expect(b).toEqual(["beta"])
  })

  /** A page whose `load` listeners the test fires, with `scripts` already parsed. */
  function page(scripts: unknown[], readyState = "loading") {
    const listeners: (() => void)[] = []
    return {
      fireLoad: () => listeners.forEach((cb) => cb()),
      globals: {
        document: {readyState, scripts},
        addEventListener: (type: string, cb: () => void) => {
          if (type === "load") listeners.push(cb)
        },
      },
    }
  }

  test("posts 'page_loaded' on load when installed before the page's scripts", () => {
    const {fireLoad, globals} = page([])
    const g = evalShim("com.test", globals)
    expect(g.outboundQueue).toHaveLength(0)
    fireLoad()
    expect(g.outboundQueue.map((s) => JSON.parse(s))).toEqual([{type: "page_loaded"}])
  })

  test("holds envelopes posted before the native bridge exists and sends them first, in order", () => {
    const {fireLoad, globals} = page([])
    const g = evalShim("com.test", globals)
    const bridge = g.ReactNativeWebView
    delete g.ReactNativeWebView
    g.mentra!.send("early", 1)
    g.mentra!.ready()
    expect(g.outboundQueue).toHaveLength(0)
    g.ReactNativeWebView = bridge
    fireLoad()
    expect(g.outboundQueue.map((s) => JSON.parse(s).type)).toEqual(["ready", "msg", "page_loaded"])
  })

  test("never announces 'page_loaded' when installed after the page's scripts, so the host retries", () => {
    for (const readyState of ["loading", "interactive", "complete"]) {
      const {fireLoad, globals} = page([{src: "ui.js"}], readyState)
      const g = evalShim("com.test", globals)
      fireLoad()
      expect(g.outboundQueue).toHaveLength(0)
    }
  })

  test("says 'page_loaded' again when the host asks, only for a document that has", () => {
    const ask = (g: ShimGlobals) => vm.runInContext(MENTRA_UI_REPEAT_PAGE_LOADED_SCRIPT, g as unknown as vm.Context)
    const loaded = page([])
    const g = evalShim("com.test", loaded.globals)
    // Still loading: the host's question may come from the load start of this very document.
    ask(g)
    expect(g.outboundQueue).toHaveLength(0)
    loaded.fireLoad()
    ask(g)
    expect(g.outboundQueue.map((s) => JSON.parse(s))).toEqual([{type: "page_loaded"}, {type: "page_loaded"}])

    // A shim that came after the page's scripts never said it, and a document with no shim has nothing to ask.
    const late = page([{src: "ui.js"}], "complete")
    const l = evalShim("com.test", late.globals)
    late.fireLoad()
    ask(l)
    expect(l.outboundQueue).toHaveLength(0)
    expect(() => vm.runInContext(MENTRA_UI_REPEAT_PAGE_LOADED_SCRIPT, vm.createContext({window: {}}))).not.toThrow()
  })

  test("announces each new document as it is installed, ahead of everything else", () => {
    expect(evalShim().announced).toEqual([{type: MENTRA_UI_PAGE_STARTED}])
    // A shim that reached the page late says so too: the page told the host nothing before it.
    expect(evalShim("com.test", page([{src: "ui.js"}], "complete").globals).announced).toEqual([
      {type: MENTRA_UI_PAGE_STARTED},
    ])
  })

  test("window.__mentra.post sends the Miniapp SDK's message to the host as it is", () => {
    const g = evalShim()
    const chrome = {type: "mentra_chrome", back: true, action: null, tabs: null}
    g.__mentra!.post(chrome)
    // Not a message: nothing for the host to read.
    g.__mentra!.post("mentra_chrome")
    g.__mentra!.post({back: true})
    g.__mentra!.post(null)
    expect(g.outboundQueue.map((s) => JSON.parse(s))).toEqual([chrome])
  })

  test("a document whose native bridge comes late is announced before what its page declared", () => {
    const g = evalShim("com.test", {}, false)
    // Nothing could be posted as it was installed; the bridge is there by the time the page's scripts run.
    expect(g.announced).toEqual([])
    g.__mentra!.post({type: "mentra_chrome", back: false, action: null, tabs: null})
    expect(g.outboundQueue.map((s) => JSON.parse(s).type)).toEqual([MENTRA_UI_PAGE_STARTED, "mentra_chrome"])
  })

  test("a frame inside the page gets no bridge and tells the host nothing", () => {
    // Android runs the shim in every frame; `top` there is the page's window, another object.
    const {fireLoad, globals} = page([])
    const g = evalShim("com.test", {...globals, top: {}})
    fireLoad()
    expect(g.mentra).toBeUndefined()
    expect(g.__mentra).toBeUndefined()
    expect(g.announced).toEqual([])
    expect(g.outboundQueue).toHaveLength(0)
  })

  test("a second injection into the same document announces nothing", () => {
    const g = evalShim()
    vm.runInContext(buildMentraUiShim({packageName: "com.test"}), g as unknown as vm.Context)
    expect(g.outboundQueue).toHaveLength(0)
  })
})
