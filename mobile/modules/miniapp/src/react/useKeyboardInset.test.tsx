/** The keyboard as the host reports it: at mount, as it moves, and nothing from a host that doesn't report it. */
import {afterAll, afterEach, beforeAll, beforeEach, expect, test} from "bun:test"
import {GlobalRegistrator} from "@happy-dom/global-registrator"
import {act} from "react"
import {createRoot, type Root} from "react-dom/client"

import {MENTRAOS_KEYBOARD_CAPABILITY, MENTRAOS_KEYBOARD_EVENT, type MiniappKeyboard} from "../globals"
import {useKeyboardInset, type UseKeyboardInsetResult} from "./useKeyboardInset"

let container: HTMLElement
let root: Root
let seen: UseKeyboardInsetResult[]

function Probe() {
  seen.push(useKeyboardInset())
  return null
}

/** What the Mentra App's script does as the keyboard moves (`miniappKeyboardUpdateScript`). */
const keyboardMoves = (keyboard: MiniappKeyboard) =>
  act(() => {
    window.MentraOS = {...window.MentraOS, keyboard}
    window.dispatchEvent(new CustomEvent(MENTRAOS_KEYBOARD_EVENT, {detail: keyboard}))
  })

const latest = () => seen[seen.length - 1]

beforeAll(() => {
  GlobalRegistrator.register()
  ;(globalThis as {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true
})
afterAll(() => GlobalRegistrator.unregister())

beforeEach(() => {
  seen = []
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  delete window.MentraOS
})

test("follows the keyboard the host reports, up and down", () => {
  window.MentraOS = {capabilities: ["share", MENTRAOS_KEYBOARD_CAPABILITY]}
  act(() => root.render(<Probe />))
  expect(latest()).toEqual({inset: 0, duration: 0, reported: true})

  keyboardMoves({inset: 336, duration: 250})
  expect(latest()).toEqual({inset: 336, duration: 250, reported: true})

  keyboardMoves({inset: 0, duration: 250})
  expect(latest()).toEqual({inset: 0, duration: 250, reported: true})
})

test("a page that loads with the keyboard up reads it at once", () => {
  window.MentraOS = {capabilities: [MENTRAOS_KEYBOARD_CAPABILITY], keyboard: {inset: 291, duration: 0}}
  act(() => root.render(<Probe />))
  expect(seen[0]).toEqual({inset: 291, duration: 0, reported: true})
})

test("a host that doesn't report the keyboard: not reported, and no inset", () => {
  window.MentraOS = {capabilities: ["share", "open_url"]}
  act(() => root.render(<Probe />))
  expect(latest()).toEqual({inset: 0, duration: 0, reported: false})
})

test("outside the Mentra App (a browser): not reported", () => {
  act(() => root.render(<Probe />))
  expect(latest()).toEqual({inset: 0, duration: 0, reported: false})
})
