/// <reference types="bun-types" />

import {createHash} from "node:crypto"
import {beforeEach, expect, mock, test} from "bun:test"

const settings: Record<string, unknown> = {}
mock.module("../../stores/settings", () => ({
  SETTINGS: {super_mode: {key: "super_mode"}, ota_version_url: {key: "ota_version_url"}},
  useSettingsStore: {
    getState: () => ({
      getSetting: (key: string) => settings[key],
      setSetting: async (key: string, value: unknown) => {
        settings[key] = value
      },
    }),
  },
}))
mock.module("../../runtime/bootstrap", () => ({getConfigValues: () => ({})}))
mock.module("../../generated/releaseMetadata", () => ({
  ENGINE_RELEASE_METADATA: {otaManifestUrl: "https://ota.example.com/pin.json"},
}))
let profile = "live1_mtk"
mock.module("../currentOtaModelProfile", () => ({currentOtaModelProfile: () => profile}))

const {
  hasConfiguredModernOtaManifestPin,
  isHeldByOtaOverride,
  isLegacyOtaManifestSelected,
  refreshOtaManifestUrl,
  resetOtaManifestUrl,
  resolveOtaManifestUrl,
} = await import("../otaManifestUrl")

beforeEach(() => {
  profile = "live1_mtk"
  settings.super_mode = true
  settings.ota_version_url = "https://ota.example.com/older-set.json"
  resetOtaManifestUrl()
})

const PIN = "https://ota.example.com/pin.json"
const LIVE_URL = "https://artifactscdn.example/releases/v1/mentra-live-ota-1.json"
const LIVE_BODY = JSON.stringify({releaseVersion: "1", mtk_full_ota: {platform: "mt6761"}})
const LIVE2_URL = "https://artifactscdn.example/releases/v1/mentra-live-2-ota-1.json"
const LIVE2_BODY = JSON.stringify({releaseVersion: "1", product: "mentra-live-2", sw5100_full_ota: {platform: "sw5100"}})
const sha256 = (body: string) => createHash("sha256").update(body).digest("hex")
const INDEX = JSON.stringify({
  releaseVersion: "1",
  mentra_live: {url: LIVE_URL, sha256: sha256(LIVE_BODY)},
  mentra_live_2: {url: LIVE2_URL, sha256: sha256(LIVE2_BODY)},
})

function fakeFetch(files: Record<string, string>): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const body = files[String(input)]
    return body === undefined ? new Response("", {status: 404}) : new Response(body)
  }) as typeof fetch
}

const offline = (async () => {
  throw new TypeError("Network request failed")
}) as unknown as typeof fetch

test("each model resolves its own entry of the release's OTA index, checking its sha256", async () => {
  settings.ota_version_url = null
  const files = {[PIN]: INDEX, [LIVE_URL]: LIVE_BODY, [LIVE2_URL]: LIVE2_BODY}
  // Before the index is read, nothing.
  expect(resolveOtaManifestUrl(null, "40")).toBeNull()
  expect(await refreshOtaManifestUrl(null, "40", fakeFetch(files))).toBe(LIVE_URL)
  expect(resolveOtaManifestUrl(null, "40")).toBe(LIVE_URL)

  profile = "live2_sw5100"
  expect(resolveOtaManifestUrl(null, "1")).toBeNull()
  expect(await refreshOtaManifestUrl(null, "1", fakeFetch(files))).toBe(LIVE2_URL)
  expect(resolveOtaManifestUrl(null, "1")).toBe(LIVE2_URL)

  // Other bytes than the index names: never installed, reported as an unavailable pin.
  await expect(
    refreshOtaManifestUrl(null, "1", fakeFetch({...files, [LIVE2_URL]: `${LIVE2_BODY} `})),
  ).rejects.toMatchObject({reason: "pin_unavailable"})
  // A network failure keeps the last resolution.
  await refreshOtaManifestUrl(null, "1", fakeFetch(files))
  expect(await refreshOtaManifestUrl(null, "1", offline)).toBe(LIVE2_URL)
})

