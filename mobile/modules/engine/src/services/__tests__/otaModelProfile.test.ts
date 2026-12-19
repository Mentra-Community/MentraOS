import {describe, expect, test} from "bun:test"

import {DeviceTypes} from "../../types/enums"
import {HARDWARE_CAPABILITIES, getModelCapabilities, mentraLive, mentraLive2} from "../../types/hardware"
import {isLive2SystemVersion, selectLive2SystemUpdate} from "../mtkUpdate"
import {getOtaModelProfile, hotspotOtaVersionFor, isPhoneOtaProfile} from "../otaModelProfile"
import type {VersionJson} from "../OtaUpdateCheckService"

describe("getOtaModelProfile", () => {
  test.each(["Mentra Live", " mentra live "])("installs Live 1 packages only for a positive Mentra Live identity (%p)", (model) => {
    expect(getOtaModelProfile(model)).toBe("live1_mtk")
    expect(getOtaModelProfile(model, "Mentra Live")).toBe("live1_mtk")
  })

  test.each(["", "K900", "K900PlusV2", "Even Realities G1", null, undefined])(
    "refuses an identity that is not positively Mentra Live (%p)",
    (model) => {
      expect(getOtaModelProfile(model)).toBe("unsupported")
    },
  )

  test.each(["Mentra Live 2", " mentra live 2 "])("gives Live 2 (%p) its own profile, never Live 1 packages", (model) => {
    expect(getOtaModelProfile(model)).toBe("live2_sw5100")
  })

  test("uses the paired model when the glasses only report the shared K900 board name", () => {
    expect(getOtaModelProfile("K900", "Mentra Live 2")).toBe("live2_sw5100")
    expect(getOtaModelProfile("K900", "Mentra Live")).toBe("live1_mtk")
    expect(getOtaModelProfile("K900")).toBe("unsupported")
  })

  test("refuses a conflict between Mentra Live and Mentra Live 2", () => {
    expect(getOtaModelProfile("Mentra Live", "Mentra Live 2")).toBe("unsupported")
    expect(getOtaModelProfile("Mentra Live 2", "Mentra Live")).toBe("unsupported")
  })

  test("lets the phone run OTA for Live 1 and Live 2 only", () => {
    expect(isPhoneOtaProfile("live1_mtk")).toBe(true)
    expect(isPhoneOtaProfile("live2_sw5100")).toBe(true)
    expect(isPhoneOtaProfile("unsupported")).toBe(false)
  })
})

describe("Live 2 system version", () => {
  test.each(["37814", "37863", "eng.build.1"])("accepts a build incremental (%p)", (version) => {
    expect(isLive2SystemVersion(version)).toBe(true)
  })

  test.each(["20260418", "MentraLive_20260418", "20260418.1", "", null, undefined, "bad version"])(
    "rejects a Live 1 date or an unusable value (%p)",
    (version) => {
      expect(isLive2SystemVersion(version)).toBe(false)
    },
  )
})

