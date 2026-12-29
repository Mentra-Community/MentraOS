import {beforeEach, describe, expect, test} from "bun:test"
import {readFileSync} from "node:fs"

import {MiniappErrorCode} from "@mentra/miniapp"
import {HardwareType} from "@mentra/miniapp/hardware"

import type {ClientApp} from "../../types"

// Exercise the real interop start and host-screen handlers without booting the runtime, as the other isolated
// handler suites do.
const source = readFileSync(new URL("../LocalMiniappRuntime.ts", import.meta.url), "utf8")
const methods = [
  "requireSystemCaller",
  "handleMiniappsStart",
  "showStartedApp",
  "handleHostScreenOpen",
  "handleSettingsPageOpen",
]
  .map((name) => {
    const start = source.search(new RegExp(`^  (?:private|public) (?:async )?${name}\\(`, "m"))
    if (start < 0) throw new Error(`Missing runtime method ${name}`)
    const rest = source.slice(start)
    const end = rest.search(/^ {2}}$/m)
    return rest.slice(0, end + 3)
  })
  .join("\n")
const compiled = new Bun.Transpiler({loader: "ts"}).transformSync(`class Host { ${methods} }`)
const packagesSource = source.match(/const HOST_SCREEN_PACKAGES[^=]*=\s*(\{[^}]*\})/)
if (!packagesSource) throw new Error("Missing HOST_SCREEN_PACKAGES")
const HOST_SCREEN_PACKAGES = new Function(`return ${packagesSource[1]}`)() as Record<string, string>

const ai = "com.mentra.ai"
const settings = "com.mentra.settings"
const gallery = "com.mentra.camera"
const notes = "com.mentra.notes"

interface Result {
  ok: boolean
  data?: unknown
  error?: {code: string; message: string}
}
interface Host {
  isSystemPackage: (pkg: string) => boolean
  interopApps: () => ClientApp[]
  startInteropApp: (pkg: string) => Promise<boolean>
  sendResult: (pkg: string, requestId: string | undefined, ok: boolean, data?: unknown, error?: unknown) => void
  auditInterop: (event: Record<string, unknown>) => void
  resolveInteropTarget: (pkg: string) => string
  bringHostToFront: (what: string) => void
  handleMiniappsStart: (pkg: string, payload: Record<string, unknown>, requestId?: string) => Promise<void>
  handleHostScreenOpen: (pkg: string, payload: Record<string, unknown>, requestId?: string) => Promise<void>
  handleSettingsPageOpen: (pkg: string, payload: Record<string, unknown>, requestId?: string) => Promise<void>
}

let hooks: {
  showBuiltInScreen?: (app: ClientApp) => void | Promise<void>
  showHome?: () => void | Promise<void>
  openSettingsPage?: (route: string) => {hosted: string} | "shown" | false | Promise<{hosted: string} | "shown" | false>
}
let calls: string[]
let notifications: Array<Record<string, unknown>>

const HostClass = new Function(
  "MiniappErrorCode",
  "HardwareType",
  "HOST_SCREEN_PACKAGES",
  "useAppStatusStore",
  "appStoreHooks",
  "islandNotifications",
  "isSystemDevelopmentApp",
  `${compiled}; return Host`,
)(
  MiniappErrorCode,
  HardwareType,
  HOST_SCREEN_PACKAGES,
  {
    getState: () => ({
      setForeground: async (pkg: string) => {
        calls.push(`setForeground ${pkg}`)
      },
      clearForeground: () => {
        calls.push("clearForeground")
      },
    }),
  },
  () => hooks,
  {emit: (event: Record<string, unknown>) => notifications.push(event)},
  () => false,
) as new () => Host

const compatible = {isCompatible: true, missingRequired: [], missingOptional: [], warnings: []}

function builtIn(packageName: string, name: string, overrides: Partial<ClientApp> = {}): ClientApp {
  return {
    packageName,
    name,
    offline: true,
    local: false,
    running: false,
    compatibility: compatible,
    ...overrides,
  } as ClientApp
}

function harness(apps: ClientApp[], {system = true, starts = true} = {}) {
  const host = new HostClass()
  const results: Result[] = []
  const audits: Array<Record<string, unknown>> = []
  host.isSystemPackage = (pkg) => system && pkg === ai
  host.interopApps = () => apps
  // No dev copies are installed here, so a package name resolves to itself.
  host.resolveInteropTarget = (pkg) => pkg
  // Bringing the app to the front is a native Android call; there is nothing to bring forward here.
  host.bringHostToFront = () => {}
  host.startInteropApp = async (pkg) => {
    calls.push(`start ${pkg}`)
    return starts
  }
  host.auditInterop = (event) => audits.push(event)
  host.sendResult = (_pkg, _id, ok, data, error) =>
    results.push(
      data === undefined ? {ok, error: error as Result["error"]} : {ok, data, error: error as Result["error"]},
    )
  return {host, results, audits}
}

