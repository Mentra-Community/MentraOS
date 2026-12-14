// A development build's page, inspected from this computer with Chrome DevTools, from any network.
//
// The dev server puts a DevTools agent in the page of every development build it serves (chobitsu, the Chrome
// DevTools Protocol in JavaScript: vendor/chobitsu). The page speaks it to the Mentra App, which carries it over the dev server's
// `__mentra_dev` socket, the one live reload and the console already use, through Mentra's dev relay or the LAN:
//
//   DevTools / an agent ──CDP── 127.0.0.1:<port> (this hub) ──{type:"cdp"}── Mentra App ──injectJavaScript── page
//
// `Page.captureScreenshot` is answered by the Mentra App's capture of the miniapp's screen, as the person sees it, and
// so are the frames of DevTools' mirror of the page (`Page.startScreencast`): it shows what the phone shows, scrolled as
// the person scrolled it, with the images only the Mentra App serves.
// Several clients (a DevTools window and an agent's commands) share the page: their ids are renumbered here, and
// each event reaches them all. A save installs a new build, whose page announces itself again: each client's
// `*.enable` calls are replayed to it, so an open DevTools window follows without a click.

import {readFileSync} from "fs"
import type {Server, ServerWebSocket} from "bun"

/** Where the page's DevTools listen on this computer (the next free port from it). */
export const DEFAULT_DEVTOOLS_PORT = 9339
/** The CDP target id; one page per dev server. */
export const DEVTOOLS_TARGET = "miniapp"
const SCREENSHOT_TIMEOUT_MS = 15_000
/** The mirror's pace: the next capture this long after DevTools acknowledged the last frame, or after a failed one. */
const SCREENCAST_INTERVAL_MS = 500
const SCREENCAST_RETRY_MS = 1_000

let agentScript: string | null = null

/** The script the page runs first: chobitsu, wired to the Mentra App's WebView messaging. */
export function devtoolsAgentScript(): string {
  if (agentScript) return agentScript
  const chobitsu = readFileSync(new URL("../vendor/chobitsu/chobitsu.js", import.meta.url), "utf-8")
  agentScript = `${chobitsu}
;(function () {
  var post = function (frame) {
    if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(JSON.stringify(frame))
  }
  chobitsu.setOnMessage(function (message) { post({type: "mentra_cdp", message: message}) })
  window.__mentraDevtools = {recv: function (message) { chobitsu.sendRawMessage(message) }}
  post({type: "mentra_cdp_ready"})
})();`
  return agentScript
}

/** `html` with the DevTools agent as its first script, so it sees the page's own requests and logs. */
export function withDevtoolsAgent(html: string): string {
  // A `</script` inside it would end the inline script early.
  const tag = `<script>${devtoolsAgentScript().replace(/<\/script/gi, "<\\/script")}</script>`
  const head = /<head(\s[^>]*)?>/i.exec(html)
  if (head) return html.slice(0, head.index + head[0].length) + tag + html.slice(head.index + head[0].length)
  const doctype = /<!doctype[^>]*>/i.exec(html)
  const at = doctype ? doctype.index + doctype[0].length : 0
  return html.slice(0, at) + tag + html.slice(at)
}

/** What the hub sends the page's Mentra App: a frame for its `__mentra_dev` socket. */
export type PageLink = {send: (frame: Record<string, unknown>) => void}

type Client = ServerWebSocket<{enables: Map<string, string>}>
type CdpMessage = {id?: number; method?: string; params?: unknown; result?: unknown; error?: unknown}
type Pending = {client: Client; id: number} | {replay: true} | {internal: (message: CdpMessage) => void}

export interface DevtoolsHub {
  /** A frame from a phone's `__mentra_dev` socket; false when it isn't a DevTools one. */
  fromPhone: (link: PageLink, frame: {type?: unknown; message?: unknown; id?: unknown; data?: unknown; error?: unknown}) => boolean
  /** A phone's socket closed. */
  phoneClosed: (link: PageLink) => void
  port: number
  stop: () => void
}

/** The DevTools address Chrome opens for the page. */
export function devtoolsFrontendUrl(port: number): string {
  return `devtools://devtools/bundled/inspector.html?ws=127.0.0.1:${port}/devtools/page/${DEVTOOLS_TARGET}`
}

/**
 * Serve the page's DevTools on `127.0.0.1:<port>` (the next free port from it): `/json` lists it as Chrome's
 * remote targets do, and `/devtools/page/miniapp` is its WebSocket. Only this computer reaches it.
 */
