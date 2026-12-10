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
  refreshLive2OtaManifestUrl,
  resetLive2OtaManifestUrl,
  resolveOtaManifestUrl,
} = await import("../otaManifestUrl")

beforeEach(() => {
  profile = "live1_mtk"
  settings.super_mode = true
  settings.ota_version_url = "https://ota.example.com/older-set.json"
})

const LIVE2_URL = "https://artifactscdn.example/releases/v1/mentra-live-2-ota-1.json"
const LIVE2_BODY = JSON.stringify({product: "mentra-live-2", mtk_full_ota: {platform: "sw5100"}})
const LIVE2_SHA256 = createHash("sha256").update(LIVE2_BODY).digest("hex")

function fakeFetch(files: Record<string, string>): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const body = files[String(input)]
    return body === undefined ? new Response("", {status: 404}) : new Response(body)
  }) as typeof fetch
}

test("Live 2 never gets a Live 1 pin or rescue manifest", async () => {
  profile = "live2_sw5100"
  settings.ota_version_url = null
  resetLive2OtaManifestUrl()
  // Its ASG client reports build 1, which would otherwise read as a pre-39 Live 1 client.
  expect(isLegacyOtaManifestSelected("1")).toBe(false)
  expect(isHeldByOtaOverride("1")).toBe(false)
  // Before the pin's pointer is read, and when the release has none.
  expect(resolveOtaManifestUrl("https://ota.mentraglass.com/device.json", "1")).toBeNull()
  expect(await refreshLive2OtaManifestUrl(fakeFetch({"https://ota.example.com/pin.json": "{}"}))).toBeNull()
  expect(resolveOtaManifestUrl("https://ota.mentraglass.com/device.json", "1")).toBeNull()
  expect(hasConfiguredModernOtaManifestPin()).toBe(true)
})

test("Live 2 follows the release pin's pointer to its own manifest, checking its sha256", async () => {
  profile = "live2_sw5100"
  settings.ota_version_url = null
  resetLive2OtaManifestUrl()
  const pin = JSON.stringify({mtk_full_ota: {platform: "mt6761"}, mentra_live_2: {url: LIVE2_URL, sha256: LIVE2_SHA256}})
  expect(await refreshLive2OtaManifestUrl(fakeFetch({"https://ota.example.com/pin.json": pin, [LIVE2_URL]: LIVE2_BODY}))).toBe(
    LIVE2_URL,
  )
  expect(resolveOtaManifestUrl(null, "1")).toBe(LIVE2_URL)

  // Other bytes than the pointer's: not installed.
  expect(
    await refreshLive2OtaManifestUrl(fakeFetch({"https://ota.example.com/pin.json": pin, [LIVE2_URL]: `${LIVE2_BODY} `})),
  ).toBeNull()
  expect(resolveOtaManifestUrl(null, "1")).toBeNull()

  // A network failure keeps the last resolution.
  await refreshLive2OtaManifestUrl(fakeFetch({"https://ota.example.com/pin.json": pin, [LIVE2_URL]: LIVE2_BODY}))
  expect(await refreshLive2OtaManifestUrl(fakeFetch({}))).toBe(LIVE2_URL)
})

test("Live 2's developer override is used as it is, or followed when it has a pointer", async () => {
  profile = "live2_sw5100"
  resetLive2OtaManifestUrl()
  expect(resolveOtaManifestUrl(null, "1")).toBe("https://ota.example.com/older-set.json")
  expect(
    await refreshLive2OtaManifestUrl(fakeFetch({"https://ota.example.com/older-set.json": LIVE2_BODY})),
  ).toBe("https://ota.example.com/older-set.json")

  const release = JSON.stringify({mentra_live_2: {url: LIVE2_URL, sha256: LIVE2_SHA256}})
  expect(
    await refreshLive2OtaManifestUrl(
      fakeFetch({"https://ota.example.com/older-set.json": release, [LIVE2_URL]: LIVE2_BODY}),
    ),
  ).toBe(LIVE2_URL)

  // Out of super mode the override is inert: the release pin decides.
  settings.super_mode = false
  expect(resolveOtaManifestUrl(null, "1")).toBeNull()
})

test("glasses that can take a URL get the override", () => {
  expect(resolveOtaManifestUrl(null, "39")).toBe("https://ota.example.com/older-set.json")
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
