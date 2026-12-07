/**
 * The fake host: a miniapp's built screen in a headless Chrome page at a phone's size, talking to its background on a
 * `fakeSession` as it talks to the Mentra App.
 *
 * Nothing about the bridge is written here. The page gets the Mentra App's own injected scripts, the `window.MentraOS`
 * globals (`miniappGlobalsScript`) and the `window.mentra` shim (`buildMentraUiShim`), and its frames go through the
 * app's own `MentraUIRouter` to the session as the SDK's `UI_*` frames (`fakeSession`'s `fromScreen` and `screen`). A
 * change to any of them changes the harness with it, or fails to compile here.
 */
import {existsSync, readFileSync, statSync} from "node:fs"
import {extname, join, normalize} from "node:path"

import type {FakeSession, UISendEnvelope} from "@mentra/miniapp/testing"
import type {Browser, BrowserContext, Page} from "playwright-core"

import {MentraUIRouter} from "../../../mobile/modules/engine/src/services/MentraUIRouter"
import {buildMentraUiShim} from "../../../mobile/modules/engine/src/services/mentraUiShim"
import {
  capsuleMenuRect,
  miniappGlobalsScript,
  type CapsuleMenuRect,
} from "../../../mobile/modules/engine/src/utils/miniappGlobalsScript"

/** A phone the screen is shown on: its window in CSS pixels and the insets the Mentra App gives a miniapp. */
export interface Phone {
  name: string
  width: number
  height: number
  scale: number
  safeArea: {top: number; bottom: number; left: number; right: number}
  platform: "ios" | "android"
}

/** A small and a large phone: an iPhone SE's window and an iPhone Pro Max's. */
export const PHONES: Record<"small" | "large", Phone> = {
  small: {
    name: "small",
    width: 375,
    height: 667,
    scale: 2,
    safeArea: {top: 20, bottom: 0, left: 0, right: 0},
    platform: "ios",
  },
  large: {
    name: "large",
    width: 430,
    height: 932,
    scale: 3,
    safeArea: {top: 59, bottom: 34, left: 0, right: 0},
    platform: "ios",
  },
}

export type ColorScheme = "light" | "dark"

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".woff2": "font/woff2",
}

/**
 * Serves a miniapp's built screen folder (what `mentra-miniapp dev` and `pack` build) and the session's blobs, at a
 * local origin: the page loads nothing else.
 */
export class ScreenServer {
  private readonly server: ReturnType<typeof Bun.serve>
  /** Each open session's blobs, by its number in their URLs. */
  private readonly sessions = new Map<number, Map<string, Uint8Array>>()
  private sessionCount = 0

  constructor(private readonly root: string) {
    if (!existsSync(join(root, "index.html"))) throw new Error(`No built screen at ${root}: build the miniapp first.`)
    this.server = Bun.serve({port: 0, hostname: "127.0.0.1", fetch: (request) => this.answer(request)})
  }

  get origin(): string {
    return `http://127.0.0.1:${this.server.port}`
  }

  /**
   * A new session's blobs: `url` gives a blob's URL (`FakeSessionOptions.blobUrl`), `serve` its blobs once the session
   * exists, `end` when it's done.
   */
  session(): {url: (key: string) => string; serve: (fake: FakeSession) => void; end: () => void} {
    const id = ++this.sessionCount
    return {
      url: (key) => `${this.origin}/__blob/${id}/${encodeURIComponent(key)}`,
      serve: (fake) => void this.sessions.set(id, fake.blobs),
      end: () => void this.sessions.delete(id),
    }
  }

  close(): void {
    void this.server.stop(true)
  }

  private answer(request: Request): Response {
    const {pathname} = new URL(request.url)
    const blob = pathname.match(/^\/__blob\/(\d+)\/(.+)$/)
    if (blob) {
      const bytes = this.sessions.get(Number(blob[1]))?.get(decodeURIComponent(blob[2]!))
      return bytes ? new Response(bytes as BodyInit) : new Response(null, {status: 404})
    }
    const file = normalize(join(this.root, pathname === "/" ? "index.html" : pathname))
    if (!file.startsWith(this.root) || !existsSync(file) || !statSync(file).isFile())
      return new Response(null, {status: 404})
    return new Response(readFileSync(file), {
      headers: {"Content-Type": TYPES[extname(file)] ?? "application/octet-stream"},
    })
  }
}