export function startDevtoolsHub({port, title, log}: {port: number; title: string; log: (line: string) => void}): DevtoolsHub {
  let page: PageLink | null = null
  const clients = new Set<Client>()
  const pending = new Map<number, Pending>()
  const screenshots = new Map<number, {done: (data: string | null, error?: string) => void; timer: ReturnType<typeof setTimeout>}>()
  /** Each client's mirror of the page: its session, and the page's size in CSS pixels for the frames' metadata. */
  const screencasts = new Map<Client, {session: number; width: number; height: number; timer: ReturnType<typeof setTimeout> | null; capturing: boolean}>()
  let nextId = 1

  const reply = (client: Client, message: Record<string, unknown>) => {
    try {
      client.send(JSON.stringify(message))
    } catch {
      /* The client went away. */
    }
  }
  const noPage = (client: Client, id: number) =>
    reply(client, {id, error: {code: -32000, message: "No page: open the development build on the phone"}})
  const toPage = (message: CdpMessage, entry: Pending): void => {
    const id = nextId++
    pending.set(id, entry)
    page?.send({type: "cdp", message: JSON.stringify({...message, id})})
  }
  const failPending = () => {
    for (const [id, entry] of pending) {
      if ("client" in entry) noPage(entry.client, entry.id)
      else if ("internal" in entry) entry.internal({error: {code: -32000, message: "No page"}})
      pending.delete(id)
    }
  }

  /** The miniapp's screen from the Mentra App, as a base64 JPEG, or null with why. */
  const captureScreen = (done: (data: string | null, error?: string) => void) => {
    if (!page) return done(null, "No page")
    const id = nextId++
    const timer = setTimeout(() => {
      screenshots.delete(id)
      done(null, "The phone didn't send the screen")
    }, SCREENSHOT_TIMEOUT_MS)
    screenshots.set(id, {done, timer})
    page.send({type: "screenshot", id})
  }

  /**
   * Send `client` its mirror's next frame, after `delay`: the page's size in CSS pixels (it changes when a foldable
   * opens or the window is resized), then the screen. A frame it acknowledges asks for the one after.
   */
  const nextFrame = (client: Client, delay: number) => {
    const cast = screencasts.get(client)
    if (!cast || cast.capturing) return
    if (cast.timer) clearTimeout(cast.timer)
    cast.timer = setTimeout(() => {
      cast.timer = null
      if (!page) return nextFrame(client, SCREENCAST_RETRY_MS)
      cast.capturing = true
      toPage({method: "Runtime.evaluate", params: {expression: "JSON.stringify([innerWidth, innerHeight])", returnByValue: true}}, {
        internal: (message) => {
          try {
            const [width, height] = JSON.parse(String((message.result as {result?: {value?: unknown}})?.result?.value)) as [number, number]
            if (width > 0 && height > 0) Object.assign(cast, {width, height})
          } catch {
            /* Keep the last size. */
          }
          captureScreen((data) => {
            cast.capturing = false
            if (screencasts.get(client) !== cast) return
            if (!data) return nextFrame(client, SCREENCAST_RETRY_MS)
            reply(client, {
              method: "Page.screencastFrame",
              params: {
                data,
                sessionId: cast.session,
                metadata: {offsetTop: 0, pageScaleFactor: 1, deviceWidth: cast.width, deviceHeight: cast.height, scrollOffsetX: 0, scrollOffsetY: 0, timestamp: Date.now() / 1000},
              },
            })
          })
        },
      })
    }, delay)
  }
  const stopScreencast = (client: Client) => {
    const cast = screencasts.get(client)
    if (cast?.timer) clearTimeout(cast.timer)
    screencasts.delete(client)
  }

  const fromClient = (client: Client, raw: string) => {
    let message: CdpMessage
    try {
      message = JSON.parse(raw) as CdpMessage
    } catch {
      return
    }
    if (typeof message.id !== "number" || typeof message.method !== "string") return
    if (!page) return noPage(client, message.id)
    const id = message.id
    switch (message.method) {
      case "Page.captureScreenshot":
        return captureScreen((data, error) =>
          reply(client, data ? {id, result: {data}} : {id, error: {code: -32000, message: error ?? "No screen"}}),
        )
      case "Page.startScreencast":
        stopScreencast(client)
        screencasts.set(client, {session: nextId++, width: 0, height: 0, timer: null, capturing: false})
        nextFrame(client, 0)
        return reply(client, {id, result: {}})
      case "Page.stopScreencast":
        stopScreencast(client)
        return reply(client, {id, result: {}})
      case "Page.screencastFrameAck":
        nextFrame(client, SCREENCAST_INTERVAL_MS)
        return reply(client, {id, result: {}})
    }
    // What a client turned on, so the next page (a new build) gets it too.
    if (message.method.endsWith(".enable")) client.data.enables.set(message.method, raw)
    if (message.method.endsWith(".disable")) client.data.enables.delete(message.method.replace(/\.disable$/, ".enable"))
    toPage(message, {client, id})
  }

  const fromPage = (raw: string) => {
    let message: CdpMessage
    try {
      message = JSON.parse(raw) as CdpMessage
    } catch {
      return
    }
    if (typeof message.id === "number") {
      const entry = pending.get(message.id)
      pending.delete(message.id)
      if (entry && "internal" in entry) entry.internal(message)
      else if (entry && "client" in entry) reply(entry.client, {...message, id: entry.id})
      return
    }
    for (const client of clients) reply(client, message)
  }

  /** A new page: every client sees the old one's contexts go, and gets what it had turned on. */
  const newPage = () => {
    failPending()
    for (const client of clients) {
      reply(client, {method: "Runtime.executionContextsCleared", params: {}})
      for (const raw of client.data.enables.values()) {
        const {id: _id, ...message} = JSON.parse(raw) as CdpMessage
        toPage(message, {replay: true})
      }
      if (client.data.enables.has("DOM.enable")) reply(client, {method: "DOM.documentUpdated", params: {}})
      nextFrame(client, 0)
    }
  }

  const targets = () =>
    page
      ? [
          {
            id: DEVTOOLS_TARGET,
            type: "page",
            title,
            url: `mentra://miniapp/${title}`,
            description: "Development build on the phone",
            webSocketDebuggerUrl: `ws://127.0.0.1:${server.port}/devtools/page/${DEVTOOLS_TARGET}`,
            devtoolsFrontendUrl: devtoolsFrontendUrl(server.port!),
          },
        ]
      : []

  let server!: Server<{enables: Map<string, string>}>
  for (let candidate = port; ; candidate++) {
    try {
      server = Bun.serve<{enables: Map<string, string>}>({
        hostname: "127.0.0.1",
        port: candidate,
        fetch(req, srv) {
          const path = new URL(req.url).pathname
          if (path === `/devtools/page/${DEVTOOLS_TARGET}`) {
            // As Chrome's own endpoint does: a web page the developer has open can't drive their phone. Chrome's DevTools
            // frontend comes from devtools://devtools; CDP clients outside a browser send no Origin.
            const origin = req.headers.get("origin")
            if (origin && origin !== "devtools://devtools") return new Response("Origin not allowed", {status: 403})
            return srv.upgrade(req, {data: {enables: new Map()}}) ? undefined : new Response("upgrade failed", {status: 400})
          }
          if (path === "/json/version") return Response.json({Browser: "Mentra miniapp", "Protocol-Version": "1.3"})
          if (path === "/json" || path === "/json/list") return Response.json(targets())
          return new Response("Not found", {status: 404})
        },
        websocket: {
          open: (ws) => void clients.add(ws),
          message: (ws, raw) => fromClient(ws, typeof raw === "string" ? raw : new TextDecoder().decode(raw)),
          close: (ws) => {
            clients.delete(ws)
            stopScreencast(ws)
          },
        },
      })
      break
    } catch (error) {
      if (candidate - port >= 20) throw error
    }
  }

  return {
    port: server.port!,
    fromPhone(link, frame) {
      switch (frame.type) {
        case "cdp-ready": {
          const first = page === null
          page = link
          if (first) log(`DevTools: the page is ready (${devtoolsFrontendUrl(server.port!)})`)
          newPage()
          return true
        }
        case "cdp-gone":
          if (page === link) {
            page = null
            failPending()
          }
          return true
        case "cdp":
          if (page === link && typeof frame.message === "string") fromPage(frame.message)
          return true
        case "screenshot": {
          const waiting = typeof frame.id === "number" ? screenshots.get(frame.id) : undefined
          if (!waiting) return true
          clearTimeout(waiting.timer)
          screenshots.delete(frame.id as number)
          if (typeof frame.data === "string") waiting.done(frame.data)
          else waiting.done(null, String(frame.error ?? "No screen"))
          return true
        }
      }
      return false
    },
    phoneClosed(link) {
      if (page !== link) return
      page = null
      failPending()
    },
    stop() {
      for (const {timer} of screenshots.values()) clearTimeout(timer)
      for (const client of [...screencasts.keys()]) stopScreencast(client)
      server.stop(true)
    },
  }
}
