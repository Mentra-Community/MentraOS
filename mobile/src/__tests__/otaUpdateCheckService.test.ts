import {checkCurrentGlassesForUpdate} from "../../modules/engine/src/services/OtaUpdateCheckService"
import {useGlassesStore} from "../../modules/engine/src/stores/glasses"
import {SETTINGS} from "@mentra/engine"
import {useSettingsStore} from "@mentra/engine-host-internal"
import {startOtaDeviceSession, stopOtaDeviceSession} from "../../modules/engine/src/services/OtaDeviceSession"
import {bluetoothSdkMock, emitBluetoothSdkEvent, resetBluetoothSdkMock} from "@/test-utils/mockBluetoothSdk"

describe("OtaUpdateCheckService", () => {
  const originalFetch = global.fetch
  const originalEmbeddedManifestUrl = process.env.EXPO_PUBLIC_ASG_OTA_VERSION_URL

  beforeEach(() => {
    process.env.EXPO_PUBLIC_ASG_OTA_VERSION_URL = "https://ota.example/app-pinned-version.json"
    resetBluetoothSdkMock()
    useGlassesStore.getState().reset()
    useSettingsStore.getState().resetAllSettingsLocally()
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      buildNumber: "10",
      deviceModel: "Mentra Live",
      otaVersionUrl: "https://ota.example/version.json",
      mtkFirmwareVersion: "20260101",
      besFirmwareVersion: "17.26.1.14",
    })
  })

  afterEach(() => {
    global.fetch = originalFetch
  })

  afterAll(() => {
    if (originalEmbeddedManifestUrl === undefined) {
      delete process.env.EXPO_PUBLIC_ASG_OTA_VERSION_URL
    } else {
      process.env.EXPO_PUBLIC_ASG_OTA_VERSION_URL = originalEmbeddedManifestUrl
    }
  })

  it("does not publish a delayed manifest result after the paired glasses change", async () => {
    stopOtaDeviceSession()
    ;(bluetoothSdkMock.getDefaultDevice as jest.Mock).mockResolvedValue({id: "A", model: "Mentra Live", name: "A"})
    await startOtaDeviceSession()
    let resolve!: (response: unknown) => void
    global.fetch = jest.fn(
      () =>
        new Promise((r) => {
          resolve = r
        }),
    ) as unknown as typeof fetch
    const pending = checkCurrentGlassesForUpdate({refreshVersionInfo: false, fixClockBeforeCheck: false})
    emitBluetoothSdkEvent("default_device_changed", {device: {id: "B", model: "Mentra Live", name: "B"}})
    const newOffer = {
      available: true,
      versionCode: 999,
      versionName: "new pair",
      updates: ["apk"] as "apk"[],
      totalSize: 0,
    }
    useGlassesStore.getState().setOtaUpdateAvailable(newOffer)
    // The manifest is resolved first (otaManifestUrl.ts): its fetch starts a few ticks later.
    for (let tick = 0; tick < 100 && !resolve; tick++) await Promise.resolve()
    resolve?.({
      ok: true,
      status: 200,
      json: async () => ({versionCode: 39, versionName: "old offer", downloadUrl: "https://cdn/asg.apk"}),
    })
    expect((await pending).skippedReason).toBe("disconnected")
    expect(useGlassesStore.getState().otaUpdateAvailable).toEqual(newOffer)
    stopOtaDeviceSession()
  })

  it("does not apply a late version response to the replacement pair", async () => {
    stopOtaDeviceSession()
    ;(bluetoothSdkMock.getDefaultDevice as jest.Mock).mockResolvedValue({id: "A", model: "Mentra Live", name: "A"})
    await startOtaDeviceSession()
    let resolve!: (response: Awaited<ReturnType<typeof bluetoothSdkMock.requestVersionInfo>>) => void
    bluetoothSdkMock.requestVersionInfo.mockReturnValueOnce(
      new Promise((r) => {
        resolve = r
      }),
    )
    const pending = checkCurrentGlassesForUpdate({fixClockBeforeCheck: false})
    emitBluetoothSdkEvent("default_device_changed", {device: {id: "B", model: "Mentra Live", name: "B"}})
    useGlassesStore.getState().setGlassesInfo({buildNumber: "46818067", appVersion: "new pair"})
    resolve({
      buildNumber: "303000008",
      appVersion: "3.3.0",
      androidVersion: "12",
      firmwareVersion: "",
      besFirmwareVersion: "",
      mtkFirmwareVersion: "",
      otaVersionUrl: "",
    })
    expect((await pending).skippedReason).toBe("disconnected")
    expect(useGlassesStore.getState().appVersion).toBe("new pair")
    stopOtaDeviceSession()
  })

  it.each(["resolve", "reject"])("serializes replacement checks until the old request can %s", async (settlement) => {
    stopOtaDeviceSession()
    const pair = (id: string) => ({id, model: "Mentra Live", name: id})
    ;(bluetoothSdkMock.getDefaultDevice as jest.Mock).mockResolvedValue(pair("A"))
    await startOtaDeviceSession()
    const version = {
      androidVersion: "12",
      firmwareVersion: "",
      besFirmwareVersion: "26.9.29.0",
      mtkFirmwareVersion: "20260923.0",
      buildNumber: "303000008",
      appVersion: "3.3.0",
      otaVersionUrl: "",
    }
    let resolveOld!: (value: typeof version) => void
    let rejectOld!: (error: Error) => void
    let busy = false
    let calls = 0
    bluetoothSdkMock.requestVersionInfo.mockImplementation(() => {
      if (busy) return Promise.reject(new Error("request_in_flight"))
      busy = true
      calls += 1
      if (calls === 1)
        return new Promise<typeof version>((resolve, reject) => {
          resolveOld = resolve
          rejectOld = reject
        }).finally(() => {
          busy = false
        })
      busy = false
      return Promise.resolve({...version, buildNumber: "302010070", appVersion: "3.2.1"})
    })
    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({versionCode: 302010070, versionName: "3.2.1", downloadUrl: "https://cdn/asg.apk"}),
    })) as unknown as typeof fetch
    const options = {fixClockBeforeCheck: false, waitForBesVersionMs: 0, waitForMtkVersionMs: 0}
    const oldCheck = checkCurrentGlassesForUpdate(options)
    emitBluetoothSdkEvent("default_device_changed", {device: pair("B")})
    const firstB = checkCurrentGlassesForUpdate(options)
    const secondB = checkCurrentGlassesForUpdate(options)
    expect(bluetoothSdkMock.requestVersionInfo).toHaveBeenCalledTimes(1)
    if (settlement === "resolve") resolveOld(version)
    else rejectOld(new Error("Old request timed out"))
    const [, one, two] = await Promise.all([oldCheck, firstB, secondB])
    expect(one.hasCheckCompleted).toBe(true)
    expect(two.hasCheckCompleted).toBe(true)
    expect(one.buildNumber).toBe("302010070")
    expect(bluetoothSdkMock.requestVersionInfo).toHaveBeenCalledTimes(2)
    expect(useGlassesStore.getState().appVersion).toBe("3.2.1")
    stopOtaDeviceSession()
  })

  it("abandons B while waiting for A when the phone switches again to C", async () => {
    stopOtaDeviceSession()
    const pair = (id: string) => ({id, model: "Mentra Live", name: id})
    ;(bluetoothSdkMock.getDefaultDevice as jest.Mock).mockResolvedValue(pair("A"))
    await startOtaDeviceSession()
    const version = {
      androidVersion: "12",
      firmwareVersion: "",
      besFirmwareVersion: "26.9.29.0",
      mtkFirmwareVersion: "20260923.0",
      buildNumber: "303000008",
      appVersion: "3.3.0",
      otaVersionUrl: "",
    }
    let resolveOld!: (value: typeof version) => void
    bluetoothSdkMock.requestVersionInfo
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveOld = resolve
        }),
      )
      .mockResolvedValueOnce({...version, buildNumber: "302010070", appVersion: "C"})
    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({versionCode: 302010070, versionName: "3.2.1", downloadUrl: "https://cdn/asg.apk"}),
    })) as unknown as typeof fetch
    const options = {fixClockBeforeCheck: false, waitForBesVersionMs: 0, waitForMtkVersionMs: 0}
    const a = checkCurrentGlassesForUpdate(options)
    emitBluetoothSdkEvent("default_device_changed", {device: pair("B")})
    const b = checkCurrentGlassesForUpdate(options)
    emitBluetoothSdkEvent("default_device_changed", {device: pair("C")})
    const c = checkCurrentGlassesForUpdate(options)
    resolveOld(version)
    const [, abandoned, current] = await Promise.all([a, b, c])
    expect(abandoned.skippedReason).toBe("disconnected")
    expect(current.hasCheckCompleted).toBe(true)
    expect(bluetoothSdkMock.requestVersionInfo).toHaveBeenCalledTimes(2)
    expect(useGlassesStore.getState().appVersion).toBe("C")
    stopOtaDeviceSession()
  })

  it("skips the check entirely when the mobile app has no embedded OTA manifest pin", async () => {
    delete process.env.EXPO_PUBLIC_ASG_OTA_VERSION_URL
    useGlassesStore.getState().setGlassesInfo({appVersion: "staging.20260731.022348.189fe56"})
    global.fetch = jest.fn() as unknown as typeof fetch

    const result = await checkCurrentGlassesForUpdate({
      refreshVersionInfo: false,
      fixClockBeforeCheck: false,
      waitForBesVersionMs: 0,
      waitForMtkVersionMs: 0,
    })

    expect(result.skippedReason).toBe("dev_build")
    expect(result.updateAvailable).toBe(false)
    // An unpinned phone build must not fetch or apply an automatic OTA manifest.
    expect(global.fetch).not.toHaveBeenCalled()
  })

  it("reports glasses held by a developer override as up to date, not as a development build", async () => {
    // A service app before 39 can't take the override's URL: the glasses are where the override took them.
    await useSettingsStore.getState().setSetting("super_mode", true, false)
    await useSettingsStore.getState().setSetting("ota_manifest_override_mentra_live", "https://ota.example/older-set.json", false)
    useGlassesStore.getState().setGlassesInfo({buildNumber: "36"})
    global.fetch = jest.fn() as unknown as typeof fetch

    const result = await checkCurrentGlassesForUpdate({
      refreshVersionInfo: false,
      fixClockBeforeCheck: false,
      waitForBesVersionMs: 0,
      waitForMtkVersionMs: 0,
    })

    expect(result.skippedReason).toBeUndefined()
    expect(result.hasCheckCompleted).toBe(true)
    expect(result.updateAvailable).toBe(false)
    expect(global.fetch).not.toHaveBeenCalled()
  })

  it("skips the check when the glasses run a sideloaded client package", async () => {
    useGlassesStore.getState().setGlassesInfo({
      buildNumber: "120",
      packageName: "com.mentra.asg_client.thirdparty",
    })
    global.fetch = jest.fn() as unknown as typeof fetch

    const result = await checkCurrentGlassesForUpdate({
      refreshVersionInfo: false,
      fixClockBeforeCheck: false,
      waitForBesVersionMs: 0,
      waitForMtkVersionMs: 0,
    })

    expect(result.skippedReason).toBe("unofficial_client")
    expect(result.packageName).toBe("com.mentra.asg_client.thirdparty")
    expect(result.updateAvailable).toBe(false)
    // Installing the manifest APK would replace a package this client is not, so the
    // manifest must not even be fetched: the prompt could never be satisfied.
    expect(global.fetch).not.toHaveBeenCalled()
  })

  it("refuses an unidentified pair, and a developer manifest URL does not bypass that", async () => {
    useGlassesStore.getState().setGlassesInfo({buildNumber: "120", deviceModel: ""})
    await useSettingsStore.getState().setSetting("super_mode", true, false)
    await useSettingsStore.getState().setSetting("ota_manifest_override_mentra_live", "https://ota.example/override.json", false)
    global.fetch = jest.fn() as unknown as typeof fetch

    const result = await checkCurrentGlassesForUpdate({
      refreshVersionInfo: false,
      fixClockBeforeCheck: false,
      waitForBesVersionMs: 0,
      waitForMtkVersionMs: 0,
    })

    expect(result.skippedReason).toBe("unsupported_model")
    expect(global.fetch).not.toHaveBeenCalled()
  })

  describe("Mentra Live 2", () => {
    const live2Glasses = {
      buildNumber: "1",
      deviceModel: "Mentra Live 2",
      packageName: "com.mentra.asg_client.thirdparty",
      mtkFirmwareVersion: "37814",
      besFirmwareVersion: "3.5.0.3036",
    }
    const fullOta = {
      end_firmware: "37863",
      url: "http://192.168.1.2:8080/ota-37863.zip",
      sha256: "c".repeat(64),
      size: 389581934,
      platform: "sw5100",
      device: "monaco_go",
      post_timestamp: 1796725470,
    }
    const besFirmware = {version: "3.6.0.4912", url: "http://192.168.1.2:8080/update_ota.bin", sha256: "7".repeat(64)}
    const options = {
      refreshVersionInfo: false,
      fixClockBeforeCheck: false,
      waitForBesVersionMs: 0,
      waitForMtkVersionMs: 0,
    }
    const serve = (manifest: unknown) =>
      jest.fn(() => Promise.resolve({ok: true, json: () => Promise.resolve(manifest)} as unknown as Response))

    beforeEach(() => {
      useGlassesStore.getState().setGlassesInfo(live2Glasses)
    })

    it("never installs a Mentra Live manifest: a pin that names no Live 2 manifest offers nothing", async () => {
      global.fetch = serve({
        apps: {"com.mentra.asg_client": {versionCode: 99}},
        mtk_full_ota: {...fullOta, platform: "mt6761"},
      }) as unknown as typeof fetch

      const result = await checkCurrentGlassesForUpdate(options)

      expect(result.skippedReason).toBe("dev_build")
      expect(result.updateAvailable).toBe(false)
      expect((global.fetch as unknown as jest.Mock).mock.calls.map((call) => call[0])).toEqual([
        "https://ota.example/app-pinned-version.json",
      ])
    })

    it("resolves the release's OTA index to Live 2's own manifest", async () => {
      const live2Url = "https://artifactscdn.example/releases/v1/mentra-live-2-ota-1.json"
      const live2 = {product: "mentra-live-2", sw5100_patches: [], sw5100_full_ota: fullOta, bes_firmware: besFirmware}
      const live2Bytes = new TextEncoder().encode(JSON.stringify(live2))
      const sha256 = require("node:crypto").createHash("sha256").update(live2Bytes).digest("hex")
      const files: Record<string, unknown> = {
        "https://ota.example/app-pinned-version.json": {
          releaseVersion: "1",
          mentra_live: {url: "https://artifactscdn.example/releases/v1/mentra-live-ota-1.json", sha256: "0".repeat(64)},
          mentra_live_2: {url: live2Url, sha256},
        },
        [live2Url]: live2,
      }
      global.fetch = jest.fn((url: string) =>
        Promise.resolve({
          ok: true,
          json: () => Promise.resolve(files[url]),
          arrayBuffer: () => Promise.resolve(live2Bytes.buffer),
        } as unknown as Response),
      ) as unknown as typeof fetch

      const result = await checkCurrentGlassesForUpdate(options)

      expect(result.manifestUrl).toBe(live2Url)
      expect(result.updateAvailable).toBe(true)
      expect(result.updates).toEqual(["mtk", "bes"])
      expect(result.mtkPatch).toEqual(fullOta)
    })

    it("offers the system and BES from a developer manifest, and no APK to Thundercomm's client", async () => {
      await useSettingsStore.getState().setSetting("super_mode", true, false)
      await useSettingsStore.getState().setSetting("ota_manifest_override_mentra_live_2", "http://192.168.1.2:8080/live2.json", false)
      global.fetch = serve({
        product: "mentra-live-2",
        apps: {"com.mentra.asg_client": {versionCode: 99}},
        sw5100_patches: [],
        sw5100_full_ota: fullOta,
        bes_firmware: besFirmware,
      }) as unknown as typeof fetch

      const result = await checkCurrentGlassesForUpdate(options)

      // Once to resolve it (not an index: Live 2's manifest itself), once for the check, then the
      // patch record from this build, which a newer build's downgrade would have published.
      expect((global.fetch as unknown as jest.Mock).mock.calls.map((call) => call[0])).toEqual([
        "http://192.168.1.2:8080/live2.json",
        "http://192.168.1.2:8080/live2.json",
        "https://firmwarecdn.mentraglass.com/live2/system/downgrades/37814_37863.json",
      ])
      expect(result.skippedReason).toBeUndefined()
      expect(result.updateAvailable).toBe(true)
      expect(result.updates).toEqual(["mtk", "bes"])
      expect(result.mtkPatch).toEqual(fullOta)
      expect(result.updateInfo?.besVersion).toBe("3.6.0.4912")
      expect(useGlassesStore.getState().otaUpdateAvailable?.updates).toEqual(["mtk", "bes"])
    })

    it("offers the stock client the pinned ASG APK, newer or older, beside a system update", async () => {
      await useSettingsStore.getState().setSetting("super_mode", true, false)
      await useSettingsStore.getState().setSetting("ota_manifest_override_mentra_live_2", "http://192.168.1.2:8080/live2.json", false)
      const manifest = (versionCode: number, system: string, bes: string) =>
        serve({
          product: "mentra-live-2",
          apps: {},
          sw5100_apps: {
            "com.mentra.asg_client": {versionCode, apkUrl: "http://192.168.1.2:8080/asg.apk", sha256: "a".repeat(64)},
          },
          sw5100_full_ota: {...fullOta, end_firmware: system},
          bes_firmware: {...besFirmware, version: bes},
        }) as unknown as typeof fetch
      useGlassesStore.getState().setGlassesInfo({buildNumber: "306000900", packageName: "com.mentra.asg_client"})

      // Client, system and BES: the client goes first, so that the system streams to one that takes it.
      global.fetch = manifest(306000950, "37863", "3.6.0.4912")
      expect((await checkCurrentGlassesForUpdate(options)).updates).toEqual(["apk", "mtk", "bes"])

      // BES and client: the phone installs the BES first, then the glasses the APK alone.
      global.fetch = manifest(306000950, "37814", "3.6.0.4912")
      expect((await checkCurrentGlassesForUpdate(options)).updates).toEqual(["apk", "bes"])

      // Client only.
      global.fetch = manifest(306000950, "37814", "3.5.0.3036")
      expect((await checkCurrentGlassesForUpdate(options)).updates).toEqual(["apk"])

      // A lower client: the manifest names it, so the glasses go down to it, installed and
      // required like any other client.
      global.fetch = manifest(306000800, "37814", "3.5.0.3036")
      const lower = await checkCurrentGlassesForUpdate(options)
      expect(lower.updates).toEqual(["apk"])
      expect(lower.isApkDowngrade).toBe(false)
      expect(lower.isRequired).toBe(true)
    })

    it("offers nothing once the glasses run the pinned build and BES", async () => {
      useGlassesStore.getState().setGlassesInfo({mtkFirmwareVersion: "37863", besFirmwareVersion: "3.6.0.4912"})
      await useSettingsStore.getState().setSetting("super_mode", true, false)
      await useSettingsStore.getState().setSetting("ota_manifest_override_mentra_live_2", "http://192.168.1.2:8080/live2.json", false)
      global.fetch = serve({
        product: "mentra-live-2",
        sw5100_full_ota: fullOta,
        bes_firmware: besFirmware,
      }) as unknown as typeof fetch

      const result = await checkCurrentGlassesForUpdate(options)

      expect(result.hasCheckCompleted).toBe(true)
      expect(result.updateAvailable).toBe(false)
      expect(result.updates).toEqual([])
    })

    it("offers nothing and fails the check while the glasses have not proven their BES", async () => {
      useGlassesStore.getState().setGlassesInfo({besFirmwareVersion: ""})
      await useSettingsStore.getState().setSetting("super_mode", true, false)
      await useSettingsStore.getState().setSetting("ota_manifest_override_mentra_live_2", "http://192.168.1.2:8080/live2.json", false)
      global.fetch = serve({product: "mentra-live-2", sw5100_full_ota: fullOta, bes_firmware: besFirmware}) as unknown as typeof fetch

      const result = await checkCurrentGlassesForUpdate({...options, waitForBesVersionMs: 5000})

      expect(result.hasCheckCompleted).toBe(false)
      expect(result.checkFailureReason).toBe("bes_version")
      expect(result.updates).toEqual([])
      expect(useGlassesStore.getState().otaUpdateAvailable).toBeNull()
    })

    it("fails the check on a manifest BES without a version", async () => {
      await useSettingsStore.getState().setSetting("super_mode", true, false)
      await useSettingsStore.getState().setSetting("ota_manifest_override_mentra_live_2", "http://192.168.1.2:8080/live2.json", false)
      global.fetch = serve({
        product: "mentra-live-2",
        sw5100_full_ota: fullOta,
        bes_firmware: {...besFirmware, version: ""},
      }) as unknown as typeof fetch

      const result = await checkCurrentGlassesForUpdate(options)

      expect(result.hasCheckCompleted).toBe(false)
      expect(result.checkFailureReason).toBe("pin_unavailable")
      expect(result.updates).toEqual([])
    })

    it("refuses a K900 paired as Live 2 that reports a Live 1 MTK date, before any fetch", async () => {
      useGlassesStore.getState().setGlassesInfo({deviceModel: "K900", mtkFirmwareVersion: "20260418"})
      await useSettingsStore.getState().setSetting("default_wearable", "Mentra Live 2", false)
      await useSettingsStore.getState().setSetting("super_mode", true, false)
      await useSettingsStore.getState().setSetting("ota_manifest_override_mentra_live_2", "http://192.168.1.2:8080/live2.json", false)
      global.fetch = jest.fn() as unknown as typeof fetch

      const result = await checkCurrentGlassesForUpdate(options)

      expect(result.skippedReason).toBe("unsupported_model")
      expect(result.updateAvailable).toBe(false)
      expect(global.fetch).not.toHaveBeenCalled()
      expect(useGlassesStore.getState().otaUpdateAvailable).toBeNull()
    })
  })

  it("keeps offering Mentra Live 1 its MTK patch (unchanged path)", async () => {
    useGlassesStore.getState().setGlassesInfo({buildNumber: "40", deviceModel: "Mentra Live"})
    const patch = {start_firmware: "20260101", end_firmware: "20260908.10", url: "https://cdn/delta.zip"}
    global.fetch = jest.fn(() =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            apps: {"com.mentra.asg_client": {versionCode: 40}},
            mtk_patches: [patch],
            sw5100_full_ota: {end_firmware: "306000181", url: "https://cdn/sw.zip", sha256: "a".repeat(64), size: 1},
          }),
      } as unknown as Response),
    ) as unknown as typeof fetch

    const result = await checkCurrentGlassesForUpdate({
      refreshVersionInfo: false,
      fixClockBeforeCheck: false,
      waitForBesVersionMs: 0,
      waitForMtkVersionMs: 0,
    })

    expect(result.skippedReason).toBeUndefined()
    expect(result.updates).toContain("mtk")
    expect(result.mtkPatch?.url).toBe(patch.url)
    // Live 2's SW5100 keys are never read for Live 1.
    expect(result.mtkPatch?.end_firmware).toBe("20260908.10")
  })

  it("checks normally when the glasses report the stock client package", async () => {
    useGlassesStore.getState().setGlassesInfo({buildNumber: "40", packageName: "com.mentra.asg_client"})
    global.fetch = jest.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({apps: {"com.mentra.asg_client": {versionCode: 10}}}),
      } as unknown as Response),
    ) as unknown as typeof fetch

    const result = await checkCurrentGlassesForUpdate({
      refreshVersionInfo: false,
      fixClockBeforeCheck: false,
      waitForBesVersionMs: 0,
      waitForMtkVersionMs: 0,
    })

    expect(result.skippedReason).toBeUndefined()
    expect(result.hasCheckCompleted).toBe(true)
  })

  it("checks normally when the glasses predate the package_name field", async () => {
    // Fielded glasses report no package_name at all; they must keep getting OTA.
    useGlassesStore.getState().setGlassesInfo({buildNumber: "40"})
    global.fetch = jest.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({apps: {"com.mentra.asg_client": {versionCode: 10}}}),
      } as unknown as Response),
    ) as unknown as typeof fetch

    const result = await checkCurrentGlassesForUpdate({
      refreshVersionInfo: false,
      fixClockBeforeCheck: false,
      waitForBesVersionMs: 0,
      waitForMtkVersionMs: 0,
    })

    expect(result.skippedReason).toBeUndefined()
    expect(result.hasCheckCompleted).toBe(true)
  })

  it("keeps identity paired with the build number across a disconnect", async () => {
    // Regression: clearing packageName on disconnect while buildNumber survived left a stale
    // sideloaded build paired with a blank package. A blank package reads as stock, so the
    // reconnect would compare the leftover sideloaded build to the stock pin and prompt forever
    // — the original loop. Identity may only be cleared together with the build number, which
    // the native session boundary does atomically.
    useGlassesStore.getState().setGlassesInfo({
      buildNumber: "120",
      packageName: "com.mentra.asg_client.thirdparty",
    })
    useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
    expect(useGlassesStore.getState().packageName).toBe("com.mentra.asg_client.thirdparty")
    expect(useGlassesStore.getState().buildNumber).toBe("120")

    // Reconnect before version_info_1 lands: stale build + stale identity is fail-closed.
    useGlassesStore.getState().setGlassesInfo({connection: {state: "connected", fullyBooted: true}})
    global.fetch = jest.fn() as unknown as typeof fetch
    const stale = await checkCurrentGlassesForUpdate({
      refreshVersionInfo: false,
      fixClockBeforeCheck: false,
      waitForBesVersionMs: 0,
      waitForMtkVersionMs: 0,
    })
    expect(stale.skippedReason).toBe("unofficial_client")
    expect(global.fetch).not.toHaveBeenCalled()

    // The native boundary clears both together, so the next session starts clean.
    useGlassesStore.getState().setGlassesInfo({buildNumber: "", packageName: ""})
    useGlassesStore.getState().setGlassesInfo({
      connection: {state: "connected", fullyBooted: true},
      buildNumber: "40",
    })
    global.fetch = jest.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({apps: {"com.mentra.asg_client": {versionCode: 10}}}),
      } as unknown as Response),
    ) as unknown as typeof fetch

    const result = await checkCurrentGlassesForUpdate({
      refreshVersionInfo: false,
      fixClockBeforeCheck: false,
      waitForBesVersionMs: 0,
      waitForMtkVersionMs: 0,
    })

    expect(result.skippedReason).toBeUndefined()
    expect(result.hasCheckCompleted).toBe(true)
  })

  it("keeps a known package when a version_info response omits the field", async () => {
    // requestVersionInfo() resolves from ANY version_info chunk, and only chunk 1 carries
    // package_name. The bridges therefore omit the key unless it is known; if they emitted ""
    // instead, the raw-spread apply below would blank a known identity, and a blank package
    // reads as stock — failing OPEN on the exact client the guard just identified.
    useGlassesStore.getState().setGlassesInfo({
      buildNumber: "120",
      packageName: "com.mentra.asg_client.thirdparty",
    })

    const chunkWithoutIdentity = await bluetoothSdkMock.requestVersionInfo()
    // The omission is the contract under test, not an accident of the fixture.
    expect(Object.prototype.hasOwnProperty.call(chunkWithoutIdentity, "packageName")).toBe(false)
    useGlassesStore.getState().setGlassesInfo(chunkWithoutIdentity)

    expect(useGlassesStore.getState().packageName).toBe("com.mentra.asg_client.thirdparty")

    // That same apply does blank buildNumber, which is pre-existing behaviour for every field
    // the responding chunk omits and is out of scope here; restore it so the guard is reached.
    useGlassesStore.getState().setGlassesInfo({buildNumber: "120"})

    global.fetch = jest.fn() as unknown as typeof fetch
    const result = await checkCurrentGlassesForUpdate({
      refreshVersionInfo: false,
      fixClockBeforeCheck: false,
      waitForBesVersionMs: 0,
      waitForMtkVersionMs: 0,
    })

    expect(result.skippedReason).toBe("unofficial_client")
    expect(global.fetch).not.toHaveBeenCalled()
  })

  it("allows a pinned mobile build regardless of the ASG app version", async () => {
    useGlassesStore.getState().setGlassesInfo({appVersion: "49076573-dev", buildNumber: "40"})
    global.fetch = jest.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({apps: {"com.mentra.asg_client": {versionCode: 10}}}),
      } as unknown as Response),
    ) as unknown as typeof fetch

    const result = await checkCurrentGlassesForUpdate({
      refreshVersionInfo: false,
      fixClockBeforeCheck: false,
      waitForBesVersionMs: 0,
      waitForMtkVersionMs: 0,
    })

    expect(result.skippedReason).toBeUndefined()
    expect(result.hasCheckCompleted).toBe(true)
    expect(global.fetch).toHaveBeenCalledWith("https://ota.example/app-pinned-version.json")
  })

  it("allows an explicit super-mode manifest override from an unpinned mobile build", async () => {
    delete process.env.EXPO_PUBLIC_ASG_OTA_VERSION_URL
    useGlassesStore.getState().setGlassesInfo({buildNumber: "40"})
    useSettingsStore.setState((state) => ({
      settings: {
        ...state.settings,
        [SETTINGS.super_mode.key]: true,
        [SETTINGS.ota_manifest_override_mentra_live.key]: "https://ota.example/manual-version.json",
      },
    }))
    global.fetch = jest.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({apps: {"com.mentra.asg_client": {versionCode: 40}}}),
      } as unknown as Response),
    ) as unknown as typeof fetch

    const result = await checkCurrentGlassesForUpdate({
      refreshVersionInfo: false,
      fixClockBeforeCheck: false,
      waitForBesVersionMs: 0,
      waitForMtkVersionMs: 0,
    })

    expect(result.skippedReason).toBeUndefined()
    expect(result.hasCheckCompleted).toBe(true)
    expect(global.fetch).toHaveBeenCalledWith("https://ota.example/manual-version.json")
  })

  it("reports a failed check (never up-to-date) for a zeroed pin on modern glasses", async () => {
    useGlassesStore.getState().setGlassesInfo({buildNumber: "49076573"})
    global.fetch = jest.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({apps: {"com.mentra.asg_client": {versionCode: 0}}}),
      } as unknown as Response),
    ) as unknown as typeof fetch

    const result = await checkCurrentGlassesForUpdate({
      refreshVersionInfo: false,
      fixClockBeforeCheck: false,
      waitForBesVersionMs: 0,
      waitForMtkVersionMs: 0,
    })

    expect(result.hasCheckCompleted).toBe(false)
    expect(result.updateAvailable).toBe(false)
    expect(result.checkFailureReason).toBe("pin_unavailable")
  })

  it("classifies a 404 pin as pin_unavailable and a network error as network", async () => {
    const check = () =>
      checkCurrentGlassesForUpdate({
        refreshVersionInfo: false,
        fixClockBeforeCheck: false,
        waitForBesVersionMs: 0,
        waitForMtkVersionMs: 0,
      })

    global.fetch = jest.fn(() =>
      Promise.resolve({ok: false, status: 404} as unknown as Response),
    ) as unknown as typeof fetch
    let result = await check()
    expect(result.hasCheckCompleted).toBe(false)
    expect(result.checkFailureReason).toBe("pin_unavailable")

    global.fetch = jest.fn(() => Promise.reject(new Error("offline"))) as unknown as typeof fetch
    result = await check()
    expect(result.hasCheckCompleted).toBe(false)
    expect(result.checkFailureReason).toBe("network")

    global.fetch = jest.fn(() =>
      Promise.resolve({ok: false, status: 503} as unknown as Response),
    ) as unknown as typeof fetch
    result = await check()
    expect(result.checkFailureReason).toBe("network")
  })

  it("keeps a handled network check failure out of the error console", async () => {
    const consoleError = jest.spyOn(console, "error").mockImplementation(() => {})
    const consoleWarn = jest.spyOn(console, "warn").mockImplementation(() => {})
    global.fetch = jest.fn(() => Promise.reject(new Error("network switching"))) as unknown as typeof fetch

    const result = await checkCurrentGlassesForUpdate({
      refreshVersionInfo: false,
      fixClockBeforeCheck: false,
      waitForBesVersionMs: 0,
      waitForMtkVersionMs: 0,
    })

    expect(result.hasCheckCompleted).toBe(false)
    expect(result.checkFailureReason).toBe("network")
    expect(consoleWarn).toHaveBeenCalledWith("OTA: Error fetching version info:", expect.any(Error))
    expect(consoleError).not.toHaveBeenCalled()
    consoleError.mockRestore()
    consoleWarn.mockRestore()
  })

  it("skips (missing_build) for an unparseable or zero glasses build number", async () => {
    useGlassesStore.getState().setGlassesInfo({buildNumber: "0"})
    global.fetch = jest.fn() as unknown as typeof fetch

    const result = await checkCurrentGlassesForUpdate({
      refreshVersionInfo: false,
      fixClockBeforeCheck: false,
      waitForBesVersionMs: 0,
      waitForMtkVersionMs: 0,
    })

    expect(result.skippedReason).toBe("missing_build")
    expect(global.fetch).not.toHaveBeenCalled()
  })

  it("projects the explicit version response after an APK check clears Engine's cached build", async () => {
    useGlassesStore.getState().setGlassesInfo({buildNumber: ""})
    bluetoothSdkMock.requestVersionInfo.mockResolvedValueOnce({
      androidVersion: "13",
      firmwareVersion: "firmware",
      besFirmwareVersion: "17.26.1.14",
      mtkFirmwareVersion: "20260101",
      buildNumber: "10",
      otaVersionUrl: "https://ota.example/version.json",
      appVersion: "10.0",
    })
    global.fetch = jest.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({apps: {"com.mentra.asg_client": {versionCode: 10}}}),
      } as unknown as Response),
    ) as unknown as typeof fetch

    const result = await checkCurrentGlassesForUpdate({
      fixClockBeforeCheck: false,
      waitForBuildNumberMs: 100,
      waitForBesVersionMs: 0,
      waitForMtkVersionMs: 0,
    })

    expect(result.skippedReason).toBeUndefined()
    expect(result.hasCheckCompleted).toBe(true)
    expect(useGlassesStore.getState().buildNumber).toBe("10")
  })

  describe("post-reboot verification", () => {
    const freshVersions = {
      androidVersion: "11",
      firmwareVersion: "",
      besFirmwareVersion: "17.26.7.9",
      mtkFirmwareVersion: "MentraLive_20260709",
      buildNumber: "39",
      otaVersionUrl: "https://ota.example/legacy.json",
      appVersion: "39.0",
    }
    const releaseManifest = {
      releaseVersion: "3.1.1",
      apps: {"com.mentra.asg_client": {versionCode: 301010001, versionName: "3.1.1"}},
      bes_firmware: {version: "26.9.4.1", url: "https://ota.example/bes.bin"},
    }
    const options = {
      fixClockBeforeCheck: false,
      waitForBesVersionMs: 0,
      waitForMtkVersionMs: 0,
      waitForLegacyMigrationMs: 120_000,
    }

    beforeEach(() => jest.useFakeTimers())
    afterEach(() => jest.useRealTimers())

    it("awaits one shared fresh response before comparing cached versions", async () => {
      useGlassesStore.getState().setGlassesInfo({buildNumber: "36", appVersion: "3.2.1"})
      let resolveVersions!: (value: typeof freshVersions) => void
      bluetoothSdkMock.requestVersionInfo.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveVersions = resolve
          }),
      )
      global.fetch = jest.fn(
        async () => ({ok: true, json: async () => releaseManifest}) as Response,
      ) as unknown as typeof fetch

      const first = checkCurrentGlassesForUpdate(options)
      const second = checkCurrentGlassesForUpdate(options)
      await jest.advanceTimersByTimeAsync(0)
      expect(global.fetch).not.toHaveBeenCalled()
      expect(bluetoothSdkMock.requestVersionInfo).toHaveBeenCalledTimes(1)

      resolveVersions(freshVersions)
      const results = await Promise.all([first, second])
      for (const result of results) {
        expect(result).toMatchObject({buildNumber: "39", updates: ["apk", "bes"], hasCheckCompleted: true})
      }
      expect(useGlassesStore.getState().appVersion).toBe("39.0")
      expect(global.fetch).toHaveBeenCalledWith("https://ota.example/app-pinned-version.json")
    })

    it("does not declare cached versions up to date when the fresh request fails", async () => {
      bluetoothSdkMock.requestVersionInfo.mockRejectedValueOnce(new Error("request_timeout"))
      global.fetch = jest.fn() as unknown as typeof fetch
      const result = await checkCurrentGlassesForUpdate(options)
      expect(result).toMatchObject({hasCheckCompleted: false, checkFailureReason: "version_info"})
      expect(global.fetch).not.toHaveBeenCalled()
    })

    // How Expo rejects a native CodedException: the native code becomes error.code. Without it,
    // as before the bridge passed the code on, the rejection arrives as ERR_UNEXPECTED.
    const rejected = (code: string) =>
      Object.assign(
        new Error(
          "Call to function 'BluetoothSdk.requestVersionInfo' has been rejected.\n→ Caused by: version info request timed out waiting for glasses response.",
        ),
        {code},
      )
    const timeout = () => rejected("request_timeout")

    it("does not ask again for a failure that is not a missed deadline", async () => {
      bluetoothSdkMock.requestVersionInfo.mockRejectedValueOnce(rejected("ERR_UNEXPECTED"))
      global.fetch = jest.fn() as unknown as typeof fetch
      const result = await checkCurrentGlassesForUpdate(options)
      expect(bluetoothSdkMock.requestVersionInfo).toHaveBeenCalledTimes(1)
      expect(result).toMatchObject({hasCheckCompleted: false, checkFailureReason: "version_info"})
    })

    it("asks the connected glasses again when their version reply misses the deadline", async () => {
      bluetoothSdkMock.requestVersionInfo.mockRejectedValueOnce(timeout()).mockResolvedValueOnce(freshVersions)
      global.fetch = jest.fn(
        async () => ({ok: true, json: async () => releaseManifest}) as Response,
      ) as unknown as typeof fetch
      const result = await checkCurrentGlassesForUpdate(options)
      expect(bluetoothSdkMock.requestVersionInfo).toHaveBeenCalledTimes(2)
      expect(result).toMatchObject({buildNumber: "39", hasCheckCompleted: true})
    })

    it("reports the versions unreadable after a second missed deadline", async () => {
      bluetoothSdkMock.requestVersionInfo.mockRejectedValueOnce(timeout()).mockRejectedValueOnce(timeout())
      global.fetch = jest.fn() as unknown as typeof fetch
      const result = await checkCurrentGlassesForUpdate(options)
      expect(bluetoothSdkMock.requestVersionInfo).toHaveBeenCalledTimes(2)
      expect(result).toMatchObject({hasCheckCompleted: false, checkFailureReason: "version_info"})
      expect(global.fetch).not.toHaveBeenCalled()
    })

    it("does not ask again once the glasses disconnected", async () => {
      bluetoothSdkMock.requestVersionInfo.mockImplementationOnce(async () => {
        useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"}})
        throw timeout()
      })
      global.fetch = jest.fn() as unknown as typeof fetch
      const result = await checkCurrentGlassesForUpdate(options)
      expect(bluetoothSdkMock.requestVersionInfo).toHaveBeenCalledTimes(1)
      expect(result.hasCheckCompleted).toBe(false)
    })

    it.each([false, true])("waits for the release pin with a pending MTK reboot: %s", async (pendingMtkReboot) => {
      const legacyVersions = {
        ...freshVersions,
        buildNumber: "37",
        appVersion: "37.0",
        mtkFirmwareVersion: pendingMtkReboot ? "MentraLive_20260418" : freshVersions.mtkFirmwareVersion,
      }
      useGlassesStore.getState().setGlassesInfo(legacyVersions)
      useGlassesStore.getState().setMtkUpdatedThisSession(pendingMtkReboot)
      bluetoothSdkMock.requestVersionInfo.mockResolvedValueOnce(legacyVersions).mockResolvedValueOnce(freshVersions)
      global.fetch = jest.fn(
        async (url) =>
          ({
            ok: true,
            json: async () =>
              url === "https://ota.example/legacy.json"
                ? {
                    apps: {"com.mentra.asg_client": {versionCode: 37, versionName: "37.0"}},
                    mtk_patches: [
                      {
                        start_firmware: "MentraLive_20260418",
                        end_firmware: freshVersions.mtkFirmwareVersion,
                        url: "https://ota.example/mtk.zip",
                      },
                    ],
                  }
                : releaseManifest,
          }) as Response,
      ) as unknown as typeof fetch
      let settled = false
      const pending = checkCurrentGlassesForUpdate(options).then((result) => {
        settled = true
        return result
      })

      await jest.advanceTimersByTimeAsync(7_000)
      expect(settled).toBe(false)
      expect(global.fetch).toHaveBeenCalledTimes(1)
      useGlassesStore.getState().setMtkUpdatedThisSession(false)
      useGlassesStore.getState().setGlassesInfo({buildNumber: "39", appVersion: "39.0"})
      const result = await pending
      expect(result).toMatchObject({
        hasCheckCompleted: true,
        updateAvailable: true,
        buildNumber: "39",
        manifestUrl: "https://ota.example/app-pinned-version.json",
        updates: ["apk", "bes"],
      })
      expect(bluetoothSdkMock.requestVersionInfo).toHaveBeenCalledTimes(2)
    })

    it("fails verification if legacy rescue never hands off, instead of reporting completion", async () => {
      bluetoothSdkMock.requestVersionInfo.mockResolvedValueOnce({
        ...freshVersions,
        buildNumber: "37",
        appVersion: "37.0",
      })
      global.fetch = jest.fn(
        async () =>
          ({
            ok: true,
            json: async () => ({apps: {"com.mentra.asg_client": {versionCode: 37, versionName: "37.0"}}}),
          }) as Response,
      ) as unknown as typeof fetch
      const pending = checkCurrentGlassesForUpdate(options)
      await jest.advanceTimersByTimeAsync(120_000)
      expect(await pending).toMatchObject({hasCheckCompleted: false, checkFailureReason: "version_info"})
      expect(global.fetch).toHaveBeenCalledTimes(1)
    })

    it("does not accept a legacy response as final verification after a modern build was observed", async () => {
      const legacyVersions = {...freshVersions, buildNumber: "37", appVersion: "37.0"}
      bluetoothSdkMock.requestVersionInfo.mockResolvedValueOnce(legacyVersions).mockResolvedValueOnce(legacyVersions)
      global.fetch = jest.fn(
        async () =>
          ({
            ok: true,
            json: async () => ({apps: {"com.mentra.asg_client": {versionCode: 37, versionName: "37.0"}}}),
          }) as Response,
      ) as unknown as typeof fetch
      const pending = checkCurrentGlassesForUpdate(options)
      await jest.advanceTimersByTimeAsync(0)
      useGlassesStore.getState().setGlassesInfo({buildNumber: "39", appVersion: "39.0"})
      expect(await pending).toMatchObject({hasCheckCompleted: false, checkFailureReason: "version_info"})
    })
  })

  it.each([
    [36, true],
    [51518114, true],
    [100000095, false],
  ])("offers a downgrade to any lower pin, target %i", async (versionCode, available) => {
    useGlassesStore.getState().setGlassesInfo({buildNumber: "100000095"})
    global.fetch = jest.fn(
      async () =>
        ({
          ok: true,
          json: async () => ({apps: {"com.mentra.asg_client": {versionCode}}}),
        }) as Response,
    ) as unknown as typeof fetch

    const result = await checkCurrentGlassesForUpdate({
      refreshVersionInfo: false,
      fixClockBeforeCheck: false,
      waitForBesVersionMs: 0,
      waitForMtkVersionMs: 0,
    })
    expect(result.updateAvailable).toBe(available)
    expect(result.isApkDowngrade).toBe(available)
    expect(useGlassesStore.getState().otaUpdateAvailable?.isDowngrade ?? false).toBe(available)
  })

  it("downgrades default to skippable; explicit isRequired forces them", async () => {
    const check = () =>
      checkCurrentGlassesForUpdate({
        refreshVersionInfo: false,
        fixClockBeforeCheck: false,
        waitForBesVersionMs: 0,
        waitForMtkVersionMs: 0,
      })
    const manifestWith = (extra: object) => ({
      apps: {
        "com.mentra.asg_client": {
          versionCode: 9,
          versionName: "9",
          downloadUrl: "u",
          apkSize: 1,
          sha256: "s",
          releaseNotes: "",
          ...extra,
        },
      },
    })

    // Glasses newer than the pin -> downgrade; absent isRequired -> skippable.
    global.fetch = jest.fn(() =>
      Promise.resolve({ok: true, json: () => Promise.resolve(manifestWith({}))} as unknown as Response),
    ) as unknown as typeof fetch
    let result = await check()
    expect(result.isApkDowngrade).toBe(true)
    expect(result.isRequired).toBe(false)

    // Explicit isRequired: true is the escape hatch and forces the downgrade.
    global.fetch = jest.fn(() =>
      Promise.resolve({ok: true, json: () => Promise.resolve(manifestWith({isRequired: true}))} as unknown as Response),
    ) as unknown as typeof fetch
    result = await check()
    expect(result.isRequired).toBe(true)

    // Upgrades keep the historical forced default when isRequired is absent.
    global.fetch = jest.fn(() =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            apps: {
              "com.mentra.asg_client": {
                versionCode: 999999,
                versionName: "n",
                downloadUrl: "u",
                apkSize: 1,
                sha256: "s",
                releaseNotes: "",
              },
            },
          }),
      } as unknown as Response),
    ) as unknown as typeof fetch
    result = await check()
    expect(result.isApkDowngrade).toBe(false)
    expect(result.isRequired).toBe(true)
  })

  it("moves BES to the manifest's version whenever it differs, with a downgrade or an upgrade", async () => {
    const manifest = (versionCode: number) => ({
      apps: {
        "com.mentra.asg_client": {
          versionCode,
          versionName: String(versionCode),
          downloadUrl: "u",
          apkSize: 1,
          sha256: "s",
          releaseNotes: "",
        },
      },
      bes_firmware: {version: "17.26.1.13", url: "https://ota.example/bes.bin"},
    })
    const check = (versionCode: number) => {
      global.fetch = jest.fn(() =>
        Promise.resolve({ok: true, json: () => Promise.resolve(manifest(versionCode))} as unknown as Response),
      ) as unknown as typeof fetch
      return checkCurrentGlassesForUpdate({
        refreshVersionInfo: false,
        fixClockBeforeCheck: false,
        waitForBesVersionMs: 0,
        waitForMtkVersionMs: 0,
      })
    }

    // Glasses on build 10 with BES 17.26.1.14; the pin is build 9 with an older BES.
    let result = await check(9)
    expect(result.isApkDowngrade).toBe(true)
    expect(result.updates).toEqual(["apk", "bes"])
    expect(useGlassesStore.getState().otaUpdateAvailable).toEqual(
      expect.objectContaining({isDowngrade: true, updates: ["apk", "bes"], besVersion: "17.26.1.13"}),
    )

    // The same older BES is offered with an upgrade too.
    result = await check(11)
    expect(result.isApkDowngrade).toBe(false)
    expect(result.updates).toEqual(["apk", "bes"])
  })

  it("checks the current glasses and writes the available OTA snapshot", async () => {
    global.fetch = jest.fn(() =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            releaseVersion: "3.1.0-beta.3",
            apps: {
              "com.mentra.asg_client": {
                versionCode: 11,
                versionName: "11",
                downloadUrl: "https://ota.example/app.apk",
                apkSize: 1,
                sha256: "abc",
                releaseNotes: "test",
                isRequired: false,
              },
            },
            mtk_patches: [
              {
                start_firmware: "MentraLive_20260101",
                end_firmware: "MentraLive_20260201",
                url: "https://ota.example/mtk.zip",
              },
            ],
            bes_firmware: {
              version: "17.26.1.15",
              url: "https://ota.example/bes.bin",
            },
          }),
      } as unknown as Response),
    ) as unknown as typeof fetch

    const result = await checkCurrentGlassesForUpdate({
      refreshVersionInfo: false,
      fixClockBeforeCheck: false,
      waitForBesVersionMs: 0,
      waitForMtkVersionMs: 0,
    })

    expect(global.fetch).toHaveBeenCalledWith("https://ota.example/version.json")
    expect(result).toEqual(
      expect.objectContaining({
        hasCheckCompleted: true,
        updateAvailable: true,
        isRequired: false,
        releaseVersion: "3.1.0-beta.3",
        updates: ["apk", "mtk", "bes"],
      }),
    )
    expect(useGlassesStore.getState().otaUpdateAvailable).toEqual(
      expect.objectContaining({
        available: true,
        versionCode: 11,
        versionName: "11",
        updates: ["apk", "mtk", "bes"],
        besVersion: "17.26.1.15",
      }),
    )
  })

  it("filters MTK from the written update info after MTK already updated this session", async () => {
    useGlassesStore.getState().setMtkUpdatedThisSession(true)
    global.fetch = jest.fn(() =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            mtk_patches: [
              {
                start_firmware: "MentraLive_20260101",
                end_firmware: "MentraLive_20260201",
                url: "https://ota.example/mtk.zip",
              },
            ],
          }),
      } as unknown as Response),
    ) as unknown as typeof fetch

    const result = await checkCurrentGlassesForUpdate({
      refreshVersionInfo: false,
      fixClockBeforeCheck: false,
      waitForBesVersionMs: 0,
      waitForMtkVersionMs: 0,
    })

    expect(result.updateAvailable).toBe(false)
    expect(result.updates).toEqual([])
    expect(useGlassesStore.getState().otaUpdateAvailable).toBeNull()
  })
})