export interface OpenScreenOptions {
  browser: Browser
  server: ScreenServer
  packageName: string
  phone: Phone
  colorScheme: ColorScheme
  /** The page's clock starts at this time, and runs. */
  now?: Date
  timezoneId?: string
  /** The route to open, after `#` (a hash router's path), or nothing. */
  hash?: string
  /** A folder to record the page's video in (Playwright's WebM), at the phone's size: see `Screen.video`. */
  recordVideo?: string
  /**
   * The miniapp's backend as its screen loads it itself (an `<img>` of a photo URL the backend signed): the page's
   * requests under `url` are answered by `fetch`, the session's backend, as the background's are.
   */
  backend?: {
    url: string
    fetch: (url: string, init?: RequestInit) => Promise<Response>
    /** Serves the WebSockets the page opens to the backend (`ws:` or `wss:` of `url`), when it opens any. */
    socket?: (connection: SocketConnection) => void
  }
}

/** A WebSocket the page opened to the backend, from the backend's side. */
export interface SocketConnection {
  /** The URL the page opened, with its query. */
  url: string
  /** Sends the page a text frame. */
  send(data: string): void
  /** Each text frame the page sends. */
  onMessage(handler: (data: string) => void): void
  close(): void
}

/** A screen open on the fake host. */
export interface Screen {
  page: Page
  context: BrowserContext
  /** What went wrong on the page: uncaught errors, console errors, requests it tried to make off the local origin. */
  problems: string[]
  /** Where the Mentra App's capsule menu (minimize, close) sits over the page, as the page's `capsuleMenu` gives it. */
  capsule: CapsuleMenuRect
  /**
   * Adds to `problems` each control the page shows under the capsule menu, where a person's tap reaches the app's
   * menu instead. A control scrolled under it doesn't count.
   */
  checkCapsule(): Promise<void>
  /** Waits until the frames sent to the page have been delivered. */
  delivered(): Promise<void>
  /** Closes the page, and with it its browser context. */
  close(): Promise<void>
  /** The page's video, once it's closed, when it was opened with `recordVideo`. */
  video(): Promise<string | undefined>
}

/**
 * Opens the miniapp's screen on `fake`, as the Mentra App does: its globals and the `mentra` shim before the page's
 * scripts, every frame through `MentraUIRouter` to the session `host` is attached to.
 */
export async function openScreen(options: OpenScreenOptions, host: ScreenHost): Promise<Screen> {
  const {browser, server, packageName, phone, colorScheme} = options
  const context = await browser.newContext({
    viewport: {width: phone.width, height: phone.height},
    deviceScaleFactor: phone.scale,
    isMobile: true,
    hasTouch: true,
    colorScheme,
    timezoneId: options.timezoneId ?? "America/Los_Angeles",
    locale: "en-US",
    ...(options.recordVideo
      ? {recordVideo: {dir: options.recordVideo, size: {width: phone.width, height: phone.height}}}
      : {}),
  })
  const problems: string[] = []
  // The page loads its own files and blobs, nothing else: a request elsewhere is a finding, not a dependency.
  const {backend} = options
  await context.route("**/*", async (route) => {
    const request = route.request(), url = request.url()
    if (url.startsWith(server.origin) || url.startsWith("data:") || url.startsWith("blob:")) return route.continue()
    if (backend && url.startsWith(backend.url)) {
      const body = request.postDataBuffer()
      const response = await backend
        .fetch(url, {method: request.method(), headers: request.headers(), ...(body ? {body: new Uint8Array(body)} : {})})
        .catch((error: Error) => new Response(error.message, {status: 502}))
      return route.fulfill({
        status: response.status,
        headers: Object.fromEntries(response.headers),
        body: Buffer.from(await response.arrayBuffer()),
      })
    }
    problems.push(`the page tried to load ${url}`)
    return route.abort()
  })
  // Its WebSockets likewise: the backend's are served by its `socket`, any other is a finding.
  await context.routeWebSocket(
    () => true,
    (ws) => {
      const url = ws.url()
      if (backend?.socket && url.startsWith(backend.url.replace(/^http/i, "ws"))) {
        backend.socket({
          url,
          send: (data) => ws.send(data),
          onMessage: (handler) => ws.onMessage((message) => handler(message.toString())),
          close: () => void ws.close(),
        })
        return
      }
      problems.push(`the page tried to open a socket to ${url}`)
      void ws.close()
    },
  )
  const page = await context.newPage()
  // The page's clock from `now` on, running: Playwright's own clock fakes the page's timers and frames.
  if (options.now)
    await page.addInitScript((now: number) => {
      const RealDate = Date
      const offset = now - RealDate.now()
      class ScenarioDate extends RealDate {
        constructor(...args: unknown[]) {
          if (args.length === 0) super(RealDate.now() + offset)
          else super(...(args as [number]))
        }
        static override now(): number {
          return RealDate.now() + offset
        }
      }
      window.Date = ScenarioDate as DateConstructor
    }, options.now.getTime())
  page.on("pageerror", (error) => problems.push(`page error: ${error.message}`))
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(`console error: ${message.text()}`)
  })

  // What the Mentra App injects before the page's scripts, in its order.
  await page.exposeBinding("__harnessPost", (_source, raw: string) => host.fromPage(raw))
  await page.addInitScript(
    miniappGlobalsScript({
      packageName,
      miniappLocal: true,
      safeAreaInsets: phone.safeArea,
      // As the Mentra App's MiniappView: the web view fills the screen, under the status bar.
      webviewFillsStatusBar: true,
      colorScheme,
      platform: phone.platform,
      screenWidth: phone.width,
    }),
  )
  await page.addInitScript("window.ReactNativeWebView = {postMessage: function (raw) { window.__harnessPost(raw) }};")
  await page.addInitScript(buildMentraUiShim({packageName}))
  // The capsule menu, as the app draws it over the web view: in every screenshot, and taking the taps under it.
  const capsule = capsuleMenuRect(phone.width, phone.safeArea.top)
  await page.addInitScript(drawCapsule, {capsule, dark: colorScheme === "dark"})

  host.bind(page)
  await page.goto(`${server.origin}/${options.hash ? `#${options.hash}` : ""}`)
  return {
    page,
    context,
    problems,
    capsule,
    checkCapsule: async () => {
      for (const control of await page.evaluate(controlsUnder, capsule).catch(() => [])) {
        const problem = `${control} is under the capsule menu, where a tap reaches the app's minimize and close`
        if (!problems.includes(problem)) problems.push(problem)
      }
    },
    delivered: () => host.delivered(),
    close: async () => {
      host.unbind()
      await context.close()
    },
    // Written as the context closes.
    video: async () => page.video()?.path(),
  }
}