const noGlasses = {
  isCompatible: false,
  missingRequired: [
    {type: HardwareType.CAMERA, level: "REQUIRED"},
    {type: HardwareType.EXIST, level: "REQUIRED"},
  ],
  missingOptional: [],
  warnings: [],
}

beforeEach(() => {
  hooks = {
    showBuiltInScreen: (app) => {
      calls.push(`show ${app.packageName}`)
    },
    showHome: () => {
      calls.push("home")
    },
  }
  calls = []
  notifications = []
})

describe("miniapps.open of one of the Mentra App's own screens", () => {
  test("starts it and shows it the way the host shows it, instead of only marking it running", async () => {
    const h = harness([builtIn(settings, "Settings")])
    await h.host.handleMiniappsStart(ai, {packageName: settings, foreground: true}, "r1")
    expect(calls).toEqual([`start ${settings}`, `show ${settings}`])
    expect(h.results).toEqual([{ok: true, error: undefined}])
  })

  test("foregrounds it in the overlay when the host installed no hook", async () => {
    hooks = {}
    const h = harness([builtIn(gallery, "Gallery")])
    await h.host.handleMiniappsStart(ai, {packageName: gallery, foreground: true}, "r1")
    expect(calls).toEqual([`start ${gallery}`, `setForeground ${gallery}`])
  })

  test("miniapps.start still shows nothing", async () => {
    const h = harness([builtIn(settings, "Settings")])
    await h.host.handleMiniappsStart(ai, {packageName: settings}, "r1")
    expect(calls).toEqual([`start ${settings}`])
  })

  test("a local miniapp is foregrounded as before", async () => {
    const h = harness([{...builtIn(notes, "Notes"), offline: false, local: true} as ClientApp])
    await h.host.handleMiniappsStart(ai, {packageName: notes, foreground: true}, "r1")
    expect(calls).toEqual([`start ${notes}`, `setForeground ${notes}`])
  })
})

describe("openHostScreen", () => {
  test("home asks the host for Home, starting nothing", async () => {
    const h = harness([builtIn(settings, "Settings")])
    await h.host.handleHostScreenOpen(ai, {screen: "home"}, "r1")
    expect(calls).toEqual(["home"])
    expect(h.results).toEqual([{ok: true, error: undefined}])
    expect(h.audits).toEqual([{caller: ai, op: "open_screen", target: "home", ok: true}])
  })

  test("home clears the foreground when the host installed no hook", async () => {
    hooks = {}
    const h = harness([])
    await h.host.handleHostScreenOpen(ai, {screen: "home"}, "r1")
    expect(calls).toEqual(["clearForeground"])
    expect(h.results).toEqual([{ok: true, error: undefined}])
  })

  test("settings starts Settings and shows it", async () => {
    const h = harness([builtIn(settings, "Settings")])
    await h.host.handleHostScreenOpen(ai, {screen: "settings"}, "r1")
    expect(calls).toEqual([`start ${settings}`, `show ${settings}`])
    expect(h.results).toEqual([{ok: true, error: undefined}])
  })

  test("gallery opens with glasses paired, connected or not", async () => {
    const h = harness([builtIn(gallery, "Gallery")])
    await h.host.handleHostScreenOpen(ai, {screen: "gallery"}, "r1")
    expect(calls).toEqual([`start ${gallery}`, `show ${gallery}`])
    expect(h.results).toEqual([{ok: true, error: undefined}])
  })

  test("gallery with no glasses paired fails with a sentence the caller can speak, and shows nothing", async () => {
    const h = harness([builtIn(gallery, "Gallery", {compatibility: noGlasses})])
    await h.host.handleHostScreenOpen(ai, {screen: "gallery"}, "r1")
    expect(calls).toEqual([])
    expect(h.results).toEqual([
      {ok: false, error: {code: MiniappErrorCode.APP_NOT_COMPATIBLE, message: "Gallery needs paired glasses"}},
    ])
  })

  test("a refused start is an error, not a success", async () => {
    const h = harness([builtIn(settings, "Settings")], {starts: false})
    await h.host.handleHostScreenOpen(ai, {screen: "settings"}, "r1")
    expect(calls).toEqual([`start ${settings}`])
    expect(h.results[0].ok).toBe(false)
    expect(h.results[0].error?.code).toBe(MiniappErrorCode.INTERNAL)
  })

  test("an unknown screen is an invalid argument", async () => {
    const h = harness([])
    await h.host.handleHostScreenOpen(ai, {screen: "toString"}, "r1")
    expect(calls).toEqual([])
    expect(h.results[0].error?.code).toBe(MiniappErrorCode.INVALID_ARGUMENT)
  })

  test("only a system miniapp may ask", async () => {
    const h = harness([builtIn(settings, "Settings")], {system: false})
    await h.host.handleHostScreenOpen(notes, {screen: "home"}, "r1")
    await h.host.handleHostScreenOpen(notes, {screen: "settings"}, "r2")
    expect(calls).toEqual([])
    expect(h.results.map((r) => r.error?.code)).toEqual([
      MiniappErrorCode.NOT_PERMITTED,
      MiniappErrorCode.NOT_PERMITTED,
    ])
  })

  test("a failing Home is reported", async () => {
    hooks = {
      showHome: () => {
        throw new Error("navigation not ready")
      },
    }
    const h = harness([])
    await h.host.handleHostScreenOpen(ai, {screen: "home"}, "r1")
    expect(h.results).toEqual([{ok: false, error: {code: MiniappErrorCode.INTERNAL, message: "navigation not ready"}}])
  })
})

