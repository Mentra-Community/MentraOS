/**
 * The fake host: a miniapp's built screen in a headless Chrome page at a phone's size, talking to its background on a
 * `fakeSession` as it talks to the Mentra App.
 *
 * Nothing about the bridge is written here. The page gets the Mentra App's own injected scripts, the `window.MentraOS`
 * globals (`miniappGlobalsScript`) and the `window.mentra` shim (`buildMentraUiShim`), and its frames go through the
 * app's own `MentraUIRouter` to the session as the SDK's `UI_*` frames (`fakeSession`'s `fromScreen` and `screen`). A
 * change to any of them changes the harness with it, or fails to compile here.
 */
import {existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {extname, isAbsolute, join, normalize, relative, sep} from "node:path"

import type {FakeSession, UISendEnvelope} from "@mentra/miniapp/testing"
import {
  chromium,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type CDPSession,
  type Page,
} from "playwright-core"

import {MentraUIRouter} from "../../../mobile/modules/engine/src/services/MentraUIRouter"
import {buildMentraUiShim, MENTRA_UI_PAGE_STARTED} from "../../../mobile/modules/engine/src/services/mentraUiShim"
import {
  MINIAPP_CHROME_CAPABILITY,
  MINIAPP_CHROME_EVENT,
  NO_MINIAPP_CHROME,
  parseMiniappChrome,
  sameMiniappChrome,
  type MiniappActionIcon,
  type MiniappChrome,
  type MiniappChromeTabs,
} from "../../../mobile/modules/engine/src/utils/miniappChrome"
import {
  capsuleMenuRect,
  MINIAPP_HOST_CAPABILITIES,
  MINIAPP_KEYBOARD_CAPABILITY,
  miniappGlobalsScript,
  miniappKeyboardUpdateScript,
  miniappLayoutUpdateScript,
  SIDE_COLUMN_AXIS,
  SIDE_COLUMN_CAPSULE_TOP,
  SIDE_COLUMN_CONTROL,
  SIDE_COLUMN_GAP,
  SIDE_COLUMN_RAIL_BOTTOM,
  type CapsuleMenuRect,
} from "../../../mobile/modules/engine/src/utils/miniappGlobalsScript"

/** A phone the screen is shown on: its window in CSS pixels and the insets the Mentra App gives a miniapp. */
export interface Phone {
  name: string
  width: number
  height: number
  scale: number
  safeArea: {top: number; bottom: number; left: number; right: number}
  /** The side whose status column the system puts an app's own controls in (iPhone Duo's), where it has one. */
  sideColumn?: "left" | "right"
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

/**
 * A foldable iPhone's three windows (the iPhone Duo, iOS 27.1): the cover screen closed, whose status area and controls
 * are a column at its right side, and the inner screen open, in portrait and in landscape. Sizes from Xcode 27.2's
 * iPhone Duo simulator (1398×2034 and 2007×2853 pixels at 3×).
 */
export const FOLDABLE_PHONES: Record<"folded" | "open" | "open-landscape", Phone> = {
  "folded": {
    name: "duo-folded",
    width: 466,
    height: 678,
    scale: 3,
    safeArea: {top: 0, bottom: 20, left: 0, right: 84},
    sideColumn: "right",
    platform: "ios",
  },
  "open": {
    name: "duo-open",
    width: 669,
    height: 951,
    scale: 3,
    safeArea: {top: 44, bottom: 20, left: 0, right: 0},
    platform: "ios",
  },
  "open-landscape": {
    name: "duo-open-landscape",
    width: 951,
    height: 669,
    scale: 3,
    safeArea: {top: 24, bottom: 20, left: 0, right: 0},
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
    // A file's name as it is on disk: "Property 1=Twitch.svg" is asked for with its space encoded.
    let path = pathname
    try {
      path = decodeURIComponent(pathname)
    } catch {
      // Not an encoding: the name as asked.
    }
    const file = normalize(join(this.root, path === "/" ? "index.html" : path))
    // Inside the folder, by its path from there: a folder beside it whose name starts the same ("ui-private" beside
    // "ui") is not, and a decoded name can spell its way out ("..%2f").
    const within = relative(this.root, file)
    const outside = within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within)
    if (outside || !existsSync(file) || !statSync(file).isFile()) return new Response(null, {status: 404})
    return new Response(readFileSync(file), {
      headers: {"Content-Type": TYPES[extname(file)] ?? "application/octet-stream"},
    })
  }
}

export interface OpenScreenOptions {
  browser: Browser
  /**
   * For a person to watch: the screen in a Chrome window of its own instead of a page of `browser`, in app mode and at
   * the phone's size, so it shows the screen and nothing else. Google Chrome, or `executablePath`.
   */
  window?: {executablePath?: string}
  server: ScreenServer
  packageName: string
  phone: Phone
  colorScheme: ColorScheme
  /** The page's clock starts at this time, and runs. */
  now?: Date
  timezoneId?: string
  /** The route to open, after `#` (a hash router's path), or nothing. */
  hash?: string
  /**
   * Whether the host draws the controls the page declares (Back, its actions, its tabs), as the Mentra App does. False
   * is a Mentra App from before it did, where the Miniapp SDK draws them in the page. Default true.
   */
  drawsControls?: boolean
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
  /**
   * Where the Mentra App's capsule menu (minimize, close, and before them the actions the page declares) sits over the
   * page right now, as the page's `capsuleMenu` gives it. Null on a screen whose status is a column at its side: the
   * capsule is in that column, over nothing of the page's.
   */
  readonly capsule: CapsuleMenuRect | null
  /**
   * Adds to `problems` each control the page shows under the capsule menu, where a person's tap reaches the app's
   * menu instead. A control scrolled under it doesn't count.
   */
  checkCapsule(): Promise<void>
  /**
   * The keyboard comes up this high over the bottom of the screen, in CSS pixels, or goes down (0): drawn as a grey
   * block where it would be, and told to the page as the Mentra App on iPhone tells it (at once, with no animation).
   * The harness has no keyboard of its own, and the page's size doesn't change, as on iPhone. A field the page is
   * typing in that is still under it is a problem.
   */
  keyboard(inset: number): Promise<void>
  /** Waits until the frames sent to the page have been delivered. */
  delivered(): Promise<void>
  /** A PNG of the screen as it is, its animations finished and the caret hidden, at the phone's pixels. */
  screenshot(path: string): Promise<void>
  close(): Promise<void>
}

/**
 * Opens the miniapp's screen on `fake`, as the Mentra App does: its globals and the `mentra` shim before the page's
 * scripts, every frame through `MentraUIRouter` to the session `host` is attached to.
 */
export async function openScreen(options: OpenScreenOptions, host: ScreenHost): Promise<Screen> {
  const {browser, server, packageName, phone, colorScheme} = options
  const contextOptions = {
    viewport: {width: phone.width, height: phone.height},
    deviceScaleFactor: phone.scale,
    isMobile: true,
    hasTouch: true,
    colorScheme,
    timezoneId: options.timezoneId ?? "America/Los_Angeles",
    locale: "en-US",
  }
  const appWindowed = options.window ? await appWindow(contextOptions, options.window.executablePath) : undefined
  const context = appWindowed?.context ?? (await browser.newContext(contextOptions))
  const problems: string[] = []
  // The page loads its own files and blobs, nothing else: a request elsewhere is a finding, not a dependency.
  const {backend} = options
  await context.route("**/*", async (route) => {
    const request = route.request(),
      url = request.url()
    if (url.startsWith(server.origin) || url.startsWith("data:") || url.startsWith("blob:")) return route.continue()
    if (backend && url.startsWith(backend.url)) {
      const body = request.postDataBuffer()
      const response = await backend
        .fetch(url, {
          method: request.method(),
          headers: request.headers(),
          ...(body ? {body: new Uint8Array(body)} : {}),
        })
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
        const socket = backend.socket
        // The page's socket opens once this returns, and what a backend sends before then can be lost: the backend
        // hears of the connection a moment later, as over a network, with what the page sent meanwhile.
        const early: string[] = []
        let deliver: (message: string) => void = (message) => void early.push(message)
        ws.onMessage((message) => deliver(message.toString()))
        setTimeout(
          () =>
            socket({
              url,
              send: (data) => ws.send(data),
              onMessage: (handler) => {
                deliver = handler
                for (const message of early.splice(0)) handler(message)
              },
              close: () => void ws.close(),
            }),
          SOCKET_OPEN_MS,
        )
        return
      }
      problems.push(`the page tried to open a socket to ${url}`)
      void ws.close()
    },
  )
  // An app window comes with its page.
  const page = context.pages()[0] ?? (await context.newPage())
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

  // What the page declares for its host to draw (MiniappView's `chrome`): Back, its actions and its tabs.
  const drawsControls = options.drawsControls ?? true
  const reportsKeyboard = phone.platform === "ios"
  const column = phone.sideColumn ?? null
  let chrome: MiniappChrome = NO_MINIAPP_CHROME
  const layout = () => ({
    safeAreaInsets: phone.safeArea,
    // As the Mentra App's MiniappView: the web view fills the screen, under the status bar.
    webviewFillsStatusBar: true,
    screenWidth: phone.width,
    capsuleButtons: chrome.actions.length,
    sideColumn: column,
  })
  const capsule = () =>
    column ? null : capsuleMenuRect(phone.width, phone.safeArea.top, phone.safeArea.right, chrome.actions.length)
  const controls = (): HostControls => ({
    dark: colorScheme === "dark",
    event: MINIAPP_CHROME_EVENT,
    pill: capsule(),
    column: column
      ? {
          axis: column === "right" ? phone.width - SIDE_COLUMN_AXIS : SIDE_COLUMN_AXIS,
          top: SIDE_COLUMN_CAPSULE_TOP,
          control: SIDE_COLUMN_CONTROL,
          gap: SIDE_COLUMN_GAP,
          railBottom: SIDE_COLUMN_RAIL_BOTTOM,
        }
      : null,
    back: chrome.back,
    actions: chrome.actions.map((action) => ({...action, glyph: ACTION_GLYPHS[action.icon]})),
    tabs: chrome.tabs,
  })
  const redraw = () => host.inject(`window.__harnessControls(${JSON.stringify(controls())})`)

  // What the Mentra App injects before the page's scripts, in its order.
  await page.exposeBinding("__harnessPost", (_source, raw: string) => {
    let message: unknown = null
    try {
      message = JSON.parse(raw)
    } catch {
      // Not JSON: the router's to refuse.
    }
    // A new document declares nothing yet: its shim says so first, as to MiniappView.
    if ((message as {type?: unknown} | null)?.type === MENTRA_UI_PAGE_STARTED) {
      chrome = NO_MINIAPP_CHROME
      return redraw()
    }
    const declared = drawsControls ? parseMiniappChrome(message) : null
    if (!declared) return host.fromPage(raw)
    if (sameMiniappChrome(declared, chrome)) return
    const hadActions = chrome.actions.length
    chrome = declared
    redraw()
    // The capsule is wider by a button for each action: the page's `capsuleMenu` and its CSS variables follow.
    if (hadActions !== chrome.actions.length) host.inject(miniappLayoutUpdateScript(layout()))
  })
  await page.addInitScript(
    miniappGlobalsScript({
      ...layout(),
      packageName,
      miniappLocal: true,
      colorScheme,
      platform: phone.platform,
      // As MiniappView: the Mentra App on iPhone tells the page where the keyboard is.
      capabilities: [
        ...MINIAPP_HOST_CAPABILITIES,
        ...(drawsControls ? [MINIAPP_CHROME_CAPABILITY] : []),
        ...(reportsKeyboard ? [MINIAPP_KEYBOARD_CAPABILITY] : []),
      ],
    }),
  )
  await page.addInitScript(
    // `__harnessPosts` settles once the host has handled everything the page posted so far.
    `window.__harnessPosts = Promise.resolve();
    window.ReactNativeWebView = {postMessage: function (raw) {
      var handled = Promise.resolve(window.__harnessPost(raw)).catch(function () {});
      window.__harnessPosts = Promise.all([window.__harnessPosts, handled]);
    }};`,
  )
  await page.addInitScript(buildMentraUiShim({packageName}))
  // The capsule menu and the controls the page declares, as the app draws them over the web view: in every screenshot,
  // and taking the taps under them.
  await page.addInitScript(drawHostControls, controls())

  // Both ways: the host has handled what the page posted, and the page has run what the host injected for it.
  const delivered = async () => {
    await page.evaluate("window.__harnessPosts").catch(() => undefined)
    await host.delivered()
  }

  host.bind(page)
  await page.goto(`${server.origin}/${options.hash ? `#${options.hash}` : ""}`)
  return {
    page,
    context,
    problems,
    get capsule() {
      return capsule()
    },
    checkCapsule: async () => {
      // A capsule that has just widened for the page's actions is one the page is still moving out from under: only a
      // control that stays under it counts.
      let under: string[] | null = null
      for (let look = 0; look < CAPSULE_LOOKS; look++) {
        if (look) await page.waitForTimeout(CAPSULE_LOOK_MS)
        await delivered()
        const rect = capsule()
        if (!rect) return
        const now = await page.evaluate(controlsUnder, rect).catch(() => [] as string[])
        under = under ? under.filter((control) => now.includes(control)) : now
        if (!under.length) return
      }
      for (const control of under ?? []) {
        const problem = `${control} is under the capsule menu, where a tap reaches the app's minimize and close`
        if (!problems.includes(problem)) problems.push(problem)
      }
    },
    keyboard: async (inset) => {
      await page.evaluate(drawKeyboard, {inset, dark: colorScheme === "dark"})
      if (reportsKeyboard) host.inject(miniappKeyboardUpdateScript({inset, duration: 0}))
      await delivered()
      if (!inset) return
      // Once the page has laid out for it: the field being typed in shows above the keyboard, or a person can't see
      // what they type.
      const under = await page.evaluate(fieldUnderKeyboard, inset).catch(() => null)
      const problem = under && `the field being typed in (${under}) is under the keyboard`
      if (problem && !problems.includes(problem)) problems.push(problem)
    },
    delivered,
    screenshot: appWindowed
      ? async (path) => {
          // Playwright's own screenshot ignores the phone emulation appWindow sets over CDP: CDP's honors it.
          await page.evaluate(() => {
            for (const animation of document.getAnimations()) {
              if (animation.effect?.getComputedTiming().iterations === Infinity) animation.cancel()
              else animation.finish()
            }
            const style = document.createElement("style")
            style.id = "harness-no-caret"
            style.textContent = "*{caret-color:transparent!important}"
            document.head.append(style)
          })
          // On the session that emulates the phone: another captures the window as it is.
          const {data} = await appWindowed.cdp.send("Page.captureScreenshot", {format: "png"})
          writeFileSync(path, Buffer.from(data, "base64"))
          await page.evaluate(() => document.getElementById("harness-no-caret")?.remove())
        }
      : (path) => page.screenshot({path, animations: "disabled", caret: "hide"}).then(() => undefined),
    close: async () => {
      host.unbind()
      await context.close()
    },
  }
}

/**
 * A Chrome of its own showing one app window (`--app`: no tabs, toolbar or address bar) whose page is the phone's
 * screen, its size, pixel density, mobile layout and touch: a person sees the screen as the phone shows it, and its
 * screenshots are a headless page's. Chrome ignores `--app` under Playwright's emulated viewport, so the window is sized
 * instead, its frame measured and added, and the phone emulated over CDP. Its profile is a temporary folder, removed
 * when the context closes.
 */
async function appWindow(
  options: BrowserContextOptions,
  executablePath?: string,
): Promise<{context: BrowserContext; cdp: CDPSession}> {
  keepFront()
  const profile = mkdtempSync(join(tmpdir(), "harness-window-"))
  const {viewport, deviceScaleFactor, isMobile, hasTouch: _touch, ...rest} = options
  const {width, height} = viewport!
  const context = await chromium.launchPersistentContext(profile, {
    ...rest,
    viewport: null,
    ...(executablePath ? {executablePath} : {channel: "chrome"}),
    headless: false,
    args: ["--app=data:text/html,", `--window-size=${width},${height}`],
  })
  context.once("close", () => rmSync(profile, {recursive: true, force: true}))
  const page = context.pages()[0]!
  const cdp = await context.newCDPSession(page)
  await cdp.send("Emulation.setTouchEmulationEnabled", {enabled: true, maxTouchPoints: 5})
  const frame = await page.evaluate(() => ({width: outerWidth - innerWidth, height: outerHeight - innerHeight}))
  const {windowId} = await cdp.send("Browser.getWindowForTarget")
  await cdp.send("Browser.setWindowBounds", {
    windowId,
    bounds: {width: width + frame.width, height: height + frame.height},
  })
  // The phone's pixels and mobile layout, as a headless page gets them: its screenshots are the same size.
  const mobile = !!isMobile
  await cdp.send("Emulation.setDeviceMetricsOverride", {width, height, deviceScaleFactor: deviceScaleFactor!, mobile})
  return {context, cdp}
}

/**
 * Keeps the app in front of a Mac in front while Chrome opens a window: Chrome takes the front as it starts, however
 * it's launched, and again a moment later, so each time it does, for 1.5 s from the first, the app that was there gets
 * it back, and a person keeps typing where they were. A switch to any other app is theirs, and ends it. Through
 * AppKit, which needs no permission. Elsewhere, nothing.
 */
function keepFront(): void {
  if (process.platform === "darwin")
    Bun.spawn(["osascript", "-l", "JavaScript", "-e", KEEP_FRONT], {stdio: ["ignore", "ignore", "ignore"]}).unref()
}

const KEEP_FRONT = `ObjC.import("AppKit")
const workspace = $.NSWorkspace.sharedWorkspace, was = workspace.frontmostApplication
let end = Date.now() + 5000, first = true
while (Date.now() < end) {
  // The run loop, not delay(): the front app is only read again as the loop runs.
  $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.02))
  const front = workspace.frontmostApplication
  if (front.processIdentifier === was.processIdentifier) continue
  if (!/Chrom/.test(ObjC.unwrap(front.localizedName))) break
  was.activateWithOptions(0)
  if (first) end = Date.now() + 1500
  first = false
}`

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
    this.router.bindWebView(this.packageName, this.inject)
  }

  /** Runs a script in the page, as the app injects one into its web view. */
  inject = (source: string): void => {
    // In order, as the web view runs injected scripts; a page that closed meanwhile drops them.
    this.injected = this.injected.then(() => this.page?.evaluate(source).catch(() => undefined))
  }

  unbind(): void {
    this.router.unbindWebView(this.packageName)
    this.page = null
  }

  delivered(): Promise<void> {
    return this.injected.then(() => undefined)
  }
}

