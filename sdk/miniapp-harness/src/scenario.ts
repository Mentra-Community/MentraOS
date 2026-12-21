/**
 * Scenarios: a miniapp's situations as data — what the phone holds (settings, stored data), what the glasses do (speech,
 * photos, battery, a disconnect), what its backend answers or fails with — and what its screen should show then. The
 * runner plays each one on a `fakeSession` with the miniapp's real background, opens its built screen on the fake host
 * in light and dark, on a small and a large phone, checks what it shows and takes the screenshots.
 */
import {existsSync, mkdirSync, readFileSync, rmSync, writeFileSync} from "node:fs"
import {join} from "node:path"

import {fakeSession, type FakeSession, type FakeSessionOptions} from "@mentra/miniapp/testing"
import {chromium, type Browser, type Locator, type Page} from "playwright-core"

import {
  openScreen,
  FOLDABLE_PHONES,
  PHONES,
  ScreenHost,
  ScreenServer,
  type ColorScheme,
  type Phone,
  type Screen,
  type SocketConnection,
} from "./host"
import {FrameStream} from "./stream"

/** Text on the screen: a substring, or a pattern. */
export type Text = string | RegExp

/** One thing that happens, in order. Steps before the first `open` happen before the screen is open. */
export type Step =
  // ── the glasses and the phone ──
  /** Something said, as speech recognition delivers it (`fakeSession.say`). */
  | {say: string}
  /** Words still being said: a partial, not final (`fakeSession.hear`). */
  | {hearing: string}
  /** The glasses' button takes a photo: this one, of the scenario's `photos`. */
  | {photo: string}
  /** The camera's next photo, for a photo the miniapp asks for itself. */
  | {show: string}
  /** The glasses connect or disconnect. */
  | {connect: boolean}
  /** The glasses' battery. */
  | {battery: number; charging?: boolean}
  /** The glasses are put on or taken off (`session.glasses.onWearState`); settings as the glasses ship. */
  | {wear: "worn" | "not_worn" | "unknown"}
  /** A configuration value changes (a workspace's setting). */
  | {configure: string; value: unknown}
  /** The screen's own call, made by the script: an RPC answered by the background, or a broadcast. */
  | {call: string; payload?: unknown}
  // ── the screen ──
  /** The screen opens (or goes) at this route (`#` path); `""` its first page. */
  | {open: string}
  /** The screen closes and opens again, a new page at the same route, while the background runs on: a back out of the miniapp and in again. */
  | {reopen: true}
  /** Tap the button, link or text with this name. */
  | {tap: Text}
  /** Hold a finger on it (`LONG_PRESS_MS`), then lift it: a long press, which selects or opens a menu. */
  | {longPress: Text}
  /** Type into the field with this label or placeholder. */
  | {fill: Text; text: string}
  /** Scroll until this text is in view (in whatever scrolls it). */
  | {scrollTo: Text}
  /** The screen shows this, within a few seconds. */
  | {see: Text}
  /** The screen doesn't show this (now). */
  | {notSee: Text}
  /** The screen never shows this from here to the scenario's end, not even for a moment: a screen that flashes. */
  | {neverSee: Text}
  /** A screenshot of the screen as it is, named. */
  | {shot: string}
  /**
   * The keyboard comes up this high over the screen, in CSS pixels (iPhone's is about 336 with its suggestions), as
   * after a `tap` on a field, or goes down (0). Drawn where it would be and told to the page as the Mentra App on
   * iPhone tells it.
   */
  | {keyboard: number}
  /** Wait, for what has no other signal. */
  | {wait: number}

/** What the backend answers a route with, in place of the miniapp's own backend: a body, or a failure. */
export type RouteAnswer =
  | {status?: number; body?: unknown}
  /** The backend can't be reached: the request fails. */
  | "offline"