describe("openSettingsPage", () => {
  const pages = (route: string) => {
    calls.push(`page ${route}`)
    if (route.startsWith("/miniapps/settings/")) return {hosted: settings}
    if (route.startsWith("/asg/")) return {hosted: gallery}
    if (route.startsWith("/applet/settings?")) return "shown" as const
    return false as const
  }

  test("a page of Settings is queued, then Settings starts and shows, answering the route", async () => {
    hooks.openSettingsPage = pages
    const h = harness([builtIn(settings, "Settings")])
    await h.host.handleSettingsPageOpen(ai, {route: "/miniapps/settings/privacy"}, "r1")
    expect(calls).toEqual(["page /miniapps/settings/privacy", `start ${settings}`, `show ${settings}`])
    expect(h.results).toEqual([{ok: true, data: {route: "/miniapps/settings/privacy"}, error: undefined}])
  })

  test("a page of another hosted screen (Gallery's settings) starts and shows that screen, like Settings", async () => {
    hooks.openSettingsPage = pages
    const h = harness([builtIn(settings, "Settings"), builtIn(gallery, "Gallery")])
    await h.host.handleSettingsPageOpen(ai, {route: "/asg/gallery-settings"}, "r1")
    expect(calls).toEqual(["page /asg/gallery-settings", `start ${gallery}`, `show ${gallery}`])
    expect(h.results).toEqual([{ok: true, data: {route: "/asg/gallery-settings"}, error: undefined}])
  })

  test("a miniapp's own settings page is shown by the host, starting nothing", async () => {
    hooks.openSettingsPage = pages
    const h = harness([builtIn(settings, "Settings")])
    await h.host.handleSettingsPageOpen(ai, {route: "/applet/settings?packageName=com.mentra.notes"}, "r1")
    expect(calls).toEqual(["page /applet/settings?packageName=com.mentra.notes"])
    expect(h.results).toEqual([
      {ok: true, data: {route: "/applet/settings?packageName=com.mentra.notes"}, error: undefined},
    ])
  })

  test("a route that is no settings page is refused", async () => {
    hooks.openSettingsPage = pages
    const h = harness([builtIn(settings, "Settings")])
    await h.host.handleSettingsPageOpen(ai, {route: "/auth/start"}, "r1")
    expect(calls).toEqual(["page /auth/start"])
    expect(h.results[0]?.error?.code).toBe(MiniappErrorCode.INVALID_ARGUMENT)
  })

  test("a host with no hook answers NOT_IMPLEMENTED", async () => {
    const h = harness([builtIn(settings, "Settings")])
    await h.host.handleSettingsPageOpen(ai, {route: "/miniapps/settings/privacy"}, "r1")
    expect(h.results[0]?.error?.code).toBe(MiniappErrorCode.NOT_IMPLEMENTED)
  })

  test("only a system miniapp may ask", async () => {
    hooks.openSettingsPage = pages
    const h = harness([builtIn(settings, "Settings")], {system: false})
    await h.host.handleSettingsPageOpen(ai, {route: "/miniapps/settings/privacy"}, "r1")
    expect(calls).toEqual([])
    expect(h.results[0]?.ok).toBe(false)
  })
})