/** How long after the page opens a socket its backend hears of it. */
const SOCKET_OPEN_MS = 50

/** How often `checkCapsule` looks before a control counts as under the capsule, and how long between looks. */
const CAPSULE_LOOKS = 3
const CAPSULE_LOOK_MS = 150

/** The action icons' shapes (Lucide's, as the Miniapp SDK's own), on a 24-unit grid. */
const ACTION_GLYPHS: Record<MiniappActionIcon, string> = {
  settings:
    '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
  account: '<circle cx="12" cy="8" r="5"/><path d="M20 21a8 8 0 0 0-16 0"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
  help: '<circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><path d="M12 17h.01"/>',
  more: '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
  add: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  search: '<path d="m21 21-4.34-4.34"/><circle cx="11" cy="11" r="8"/>',
  share: '<path d="M12 2v13"/><path d="m16 6-4-4-4 4"/><path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"/>',
  edit: '<path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/><path d="m15 5 4 4"/>',
}

/** What the host draws over the page: the capsule menu, and the controls the page declared. */
interface HostControls {
  dark: boolean
  /** The event a press sends the page (`MINIAPP_CHROME_EVENT`). */
  event: string
  /** The capsule over the page, or null when it is in the side column. */
  pill: CapsuleMenuRect | null
  /** The side column: its centre line's x, and CapsuleMenu.tsx's measurements. */
  column: {axis: number; top: number; control: number; gap: number; railBottom: number} | null
  back: boolean
  actions: Array<{id: string; label: string; glyph: string; avatar?: string}>
  tabs: MiniappChromeTabs | null
}

