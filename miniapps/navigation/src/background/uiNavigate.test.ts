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
    const {readdirSync} = await import("node:fs")
    const {routeFor} = await import("../ui/router")
    const router = await Bun.file(new URL("../ui/router.tsx", import.meta.url)).text()
    // Every route each page manifest route opens is the router's, and every router route (and preset) has one.
    const opened = UI_PAGES.map((p) => routeFor(p.route))
    for (const r of opened) expect(r).not.toBeNull()
    const union = router.match(/export type Route =([\s\S]*?)\n\n/)?.[1] ?? ""
    const names = [...union.matchAll(/name: "([^"]+)"/g)].map((m) => m[1]!)
    expect(names.length).toBeGreaterThan(0)
    for (const name of names) expect(opened.some((r) => r?.name === name)).toBe(true)
    const presets = [...(union.match(/presetType\?: ([^}]+)/)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]!)
    for (const preset of presets)
      expect(opened.some((r) => r?.name === "add-place" && "presetType" in r && r.presetType === preset)).toBe(true)
    // Every page directory is one of those routes' pages; RawMapPage is a developer panel's, not a page of its own.
    const pageDirs: Record<string, string> = {
      NavigationPage: "/",
      AddPlacePage: "/add-place",
      SettingsPage: "/settings",
    }
    const devOnly = ["RawMapPage"]
    for (const dir of readdirSync(new URL("../ui/pages", import.meta.url)))
      if (!devOnly.includes(dir)) expect(UI_PAGES.map((p) => p.route)).toContain(pageDirs[dir]!)
    expect(UI_PAGES.map((p) => p.route)).toContain("/search")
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
