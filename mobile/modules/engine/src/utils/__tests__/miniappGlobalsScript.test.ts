/// <reference types="bun-types" />

import {afterEach, describe, expect, test} from "bun:test"
import {Window} from "happy-dom"

import {
  capsuleMenuRect,
  MINIAPP_KEYBOARD_EVENT,
  MINIAPP_LAYOUT_EVENT,
  miniappGlobalsScript,
  miniappKeyboardUpdateScript,
  miniappLayoutUpdateScript,
} from "../miniappGlobalsScript"

const SCRIPT = miniappGlobalsScript({
  platform: "android",
  screenWidth: 412,
  packageName: "com.example.app",
  safeAreaInsets: {top: 40, bottom: 48, left: 0, right: 0},
  webviewFillsStatusBar: true,
})

const windows: Window[] = []
afterEach(async () => {
  for (const w of windows.splice(0)) await w.happyDOM.close()
})

function newWindow(): Window {
  const window = new Window({url: "https://com.example.app.miniapp.invalid/ui/index.html"})
  windows.push(window)
  return window
}

/** Runs the injected script in `window`, as the web view runs it at document start. */
function inject(window: Window) {
  new Function("window", "document", "MutationObserver", SCRIPT)(window, window.document, window.MutationObserver)
}

const injectedStyles = (window: Window) => window.document.querySelectorAll("style[data-mentra-injected]")

function cssVar(window: Window, name: string) {
  return window.getComputedStyle(window.document.documentElement).getPropertyValue(name).trim()
}

test("adds the stylesheet at once when the document has its root", () => {
  const window = newWindow()
  inject(window)
  expect(injectedStyles(window).length).toBe(1)
  expect(cssVar(window, "--mentra-safe-top")).toBe("40px")
  expect(cssVar(window, "--mentra-capsule-top")).toBe("48px")
})

test("adds the stylesheet the moment the root appears (Android's document start)", async () => {
  const window = newWindow()
  const document = window.document
  document.removeChild(document.documentElement)
  expect(document.documentElement).toBeNull()

  inject(window)
  expect(injectedStyles(window).length).toBe(0)

  const html = document.createElement("html")
  document.appendChild(html)
  await new Promise((resolve) => window.setTimeout(resolve, 0))
  expect(injectedStyles(window).length).toBe(1)
  expect(injectedStyles(window)[0].parentNode).toBe(html)

  // The page's own elements after it don't add another one.
  html.appendChild(document.createElement("head"))
  html.appendChild(document.createElement("body"))
  await new Promise((resolve) => window.setTimeout(resolve, 0))
  expect(injectedStyles(window).length).toBe(1)
  expect(cssVar(window, "--mentra-safe-top")).toBe("40px")
  expect(cssVar(window, "--mentra-safe-bottom")).toBe("48px")
})

test("adds one stylesheet when the script runs twice", async () => {
  const present = newWindow()
  inject(present)
  inject(present)
  expect(injectedStyles(present).length).toBe(1)

  const absent = newWindow()
  absent.document.removeChild(absent.document.documentElement)
  inject(absent)
  inject(absent)
  absent.document.appendChild(absent.document.createElement("html"))
  await new Promise((resolve) => absent.setTimeout(resolve, 0))
  expect(injectedStyles(absent).length).toBe(1)
})

describe("the host's capabilities", () => {
  const capabilities = (script: string) => {
    const window = newWindow()
    new Function("window", "document", script)(window, window.document)
    return (window as unknown as {MentraOS: {capabilities: string[]}}).MentraOS.capabilities
  }
  const base = {safeAreaInsets: {top: 0, bottom: 0, left: 0, right: 0}, platform: "ios", screenWidth: 390}

  test("a host that says nothing draws none of the page's Back, action or tabs", () => {
    expect(capabilities(miniappGlobalsScript(base))).toEqual(["share", "open_url", "copy_clipboard", "download"])
  })

  test("a host that draws them says so", () => {
    expect(capabilities(miniappGlobalsScript({...base, capabilities: ["share", "chrome"]}))).toContain("chrome")
  })
})

