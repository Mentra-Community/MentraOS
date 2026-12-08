/// <reference types="bun-types" />

import {afterEach, describe, expect, test} from "bun:test"
import {Window} from "happy-dom"

import {capsuleMenuRect, miniappGlobalsScript} from "../miniappGlobalsScript"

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

describe("capsuleMenuRect", () => {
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