export interface Scenario {
  name: string
  /** What it shows, in a sentence. */
  about: string
  /** `session.storage` to start with: what the phone kept. */
  storage?: Record<string, string>
  /** `session.configuration`: what a workspace or the deployment sets. */
  configuration?: Record<string, unknown>
  /** Configuration keys set with a value this Mentra App is too old to read (`configuration.get` throws). */
  unsupported?: string[]
  /** Glasses connected from the start (default true). */
  connected?: boolean
  /**
   * What the Mentra App reports for the paired glasses (`session.capabilities`): their model name (default
   * "Mentra Live"), their camera's stream modes, their display. Default: the model name only.
   */
  glasses?: FakeSessionOptions["glasses"]
  /** Permissions denied from the start. */
  denied?: FakeSessionOptions["denied"]
  /**
   * Backend routes answered here, by `"METHOD /path"` (the path's start, query excluded), or `"*"` for every route:
   * failures, or answers the backend would give.
   */
  routes?: Record<string, RouteAnswer>
  steps: Step[]
}

/** How a miniapp runs on the harness: its screen, its background, and what its sessions are given. */
export interface Miniapp<S extends Scenario = Scenario> {
  packageName: string
  /** Its built screen folder (`dist/ui`). */
  ui: string
  /** The photos scenarios can show the camera, by name (JPEG bytes). */
  photos?: Record<string, Uint8Array>
  /** The session's backend: usually the miniapp's backend in this process. Scenario `routes` are answered first. */
  fetch?: (scenario: S) => FakeSessionOptions["fetch"]
  /** Session options of its own for a scenario. */
  session?: (scenario: S) => Partial<FakeSessionOptions>
  /**
   * Its backend's URL as the miniapp knows it, when its screen loads from it itself (a photo's `<img>`): the page's
   * requests there are answered by the session's backend (`fetch`, after the scenario's `routes`).
   */
  backendUrl?: string
  /**
   * Its backend's side of the WebSockets its screen opens to `backendUrl` (`ws:` or `wss:`), for a screen that syncs
   * over one. Called once per variant, so each variant's screen talks to a server of its own, as each phone would.
   */
  socket?: (scenario: S) => (connection: SocketConnection) => void
  /** Starts its background on the session, as its `registerMiniapp` entry does. */
  start(fake: FakeSession, scenario: S): void | Promise<void>
  /** The time the phone and the page show (default 2026-06-01 10:30 Pacific). */
  now?: Date
}

export interface Variant {
  phone: Phone
  colorScheme: ColorScheme
  /**
   * A Mentra App from before it drew the controls a page declares (Back, its action, its tabs): the Miniapp SDK draws
   * them in the page.
   */
  olderApp?: boolean
}

export const VARIANTS: Variant[] = [
  {phone: PHONES.small, colorScheme: "light"},
  {phone: PHONES.small, colorScheme: "dark"},
  {phone: PHONES.large, colorScheme: "light"},
  {phone: PHONES.large, colorScheme: "dark"},
]

/** The small phone in light, on a Mentra App that doesn't draw the page's declared controls: `--older-app`. */
export const OLDER_APP_VARIANTS: Variant[] = [{phone: PHONES.small, colorScheme: "light", olderApp: true}]

/** A foldable iPhone closed, open and open on its side, in light: `--foldable`. */
export const FOLDABLE_VARIANTS: Variant[] = [
  {phone: FOLDABLE_PHONES.folded, colorScheme: "light"},
  {phone: FOLDABLE_PHONES.open, colorScheme: "light"},
  {phone: FOLDABLE_PHONES["open-landscape"], colorScheme: "light"},
]

export interface Check {
  step: string
  ok: boolean
  detail?: string
}

export interface ScenarioResult {
  name: string
  about: string
  variant: string
  ok: boolean
  checks: Check[]
  /** Screenshot files, relative to the output folder. */
  shots: string[]
  ms: number
}