describe("capsuleMenuRect", () => {
  test("is three buttons wide with the miniapp's action", () => {
    expect(capsuleMenuRect(390, 59, 0, true)).toMatchObject({left: 390 - 16 - 120, width: 120, top: 67})
  })

  test("sits 16 points in from the right and 8 below the top", () => {
    expect(capsuleMenuRect(400)).toEqual({top: 8, right: 16, bottom: 40, left: 304, width: 80, height: 32})
  })

  test("keeps clear of a status area at the top and at the side", () => {
    expect(capsuleMenuRect(700, 20, 44)).toEqual({top: 28, right: 60, bottom: 60, left: 560, width: 80, height: 32})
  })
})

describe("miniappGlobalsScript", () => {
  const insets = {top: 20, bottom: 0, left: 0, right: 44}

  test("moves the capsule in by the side inset when the WebView reaches the screen's sides", () => {
    const script = miniappGlobalsScript({
      safeAreaInsets: insets,
      webviewFillsStatusBar: true,
      platform: "ios",
      screenWidth: 700,
    })
    expect(script).toContain("--mentra-capsule-right: 60px;")
    expect(script).toContain("--mentra-capsule-left: 560px;")
    expect(script).toContain("--mentra-safe-right: 44px;")
  })

  test("leaves the capsule where it is when the container already pads the insets", () => {
    const script = miniappGlobalsScript({safeAreaInsets: insets, platform: "ios", screenWidth: 700})
    expect(script).toContain("--mentra-capsule-right: 16px;")
    expect(script).toContain("--mentra-capsule-top: 8px;")
  })
})

describe("miniappGlobalsScript in a side status column", () => {
  // iPhone Duo folded: the host's controls are in the system's column, not over the page.
  const script = miniappGlobalsScript({
    safeAreaInsets: {top: 0, bottom: 20, left: 0, right: 84},
    sideColumn: "right",
    webviewFillsStatusBar: true,
    platform: "ios",
    screenWidth: 466,
  })

  test("tells the page no capsule sits over it, and which side the column is on", () => {
    const window = newWindow()
    new Function("window", "document", script)(window, window.document)
    const mentra = (window as unknown as {MentraOS: {capsuleMenu: unknown; sideColumn: unknown}}).MentraOS
    expect(mentra.capsuleMenu).toBeNull()
    expect(mentra.sideColumn).toBe("right")
  })

  test("keeps the header row's CSS variables, with nothing to keep clear but the column", () => {
    expect(script).toContain("--mentra-capsule-width: 0px;")
    expect(script).toContain("--mentra-capsule-top: 8px;")
    expect(script).toContain("--mentra-capsule-gutter: 100px;")
  })

  test("keeps the capsule over the page where the host has no column, whatever the side inset", () => {
    // An Android phone in landscape with its camera cutout on one side insets that side alone.
    const window = newWindow()
    const landscape = miniappGlobalsScript({
      safeAreaInsets: {top: 0, bottom: 0, left: 84, right: 0},
      webviewFillsStatusBar: true,
      platform: "android",
      screenWidth: 900,
    })
    new Function("window", "document", landscape)(window, window.document)
    const mentra = (window as unknown as {MentraOS: {capsuleMenu: unknown; sideColumn: unknown}}).MentraOS
    expect(mentra.sideColumn).toBeNull()
    expect(mentra.capsuleMenu).toMatchObject({width: 80})
  })
})