test("with nothing resolved yet, a network failure is reported, not taken for a build without a pin", async () => {
  settings.ota_version_url = null
  await expect(refreshOtaManifestUrl(null, "40", offline)).rejects.toMatchObject({reason: "network"})
  await expect(refreshOtaManifestUrl(null, "40", fakeFetch({}))).rejects.toMatchObject({reason: "pin_unavailable"})
})

test("a release before the index, with its nested mentra_live_2 pointer, is Mentra Live's manifest", async () => {
  settings.ota_version_url = null
  const combined = JSON.stringify({...JSON.parse(LIVE_BODY), mentra_live_2: {url: LIVE2_URL, sha256: sha256(LIVE2_BODY)}})
  expect(await refreshOtaManifestUrl(null, "40", fakeFetch({[PIN]: combined}))).toBe(PIN)
  profile = "live2_sw5100"
  expect(await refreshOtaManifestUrl(null, "1", fakeFetch({[PIN]: combined}))).toBeNull()
})

test("a release without a model's entry offers that model nothing", async () => {
  settings.ota_version_url = null
  profile = "live2_sw5100"
  const index = JSON.stringify({releaseVersion: "1", mentra_live: {url: LIVE_URL, sha256: sha256(LIVE_BODY)}})
  expect(await refreshOtaManifestUrl(null, "1", fakeFetch({[PIN]: index}))).toBeNull()
  expect(hasConfiguredModernOtaManifestPin()).toBe(true)
})

test("an index may name Mentra Live 2 alone, as a PR build's before its Mentra Live entry lands", async () => {
  settings.ota_version_url = null
  const index = JSON.stringify({releaseVersion: "1", mentra_live_2: {url: LIVE2_URL, sha256: sha256(LIVE2_BODY)}})
  expect(await refreshOtaManifestUrl(null, "40", fakeFetch({[PIN]: index}))).toBeNull()
  profile = "live2_sw5100"
  expect(await refreshOtaManifestUrl(null, "1", fakeFetch({[PIN]: index, [LIVE2_URL]: LIVE2_BODY}))).toBe(LIVE2_URL)
})

test("a pin or override that is a model manifest itself serves that model only", async () => {
  // An older release's Mentra Live manifest, as the lab's downgrades set.
  const older = "https://ota.example.com/older-set.json"
  expect(await refreshOtaManifestUrl(null, "40", fakeFetch({[older]: LIVE_BODY}))).toBe(older)
  profile = "live2_sw5100"
  expect(await refreshOtaManifestUrl(null, "1", fakeFetch({[older]: LIVE_BODY}))).toBeNull()
  expect(await refreshOtaManifestUrl(null, "1", fakeFetch({[older]: LIVE2_BODY}))).toBe(older)
  // Out of super mode the override is inert: the release pin decides.
  settings.super_mode = false
  expect(resolveOtaManifestUrl(null, "1")).toBeNull()
})

test("Live 2 never gets a Live 1 rescue manifest", () => {
  profile = "live2_sw5100"
  settings.ota_version_url = null
  // Its ASG client reports build 1, which would otherwise read as a pre-39 Live 1 client.
  expect(isLegacyOtaManifestSelected("1")).toBe(false)
  expect(isHeldByOtaOverride("1")).toBe(false)
  expect(resolveOtaManifestUrl("https://ota.mentraglass.com/device.json", "1")).toBeNull()
})

test("glasses that can take a URL get the override", async () => {
  const older = "https://ota.example.com/older-set.json"
  expect(await refreshOtaManifestUrl(null, "39", fakeFetch({[older]: LIVE_BODY}))).toBe(older)
  expect(resolveOtaManifestUrl(null, "39")).toBe(older)
  expect(settings.ota_version_url).toBe("https://ota.example.com/older-set.json")
})

test("glasses that can't take a URL are up to date while an override is set, whatever asks", () => {
  expect(resolveOtaManifestUrl(null, "37")).toBeNull()
  expect(resolveOtaManifestUrl("https://ota.mentraglass.com/device.json", "36")).toBeNull()
  expect(settings.ota_version_url).toBe("https://ota.example.com/older-set.json")
})

test("once the override is cleared, they follow production", () => {
  settings.ota_version_url = null
  expect(resolveOtaManifestUrl(null, "37")).toBe("https://ota.mentraglass.com/prod_live_version.json")
})
