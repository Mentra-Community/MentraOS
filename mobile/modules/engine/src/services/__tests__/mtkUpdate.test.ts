/// <reference types="bun-types" />

import {describe, expect, test} from "bun:test"
import {mtkTarget, selectMtkUpdate} from "../mtkUpdate"
import type {MtkPatch, VersionJson} from "../OtaUpdateCheckService"

const RELEASE = "MentraLive_20260923.0"
const full = {end_firmware: RELEASE, url: "https://cdn/full.zip", sha256: "a".repeat(64), size: 640339273}
const patch = (start: string, end = RELEASE): MtkPatch => ({
  start_firmware: start,
  end_firmware: end,
  url: `https://mtkfirmware.mentraglass.com/p_${start.slice(11)}_${end.slice(11)}.zip`,
  sha256: "b".repeat(64),
})
const release = (): VersionJson => ({mtk_full_ota: full, mtk_patches: [patch("MentraLive_20260709")]})
const missing = async () => {
  throw new Error("HTTP 404")
}

describe("selectMtkUpdate", () => {
  test("prefers the patch from this MTK, in either direction", async () => {
    expect(await selectMtkUpdate(release(), "MentraLive_20260709", missing)).toEqual(patch("MentraLive_20260709"))
    const manifest = release()
    const lookups: string[] = []
    const record = patch("MentraLive_20261001.1")
    expect(
      await selectMtkUpdate(manifest, "MentraLive_20261001.1", async (url) => {
        lookups.push(url)
        return record
      }),
    ).toEqual(record)
    expect(lookups).toEqual(["https://mtkfirmware.mentraglass.com/mtk_ota_downgrade_20261001.1_20260923.0.json"])
    // Added for the glasses, which can't look it up on the hotspot.
    expect(manifest.mtk_downgrade_patches).toEqual([record])
  })

  test("without a patch, takes the full OTA, older or newer", async () => {
    for (const current of ["MentraLive_20260626", "MentraLive_20261001.1"]) {
      expect(await selectMtkUpdate(release(), current, missing)).toEqual(full)
    }
  })

  test("offers nothing on the manifest's MTK or an unknown one", async () => {
    for (const current of [RELEASE, "20260923.0", undefined, "", "unknown"]) {
      expect(await selectMtkUpdate(release(), current, missing)).toBeNull()
    }
    expect(await selectMtkUpdate({mtk_full_ota: {...full, start_firmware: "x"} as never}, "MentraLive_20260626", missing)).toBeNull()
  })
})

test("the target is the full OTA's, or the one version every patch ends at", () => {
  expect(mtkTarget(release())).toBe("20260923.0")
  expect(mtkTarget({mtk_patches: [patch("MentraLive_20260113"), patch("MentraLive_20260626")]})).toBe("20260923.0")
  expect(mtkTarget({mtk_patches: [patch("MentraLive_20260113"), patch("MentraLive_20260626", "MentraLive_20260709")]})).toBeNull()
})
