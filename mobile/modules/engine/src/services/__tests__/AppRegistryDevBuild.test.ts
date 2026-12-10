import {beforeEach, describe, expect, mock, spyOn, test} from "bun:test"
import {readFileSync} from "node:fs"
import {result as Res} from "typesafe-ts"

import type {MiniappReleaseIdentity} from "../AppRegistry"

// A dev build of a package is an app of its own, `<pkg>@dev`, beside the package's release: its own
// folder, version and signer. Core mints its token for the package, marked as a local build's.
;(globalThis as {__DEV__?: boolean}).__DEV__ = false
const values = new Map<string, unknown>()
const installationValues = new Map<string, string>()
let candidateFingerprint: string | undefined
let candidateMinHostVersion: string | undefined
/** The version directories on disk, by package. */
const onDisk = new Map<string, string[]>()
/** Directories the registry deleted. */
const deleted: string[] = []
/** Directories the registry moved, from → to. */
const moved: Array<[string, string]> = []
let developmentAllowed = true
let installedAllowed = (_identity: MiniappReleaseIdentity | null) => true
mock.module("../../utils/storage/storage", () => ({
  storage: {
    load: (key: string) => (values.has(key) ? Res.ok(values.get(key)) : Res.error(new Error("Missing key"))),
    save: (key: string, value: unknown) => {
      values.set(key, value)
      return Res.ok(undefined)
    },
    remove: (key: string) => {
      values.delete(key)
      return Res.ok(undefined)
    },
    getAllKeys: () => [...values.keys()],
  },
}))
mock.module("react-native-mmkv", () => ({
  createMMKV: () => ({
    getString: (key: string) => installationValues.get(key),
    set: (key: string, value: string) => installationValues.set(key, value),
    remove: (key: string) => installationValues.delete(key),
    getAllKeys: () => [...installationValues.keys()],
  }),
}))
mock.module("../../runtime/bootstrap", () => ({
  getConfigValues: () => ({hostVersion: "3.5.0-dev.1580"}),
  isDevMiniappAllowed: () => developmentAllowed,
  isLocalMiniappPackageAllowed: () => true,
  isInstalledMiniappAllowed: (_pkg: string, _version: string, identity: MiniappReleaseIdentity | null) =>
    installedAllowed(identity),
  isOfflineSystemMiniappAllowed: () => true,
  isMiniappAvailable: () => true,
}))
mock.module("../../stores/settings", () => ({
  SETTINGS: {super_mode: {key: "super_mode"}},
  useSettingsStore: {getState: () => ({getSetting: () => false})},
}))
// Downloads succeed; the archive's verified identity comes from the mocked
// validator so each test chooses whether the candidate bundle is signed.
mock.module("expo/fetch", () => ({
  fetch: async (url: string) => {
    let read = false
    return {
      ok: true,
      url,
      headers: {get: () => null},
      body: {
        getReader: () => ({
          read: async () => {
            if (read) return {done: true}
            read = true
            return {done: false, value: Uint8Array.from([1, 2, 3])}
          },
          cancel: async () => {},
          releaseLock: () => {},
        }),
      },
    }
  },
}))
mock.module("expo-file-system", () => ({
  Directory: class {
    uri: string
    constructor(...parts: Array<string | {uri?: string}>) {
      this.uri = parts.map((part) => (typeof part === "string" ? part : (part.uri ?? ""))).join("/")
    }
    get name() {
      return this.uri.split("/").at(-1)!
    }
    // Only the earlier app's folder of development icons is there.
    get exists() {
      return this.uri.endsWith("/dev-miniapp-icons")
    }
    create() {}
    delete() {
      deleted.push(this.uri)
    }
    // A build's folder moving to its app's folder: lmas/<pkg>/<version> → lmas/<appId>/<version>.
    move(target: {uri: string}) {
      moved.push([this.uri, target.uri])
      const [packageName, version] = this.uri.split("/").slice(-2)
      onDisk.set(packageName, (onDisk.get(packageName) ?? []).filter((item) => item !== version))
    }
    list() {
      return []
    }
  },
  File: class {
    uri = "file:///test-cache/bundle.zip"
    exists = false
    writeSync() {
      this.exists = true
    }
    delete() {
      this.exists = false
    }
    async bytes() {
      return Uint8Array.from([1, 2, 3])
    }
  },
  Paths: {cache: {list: () => []}, document: "file:///test-documents"},
}))
// Extraction is where an accepted bundle goes next. Reaching it proves the
// publisher gate let the candidate through.
let extractions = 0
// Extraction checks each unpacked file's real path through Crust.
mock.module("@mentra/crust", () => ({default: {canonicalFilePath: (path: string) => path}}))
mock.module("react-native-zip-archive", () => ({
  unzip: async () => {
    extractions += 1
    throw new Error("extraction stopped by test")
  },
}))
mock.module("../../utils/storage/zip", () => ({printDirectory: mock()}))
const realValidation = await import("../validateInstallBundle")
mock.module("../validateInstallBundle", () => ({
  ...realValidation,
  validateInstallBundleArchive: async () => ({
    packageName,
    version: "1.0.0",
    ...(candidateFingerprint ? {publisherKeyFingerprint: candidateFingerprint} : {}),
    ...(candidateMinHostVersion ? {minHostVersion: candidateMinHostVersion} : {}),
  }),
}))

