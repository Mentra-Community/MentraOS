import {describe, expect, test} from "bun:test"

import {UI_PAGES} from "../shared/uiPages"
import {createNavigator, PENDING_ROUTE_TTL_MS, resolvePage, routesLine} from "./uiNavigate"

const manifest = (await Bun.file(new URL("../../miniapp.json", import.meta.url)).json()) as {
  actions: Array<{
    id: string
    description?: string
    parameters?: {properties?: {route?: {enum?: string[]}}; required?: string[]}
  }>
}

describe("ui pages + ui_navigate action", () => {
  test("miniapp.json's ui_navigate action takes exactly the routes of uiPages.ts", () => {
    const nav = manifest.actions.find((a) => a.id === "ui_navigate")
    expect(nav?.parameters?.properties?.route?.enum).toEqual(UI_PAGES.map((p) => p.route))
    expect(nav?.parameters?.required).toEqual(["route"])
    // The page manifest Mentra AI reads: every page's name and synonyms, after the routes.
    expect(nav?.description?.endsWith(routesLine(UI_PAGES))).toBe(true)
    for (const p of UI_PAGES) for (const a of p.aliases) expect(a).not.toMatch(/[;()]/)
  })

  test("every page the screen shows by touch has a route", async () => {
    const app = await Bun.file(new URL("../ui/App.tsx", import.meta.url)).text()
    const routes = UI_PAGES.map((p) => p.route)
    // App.tsx's screens (its `screen` history state), each with its route.
    const screens: Record<string, string> = {list: "/", audio: "/recording", transcript: "/recording/transcript"}
    const union = app.match(/useHistoryState<([^>]+)>\("screen"/)?.[1] ?? ""
    const found = [...union.matchAll(/"([^"]+)"/g)].map((m) => m[1]!)
    expect(found.length).toBeGreaterThan(0)
    for (const screen of found) expect(routes).toContain(screens[screen]!)
    // Every other history state is a dialog over a page, never a page of its own.
    const keys = [...app.matchAll(/useHistoryState(?:<[^>]+>)?\("([^"]+)"/g)].map((m) => m[1]!)
    for (const key of keys) expect(["screen", "deleteRecording"]).toContain(key)
    // The search field is a page too.
    expect(app).toContain("ref={searchRef}")
    expect(routes).toContain("/search")
  })

  test("resolves by route, name or alias, and names the routes when it can't", () => {
    const first = UI_PAGES[0]
    expect(resolvePage(UI_PAGES, {route: first.route}).page).toBe(first.page)
    expect(resolvePage(UI_PAGES, {route: first.page.toUpperCase()}).route).toBe(first.route)
    expect(resolvePage(UI_PAGES, {page: first.aliases[0]}).route).toBe(first.route)
    expect(() => resolvePage(UI_PAGES, {route: "/nope"})).toThrow(first.route)
  })

  test("sends to a screen that is up; queues for one still opening, taken once", () => {
    let open = false
    const sent: string[] = []
    const last = UI_PAGES[UI_PAGES.length - 1]
    const nav = createNavigator({pages: UI_PAGES, ui: {isOpen: () => open}, send: (r) => sent.push(r)})

    expect(nav.navigate({route: last.route}).status).toBe("queued")
    expect(sent).toEqual([])
    expect(nav.take()).toEqual({route: last.route})
    expect(nav.take()).toBeNull()

    open = true
    expect(nav.navigate({route: UI_PAGES[0].route}).status).toBe("shown")
    expect(sent).toEqual([UI_PAGES[0].route])
    expect(nav.take()).toBeNull()
  })

  test("a queued route that waited too long is dropped", () => {
    let t = 0
    const nav = createNavigator({pages: UI_PAGES, ui: {isOpen: () => false}, send: () => {}, now: () => t})
    nav.navigate({route: UI_PAGES[0].route})
    t = PENDING_ROUTE_TTL_MS + 1
    expect(nav.take()).toBeNull()
  })
})
