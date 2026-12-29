/// <reference types="bun-types" />

import {createHash} from "node:crypto"
import {beforeEach, expect, mock, test} from "bun:test"

const settings: Record<string, unknown> = {}
mock.module("../../stores/settings", () => ({
  SETTINGS: {
    super_mode: {key: "super_mode"},
    ota_manifest_override_mentra_live: {key: "ota_manifest_override_mentra_live"},
    ota_manifest_override_mentra_live_2: {key: "ota_manifest_override_mentra_live_2"},
  },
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
function setApplicationId(applicationId: string | null) {
  mock.module("expo-application", () => ({applicationId}))
}
setApplicationId("com.mentra.mentra")
let profile = "live1_mtk"
mock.module("../currentOtaModelProfile", () => ({currentOtaModelProfile: () => profile}))

const {
  getEffectiveOtaManifestUrlOverride,
  getOtaManifestUrlBuildDefault,
  hasConfiguredModernOtaManifestPin,
  isHeldByOtaOverride,
  isLegacyOtaManifestSelected,
  otaManifestOverrideModels,
  refreshOtaManifestUrl,
  resetOtaManifestUrl,
  resolveOtaManifestUrl,
} = await import("../otaManifestUrl")

beforeEach(() => {
  setApplicationId("com.mentra.mentra")
  delete process.env.EXPO_PUBLIC_OTA_MANIFEST_URL_OVERRIDE
  profile = "live1_mtk"
  settings.super_mode = true
  settings.ota_manifest_override_mentra_live = "https://ota.example.com/older-set.json"
  settings.ota_manifest_override_mentra_live_2 = null
  resetOtaManifestUrl()
})

const PIN = "https://ota.example.com/pin.json"
const LIVE_URL = "https://artifactscdn.example/releases/v1/mentra-live-ota-1.json"
const LIVE_BODY = JSON.stringify({releaseVersion: "1", mtk_full_ota: {platform: "mt6761"}})
const LIVE2_URL = "https://artifactscdn.example/releases/v1/mentra-live-2-ota-1.json"
const LIVE2_BODY = JSON.stringify({
  releaseVersion: "1",
  product: "mentra-live-2",
  sw5100_full_ota: {platform: "sw5100"},
})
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
  settings.ota_manifest_override_mentra_live = null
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
  settings.ota_manifest_override_mentra_live = null
  await expect(refreshOtaManifestUrl(null, "40", offline)).rejects.toMatchObject({reason: "network"})
  await expect(refreshOtaManifestUrl(null, "40", fakeFetch({}))).rejects.toMatchObject({reason: "pin_unavailable"})
})

test("a release before the index, with its nested mentra_live_2 pointer, is Mentra Live's manifest", async () => {
  settings.ota_manifest_override_mentra_live = null
  const combined = JSON.stringify({
    ...JSON.parse(LIVE_BODY),
    mentra_live_2: {url: LIVE2_URL, sha256: sha256(LIVE2_BODY)},
  })
  expect(await refreshOtaManifestUrl(null, "40", fakeFetch({[PIN]: combined}))).toBe(PIN)
  profile = "live2_sw5100"
  expect(await refreshOtaManifestUrl(null, "1", fakeFetch({[PIN]: combined}))).toBeNull()
})

test("a release without a model's entry offers that model nothing", async () => {
  settings.ota_manifest_override_mentra_live = null
  profile = "live2_sw5100"
  const index = JSON.stringify({releaseVersion: "1", mentra_live: {url: LIVE_URL, sha256: sha256(LIVE_BODY)}})
  expect(await refreshOtaManifestUrl(null, "1", fakeFetch({[PIN]: index}))).toBeNull()
  expect(hasConfiguredModernOtaManifestPin()).toBe(true)
})

test("an index may name Mentra Live 2 alone, as a PR build's before its Mentra Live entry lands", async () => {
  settings.ota_manifest_override_mentra_live = null
  const index = JSON.stringify({releaseVersion: "1", mentra_live_2: {url: LIVE2_URL, sha256: sha256(LIVE2_BODY)}})
  expect(await refreshOtaManifestUrl(null, "40", fakeFetch({[PIN]: index}))).toBeNull()
  profile = "live2_sw5100"
  expect(await refreshOtaManifestUrl(null, "1", fakeFetch({[PIN]: index, [LIVE2_URL]: LIVE2_BODY}))).toBe(LIVE2_URL)
})

test("a pin that is a model manifest itself serves that model only", async () => {
  settings.ota_manifest_override_mentra_live = null
  expect(await refreshOtaManifestUrl(null, "40", fakeFetch({[PIN]: LIVE_BODY}))).toBe(PIN)
  profile = "live2_sw5100"
  expect(await refreshOtaManifestUrl(null, "1", fakeFetch({[PIN]: LIVE_BODY}))).toBeNull()
  expect(await refreshOtaManifestUrl(null, "1", fakeFetch({[PIN]: LIVE2_BODY}))).toBe(PIN)
})

test("each model takes its own override, or the release pin when it has none", async () => {
  // Mentra Live on an older set, as the January and April presets set: Mentra Live 2 keeps the release's pin.
  const older = "https://ota.example.com/older-set.json"
  const files = {[PIN]: INDEX, [LIVE_URL]: LIVE_BODY, [LIVE2_URL]: LIVE2_BODY, [older]: LIVE_BODY}
  expect(await refreshOtaManifestUrl(null, "40", fakeFetch(files))).toBe(older)
  profile = "live2_sw5100"
  expect(await refreshOtaManifestUrl(null, "1", fakeFetch(files))).toBe(LIVE2_URL)
  expect(hasConfiguredModernOtaManifestPin()).toBe(true)

  // A Live 2 manifest of its own for Mentra Live 2; Mentra Live keeps its override.
  const live2Older = "https://ota.example.com/live2-older.json"
  settings.ota_manifest_override_mentra_live_2 = live2Older
  expect(await refreshOtaManifestUrl(null, "1", fakeFetch({...files, [live2Older]: LIVE2_BODY}))).toBe(live2Older)
  profile = "live1_mtk"
  expect(await refreshOtaManifestUrl(null, "40", fakeFetch(files))).toBe(older)

  // An index as both models' override: each takes its entry.
  const index = "https://ota.example.com/index.json"
  settings.ota_manifest_override_mentra_live = index
  settings.ota_manifest_override_mentra_live_2 = index
  const withIndex = {...files, [index]: INDEX}
  expect(await refreshOtaManifestUrl(null, "40", fakeFetch(withIndex))).toBe(LIVE_URL)
  profile = "live2_sw5100"
  expect(await refreshOtaManifestUrl(null, "1", fakeFetch(withIndex))).toBe(LIVE2_URL)

  // Out of super mode the overrides are inert: the release pin decides.
  settings.super_mode = false
  expect(resolveOtaManifestUrl(null, "1")).toBeNull()
  expect(await refreshOtaManifestUrl(null, "1", fakeFetch({[PIN]: INDEX, [LIVE2_URL]: LIVE2_BODY}))).toBe(LIVE2_URL)
})

test("an override sets the models its file names", () => {
  expect(otaManifestOverrideModels(JSON.parse(INDEX))).toEqual(["mentra_live", "mentra_live_2"])
  expect(otaManifestOverrideModels({releaseVersion: "1", mentra_live_2: {}})).toEqual(["mentra_live_2"])
  expect(otaManifestOverrideModels(JSON.parse(LIVE_BODY))).toEqual(["mentra_live"])
  expect(otaManifestOverrideModels(JSON.parse(LIVE2_BODY))).toEqual(["mentra_live_2"])
  // A release before the index: Mentra Live's manifest with a nested mentra_live_2 pointer.
  expect(otaManifestOverrideModels({...JSON.parse(LIVE_BODY), mentra_live_2: {}})).toEqual(["mentra_live"])
})

test("Live 2 never gets a Live 1 rescue manifest", () => {
  profile = "live2_sw5100"
  settings.ota_manifest_override_mentra_live = null
  // Its ASG client reports build 1, which would otherwise read as a pre-39 Live 1 client.
  expect(isLegacyOtaManifestSelected("1")).toBe(false)
  expect(isHeldByOtaOverride("1")).toBe(false)
  expect(resolveOtaManifestUrl("https://ota.mentraglass.com/device.json", "1")).toBeNull()
})

test("glasses that can take a URL get the override", async () => {
  const older = "https://ota.example.com/older-set.json"
  expect(await refreshOtaManifestUrl(null, "39", fakeFetch({[older]: LIVE_BODY}))).toBe(older)
  expect(resolveOtaManifestUrl(null, "39")).toBe(older)
  expect(settings.ota_manifest_override_mentra_live).toBe("https://ota.example.com/older-set.json")
})

test("glasses that can't take a URL are up to date while an override is set, whatever asks", () => {
  expect(resolveOtaManifestUrl(null, "37")).toBeNull()
  expect(resolveOtaManifestUrl("https://ota.mentraglass.com/device.json", "36")).toBeNull()
  expect(settings.ota_manifest_override_mentra_live).toBe("https://ota.example.com/older-set.json")
})

test("once the override is cleared, they follow production", () => {
  settings.ota_manifest_override_mentra_live = null
  expect(resolveOtaManifestUrl(null, "37")).toBe("https://ota.mentraglass.com/prod_live_version.json")
})

const BUILD_DEFAULT = "https://ota.example.com/pr-build.json"

test("Mentra Dev's build-time default is the override when the person set none", async () => {
  process.env.EXPO_PUBLIC_OTA_MANIFEST_URL_OVERRIDE = ` ${BUILD_DEFAULT} `
  setApplicationId("com.mentra.mentra.dev")
  settings.ota_manifest_override_mentra_live = null
  settings.super_mode = false
  expect(getOtaManifestUrlBuildDefault()).toBe(BUILD_DEFAULT)
  expect(getEffectiveOtaManifestUrlOverride("mentra_live")).toEqual({url: BUILD_DEFAULT, source: "build"})
  expect(getEffectiveOtaManifestUrlOverride("mentra_live_2")).toEqual({url: BUILD_DEFAULT, source: "build"})
  expect(hasConfiguredModernOtaManifestPin()).toBe(true)
  // It takes the place of the release pin, as a Super Mode URL does.
  const files = {[BUILD_DEFAULT]: INDEX, [LIVE_URL]: LIVE_BODY, [PIN]: "{}"}
  expect(await refreshOtaManifestUrl(null, "40", fakeFetch(files))).toBe(LIVE_URL)
  expect(resolveOtaManifestUrl(null, "40")).toBe(LIVE_URL)
})

test("the person's URL wins over the build default while super mode is on", () => {
  process.env.EXPO_PUBLIC_OTA_MANIFEST_URL_OVERRIDE = BUILD_DEFAULT
  setApplicationId("com.mentra.mentra.dev")
  expect(getEffectiveOtaManifestUrlOverride("mentra_live")).toEqual({
    url: "https://ota.example.com/older-set.json",
    source: "user",
  })
  // Each model's own: Mentra Live 2 has none set, so it takes the build default.
  expect(getEffectiveOtaManifestUrlOverride("mentra_live_2")).toEqual({url: BUILD_DEFAULT, source: "build"})
  // A saved URL is inert with super mode off: the build default applies.
  settings.super_mode = false
  expect(getEffectiveOtaManifestUrlOverride("mentra_live")).toEqual({url: BUILD_DEFAULT, source: "build"})
})

test("every build but Mentra Dev ignores the build default", () => {
  process.env.EXPO_PUBLIC_OTA_MANIFEST_URL_OVERRIDE = BUILD_DEFAULT
  settings.ota_manifest_override_mentra_live = null
  for (const id of ["com.mentra.mentra", "com.mentra.mentra.beta", null]) {
    setApplicationId(id)
    expect(getOtaManifestUrlBuildDefault()).toBeNull()
    expect(getEffectiveOtaManifestUrlOverride("mentra_live")).toBeNull()
  }
  setApplicationId("com.mentra.mentra.dev")
  process.env.EXPO_PUBLIC_OTA_MANIFEST_URL_OVERRIDE = "not a url"
  expect(getOtaManifestUrlBuildDefault()).toBeNull()
})