/**
 * Runs in the page before its scripts: draws what the Mentra App draws over a miniapp's web view (CapsuleMenu.tsx), and
 * redraws it when `window.__harnessControls` is given what the page declared since.
 *
 * On a phone that is the capsule: a pill with minimize and close, and before them the page's actions, the first nearest
 * minimize. On a screen with its status in a column at the side, the capsule stands in that column, close, minimize
 * and the actions from the top, with Back as a round button under it, and the tabs are a rail at the column's foot. The declared controls are real buttons with the labels the
 * page gave them, so a scenario taps them by name, and each press sends the page the event the app sends.
 *
 * It is all in a shadow root outside `body` (inside the topmost modal dialog while one is open), so the page's own
 * queries never find it. The app draws it above the web view, so it's a popover in the top layer, raised again over
 * each modal dialog or popover the page opens later (the top layer stacks in the order things enter it).
 */
/** The focused field's name when its bottom is under a keyboard `inset` high, after two frames of layout; else null. */
async function fieldUnderKeyboard(inset: number): Promise<string | null> {
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  const field = document.activeElement
  if (!field || field === document.body || !field.matches("input, textarea, select, [contenteditable]")) return null
  if (field.getBoundingClientRect().bottom <= innerHeight - inset + 0.5) return null
  return field.getAttribute("aria-label") || field.getAttribute("placeholder") || field.tagName.toLowerCase()
}