describe("selectLive2SystemUpdate", () => {
  const full = {end_firmware: "37863", url: "http://mac:8080/ota-37863.zip", sha256: "c".repeat(64), size: 389581934}
  const missing = async (): Promise<unknown> => {
    throw new Error("HTTP 404")
  }

  test("selects the full OTA when the glasses run another build, older or newer", async () => {
    expect(await selectLive2SystemUpdate({sw5100_full_ota: full}, "37814", missing)).toBe(full)
    expect(await selectLive2SystemUpdate({sw5100_full_ota: full}, "37900", missing)).toBe(full)
  })

  test("prefers a patch from exactly the glasses' build", async () => {
    const patch = {start_firmware: "37814", end_firmware: "37863", url: "http://mac:8080/p.zip"}
    const other = {start_firmware: "37700", end_firmware: "37863", url: "http://mac:8080/q.zip"}
    expect(await selectLive2SystemUpdate({sw5100_patches: [other, patch], sw5100_full_ota: full}, "37814", missing)).toBe(patch)
  })

  test("takes a published downgrade patch from the glasses' newer build", async () => {
    const record = {start_firmware: "37900", end_firmware: "37863", url: "https://cdn/d.zip", sha256: "d".repeat(64), size: 9}
    const manifest: VersionJson = {sw5100_full_ota: full}
    const urls: string[] = []
    const fetchRecord = async (url: string) => {
      urls.push(url)
      return record
    }
    expect(await selectLive2SystemUpdate(manifest, "37900", fetchRecord)).toEqual(record)
    expect(urls).toEqual(["https://firmwarecdn.mentraglass.com/live2/system/downgrades/37900_37863.json"])
    expect(manifest.sw5100_downgrade_patches).toEqual([record])
  })

  test("a manifest of patches alone pins the build they end at, and offers nothing from another", async () => {
    const patch = {start_firmware: "306000661", end_firmware: "306000669", url: "qc://p", sha256: "e".repeat(64), size: 793103}
    expect(await selectLive2SystemUpdate({sw5100_patches: [patch]}, "306000661", null)).toBe(patch)
    expect(await selectLive2SystemUpdate({sw5100_patches: [patch]}, "306000445", null)).toBeNull()
    expect(await selectLive2SystemUpdate({sw5100_patches: [patch]}, "306000669", null)).toBeNull()
    const elsewhere = {...patch, start_firmware: "306000445", end_firmware: "306000670"}
    expect(await selectLive2SystemUpdate({sw5100_patches: [patch, elsewhere]}, "306000661", null)).toBeNull()
  })

  test("offers nothing on the pinned build, on a Live 1 date, or without a package", async () => {
    expect(await selectLive2SystemUpdate({sw5100_full_ota: full}, "37863", missing)).toBeNull()
    expect(await selectLive2SystemUpdate({sw5100_full_ota: full}, "20260418", missing)).toBeNull()
    expect(await selectLive2SystemUpdate({} as VersionJson, "37814", missing)).toBeNull()
    expect(await selectLive2SystemUpdate(undefined, "37814", missing)).toBeNull()
  })
})

describe("Mentra Live 2 capabilities", () => {
  test("are registered under their own model name and do not replace Live 1", () => {
    expect(DeviceTypes.LIVE_2).toBe("Mentra Live 2")
    expect(DeviceTypes.LIVE).toBe("Mentra Live")
    expect(getModelCapabilities(DeviceTypes.LIVE_2)).toBe(mentraLive2)
    expect(getModelCapabilities(DeviceTypes.LIVE)).toBe(mentraLive)
    expect(HARDWARE_CAPABILITIES["Mentra Live 2"].modelName).toBe("Mentra Live 2")
  })

  test("advertise phone OTA on both Live 1 and Live 2", () => {
    expect(mentraLive2.hasOta).toBe(true)
    expect(mentraLive.hasOta).toBe(true)
    expect(mentraLive.modelName).toBe("Mentra Live")
  })
})

describe("hotspotOtaVersionFor", () => {
  test("Mentra Live 2 is hotspot-capable whatever its ASG client reports", () => {
    expect(hotspotOtaVersionFor("live2_sw5100", 0)).toBe(1)
    expect(hotspotOtaVersionFor("live2_sw5100", undefined)).toBe(1)
    expect(hotspotOtaVersionFor("live2_sw5100", 1)).toBe(1)
  })

  test("Mentra Live 1 and unknown glasses keep what the glasses report", () => {
    expect(hotspotOtaVersionFor("live1_mtk", 0)).toBe(0)
    expect(hotspotOtaVersionFor("live1_mtk", 1)).toBe(1)
    expect(hotspotOtaVersionFor("live1_mtk", null)).toBe(0)
    expect(hotspotOtaVersionFor("unsupported", 0)).toBe(0)
  })
})
