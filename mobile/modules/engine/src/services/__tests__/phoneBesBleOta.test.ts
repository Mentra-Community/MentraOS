/// <reference types="bun-types" />

import {beforeEach, describe, expect, mock, test} from "bun:test"

let profile = "live2_sw5100"
mock.module("../currentOtaModelProfile", () => ({currentOtaModelProfile: () => profile}))

type Listener = (event: {phase: string; sent: number; total: number; message: string}) => void
let listener: Listener | null = null
let installImpl: (address: string, path: string) => Promise<{applyConfirmed: boolean}> = async () => ({
  applyConfirmed: true,
})
const installCalls: Array<[string, string]> = []
const ble = {
  onProgress: (cb: Listener) => {
    listener = cb
    return {remove: () => (listener = null)}
  },
  validateImage: mock(async () => ({size: 10, crc32: "00000000"})),
  install: mock(async (address: string, path: string) => {
    installCalls.push([address, path])
    return {size: 10, crc32: "00000000", disconnected: true, ...(await installImpl(address, path))}
  }),
  isInstalling: () => false,
}
let bleModule: typeof ble | null = ble
mock.module("@mentra/bluetooth-sdk/ota-transport", () => ({
  get besBleOta() {
    return bleModule
  },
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

const {besBleProgressToStatus, installBesOverPhoneBle, phoneBesStepPlan, routesBesOverPhoneBle, PhoneBesBleOtaError} =
  await import("../phoneBesBleOta")

const result = {updates: ["bes", "mtk"], manifestBody: "{}"} as never

beforeEach(() => {
  profile = "live2_sw5100"
  bleModule = ble
  plan = [besEntry]
  installCalls.length = 0
  installImpl = async () => ({applyConfirmed: true})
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

describe("besBleProgressToStatus", () => {
  test("holds below 100 until the BES accepts Apply, then reports step_complete", () => {
    const transferring = besBleProgressToStatus({phase: "transferring", sent: 1024, total: 1024, message: ""})
    expect(transferring).toMatchObject({stepType: "bes", phase: "install", stepPercent: 99, status: "in_progress"})
    expect(besBleProgressToStatus({phase: "applying", sent: 1, total: 1, message: ""}).status).toBe("in_progress")
    expect(besBleProgressToStatus({phase: "rebooting", sent: 1, total: 1, message: ""})).toMatchObject({
      stepPercent: 100,
      status: "step_complete",
    })
    expect(besBleProgressToStatus({phase: "failed", sent: 0, total: 1, message: "GATT 133"})).toMatchObject({
      status: "failed",
      error: "GATT 133",
    })
  })
})

describe("phoneBesStepPlan", () => {
  test("BES is step 1 of 2 when a system update or the APK alone follows, else 1 of 1", () => {
    expect(phoneBesStepPlan({updates: ["mtk", "bes"]} as never)).toEqual({currentStep: 1, totalSteps: 2})
    expect(phoneBesStepPlan({updates: ["apk", "bes"]} as never)).toEqual({currentStep: 1, totalSteps: 2})
    expect(phoneBesStepPlan({updates: ["bes"]} as never)).toEqual({currentStep: 1, totalSteps: 1})
  })

  test("overallPercent covers only the first half when a system update follows", () => {
    const plan = {currentStep: 1, totalSteps: 2}
    const done = besBleProgressToStatus({phase: "rebooting", sent: 1, total: 1, message: ""}, plan)
    expect(done).toMatchObject({currentStep: 1, totalSteps: 2, stepPercent: 100, overallPercent: 50})
  })
})

describe("installBesOverPhoneBle", () => {
  test("reports 1 of 2 while a system update is pending (no 'Update 1 of 1')", async () => {
    const steps: string[] = []
    installImpl = async () => {
      listener?.({phase: "transferring", sent: 512, total: 1024, message: ""})
      return {applyConfirmed: true}
    }
    await installBesOverPhoneBle(result, (s) => steps.push(`${s.currentStep}/${s.totalSteps}`))
    expect(new Set(steps)).toEqual(new Set(["1/2"]))
    const single: string[] = []
    await installBesOverPhoneBle({updates: ["bes"], manifestBody: "{}"} as never, (s) =>
      single.push(`${s.currentStep}/${s.totalSteps}`),
    )
    expect(new Set(single)).toEqual(new Set(["1/1"]))
  })

  test("downloads only the BES artifact and sends it to the connected glasses", async () => {
    plan = [{kind: "mtk", url: "http://x/mtk.zip", sha256: "b".repeat(64)}, besEntry]
    const seen: string[] = []
    installImpl = async () => {
      listener?.({phase: "transferring", sent: 512, total: 1024, message: ""})
      listener?.({phase: "rebooting", sent: 1024, total: 1024, message: ""})
      return {applyConfirmed: true}
    }
    const out = await installBesOverPhoneBle(result, (s) => seen.push(`${s.phase}:${s.stepPercent}:${s.status}`))
    expect(installCalls).toEqual([["", `/docs/ota_artifacts/${besEntry.sha256}`]])
    expect(out.applyConfirmed).toBe(true)
    expect(seen).toEqual([
      "download:0:in_progress",
      "download:50:in_progress",
      "download:100:in_progress",
      "install:50:in_progress",
      "install:100:step_complete",
      "install:100:step_complete",
    ])
    expect(listener).toBeNull()
  })

  test("refuses without the native module (iOS) instead of skipping BES", async () => {
    // bun binds a mocked export when the module loads: re-mock to drop the native module.
    mock.module("@mentra/bluetooth-sdk/ota-transport", () => ({besBleOta: null}))
    const {installBesOverPhoneBle: withoutNative} = await import(`../phoneBesBleOta?ios=${Date.now()}`)
    try {
      await expect(withoutNative(result, () => {})).rejects.toMatchObject({code: "unsupported_platform"})
      expect(installCalls).toEqual([])
    } finally {
      mock.module("@mentra/bluetooth-sdk/ota-transport", () => ({besBleOta: ble}))
    }
  })

  test("wraps a BLE failure and releases the listener", async () => {
    installImpl = async () => {
      throw new Error("BES rejected segment CRC at 16384 (0)")
    }
    const error = await installBesOverPhoneBle(result, () => {}).catch((e) => e)
    expect(error).toBeInstanceOf(PhoneBesBleOtaError)
    expect(error.code).toBe("ble_failed")
    expect(error.message).toContain("segment CRC")
    expect(listener).toBeNull()
  })

  test("refuses a manifest without BES firmware", async () => {
    plan = []
    await expect(installBesOverPhoneBle(result, () => {})).rejects.toMatchObject({code: "no_bes_firmware"})
  })
})