/** A plain grey keyboard over the bottom of the page, `inset` high, above everything the page draws; none at 0. */
function drawKeyboard({inset, dark}: {inset: number; dark: boolean}): void {
  let keyboard = document.querySelector<HTMLElement>("mentra-harness-keyboard")
  if (!inset) return void keyboard?.remove()
  if (!keyboard) {
    keyboard = document.createElement("mentra-harness-keyboard")
    keyboard.popover = "manual"
    document.documentElement.append(keyboard)
    keyboard.showPopover()
  }
  keyboard.style.cssText = `all:initial;position:fixed;inset:auto 0 0 0;margin:0;border:0;padding:0;width:100%;
    height:${inset}px;background:${dark ? "#2C2C2E" : "#D1D3D9"}`
}

function drawHostControls(first: HostControls): void {
  // Over the page, not inside each of its frames: an init script runs in those too.
  if (window.top !== window.self) return
  let latest = first
  let draw: ((controls: HostControls) => void) | null = null
  ;(window as unknown as {__harnessControls: (controls: HostControls) => void}).__harnessControls = (controls) => {
    latest = controls
    draw?.(controls)
  }
  const start = () => {
    const host = document.createElement("mentra-harness-controls")
    host.popover = "manual"
    host.style.cssText = `all:initial;position:fixed;inset:auto;margin:0;top:0;left:0;width:0;height:0;
      overflow:visible;background:transparent;border:0;padding:0`
    const root = host.attachShadow({mode: "open"})
    draw = ({dark, event, pill, column, back, actions, tabs}) => {
      const ink = dark ? "#FFFFFF" : "#000000"
      const paper = dark ? "#000000" : "#FFFFFF"
      const glass = `background:${dark ? "rgba(40,40,40,0.85)" : "rgba(255,255,255,0.85)"};
        box-shadow:0 2px 8px rgba(0,0,0,0.12);backdrop-filter:blur(12px)`
      const centred = "display:flex;align-items:center;justify-content:center"
      const icon = (shapes: string, size: number, width = 2) =>
        `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${shapes}</svg>`
      const box = (style: string, html = ""): HTMLElement => {
        const element = document.createElement("div")
        element.style.cssText = style
        element.innerHTML = html
        return element
      }
      // A declared control: a button by the page's own label, whose press the page hears as the app sends it.
      const button = (label: string, detail: object, style: string, html = ""): HTMLButtonElement => {
        const element = document.createElement("button")
        element.type = "button"
        element.setAttribute("aria-label", label)
        element.style.cssText = `all:initial;cursor:pointer;color:${ink};${centred};${style}`
        element.innerHTML = html
        element.addEventListener("click", () => window.dispatchEvent(new CustomEvent(event, {detail})))
        return element
      }
      const actionGlyph = (action: HostControls["actions"][number], size: number): string | HTMLElement => {
        if (!action.avatar) return icon(action.glyph, size)
        const initials = box(
          `${centred};width:${size + 6}px;height:${size + 6}px;border-radius:50%;box-sizing:border-box;
            border:1.5px solid ${ink};color:${ink};font:600 ${Math.round(size * 0.55)}px system-ui,sans-serif`,
        )
        initials.setAttribute("aria-hidden", "true")
        initials.textContent = action.avatar
        return initials
      }
      const actionButton = (action: HostControls["actions"][number], style: string, size: number) => {
        const glyph = actionGlyph(action, size)
        const html = typeof glyph === "string" ? glyph : ""
        const element = button(action.label, {type: "action", id: action.id}, style, html)
        if (typeof glyph !== "string") element.append(glyph)
        return element
      }
      const minimize = (size: number) =>
        box(`${centred};width:${size}px;height:${size}px;color:${ink}`, icon('<path d="M5 12h14"/>', 15, 2.5))
      const close = (size: number) =>
        box(
          `${centred};width:${size}px;height:${size}px;color:${ink}`,
          icon('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>', 15, 2.5),
        )
      root.replaceChildren()
      if (pill) {
        // CapsuleMenu.tsx's pill: 40 points a button, the actions first, the first of them nearest minimize.
        const capsule = box(
          `position:fixed;top:${pill.top}px;left:${pill.left}px;width:${pill.width}px;height:${pill.height}px;
            border-radius:9999px;display:flex;align-items:center;${glass}`,
        )
        const each = pill.width / (actions.length + 2)
        const leftToRight = [...actions].reverse()
        for (const [index, action] of leftToRight.entries()) {
          const round = index ? "" : "border-radius:9999px 0 0 9999px"
          capsule.append(actionButton(action, `width:${each}px;height:100%;${round}`, 15))
        }
        const menu = box(`display:flex;align-items:center;height:100%`)
        menu.setAttribute("aria-hidden", "true")
        menu.append(minimize(each), close(each))
        capsule.append(menu)
        root.append(capsule)
      }
      if (column) {
        const {axis, top, control, gap, railBottom} = column
        const round = `width:${control}px;height:${control}px;border-radius:50%;${glass}`
        const stack = box(
          `position:fixed;top:${top}px;left:${axis - control / 2}px;width:${control}px;display:flex;
            flex-direction:column;align-items:center;gap:${gap}px`,
        )
        // The system's bar: close, minimize and the actions from the top, one capsule.
        const capsule = box(`width:${control}px;border-radius:9999px;display:flex;flex-direction:column;${glass}`)
        const menu = box(`display:flex;flex-direction:column`)
        menu.setAttribute("aria-hidden", "true")
        menu.append(close(control), minimize(control))
        capsule.append(menu)
        for (const action of actions) capsule.append(actionButton(action, `width:${control}px;height:${control}px`, 20))
        stack.append(capsule)
        if (back) stack.append(button("Back", {type: "back"}, round, icon('<path d="m15 18-6-6 6-6"/>', 22)))
        root.append(stack)
        if (tabs) {
          const rail = box(
            `position:fixed;bottom:${railBottom}px;left:${axis - control / 2 - 4}px;width:${control + 8}px;
              padding:4px 0;box-sizing:border-box;border-radius:9999px;display:flex;flex-direction:column;
              align-items:center;${glass}`,
          )
          rail.setAttribute("role", "tablist")
          for (const tab of tabs.items) {
            const selected = tab.id === tabs.value
            const colour = selected ? (tabs.tint ? "#ffffff" : paper) : dark ? "#A3A3A3" : "#737373"
            const element = button(
              tab.label,
              {type: "tab", id: tab.id},
              `width:${control}px;height:${control}px;border-radius:50%;color:${colour};
                font:600 15px system-ui,sans-serif;${selected ? `background:${tabs.tint ?? ink}` : ""}`,
              tab.icon ?? "",
            )
            element.setAttribute("role", "tab")
            element.setAttribute("aria-selected", String(selected))
            const drawing = element.querySelector("svg")
            if (drawing) {
              drawing.setAttribute("width", "21")
              drawing.setAttribute("height", "21")
              drawing.setAttribute("aria-hidden", "true")
            } else element.textContent = tab.label.slice(0, 1).toUpperCase()
            rail.append(element)
          }
          root.append(rail)
        }
      }
    }
    draw(latest)
    document.documentElement.appendChild(host)
    host.showPopover()
    // Shown over everything, in the topmost modal dialog while one is open (a modal makes everything outside it inert,
    // and the capsule keeps its taps), else in the document. `raise` puts it back on top of the top layer.
    const place = (raise: boolean) => {
      const modal = Array.from(document.querySelectorAll("dialog"))
        .filter((dialog) => dialog.matches(":modal"))
        .pop()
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
  if (document.documentElement) start()
  else document.addEventListener("DOMContentLoaded", start, {once: true})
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
    let pinned = false,
      scrolled = false,
      fixed = false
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
      left < capsule.left + capsule.width &&
      right > capsule.left &&
      top < capsule.top + capsule.height &&
      bottom > capsule.top
    if (!overlaps || scrolled || (window.scrollY > 0 && !pinned)) continue
    const name = element.getAttribute("aria-label") || element.textContent?.trim().replace(/\s+/g, " ").slice(0, 40)
    found.push(`"${name || element.tagName.toLowerCase()}"`)
  }
  return found
}
