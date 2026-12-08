import {afterAll, beforeAll, beforeEach, describe, expect, mock, test} from "bun:test"
import {result as Res} from "typesafe-ts"

// The store reads the app state to tell which miniapp is visible.
import "../../services/__tests__/reactNativeTestMock"
import {configure, resetForTests} from "../../runtime/bootstrap"
import type {ClientApp} from "../../types/applet"

const compatible = {isCompatible: true, missingRequired: [], missingOptional: [], warnings: []}
const installedApps = mock(async (): Promise<ClientApp[]> => [])
const ensureRunning = mock(async () => ({}))
const uninstall = mock(async () => Res.ok(undefined))
const revoked = new Set<string>()
mock.module("../../services/AppRegistry", () => ({
  buildHardwareRequirements: () => [],
  default: {
    getInstalledMiniapps: installedApps,
    uninstall,
    requiresLocalSttModel: () => false,
    isMiniappAccessRevoked: (packageName: string) => revoked.has(packageName),
    subscribe: () => () => {},
  },
}))
mock.module("../../services/MiniappLauncher", () => ({
  miniappLauncher: {ensureRunning, waitForUpdate: async () => true, cancelStart: () => {}},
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
const stored = new Map<string, unknown>()
mock.module("../../utils/storage/storage", () => ({
  storage: {
    load: (key: string) =>
      stored.has(key)
        ? {is_ok: () => true, is_error: () => false, value: stored.get(key)}
        : {is_ok: () => false, is_error: () => true, error: new Error("missing")},
    save: (key: string, value: unknown) => {
      stored.set(key, value)
      return {is_ok: () => true}
    },
    remove: (key: string) => {
      stored.delete(key)
      return {is_ok: () => true}
    },
  },
}))
mock.module("@mentra/bluetooth-sdk", () => ({default: {clearDisplay: () => {}}}))
mock.module("../settings", () => ({
  SETTINGS: {default_wearable: {key: "wearable"}, has_ever_activated_app: {key: "activated"}},
  useSettingsStore: {getState: () => ({getSetting: () => null, setSetting: () => {}}), subscribe: () => () => {}},
}))

let apps: typeof import("../apps").useAppStatusStore
let installHooks: typeof import("../apps").installAppStoreHooks
const blocked = mock(() => {})
const opened = mock(() => {})

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return {promise, resolve}
}

const target: ClientApp = {
  packageName: "com.test.notes",
  name: "Notes",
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

beforeAll(async () => {
  const module = await import("../apps")
  apps = module.useAppStatusStore
  installHooks = module.installAppStoreHooks
})

afterAll(resetForTests)

beforeEach(() => {
  resetForTests()
  configure({auth: {}})
  stored.clear()
  blocked.mockClear()
  opened.mockClear()
  ensureRunning.mockClear()
  revoked.clear()
  uninstall.mockReset()
  uninstall.mockImplementation(async () => Res.ok(undefined))
  installedApps.mockReset()
  installedApps.mockResolvedValue([target])
  apps.setState({apps: [target], updatingPackages: new Set(), foregroundedPackage: null})
  installHooks({onUpdateBlocked: blocked, onOpenRequested: opened})
})

describe("miniapp update availability", () => {
  test("uninstall cannot delete a package while its update is downloading", async () => {
    const download = deferred()
    const update = apps.getState().runUpdate(target.packageName, () => download.promise)
    const result = await apps.getState().uninstall(target.packageName)
    expect(result.is_error()).toBe(true)
    expect(uninstall).not.toHaveBeenCalled()
    expect(apps.getState().apps).toHaveLength(1)
    download.resolve()
    await update
    expect((await apps.getState().uninstall(target.packageName)).is_ok()).toBe(true)
    expect(uninstall).toHaveBeenCalledTimes(1)
  })

  test("uninstall forgets that the app was kept off Home: a copy installed again shows there", async () => {
    stored.set(`${target.packageName}_hidden`, true)
    expect((await apps.getState().uninstall(target.packageName)).is_ok()).toBe(true)
    expect(stored.has(`${target.packageName}_hidden`)).toBe(false)
  })

  test("an update cannot start while uninstall is in progress", async () => {
    const deleting = deferred()
    uninstall.mockImplementationOnce(async () => {
      await deleting.promise
      return Res.ok(undefined)
    })
    const removal = apps.getState().uninstall(target.packageName)
    const install = mock(async () => {})
    try {
      await expect(apps.getState().runUpdate(target.packageName, install)).rejects.toThrow("being uninstalled")
      expect(install).not.toHaveBeenCalled()
    } finally {
      deleting.resolve()
      await removal
    }
    expect(apps.getState().apps).toHaveLength(0)
  })

  test.each([false, true])(
    "blocks opens until update settles, without queueing a launch (failure=%s)",
    async (fail) => {
      const download = deferred()
      const update = apps.getState().runUpdate(target.packageName, async () => {
        await download.promise
        if (fail) throw new Error("rollback complete")
      })
      const outcome = update.catch((error: Error) => error)
      expect(apps.getState().apps[0].updating).toBe(true)
      // Deliberately pass the old object captured before the update started.
      expect(await apps.getState().start(target, {trigger: "user"})).toBe(false)
      await apps.getState().setForeground(target.packageName)
      expect(blocked).toHaveBeenCalledTimes(2)
      expect(opened).not.toHaveBeenCalled()
      expect(ensureRunning).not.toHaveBeenCalled()
      expect(apps.getState().foregroundedPackage).toBeNull()

      download.resolve()
      const result = await outcome
      if (fail) expect(result).toBeInstanceOf(Error)
      expect(apps.getState().apps[0].updating).toBe(false)
      expect(ensureRunning).not.toHaveBeenCalled()
      expect(await apps.getState().start(target)).toBe(true)
      expect(ensureRunning).toHaveBeenCalledTimes(1)
    },
  )

  test("an in-flight registry refresh cannot clear or resurrect update status", async () => {
    const read = deferred()
    installedApps.mockImplementationOnce(async () => {
      await read.promise
      return [target]
    })
    const refresh = apps.getState().refresh()
    const download = deferred()
    const update = apps.getState().runUpdate(target.packageName, () => download.promise)
    read.resolve()
    await refresh
    expect(apps.getState().apps[0].updating).toBe(true)
    apps.getState().setApps([target])
    expect(apps.getState().apps[0].updating).toBe(true)

    const secondRead = deferred()
    installedApps.mockImplementationOnce(async () => {
      await secondRead.promise
      return [target]
    })
    const secondRefresh = apps.getState().refresh()
    download.resolve()
    await update
    secondRead.resolve()
    await secondRefresh
    expect(apps.getState().apps[0].updating).toBe(false)
  })

  test("an explicit update reservation refuses opens and a second update until it ends", async () => {
    const end = apps.getState().beginUpdate(target.packageName)
    expect(() => apps.getState().beginUpdate(target.packageName)).toThrow("already updating")
    expect(apps.getState().apps[0].updating).toBe(true)
    expect(await apps.getState().start(target, {trigger: "user"})).toBe(false)
    expect(blocked).toHaveBeenCalledTimes(1)
    end()
    end()
    expect(apps.getState().apps[0].updating).toBe(false)
    expect(await apps.getState().start(target)).toBe(true)
  })

  test("a miniapp whose access was revoked is refused with the host's explanation, and opens again once restored", async () => {
    const accessRevoked = mock(() => {})
    installHooks({onUpdateBlocked: blocked, onOpenRequested: opened, onAccessRevoked: accessRevoked})
    revoked.add(target.packageName)
    expect(await apps.getState().start(target, {trigger: "user"})).toBe(false)
    expect(accessRevoked).toHaveBeenCalledTimes(1)
    expect(accessRevoked).toHaveBeenCalledWith(
      expect.objectContaining({packageName: target.packageName, name: "Notes"}),
    )
    expect(opened).not.toHaveBeenCalled()
    expect(ensureRunning).not.toHaveBeenCalled()
    expect(apps.getState().apps[0].running).toBe(false)

    revoked.delete(target.packageName)
    expect(await apps.getState().start(target)).toBe(true)
    expect(accessRevoked).toHaveBeenCalledTimes(1)
    expect(ensureRunning).toHaveBeenCalledTimes(1)
  })

  test("a miniapp whose access was revoked is not brought to the foreground, even from a stale running object", async () => {
    const accessRevoked = mock(() => {})
    installHooks({onUpdateBlocked: blocked, onOpenRequested: opened, onAccessRevoked: accessRevoked})
    apps.setState({apps: [{...target, running: true}]})
    revoked.add(target.packageName)
    await apps.getState().setForeground(target.packageName)
    expect(apps.getState().foregroundedPackage).toBeNull()
    expect(apps.getState().apps[0].foregrounded).toBeFalsy()
    expect(accessRevoked).toHaveBeenCalledTimes(1)

    revoked.delete(target.packageName)
    await apps.getState().setForeground(target.packageName)
    expect(apps.getState().foregroundedPackage).toBe(target.packageName)
    expect(accessRevoked).toHaveBeenCalledTimes(1)
  })

  test("updating one miniapp does not block another", async () => {
    const other = {...target, packageName: "com.test.other"}
    apps.getState().setApps([target, other])
    const download = deferred()
    const update = apps.getState().runUpdate(target.packageName, () => download.promise)
    try {
      expect(await apps.getState().start(other)).toBe(true)
      expect(blocked).not.toHaveBeenCalled()
      expect(apps.getState().apps[1].updating).toBe(false)
    } finally {
      download.resolve()
      await update
    }
  })
})

test("Store availability excludes All Apps discovery and rejects stale open/foreground requests", async () => {
  const store = {...target, packageName: "com.mentra.store", hidden: true}
  const hiddenNotes = {...target, hidden: true}
  let preview = false
  configure({auth: {}, config: {isMiniappAvailable: (pkg) => pkg !== store.packageName || preview}})
  installedApps.mockResolvedValue([hiddenNotes, store])
  await apps.getState().refresh()
  expect(apps.getState().apps.map((app) => app.packageName)).toEqual([target.packageName])
  expect(apps.getState().apps[0].hidden).toBe(true) // ordinary Home hiding still permits All Apps
  apps.setState({apps: [store]}) // stale UI object from before disabling preview
  expect(await apps.getState().start(store)).toBe(false)
  await apps.getState().setForeground(store.packageName)
  expect(ensureRunning).not.toHaveBeenCalled()
  expect(opened).not.toHaveBeenCalled()
  expect(apps.getState().foregroundedPackage).toBeNull()
  preview = true
  await apps.getState().refresh()
  expect(apps.getState().apps.some((app) => app.packageName === store.packageName)).toBe(true)
  expect(await apps.getState().start(store)).toBe(true)
  await apps.getState().setForeground(store.packageName)
  expect(apps.getState().foregroundedPackage).toBe(store.packageName)

  preview = false
  await apps.getState().refresh()
  expect(apps.getState().foregroundedPackage).toBeNull()
  expect(apps.getState().apps.some((app) => app.foregrounded)).toBe(false)
  preview = true
  await apps.getState().refresh()
  expect(apps.getState().apps.find((app) => app.packageName === store.packageName)?.foregrounded).toBe(false)
})

test("a temporary registry omission retains an available miniapp's foreground selection", async () => {
  await apps.getState().setForeground(target.packageName)
  installedApps.mockResolvedValueOnce([])
  await apps.getState().refresh()
  expect(apps.getState().foregroundedPackage).toBe(target.packageName)
  await apps.getState().refresh()
  expect(apps.getState().apps[0].foregrounded).toBe(true)
})