/**
 * The host's side of the bridge for one session: the app's `MentraUIRouter` between a page and `fake`. Make the fake
 * with `{screen: host.send}`, then `attach` it.
 */
export class ScreenHost {
  private fake: FakeSession | null = null
  private page: Page | null = null
  private injected: Promise<unknown> = Promise.resolve()
  private readonly router: MentraUIRouter

  constructor(private readonly packageName: string) {
    this.router = new MentraUIRouter({
      // The router hands the background each frame as the JSContext gets it: an EVENT on the `_ui` stream.
      mentraJsDispatchToJs: (_packageName, envelope) => {
        const raw = (envelope as {raw?: string}).raw
        if (!raw) return
        const frame = (JSON.parse(raw) as {payload?: {data?: unknown}}).payload?.data
        if (frame) this.fake?.fromScreen(frame as Parameters<FakeSession["fromScreen"]>[0])
      },
    })
  }

  attach(fake: FakeSession): void {
    this.fake = fake
  }

  /** What the session sends its screen (`FakeSessionOptions.screen`). */
  send = (frame: UISendEnvelope): void => {
    this.router.routeFromBackground(this.packageName, frame)
  }

  /** A frame the page posted (`window.ReactNativeWebView.postMessage`). */
  fromPage(raw: string): void {
    this.router.routeFromWebView(this.packageName, raw)
  }

  bind(page: Page): void {
    this.page = page
    this.router.bindWebView(this.packageName, (source) => {
      // In order, as the web view runs injected scripts; a page that closed meanwhile drops them.
      this.injected = this.injected.then(() => this.page?.evaluate(source).catch(() => undefined))
    })
  }

  unbind(): void {
    this.router.unbindWebView(this.packageName)
    this.page = null
  }

  delivered(): Promise<void> {
    return this.injected.then(() => undefined)
  }
}

/**
 * Runs in the page before its scripts: draws the capsule menu (CapsuleMenu.tsx's 80×32 pill with minimize and close)
 * at `capsule`, in a closed shadow root outside `body` (inside the topmost modal dialog while one is open), so the
 * page's own queries never find it. The app draws it above the web view, so it's a popover in the top layer, raised
 * again over each modal dialog or popover the page opens later (the top layer stacks in the order things enter it).
 */
