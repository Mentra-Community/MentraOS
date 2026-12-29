/// <reference types="bun-types" />

import {beforeEach, expect, mock, test} from "bun:test"
import type {OtaSource} from "../../runtime/bootstrap"

// A host's otaSource is the whole update, offline: the check reads its manifest, never the network.
const config: {otaSource?: OtaSource} = {}
mock.module("../../runtime/bootstrap", () => ({getConfigValues: () => config, getUiSeams: () => ({})}))
mock.module("../../stores/settings", () => ({
  SETTINGS: {super_mode: {key: "super_mode"}},
  useSettingsStore: {getState: () => ({getSetting: () => undefined})},
}))
mock.module("../../generated/releaseMetadata", () => ({ENGINE_RELEASE_METADATA: {otaManifestUrl: null}}))
mock.module("@mentra/bluetooth-sdk", () => ({default: {}}))
mock.module("@mentra/bluetooth-sdk/ota-transport", () => ({otaLocalNetwork: {getNetworkDiagnostics: () => null}}))
mock.module("../otaNativeNetworkDiagnostics", () => ({observeManifestNativeErrors: () => () => {}}))
mock.module("../glassesClockSync", () => ({maybeFixGlassesClockFromVersionInfo: async () => {}}))
mock.module("../OtaDeviceSession", () => ({otaDeviceSessionRevision: () => 0}))
mock.module("../../stores/glasses", () => ({
  getGlassesSystemTimeMs: () => 0,
  isGlassesConnected: () => true,
  useGlassesStore: {getState: () => ({})},
  waitForGlassesState: async () => false,
}))
let profile = "live2_sw5100"
mock.module("../currentOtaModelProfile", () => ({currentOtaModelProfile: () => profile}))

const fetchCalls: string[] = []
globalThis.fetch = (async (input: RequestInfo | URL) => {
  fetchCalls.push(String(input))
  throw new TypeError("Network request failed")
}) as typeof fetch

const {checkForOtaUpdate} = await import("../OtaUpdateCheckService")
const {hasConfiguredModernOtaManifestPin, refreshOtaManifestUrl, resolveOtaManifestUrl} = await import(
  "../otaManifestUrl"
)

const LIVE2_MANIFEST = {
  releaseVersion: "1",
  product: "mentra-live-2",
  sw5100_full_ota: {end_firmware: "37900", url: "https://cdn/system.zip", sha256: "a".repeat(64), size: 1},
  bes_firmware: {version: "2.0.0", url: "https://cdn/bes.bin", sha256: "b".repeat(64)},
}

beforeEach(() => {
  fetchCalls.length = 0
  profile = "live2_sw5100"
})

test("the host's manifest is the update, with no index, pin or downgrade record fetched", async () => {
  const models: string[] = []
  config.otaSource = {
    manifest: async (model) => {
      models.push(model)
      return JSON.stringify(LIVE2_MANIFEST)
    },
    artifact: async () => "/unused",
  }
  expect(hasConfiguredModernOtaManifestPin()).toBe(true)
  const url = await refreshOtaManifestUrl(null, "1")
  expect(url).toBe("ota-source:mentra_live_2")
  expect(resolveOtaManifestUrl(null, "1")).toBe(url)

  // Glasses on another system build: their downgrade record would be fetched online; offline, the full OTA.
  const result = await checkForOtaUpdate(url!, "1", "38000", "1.0.0", "live2_sw5100")
  expect(models).toEqual(["mentra_live_2"])
  expect(result.hasCheckCompleted).toBe(true)
  expect(result.updates).toEqual(["mtk", "bes"])
  expect(result.mtkPatch).toEqual(LIVE2_MANIFEST.sw5100_full_ota)
  expect(JSON.parse(result.manifestBody!)).toEqual(LIVE2_MANIFEST)
  expect(fetchCalls).toEqual([])
})

test("a manifest the host can't give fails the check as unavailable", async () => {
  config.otaSource = {
    manifest: async () => {
      throw new Error("not packaged")
    },
    artifact: async () => "/unused",
  }
  const result = await checkForOtaUpdate("ota-source:mentra_live_2", "1", "38000", "1.0.0", "live2_sw5100")
  expect(result.hasCheckCompleted).toBe(false)
  expect(result.checkFailureReason).toBe("pin_unavailable")
  expect(fetchCalls).toEqual([])
})

// A QC app's packaged update is the BES image only, for either model.
const BES_ONLY = {bes_firmware: {version: "2.0.0", url: "https://cdn/bes.bin", sha256: "b".repeat(64)}}

test("a BES-only manifest updates the BES alone on Mentra Live 2", async () => {
  config.otaSource = {manifest: async () => JSON.stringify(BES_ONLY), artifact: async () => "/unused"}
  const result = await checkForOtaUpdate("ota-source:mentra_live_2", "1", "38000", "1.0.0", "live2_sw5100")
  expect(result.hasCheckCompleted).toBe(true)
  expect(result.updates).toEqual(["bes"])
  expect(result.besVersion).toBe("2.0.0")
  expect(fetchCalls).toEqual([])
})

test("a BES-only manifest updates the BES alone on Mentra Live, with no ASG pin", async () => {
  profile = "live1_mtk"
  const models: string[] = []
  config.otaSource = {
    manifest: async (model) => {
      models.push(model)
      return JSON.stringify(BES_ONLY)
    },
    artifact: async () => "/unused",
  }
  const result = await checkForOtaUpdate("ota-source:mentra_live", "45", "20260709", "1.0.0", "live1_mtk")
  expect(models).toEqual(["mentra_live"])
  expect(result.hasCheckCompleted).toBe(true)
  expect(result.updates).toEqual(["bes"])
  expect(fetchCalls).toEqual([])
})