export interface RunOptions {
  /** Where screenshots and results go; emptied first. */
  out: string
  /** Only these scenarios. */
  only?: string[]
  /** Only these variants (default all four). */
  variants?: Variant[]
  /** Chrome to use: `CHROME_PATH`, else the installed Chrome. */
  executablePath?: string
  /** A browser to play them in, left open, rather than one launched for them and closed after. */
  browser?: Browser
  /**
   * A file or pipe to stream each scenario's first screen (the first variant's) to as it plays, as JPEGs ten a second
   * (MJPEG): a lab run's live video of its scenarios.
   */
  video?: string
  /**
   * For a person to watch: each scenario's large phone in light (or the one variant played) in a Chrome window of its
   * own, the phone's screen and nothing else, a moment between its steps, while the other variants play headless
   * alongside as ever. Needs Google Chrome (or `CHROME_PATH`): Playwright's own headless shell has no window.
   */
  headed?: boolean
  /** With `headed`, the windows stay open once their scenario ends, to look around and tap, until they're closed. */
  keepOpen?: boolean
}

const DEFAULT_NOW = new Date("2026-06-01T17:30:00Z")
const RealDate = Date

/**
 * This process's clock, from `now` on: a scenario's background sees the same times on every run (its reports' dates,
 * the screen's "Today 10:30"). It runs, so timeouts and waits still work.
 */
function setClock(now: Date): void {
  const offset = now.getTime() - RealDate.now()
  class ScenarioDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(RealDate.now() + offset)
      else super(...(args as [number]))
    }
    static override now(): number {
      return RealDate.now() + offset
    }
  }
  globalThis.Date = ScenarioDate as DateConstructor
}
const SEE_TIMEOUT_MS = 5000
/** In a headed run, the pause after each step once the screen is open: time for a person to see what it did. */
const HEADED_STEP_MS = 700
/** How long a `longPress` step holds: past the half second iOS and Android take for a long press. */
export const LONG_PRESS_MS = 800

export const variantName = ({phone, colorScheme, olderApp}: Variant): string =>
  `${phone.name}-${colorScheme}${olderApp ? "-older-app" : ""}`

const describe = (step: Step): string => {
  const [key, value] = Object.entries(step)[0]!
  return `${key} ${value instanceof RegExp ? value : JSON.stringify(value)}`
}

/** A route answer for `url`, when the scenario has one. */
function routed(routes: Record<string, RouteAnswer> | undefined, url: string, init?: RequestInit): RouteAnswer | null {
  if (!routes) return null
  const method = (init?.method ?? "GET").toUpperCase()
  const path = new URL(url).pathname
  for (const [route, answer] of Object.entries(routes)) {
    if (route === "*") return answer
    const [routeMethod, routePath] = route.split(" ")
    if (routeMethod === method && routePath && path.startsWith(routePath)) return answer
  }
  return null
}

function withRoutes(
  routes: Record<string, RouteAnswer> | undefined,
  fetch: FakeSessionOptions["fetch"],
): FakeSessionOptions["fetch"] {
  return async (url, init) => {
    const answer = routed(routes, url, init)
    // As the phone's fetch fails without a network: the message a screen may show is the platform's own.
    if (answer === "offline") throw new TypeError("Network request failed")
    if (answer)
      return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), {
        status: answer.status ?? 200,
        headers: {"Content-Type": "application/json"},
      })
    if (!fetch) throw new TypeError(`fetch failed: no backend for ${url}`)
    return fetch(url, init)
  }
}

const settle = async (fake: FakeSession, screen: Screen | null) => {
  await fake.settled(50)
  await screen?.delivered()
  // The page paints what it was sent: a frame for it to hear of it, one more to lay itself out.
  await screen?.page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(null)))),
  )
}

const CONTROL_ROLES = ["button", "link", "tab", "switch", "checkbox", "menuitem"] as const

/** The control a person would tap by this name: a button or link first, then any text. */
async function control(page: Page, name: Text): Promise<Locator> {
  const byText = page.getByText(name)
  const named = (exact: boolean) => CONTROL_ROLES.map((role) => page.getByRole(role, {name, exact}))
  // A control that is on its way (one the app draws for the page, say) is waited for, as `see` waits for text.
  await named(false)
    .reduce((any, next) => any.or(next), byText)
    .first()
    .waitFor({state: "attached", timeout: SEE_TIMEOUT_MS})
    .catch(() => undefined)
  // The control named exactly this first: "Back" is the Back button, not "Give feedback".
  for (const found of [...(typeof name === "string" ? named(true) : []), ...named(false)]) {
    if ((await found.count()) > 0) return found.first()
  }
  return byText.first()
}

