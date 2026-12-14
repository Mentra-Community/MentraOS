/// <reference types="bun-types" />

import {beforeEach, describe, expect, mock, test} from "bun:test"

let profile = "live2_sw5100"
mock.module("../currentOtaModelProfile", () => ({currentOtaModelProfile: () => profile}))

const ble = {validateImage: mock(async () => ({size: 10, crc32: "00000000"}))}
let bleModule: typeof ble | null = ble
mock.module("@mentra/bluetooth-sdk/ota-transport", () => ({
  get besBleOta() {
    return bleModule
  },
}))

type File = {path: string; name: string; size: number; sha256: string}
let sendImpl: (onProgress?: (sent: number, total: number) => void) => Promise<{link: string}> = async () => ({
  link: "bes-update",
})
const sent: Array<{endpoint: string; file: File}> = []
mock.module("@mentra/bluetooth-sdk/transport", () => ({
  glassesTransport: () => ({
    sendFile: async (endpoint: string, file: File, onProgress?: (sent: number, total: number) => void) => {
      sent.push({endpoint, file})
      return sendImpl(onProgress)
    },
  }),
}))

const besEntry = {kind: "bes", url: "http://localhost:8080/update_ota.bin", sha256: "c".repeat(64)}
let plan: Array<{kind: string; url: string; sha256: string}> = [besEntry]
mock.module("../OtaArtifactDownloader", () => ({
  planArtifacts: () => plan,
  prepareArtifacts: async (
    entries: typeof plan,
    onProgress?: (p: {artifactPercent: number}) => void,
  ): Promise<Array<(typeof plan)[number] & {filePath: string}>> => {
    onProgress?.({artifactPercent: 50})
    return entries.map((entry) => ({...entry, filePath: `/docs/ota_artifacts/${entry.sha256}`}))
  },
}))

const {besTransferToStatus, installBesOverPhoneBle, routesBesOverPhoneBle, PhoneBesBleOtaError} = await import(
  "../phoneBesBleOta"
)

const result = {updates: ["bes", "mtk"], manifestBody: "{}"} as never

beforeEach(() => {
  profile = "live2_sw5100"
  bleModule = ble
  plan = [besEntry]
  sent.length = 0
  sendImpl = async () => ({link: "bes-update"})
})

describe("routesBesOverPhoneBle", () => {
  test("only Live 2 with a pending BES update goes over phone BLE", () => {
    expect(routesBesOverPhoneBle({updates: ["bes"]})).toBe(true)
    expect(routesBesOverPhoneBle({updates: ["mtk"]})).toBe(false)
    expect(routesBesOverPhoneBle(null)).toBe(false)
    profile = "live1_mtk"
    expect(routesBesOverPhoneBle({updates: ["bes"]})).toBe(false)
  })
})

describe("besTransferToStatus", () => {
  test("holds below 100 until the BES applied the image", () => {
    expect(besTransferToStatus(1024, 1024)).toMatchObject({
      stepType: "bes",
      phase: "install",
      stepPercent: 99,
      status: "in_progress",
    })
    expect(besTransferToStatus(0, 0).stepPercent).toBe(0)
  })
})

describe("installBesOverPhoneBle", () => {
  test("downloads only the BES artifact and sends it to the BES updater over the transport", async () => {
    plan = [{kind: "mtk", url: "http://x/mtk.zip", sha256: "b".repeat(64)}, besEntry]
    const seen: string[] = []
    sendImpl = async (onProgress) => {
      onProgress?.(512, 1024)
      return {link: "bes-update"}
    }
    const out = await installBesOverPhoneBle(result, (s) => seen.push(`${s.phase}:${s.stepPercent}:${s.status}`))
    const path = `/docs/ota_artifacts/${besEntry.sha256}`
    expect(sent).toEqual([
      {endpoint: "bes-updater", file: {path, name: "update_ota.bin", size: 10, sha256: besEntry.sha256}},
    ])
    expect(out).toEqual({filePath: path})
    expect(seen).toEqual([
      "download:0:in_progress",
      "download:50:in_progress",
      "download:100:in_progress",
      "install:50:in_progress",
      "install:100:step_complete",
    ])
  })

  test("refuses without the native module (web) instead of skipping BES", async () => {
    // bun binds a mocked export when the module loads: re-mock to drop the native module.
    mock.module("@mentra/bluetooth-sdk/ota-transport", () => ({besBleOta: null}))
    const {installBesOverPhoneBle: withoutNative} = await import(`../phoneBesBleOta?web=${Date.now()}`)
    try {
      await expect(withoutNative(result, () => {})).rejects.toMatchObject({code: "unsupported_platform"})
      expect(sent).toEqual([])
    } finally {
      mock.module("@mentra/bluetooth-sdk/ota-transport", () => ({besBleOta: ble}))
    }
  })

  test("wraps a failed send", async () => {
    sendImpl = async () => {
      throw new Error("No route to bes-updater: BES rejected segment CRC at 16384 (0)")
    }
    const error = await installBesOverPhoneBle(result, () => {}).catch((e) => e)
    expect(error).toBeInstanceOf(PhoneBesBleOtaError)
    expect(error.code).toBe("ble_failed")
    expect(error.message).toContain("segment CRC")
  })

  test("refuses a manifest without BES firmware", async () => {
    plan = []
    await expect(installBesOverPhoneBle(result, () => {})).rejects.toMatchObject({code: "no_bes_firmware"})
  })
})