describe("miniappLayoutUpdateScript", () => {
  // A foldable opened: the cover screen's side status area goes, the inner screen's top one comes.
  const update = miniappLayoutUpdateScript({
    safeAreaInsets: {top: 44, bottom: 20, left: 0, right: 0},
    webviewFillsStatusBar: true,
    screenWidth: 669,
  })
  const run = (window: Window, script: string) => new Function("window", "document", script)(window, window.document)

  test("gives a loaded page the new insets and capsule, in its globals and CSS variables, and tells it", () => {
    const window = newWindow()
    inject(window)
    let told = 0
    window.addEventListener(MINIAPP_LAYOUT_EVENT, () => told++)

    run(window, update)

    const mentra = (window as unknown as {MentraOS: {safeAreaInsets: unknown; capsuleMenu: {left: number}}}).MentraOS
    expect(mentra.safeAreaInsets).toEqual({top: 44, bottom: 20, left: 0, right: 0})
    expect(mentra.capsuleMenu.left).toBe(669 - 16 - 80)
    expect(cssVar(window, "--mentra-safe-top")).toBe("44px")
    expect(cssVar(window, "--mentra-capsule-top")).toBe("52px")
    expect(told).toBe(1)
  })

  test("widens the capsule by a button for each of its buttons past minimize and close", () => {
    const window = newWindow()
    inject(window)
    run(
      window,
      miniappLayoutUpdateScript({
        safeAreaInsets: {top: 40, bottom: 48, left: 0, right: 0},
        webviewFillsStatusBar: true,
        screenWidth: 412,
        capsuleButtons: 2,
      }),
    )
    const mentra = (window as unknown as {MentraOS: {capsuleMenu: {left: number; width: number}; sideColumn: unknown}})
      .MentraOS
    expect(mentra.capsuleMenu).toMatchObject({left: 412 - 16 - 160, width: 160})
    expect(mentra.sideColumn).toBeNull()
    expect(cssVar(window, "--mentra-capsule-gutter")).toBe("192px")
  })

  test("replaces its own stylesheet when the layout changes again", () => {
    const window = newWindow()
    inject(window)
    run(window, update)
    run(window, update)
    expect(window.document.querySelectorAll("style[data-mentra-layout]").length).toBe(1)
  })
})

describe("miniappKeyboardUpdateScript", () => {
  const run = (window: Window, script: string) =>
    new Function("window", "document", "CustomEvent", script)(window, window.document, window.CustomEvent)
  const keyboardOf = (window: Window) => (window as unknown as {MentraOS: {keyboard?: unknown}}).MentraOS.keyboard

  test("tells a loaded page where the keyboard is, in its globals, CSS variables and an event", () => {
    const window = newWindow()
    inject(window)
    const told: unknown[] = []
    window.addEventListener(MINIAPP_KEYBOARD_EVENT, (event) => told.push((event as unknown as CustomEvent).detail))

    run(window, miniappKeyboardUpdateScript({inset: 335.6, duration: 250}))

    expect(keyboardOf(window)).toEqual({inset: 336, duration: 250})
    expect(cssVar(window, "--mentra-keyboard-inset")).toBe("336px")
    expect(cssVar(window, "--mentra-keyboard-duration")).toBe("250ms")
    expect(told).toEqual([{inset: 336, duration: 250}])
    // The layout's own globals stay as they were.
    expect((window as unknown as {MentraOS: {safeAreaInsets: unknown}}).MentraOS.safeAreaInsets).toEqual({
      top: 40,
      bottom: 48,
      left: 0,
      right: 0,
    })
  })

  test("the keyboard going down sets it back to 0, in one stylesheet", () => {
    const window = newWindow()
    inject(window)
    run(window, miniappKeyboardUpdateScript({inset: 336, duration: 250}))
    run(window, miniappKeyboardUpdateScript({inset: 0, duration: 250}))
    expect(keyboardOf(window)).toEqual({inset: 0, duration: 250})
    expect(cssVar(window, "--mentra-keyboard-inset")).toBe("0px")
    expect(window.document.querySelectorAll("style[data-mentra-keyboard]").length).toBe(1)
  })

  test("never a negative inset or duration", () => {
    const window = newWindow()
    inject(window)
    run(window, miniappKeyboardUpdateScript({inset: -20, duration: -1}))
    expect(keyboardOf(window)).toEqual({inset: 0, duration: 0})
  })
})