/** Plays one scenario on one variant. */
async function play<S extends Scenario>(
  miniapp: Miniapp<S>,
  scenario: S,
  variant: Variant,
  browser: Browser,
  server: ScreenServer,
  out: string,
  stream?: FrameStream,
  /** A headed run: the screen in a window of its own, kept open with what closes it when `kept`. */
  headed?: Headed,
): Promise<ScenarioResult> {
  const started = performance.now()
  const name = variantName(variant)
  // Before anything reads the time.
  setClock(miniapp.now ?? DEFAULT_NOW)
  const host = new ScreenHost(miniapp.packageName)
  const blobs = server.session()
  const backendFetch = withRoutes(scenario.routes, miniapp.fetch?.(scenario))
  const socket = miniapp.socket?.(scenario)
  const fake = fakeSession({
    photos: miniapp.photos,
    storage: scenario.storage,
    configuration: scenario.configuration,
    unsupported: scenario.unsupported,
    connected: false,
    denied: scenario.denied,
    glasses: scenario.glasses,
    ...miniapp.session?.(scenario),
    fetch: backendFetch,
    screen: host.send,
    blobUrl: blobs.url,
  })
  blobs.serve(fake)
  host.attach(fake)
  const checks: Check[] = []
  const shots: string[] = []
  // What the screen must never show, watched from its step on and checked at the end.
  const watched: Text[] = []
  let screen: Screen | null = null
  let unwatch: (() => Promise<void>) | undefined
  try {
    await miniapp.start(fake, scenario)
    const model = typeof scenario.glasses?.modelName === "string" ? scenario.glasses.modelName : "Mentra Live"
    if (scenario.connected !== false) fake.connect(true, model)
    await settle(fake, null)
    for (const step of scenario.steps) {
      const what = describe(step)
      try {
        if ("say" in step) await fake.say(step.say)
        else if ("hearing" in step) fake.hear(step.hearing, false)
        else if ("photo" in step) {
          fake.show(step.photo)
          fake.press()
        } else if ("show" in step) fake.show(step.show)
        else if ("connect" in step) fake.connect(step.connect, model)
        else if ("battery" in step)
          fake.emit(fake.session.glasses.onBattery, {level: step.battery, charging: step.charging ?? false})
        else if ("wear" in step)
          fake.emit(fake.session.glasses.onWearState, {
            state: step.wear,
            wearDetectionEnabled: true,
            unwornPowerOffEnabled: false,
            unwornPowerOffTimeoutMs: 1_200_000,
            timestamp: Date.now(),
          })
        else if ("configure" in step) fake.configure(step.configure, step.value)
        else if ("call" in step) await fake.request(step.call, step.payload as never)
        else if ("open" in step) {
          if (!screen) {
            screen = await openScreen(
              {
                browser,
                ...(headed ? {window: {executablePath: headed.executablePath}} : {}),
                server,
                packageName: miniapp.packageName,
                phone: variant.phone,
                colorScheme: variant.colorScheme,
                drawsControls: !variant.olderApp,
                // The page's clock where the background's is now.
                now: new Date(),
                hash: step.open,
                ...(miniapp.backendUrl
                  ? {backend: {url: miniapp.backendUrl, fetch: backendFetch!, ...(socket ? {socket} : {})}}
                  : {}),
              },
              host,
            )
            await screen.page.waitForLoadState("load")
            unwatch = await stream?.watch(screen.page)
          } else {
            await screen.page.evaluate((hash) => {
              window.location.hash = hash
            }, step.open)
          }
        } else if ("reopen" in step) {
          if (!screen) throw new Error("the screen isn't open: add an {open} step first")
          await screen.page.reload()
          await screen.page.waitForLoadState("load")
        } else if ("wait" in step) await new Promise((resolve) => setTimeout(resolve, step.wait))
        else {
          if (!screen) throw new Error("the screen isn't open: add an {open} step first")
          const {page} = screen
          if ("tap" in step) {
            const target = await control(page, step.tap)
            // A control greyed out with aria-disabled still takes a person's tap (a natively disabled one doesn't), but
            // Playwright counts it as disabled and would wait for it to be enabled: it's tapped once it shows.
            await target.waitFor({state: "visible", timeout: SEE_TIMEOUT_MS})
            const greyed = (await target.getAttribute("aria-disabled")) === "true"
            await target.click({timeout: SEE_TIMEOUT_MS, force: greyed})
          } else if ("longPress" in step) {
            // A pointer held still on the control's middle, then lifted there: the page sees pointerdown, a pause,
            // pointerup and the click a release makes.
            const target = await control(page, step.longPress)
            await target.scrollIntoViewIfNeeded({timeout: SEE_TIMEOUT_MS})
            const box = await target.boundingBox()
            if (!box) throw new Error("it isn't on the screen")
            await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
            await page.mouse.down()
            await page.waitForTimeout(LONG_PRESS_MS)
            await page.mouse.up()
          } else if ("fill" in step) {
            // Only what can be typed in: a dialog may carry the same label as its field.
            const byLabel = page.getByLabel(step.fill).and(page.locator("input, textarea, select, [contenteditable]"))
            const field = (await byLabel.count()) > 0 ? byLabel.first() : page.getByPlaceholder(step.fill).first()
            await field.fill(step.text, {timeout: SEE_TIMEOUT_MS})
          } else if ("scrollTo" in step) {
            await page.getByText(step.scrollTo).first().scrollIntoViewIfNeeded({timeout: SEE_TIMEOUT_MS})
          } else if ("see" in step) {
            await page.getByText(step.see).first().waitFor({state: "visible", timeout: SEE_TIMEOUT_MS})
            checks.push({step: what, ok: true})
          } else if ("notSee" in step) {
            const visible = await page.getByText(step.notSee).first().isVisible()
            checks.push({step: what, ok: !visible, ...(visible ? {detail: "it is shown"} : {})})
          } else if ("neverSee" in step) {
            await watchFor(page, step.neverSee)
            watched.push(step.neverSee)
          } else if ("keyboard" in step) {
            await screen.keyboard(step.keyboard)
          } else if ("shot" in step) {
            const file = join(scenario.name, `${step.shot}-${name}.png`)
            mkdirSync(join(out, scenario.name), {recursive: true})
            await screen.screenshot(join(out, file))
            shots.push(file)
          }
        }
        await settle(fake, screen)
        // After every step: a control the screen shows under the capsule menu fails the scenario.
        await screen?.checkCapsule()
        if (headed && screen) await screen.page.waitForTimeout(HEADED_STEP_MS)
      } catch (error) {
        const message = error instanceof Error ? error.message.split("\n")[0]! : String(error)
        checks.push({step: what, ok: false, detail: message})
        if (screen) {
          // What the screen showed when it failed, to see why.
          const file = join(scenario.name, `failed-${name}.png`)
          mkdirSync(join(out, scenario.name), {recursive: true})
          await screen.screenshot(join(out, file)).catch(() => undefined)
          shots.push(file)
        }
        break
      }
    }
  } catch (error) {
    checks.push({step: "start", ok: false, detail: error instanceof Error ? error.message : String(error)})
  } finally {
    if (screen) {
      for (const text of watched) {
        const seen = await screen.page.evaluate(
          (index) => (window as unknown as Watching).__neverSeen?.[index],
          watched.indexOf(text),
        )
        checks.push({step: describe({neverSee: text}), ok: !seen, ...(seen ? {detail: `it was shown: "${seen}"`} : {})})
      }
      // An error on the page, or a request it made off its origin, fails the scenario whatever its steps saw.
      for (const problem of screen.problems) checks.push({step: "the page", ok: false, detail: problem})
    }
    const open = screen
    const end = async () => {
      await unwatch?.()
      await open?.close()
      blobs.end()
    }
    if (headed?.kept && open) headed.kept.push({page: open.page, end})
    else await end()
  }
  return {
    name: scenario.name,
    about: scenario.about,
    variant: name,
    ok: checks.every((check) => check.ok),
    checks,
    shots,
    ms: Math.round(performance.now() - started),
  }
}

