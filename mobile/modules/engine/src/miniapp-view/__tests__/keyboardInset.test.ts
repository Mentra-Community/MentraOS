/// <reference types="bun-types" />

import {describe, expect, test} from "bun:test"

import {keyboardInset} from "../keyboardInset"

// An iPhone 17 Pro: an 874-point window, and its keyboard with the suggestions bar.
const SCREEN = {y: 0, height: 874}
const KEYBOARD = {screenY: 874 - 336, height: 336}

describe("keyboardInset", () => {
  test("a web view that fills the screen: the keyboard's height", () => {
    expect(keyboardInset(SCREEN, KEYBOARD)).toBe(336)
  })

  test("no keyboard, or one gone down off the screen: nothing", () => {
    expect(keyboardInset(SCREEN, null)).toBe(0)
    expect(keyboardInset(SCREEN, {screenY: 874, height: 336})).toBe(0)
  })

  test("a web view that ends above the screen's foot: only the part the keyboard covers", () => {
    // A sheet whose bottom is 100 points above the screen's foot.
    expect(keyboardInset({y: 100, height: 674}, KEYBOARD)).toBe(336 - 100)
    // Above the keyboard altogether.
    expect(keyboardInset({y: 0, height: 500}, KEYBOARD)).toBe(0)
  })

  test("never more than the web view", () => {
    expect(keyboardInset({y: 600, height: 200}, KEYBOARD)).toBe(200)
  })

  test("a keyboard that doesn't reach the web view's foot (iPad's floating keyboard): nothing", () => {
    expect(keyboardInset({y: 0, height: 1180}, {screenY: 700, height: 250})).toBe(0)
  })

  test("a keyboard of no height (what iOS reports for a floating one), or a frame that isn't a number: nothing", () => {
    expect(keyboardInset(SCREEN, {screenY: 874, height: 0})).toBe(0)
    expect(keyboardInset(SCREEN, {screenY: Number.NaN, height: 336})).toBe(0)
  })

  test("rounds to whole points", () => {
    expect(keyboardInset(SCREEN, {screenY: 874 - 335.67, height: 335.67})).toBe(336)
  })
})