function drawCapsule({capsule, dark}: {capsule: CapsuleMenuRect; dark: boolean}): void {
  const draw = () => {
    const host = document.createElement("mentra-harness-capsule")
    host.setAttribute("aria-hidden", "true")
    host.popover = "manual"
    host.style.cssText = `all:initial;position:fixed;inset:auto;margin:0;top:${capsule.top}px;left:${capsule.left}px;
      width:${capsule.width}px;height:${capsule.height}px;overflow:visible;background:transparent;border:0;padding:0`
    const root = host.attachShadow({mode: "closed"})
    const ink = dark ? "#FFFFFF" : "#000000"
    root.innerHTML = `<div style="width:100%;height:100%;border-radius:9999px;display:flex;align-items:center;
      justify-content:space-around;background:${dark ? "rgba(40,40,40,0.85)" : "rgba(255,255,255,0.85)"};
      box-shadow:0 2px 8px rgba(0,0,0,0.12);backdrop-filter:blur(12px)">
      <svg width="16" height="16" viewBox="0 0 16 16"><path d="M3 8h10" stroke="${ink}" stroke-width="2" stroke-linecap="round"/></svg>
      <svg width="16" height="16" viewBox="0 0 16 16"><path d="M4 4l8 8M12 4l-8 8" stroke="${ink}" stroke-width="2" stroke-linecap="round"/></svg>
    </div>`
    document.documentElement.appendChild(host)
    host.showPopover()
    // Shown over everything, in the topmost modal dialog while one is open (a modal makes everything outside it inert,
    // and the capsule keeps its taps), else in the document. `raise` puts it back on top of the top layer.
    const place = (raise: boolean) => {
      const modal = Array.from(document.querySelectorAll("dialog")).filter((dialog) => dialog.matches(":modal")).pop()
      const parent = modal ?? document.documentElement
      const open = host.matches(":popover-open")
      if (!raise && open && host.parentNode === parent) return
      if (open) host.hidePopover()
      if (host.parentNode !== parent) parent.appendChild(host)
      host.showPopover()
    }
    // A dialog opening or closing raises it; any removal (an open dialog taken out with the capsule in it) re-places it.
    new MutationObserver((changes) => place(changes.some((change) => change.type === "attributes"))).observe(
      document.documentElement,
      {subtree: true, childList: true, attributeFilter: ["open"]},
    )
    // Another popover.
    document.addEventListener("toggle", (event) => event.target !== host && place(true), {capture: true})
  }
  if (document.documentElement) draw()
  else document.addEventListener("DOMContentLoaded", draw, {once: true})
}

/**
 * Runs in the page: the controls shown under `capsule`, by name. Only the part of a control its containers don't clip
 * counts, and one scrolled under the capsule (its page or a scrolling ancestor isn't at the top) doesn't count: it's
 * in place at the top of its page, or fixed there, that it's stuck under.
 */
function controlsUnder(capsule: CapsuleMenuRect): string[] {
  const selector =
    'button, a[href], input, select, textarea, [role="button"], [role="link"], [role="tab"], [role="switch"], ' +
    '[role="checkbox"], [role="menuitem"]'
  const found: string[] = []
  for (const element of Array.from(document.querySelectorAll<HTMLElement>(selector))) {
    if (getComputedStyle(element).visibility === "hidden") continue
    let {left, top, right, bottom} = element.getBoundingClientRect()
    // `fixed`: the control, or a container between it and `node`, is fixed, so containers above it neither clip nor
    // scroll it, up to the one it's fixed in: a transform (`translate`, `rotate` and `scale` too), filter or containment makes a container hold its fixed
    // descendants, and that one clips them again.
    let pinned = false, scrolled = false, fixed = false
    for (let node: HTMLElement | null = element; node; node = node.parentElement) {
      const style = getComputedStyle(node)
      const holdsFixed =
        style.transform !== "none" ||
        style.translate !== "none" ||
        style.rotate !== "none" ||
        style.scale !== "none" ||
        style.perspective !== "none" ||
        style.filter !== "none" ||
        style.backdropFilter !== "none" ||
        /paint|layout|strict|content/.test(style.contain) ||
        /transform|translate|rotate|scale|perspective|filter/.test(style.willChange)
      if (node !== element && holdsFixed) fixed = false
      const below = fixed
      if (style.position === "fixed") fixed = pinned = true
      if (style.position === "sticky") pinned = true
      if (node === element || below || node === document.documentElement || node === document.body) continue
      if (node.scrollTop > 0) scrolled = true
      if (style.overflowX !== "visible" || style.overflowY !== "visible") {
        const clip = node.getBoundingClientRect()
        left = Math.max(left, clip.left)
        top = Math.max(top, clip.top)
        right = Math.min(right, clip.right)
        bottom = Math.min(bottom, clip.bottom)
      }
    }
    const overlaps =
      right > left &&
      bottom > top &&
      left < capsule.left + capsule.width && right > capsule.left && top < capsule.top + capsule.height && bottom > capsule.top
    if (!overlaps || scrolled || (window.scrollY > 0 && !pinned)) continue
    const name = element.getAttribute("aria-label") || element.textContent?.trim().replace(/\s+/g, " ").slice(0, 40)
    found.push(`"${name || element.tagName.toLowerCase()}"`)
  }
  return found
}