interface Headed {
  executablePath?: string
  kept?: {page: Page; end: () => Promise<void>}[]
}

/**
 * Chrome: `executablePath`, else `CHROME_PATH`, else the installed Google Chrome, else Playwright's own Chromium (on a
 * machine without Chrome: `bunx playwright-core install --only-shell chromium` in this package's folder puts it in the
 * user's cache).
 */
export async function launchChrome(
  executablePath = process.env.CHROME_PATH,
  launch: (options: {executablePath?: string; channel?: string}) => Promise<Browser> = (options) =>
    chromium.launch(options),
): Promise<Browser> {
  if (executablePath) return launch({executablePath})
  try {
    return await launch({channel: "chrome"})
  } catch (chrome) {
    try {
      return await launch({})
    } catch {
      throw new Error(
        `No Chrome: install Google Chrome, set CHROME_PATH, or run \`bunx playwright-core install --only-shell chromium\` in public/mentraos/sdk/miniapp-harness (${chrome instanceof Error ? chrome.message.split("\n")[0] : chrome})`,
      )
    }
  }
}

/**
 * Runs `scenarios` on every variant, writes their screenshots and `results.json` and `summary.md` to `out`, and returns
 * the results. A scenario passes when each of its steps ran and each check held.
 */
export async function runScenarios<S extends Scenario>(
  miniapp: Miniapp<S>,
  scenarios: S[],
  options: RunOptions,
): Promise<ScenarioResult[]> {
  const chosen = options.only ? scenarios.filter((scenario) => options.only!.includes(scenario.name)) : scenarios
  if (options.only && chosen.length !== options.only.length)
    throw new Error(
      `No scenario named ${options.only.filter((name) => !chosen.some((s) => s.name === name)).join(", ")}`,
    )
  rmSync(options.out, {recursive: true, force: true})
  mkdirSync(options.out, {recursive: true})
  const browser = options.browser ?? (await launchChrome(options.executablePath))
  const server = new ScreenServer(miniapp.ui)
  const results: ScenarioResult[] = []
  const stream = options.video ? FrameStream.open(options.video) : undefined
  const variants = options.variants ?? VARIANTS
  const headed: Headed | undefined = options.headed
    ? {executablePath: options.executablePath ?? process.env.CHROME_PATH, ...(options.keepOpen ? {kept: []} : {})}
    : undefined
  const kept = headed?.kept
  // The one variant a person sees: the large phone in light, when it plays.
  const shown =
    variants.find(({phone, colorScheme}) => phone === PHONES.large && colorScheme === "light") ?? variants[0]
  try {
    // One scenario at a time, its variants together: what a miniapp's glue keeps for the scenario playing (its
    // backend's outside answers, the clock) is the same for each.
    for (const scenario of chosen) {
      const played = await Promise.all(
        variants.map((variant, index) =>
          play(
            miniapp,
            scenario,
            variant,
            browser,
            server,
            options.out,
            index === 0 ? stream : undefined,
            variant === shown ? headed : undefined,
          ),
        ),
      )
      for (const result of played) {
        results.push(result)
        const failed = result.checks.filter((check) => !check.ok)
        console.log(
          `${result.ok ? "PASS" : "FAIL"} ${scenario.name} (${result.variant}, ${result.ms} ms)${failed
            .map((check) => `\n     ${check.step}: ${check.detail ?? "failed"}`)
            .join("")}`,
        )
      }
    }
    await contactSheet(browser, results, options.out)
    if (kept?.length) {
      console.log("\nThe screens stay open to look around and tap: close their windows to finish.")
      await Promise.all(
        kept.map(({page}) => new Promise((closed) => (page.isClosed() ? closed(null) : page.once("close", closed)))),
      )
    }
  } finally {
    for (const {end} of kept ?? []) await end().catch(() => undefined)
    await stream?.end()
    server.close()
    if (!options.browser) await browser.close()
  }
  writeFileSync(join(options.out, "results.json"), JSON.stringify(results, null, 2))
  writeFileSync(join(options.out, "summary.md"), summary(results))
  return results
}