const {default: registry, migrateDevelopmentRecords, migrateDevelopmentApps} = await import("../AppRegistry")
const {isDevelopmentApp, packageNameOfApp} = await import("../miniappAppId")
// The version directories on disk are the test's.
spyOn(registry, "getInstalledVersions").mockImplementation((name: string) => onDisk.get(name) ?? [])
spyOn(registry, "getPackageNames").mockImplementation(() => [...onDisk.keys()])

const packageName = "com.example.devbuild"
const devApp = `${packageName}@dev`

function install(version: string, identity: MiniappReleaseIdentity, app = version.startsWith("dev-") ? devApp : packageName) {
  registry["finalizeInstall"](app, version, identity, () => {}).apply()
}

function installDevSnapshot() {
  return registry.installFromUrl("http://192.168.1.20:3000/bundle.zip", {
    expectedPackageName: packageName,
    versionOverride: "dev-1000",
    developmentApp: "dev",
    releaseIdentity: {source: "local", sourceUrl: "http://192.168.1.20:3000/"},
  })
}

/** The runtime's real token-request method, run against a recording Cloud Client. */
function tokenRequester() {
  const source = readFileSync(new URL("../LocalMiniappRuntime.ts", import.meta.url), "utf8")
  const start = source.search(/^ {2}private async requestMiniappAuth\(/m)
  if (start < 0) throw new Error("Missing requestMiniappAuth")
  const rest = source.slice(start)
  const method = rest.slice(0, rest.search(/^ {2}}$/m) + 3)
  const compiled = new Bun.Transpiler({loader: "ts"}).transformSync(`class Host { ${method} }`)
  const calls: unknown[][] = []
  const cloudClientService = {
    hasCore: () => true,
    getMiniappAuthToken: async (...args: unknown[]) => {
      calls.push(args)
      return {token: "miniapp-token"}
    },
  }
  const Host = new Function(
    "cloudClientService",
    "isDevelopmentApp",
    "packageNameOfApp",
    `${compiled}; return Host`,
  )(cloudClientService, isDevelopmentApp, packageNameOfApp)
  return {host: new Host() as {requestMiniappAuth(pkg: string, opts?: unknown): Promise<unknown>}, calls}
}

beforeEach(() => {
  values.clear()
  installationValues.clear()
  onDisk.clear()
  deleted.length = 0
  moved.length = 0
  candidateFingerprint = undefined
  candidateMinHostVersion = undefined
  developmentAllowed = true
  installedAllowed = () => true
  extractions = 0
})

test("a snapshot built for a newer Mentra App release is refused, though its caller names no policy", async () => {
  candidateMinHostVersion = "99.0.0"
  const installed = await installDevSnapshot()
  expect(installed.is_error() && installed.error.message).toContain("Requires Mentra App 99.0.0+")
  expect(extractions).toBe(0)
})

