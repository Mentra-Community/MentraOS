/// <reference types="bun-types" />

import {describe, expect, test} from "bun:test"
import {Window} from "happy-dom"

import {MINIAPP_CHROME_EVENT, miniappChromeEventScript, parseMiniappChrome, sameMiniappChrome} from "../miniappChrome"

const ICON = '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/></svg>'

describe("parseMiniappChrome", () => {
  test("is null for any other message", () => {
    expect(parseMiniappChrome({type: "mentra_history", depth: 1})).toBeNull()
    expect(parseMiniappChrome("mentra_chrome")).toBeNull()
    expect(parseMiniappChrome(null)).toBeNull()
  })

  test("reads Back, the action and the tabs from a Mentra App's SDK before lists", () => {
    expect(
      parseMiniappChrome({
        type: "mentra_chrome",
        back: true,
        action: {icon: "account", label: "Account", avatar: "SG"},
        tabs: {
          value: "search",
          tint: "rgb(220, 38, 38)",
          items: [
            {id: "notes", label: "Notes", icon: ICON},
            {id: "search", label: "Search"},
          ],
        },
      }),
    ).toEqual({
      back: true,
      actions: [{id: "action", icon: "account", label: "Account", avatar: "SG"}],
      tabs: {
        value: "search",
        tint: "rgb(220, 38, 38)",
        items: [
          {id: "notes", label: "Notes", icon: ICON},
          {id: "search", label: "Search"},
        ],
      },
    })
  })

  test("a message with nothing in it declares nothing", () => {
    expect(parseMiniappChrome({type: "mentra_chrome"})).toEqual({back: false, actions: [], tabs: null})
  })

  test("leaves out an action whose icon the host doesn't draw, and keeps the rest", () => {
    expect(parseMiniappChrome({type: "mentra_chrome", back: true, action: {icon: "rocket", label: "Go"}})).toEqual({
      back: true,
      actions: [],
      tabs: null,
    })
  })

  test("reads a list of actions in order, in place of the single action sent beside it", () => {
    expect(
      parseMiniappChrome({
        type: "mentra_chrome",
        actions: [
          {id: "search", icon: "search", label: "Search"},
          {id: "settings", icon: "settings", label: "Settings"},
        ],
        action: {id: "search", icon: "search", label: "Search"},
      })?.actions,
    ).toEqual([
      {id: "search", icon: "search", label: "Search"},
      {id: "settings", icon: "settings", label: "Settings"},
    ])
  })

  test("keeps the first three well-formed actions, each id once, an action without an id named by its place", () => {
    const actions = (list: unknown[]) => parseMiniappChrome({type: "mentra_chrome", actions: list})?.actions
    expect(
      actions([
        {icon: "search", label: "Search"},
        {id: "x", icon: "rocket", label: "Go"},
        {id: "a", icon: "settings", label: "Settings"},
        {id: "a", icon: "share", label: "Share"},
        {id: "b", icon: "share", label: "Share"},
        {id: "c", icon: "account", label: "Account"},
      ]),
    ).toEqual([
      {id: "0", icon: "search", label: "Search"},
      {id: "a", icon: "settings", label: "Settings"},
      {id: "b", icon: "share", label: "Share"},
    ])
  })

  test("leaves out tabs that are one, too many, repeated, or selected on none", () => {
    const tab = (id: string) => ({id, label: id})
    const tabs = (items: unknown[], value = "a") =>
      parseMiniappChrome({type: "mentra_chrome", tabs: {items, value}})?.tabs
    expect(tabs([tab("a")])).toBeNull()
    expect(tabs(["a", "b", "c", "d", "e", "f"].map(tab))).toBeNull()
    expect(tabs([tab("a"), tab("a")])).toBeNull()
    expect(tabs([tab("a"), tab("b")], "c")).toBeNull()
    expect(tabs([tab("a"), tab("b")])).not.toBeNull()
  })

  test("drops an icon that isn't plain SVG, and a tint that isn't a plain colour", () => {
    const parsed = parseMiniappChrome({
      type: "mentra_chrome",
      tabs: {
        value: "a",
        tint: "url(javascript:alert(1))",
        items: [
          {id: "a", label: "A", icon: '<svg onload="alert(1)"></svg>'},
          {id: "b", label: "B", icon: "<svg><script>alert(1)</script></svg>"},
          {id: "c", label: "C", icon: '<svg><image href="https://example.com/x.png"/></svg>'},
          {id: "d", label: "D", icon: "<img src=x>"},
        ],
      },
    })
    expect(parsed?.tabs?.items).toEqual([
      {id: "a", label: "A"},
      {id: "b", label: "B"},
      {id: "c", label: "C"},
      {id: "d", label: "D"},
    ])
    expect(parsed?.tabs?.tint).toBeUndefined()
  })
})

test("sameMiniappChrome compares what would be drawn", () => {
  const one = parseMiniappChrome({type: "mentra_chrome", back: true})!
  expect(sameMiniappChrome(one, parseMiniappChrome({type: "mentra_chrome", back: true})!)).toBe(true)
  expect(sameMiniappChrome(one, parseMiniappChrome({type: "mentra_chrome"})!)).toBe(false)
})

test("miniappChromeEventScript tells the page which control was pressed", async () => {
  const window = new Window()
  const seen: unknown[] = []
  window.addEventListener(MINIAPP_CHROME_EVENT, (event) => seen.push((event as unknown as CustomEvent).detail))
  const run = (script: string) => new Function("window", "CustomEvent", script)(window, window.CustomEvent)
  run(miniappChromeEventScript({type: "back"}))
  run(miniappChromeEventScript({type: "tab", id: "search"}))
  run(miniappChromeEventScript({type: "action", id: "settings"}))
  expect(seen).toEqual([{type: "back"}, {type: "tab", id: "search"}, {type: "action", id: "settings"}])
  await window.happyDOM.close()
})