/**
 * `sheet.png`: every scenario's shots on the first screen (small, light), and every failed screen's, captioned, in one
 * image: what a person looks at first, on a lab run's page or in a PR.
 */
async function contactSheet(browser: Browser, results: ScenarioResult[], out: string): Promise<void> {
  const first = results[0]?.variant
  const tiles = results.flatMap((result) =>
    result.variant === first || !result.ok
      ? result.shots
          // A screen that closed before its failure could be shot has no file.
          .filter((shot) => existsSync(join(out, shot)))
          .map((shot) => ({
            shot,
            failed: !result.ok,
            caption: `${result.ok ? "" : "FAILED "}${shot.replace(/\.png$/, "")}`,
          }))
      : [],
  )
  if (!tiles.length) return
  const page = await browser.newPage({viewport: {width: 1400, height: 800}})
  try {
    const tile = ({shot, failed, caption}: (typeof tiles)[number]) =>
      `<figure${failed ? ' class="failed"' : ""}><img src="data:image/png;base64,${readFileSync(join(out, shot)).toString("base64")}"><figcaption>${caption}</figcaption></figure>`
    await page.setContent(
      `<style>body{margin:0;background:#fff;font:500 13px system-ui}main{display:grid;grid-template-columns:repeat(6,200px);gap:12px;padding:12px;width:max-content}` +
        `img{width:200px;border:1px solid #ccc;display:block}figure{margin:0}.failed img{border:3px solid #d00}figcaption{padding-top:3px;color:#333;overflow-wrap:anywhere}</style>` +
        `<main>${tiles.map(tile).join("")}</main>`,
    )
    await page.locator("main").screenshot({path: join(out, "sheet.png")})
  } finally {
    await page.close()
  }
}