describe("a dev app beside its release", () => {
  test("each runs its own version, and the dev app's token is the package's, marked as a local build's", async () => {
    install("1.0.0", {source: "direct_download"})
    install("dev-1000", {source: "local", sourceUrl: "http://192.168.1.20:3000/"})
    onDisk.set(packageName, ["1.0.0"])
    onDisk.set(devApp, ["dev-1000"])
    expect(await registry.getActiveVersion(packageName)).toBe("1.0.0")
    expect(await registry.getActiveVersion(devApp)).toBe("dev-1000")

    const {host, calls} = tokenRequester()
    await host.requestMiniappAuth(devApp, {minTtlMs: 60_000})
    await host.requestMiniappAuth(packageName)
    expect(calls).toEqual([
      [packageName, {minTtlMs: 60_000, localBuild: true}],
      [packageName, undefined],
    ])
  })

  test("is gone while the deployment doesn't allow development, and the release stays", async () => {
    install("1.0.0", {source: "direct_download"})
    install("dev-1000", {source: "local", sourceUrl: "http://192.168.1.20:3000/"})
    onDisk.set(packageName, ["1.0.0"])
    onDisk.set(devApp, ["dev-1000"])
    developmentAllowed = false
    expect(await registry.getActiveVersion(devApp)).toBeUndefined()
    expect(await registry.getActiveVersion(packageName)).toBe("1.0.0")
  })

  test("installs unsigned beside a signed release", async () => {
    install("1.0.0", {source: "direct_download", publisherKeyFingerprint: "sha256:publisher"})
    onDisk.set(packageName, ["1.0.0"])
    await installDevSnapshot()
    expect(extractions).toBe(1)
  })

  test("a signed dev build pins the dev app, not the release", async () => {
    install("dev-1000", {source: "local", publisherKeyFingerprint: "sha256:laptop"})
    onDisk.set(devApp, ["dev-1000"])
    expect(registry.getPublisherKeyFingerprint(devApp)).toBe("sha256:laptop")
    expect(registry.getPublisherKeyFingerprint(packageName)).toBeNull()
    const result = await installDevSnapshot()
    expect(result.is_error() && result.error.message).toContain("Unsigned bundle cannot replace signed miniapp")
  })
})

describe("dev builds an earlier Mentra App installed in the release's folder", () => {
  test("move to the dev app, and the release keeps its own version", async () => {
    install("1.0.0", {source: "direct_download"}, packageName)
    install("dev-1800000000000", {source: "local", reloadUrl: "ws://192.168.1.20:3001/__mentra_dev"}, packageName)
    onDisk.set(packageName, ["1.0.0", "dev-1800000000000"])
    values.set(`${packageName}_active_version`, "dev-1800000000000")
    migrateDevelopmentApps(registry)
    expect(moved).toEqual([
      [
        "file:///test-documents/lmas/com.example.devbuild/dev-1800000000000",
        "file:///test-documents/lmas/com.example.devbuild@dev/dev-1800000000000",
      ],
    ])
    expect(registry.getReleaseIdentity(devApp, "dev-1800000000000")?.reloadUrl).toBe("ws://192.168.1.20:3001/__mentra_dev")
    expect(registry.getReleaseIdentity(packageName, "dev-1800000000000")).toBeNull()
    expect(values.get(`${devApp}_active_version`)).toBe("dev-1800000000000")
    onDisk.set(devApp, ["dev-1800000000000"])
    expect(await registry.getActiveVersion(packageName)).toBe("1.0.0")
  })

  test("a build from no dev server becomes the local app, which takes the package's place when it was alone", () => {
    install("dev-1800000000000", {source: "local", sourceUrl: "http://192.168.1.20:3000/"}, packageName)
    onDisk.set(packageName, ["dev-1800000000000"])
    values.set(`${packageName}_running`, true)
    migrateDevelopmentApps(registry)
    expect(moved[0]?.[1]).toBe("file:///test-documents/lmas/com.example.devbuild@local/dev-1800000000000")
    expect(values.get(`${packageName}@local_running`)).toBe(true)
    expect(values.has(`${packageName}_running`)).toBe(false)
  })

  test("each app it makes keeps the package's signer, and so does the release that stays", () => {
    install("1.0.0", {source: "direct_download", publisherKeyFingerprint: "sha256:publisher"}, packageName)
    install("dev-1700000000000", {source: "local", reloadUrl: "ws://192.168.1.20:3001/__mentra_dev"}, packageName)
    install("dev-1800000000000", {source: "local"}, packageName)
    onDisk.set(packageName, ["1.0.0", "dev-1700000000000", "dev-1800000000000"])
    migrateDevelopmentApps(registry)
    for (const app of [packageName, devApp, `${packageName}@local`]) {
      expect(registry.getPublisherKeyFingerprint(app)).toBe("sha256:publisher")
    }
  })

  test("runs once", () => {
    migrateDevelopmentApps(registry)
    install("dev-1800000000000", {source: "local"}, packageName)
    onDisk.set(packageName, ["dev-1800000000000"])
    migrateDevelopmentApps(registry)
    expect(moved).toEqual([])
  })
})

