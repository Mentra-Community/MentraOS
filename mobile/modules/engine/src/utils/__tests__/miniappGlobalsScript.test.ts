/// <reference types="bun-types" />

import {describe, expect, test} from "bun:test"

import {capsuleMenuRect, miniappGlobalsScript} from "../miniappGlobalsScript"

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