/** The results as a Markdown table: one row per scenario, a column per variant. */
export function summary(results: ScenarioResult[]): string {
  const variants = [...new Set(results.map((result) => result.variant))]
  const names = [...new Set(results.map((result) => result.name))]
  const lines = [`| Scenario | ${variants.join(" | ")} |`, `|---|${variants.map(() => "---").join("|")}|`]
  for (const name of names) {
    const cells = variants.map((variant) => {
      const result = results.find((item) => item.name === name && item.variant === variant)
      if (!result) return "–"
      const failed = result.checks.find((check) => !check.ok)
      return result.ok
        ? "pass"
        : `**fail**: ${(failed?.step ?? "").replace(/\|/g, "\\|")} ${failed?.detail ?? ""}`.trim()
    })
    lines.push(`| ${name} | ${cells.join(" | ")} |`)
  }
  const passed = results.filter((result) => result.ok).length
  return `${lines.join("\n")}\n\n${passed} of ${results.length} passed.\n`
}

type Watching = {__neverSeen?: (string | undefined)[]}

/**
 * Watch the page's text for this from now on, at every change of the page, so a screen shown for a moment is caught:
 * what showed it is kept in `__neverSeen`, by the order watched.
 */
async function watchFor(page: Page, text: Text): Promise<void> {
  const pattern = typeof text === "string" ? {source: text, flags: ""} : {source: text.source, flags: text.flags}
  await page.evaluate(
    ({source, flags, literal}) => {
      const page = window as unknown as Watching
      const seen = (page.__neverSeen ??= [])
      const index = seen.push(undefined) - 1
      const shown = () => {
        const all = document.body.innerText
        const at = literal ? (all.includes(source) ? source : undefined) : all.match(new RegExp(source, flags))?.[0]
        if (at !== undefined) seen[index] ??= at
      }
      shown()
      new MutationObserver(shown).observe(document.body, {subtree: true, childList: true, characterData: true})
    },
    {...pattern, literal: typeof text === "string"},
  )
}