describe("the migration of development records from an earlier Mentra App", () => {
  const server = "http://192.168.1.20:3000"

  test("a record's newest development build takes its address and console, and every record goes", () => {
    install("dev-1700000000000", {source: "dev_snapshot"}, packageName)
    install("dev-1800000000000", {source: "dev_snapshot", bundleSha256: "ab".repeat(32)}, packageName)
    onDisk.set(packageName, ["1.0.0", "dev-1700000000000", "dev-1800000000000"])
    values.set(`${packageName}_dev_url`, server)
    values.set(`${packageName}_dev_port`, 3001)
    values.set(`${packageName}_dev_meta`, JSON.stringify({packageName, devUrl: server}))
    values.set(`${packageName}_dev_selected_snapshot`, "dev-1700000000000")
    values.set("dev_apps_index", JSON.stringify([packageName]))
    values.set("com.example.other_running", true)
    const legacy = () => [...values.keys()].filter((key) => key.includes("_dev_") || key === "dev_apps_index")

    migrateDevelopmentRecords(registry)

    expect(registry.getReleaseIdentity(packageName, "dev-1800000000000")).toEqual({
      source: "local",
      sourceUrl: `${server}/`,
      bundleSha256: "ab".repeat(32),
      reloadUrl: "ws://192.168.1.20:3001/__mentra_dev",
    })
    expect(registry.getReleaseIdentity(packageName, "dev-1700000000000")).toEqual({source: "dev_snapshot"})
    expect(legacy()).toEqual([])
    expect(values.get("com.example.other_running")).toBe(true)
    expect(deleted).toContain("file:///test-documents/dev-miniapp-icons")
  })

  test("runs once: nobody rescans, and a later start finds nothing to do", () => {
    install("dev-1800000000000", {source: "dev_snapshot"}, packageName)
    onDisk.set(packageName, ["dev-1800000000000"])
    values.set(`${packageName}_dev_url`, server)
    migrateDevelopmentRecords(registry)
    expect(registry.getReleaseIdentity(packageName, "dev-1800000000000")?.sourceUrl).toBe(`${server}/`)

    install("dev-1800000000000", {source: "dev_snapshot"}, packageName)
    values.set(`${packageName}_dev_url`, "http://192.168.1.99:3000")
    migrateDevelopmentRecords(registry)
    expect(registry.getReleaseIdentity(packageName, "dev-1800000000000")).toEqual({source: "dev_snapshot"})
  })

  test("another account's or workspace's record migrates too, when the live one names none", () => {
    install("dev-1800000000000", {source: "dev_snapshot"}, packageName)
    onDisk.set(packageName, ["dev-1800000000000"])
    installationValues.set("devsel:ctx.other", JSON.stringify({[`${packageName}_dev_url`]: server}))
    installationValues.set(`devowner:${packageName}:dev-1000`, "ctx.other")
    migrateDevelopmentRecords(registry)
    expect(registry.getReleaseIdentity(packageName, "dev-1800000000000")).toMatchObject({source: "local", sourceUrl: `${server}/`})
    expect([...installationValues.keys()].filter((key) => key.startsWith("devsel") || key.startsWith("devowner"))).toEqual(
      [],
    )
  })

  test("a record whose build is gone, or whose address isn't local, leaves nothing behind", () => {
    values.set(`${packageName}_dev_url`, server)
    values.set("com.example.public_dev_url", "https://example.com")
    install("dev-1800000000000", {source: "dev_snapshot"}, packageName)
    onDisk.set("com.example.public", ["dev-1800000000000"])
    migrateDevelopmentRecords(registry)
    expect([...values.keys()].filter((key) => key.includes("_dev_"))).toEqual([])
    expect(registry.getReleaseIdentity("com.example.public", "dev-1800000000000")).toBeNull()
  })
})

describe("the active version follows the deployment's policy", () => {
  test("the newest allowed release wins once development is off", async () => {
    const workspaceRelease: MiniappReleaseIdentity = {
      source: "deployment_manifest",
      bundleSha256: "abc",
      deploymentId: "acme",
      deploymentOrigin: "https://acme.example",
    }
    install("1.2.0", workspaceRelease)
    install("1.3.0", {source: "direct_download"})
    install("1.4.0", {source: "url", sourceUrl: "https://notes.example.com/"})
    // The workspace allows its managed release, and release-QR installs only while development is on.
    installedAllowed = (identity) =>
      identity?.source === "deployment_manifest" || (developmentAllowed && identity?.source === "direct_download")
    onDisk.set(packageName, ["1.2.0", "1.3.0", "1.4.0"])
    let notified = 0
    const unsubscribe = registry.subscribe(() => notified++)
    try {
      values.set(`${packageName}_active_version`, "1.3.0")
      expect(await registry.getActiveVersion(packageName)).toBe("1.3.0")
      developmentAllowed = false
      expect(await registry.getActiveVersion(packageName)).toBe("1.2.0")
      // Selecting it refreshes cached app lists that still hold the release-QR version.
      expect(values.get(`${packageName}_active_version`)).toBe("1.2.0")
      expect(notified).toBeGreaterThan(0)
    } finally {
      unsubscribe()
    }
  })
})
