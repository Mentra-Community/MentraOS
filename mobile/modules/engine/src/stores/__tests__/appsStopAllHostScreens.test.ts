import {afterAll, beforeAll, beforeEach, describe, expect, mock, test} from "bun:test"
import {result as Res} from "typesafe-ts"

import "../../services/__tests__/reactNativeTestMock"
import {configure, resetForTests} from "../../runtime/bootstrap"
import {appsToStop, HOST_SCREEN_KIND, interopListFields, MINIAPP_KIND} from "../../services/hostScreens"
import type {ClientApp} from "../../types/applet"

const compatible = {isCompatible: true, missingRequired: [], missingOptional: [], warnings: []}
mock.module("../../services/AppRegistry", () => ({
  buildHardwareRequirements: () => [],
  default: {
    getInstalledMiniapps: async () => [],
    uninstall: mock(async () => Res.ok(undefined)),
    requiresLocalSttModel: () => false,
    isMiniappAccessRevoked: () => false,
    subscribe: () => () => {},
  },
}))
const launcherStop = mock(async (_packageName: string) => {})
mock.module("../../services/MiniappLauncher", () => ({
  miniappLauncher: {
    ensureRunning: async () => ({}),
    waitForUpdate: async () => true,
    cancelStart: () => {},
    stop: launcherStop,
  },
}))
mock.module("../../services/MiniappRunningRegistry", () => ({
  miniappRunningRegistry: {subscribe: () => () => {}, getAll: () => []},
}))
mock.module("../../services/LocalDisplayManager", () => ({default: {onCoreAppChange: () => {}}}))
mock.module("../../services/NotificationsEmitter", () => ({islandNotifications: {emit: () => {}}}))
mock.module("../../services/STTModelManager", () => ({default: {isModelAvailable: async () => true}}))
mock.module("../../utils/hardware/hardware", () => ({
  HardwareCompatibility: {checkCompatibility: () => compatible},
  declaresPhoneCamera: () => false,
}))
mock.module("../../types/hardware", () => ({getModelCapabilities: () => ({})}))
mock.module("../../utils/storage/storage", () => ({
  storage: {load: () => ({is_ok: () => false}), save: () => ({is_ok: () => true})},
}))
mock.module("@mentra/bluetooth-sdk", () => ({default: {clearDisplay: () => {}}}))
mock.module("../settings", () => ({
  SETTINGS: {default_wearable: {key: "wearable"}, has_ever_activated_app: {key: "activated"}},
  useSettingsStore: {getState: () => ({getSetting: () => null, setSetting: () => {}}), subscribe: () => () => {}},
}))

let apps: typeof import("../apps").useAppStatusStore

const base: ClientApp = {
  packageName: "",
  name: "",
  webviewUrl: "",
  logoUrl: "",
  type: "background",
  permissions: [],
  running: false,
  healthy: true,
  hardwareRequirements: [],
  offline: false,
  offlineRoute: "",
  loading: false,
  local: true,
  hidden: false,
  compatibility: compatible,
}
const ai: ClientApp = {...base, packageName: "com.mentra.ai", name: "Mentra AI", running: true}
const notes: ClientApp = {...base, packageName: "com.mentra.notes", name: "Notes", running: true}
const settings: ClientApp = {
  ...base,
  packageName: "com.mentra.settings",
  name: "Settings",
  offline: true,
  local: false,
  offlineRoute: "/miniapps/settings/main",
  running: true,
}
const gallery: ClientApp = {
  ...base,
  packageName: "com.mentra.camera",
  name: "Gallery",
  offline: true,
  local: false,
  offlineRoute: "/asg/gallery",
  type: "standard",
}
const closedMirror: ClientApp = {...base, packageName: "com.mentra.mirror", name: "Mirror", offline: true, local: false}

beforeAll(async () => {
  apps = (await import("../apps")).useAppStatusStore
})
afterAll(resetForTests)
beforeEach(() => {
  resetForTests()
  configure({auth: {}})
  launcherStop.mockClear()
})

describe("host screens as running apps", () => {
  test("an open Settings screen is listed as a running host screen; a miniapp is a miniapp", () => {
    expect(interopListFields(settings, null)).toEqual({kind: HOST_SCREEN_KIND, running: true})
    expect(interopListFields(notes, null)).toEqual({kind: MINIAPP_KIND, running: true})
    expect(interopListFields(closedMirror, null)).toEqual({kind: HOST_SCREEN_KIND, running: false})
  })

  test("a host screen in front counts as open before its running flag is saved", () => {
    expect(interopListFields(gallery, "com.mentra.camera").running).toBe(true)
    expect(interopListFields(gallery, null).running).toBe(false)
  })

  test("Home is never a host screen", () => {
    const home = {...settings, packageName: "home", name: "Home"}
    expect(interopListFields(home, "home").kind).toBe(MINIAPP_KIND)
    expect(appsToStop([home, settings], null)).toEqual(["com.mentra.settings"])
  })

  test("stop all except AI picks every open app and host screen but AI", () => {
    expect(appsToStop([ai, notes, settings, gallery, closedMirror], "com.mentra.camera", ["com.mentra.ai"])).toEqual([
      "com.mentra.notes",
      "com.mentra.settings",
      "com.mentra.camera",
    ])
  })

  test("the store's stop all closes an open Settings screen in front and spares the excepted app", async () => {
    apps.setState({
      apps: [ai, notes, settings, closedMirror],
      updatingPackages: new Set(),
      foregroundedPackage: "com.mentra.settings",
    })
    const result = await apps.getState().stopAll({except: ["com.mentra.ai"]})
    expect(result.is_ok()).toBe(true)
    const state = apps.getState()
    expect(state.foregroundedPackage).toBeNull()
    const running = state.apps.filter((a) => a.running).map((a) => a.packageName)
    expect(running).toEqual(["com.mentra.ai"])
    expect(launcherStop).toHaveBeenCalledWith("com.mentra.notes")
  })

  test("stop all with no exception stops everything, host screens included", async () => {
    apps.setState({apps: [ai, settings], updatingPackages: new Set(), foregroundedPackage: null})
    await apps.getState().stopAll()
    expect(apps.getState().apps.some((a) => a.running)).toBe(false)
  })
})
