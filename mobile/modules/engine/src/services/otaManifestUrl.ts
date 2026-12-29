import {ENGINE_RELEASE_METADATA} from "../generated/releaseMetadata"
import {SETTINGS, useSettingsStore} from "../stores/settings"
import {
  isLegacyAsgOtaStartBuild,
  resolveDeploymentAwareOtaManifestPolicy,
  selectModernOtaManifestPin,
} from "./otaManifestPolicy"
import {getConfigValues} from "../runtime/bootstrap"
import {currentOtaModelProfile} from "./currentOtaModelProfile"
import {sha256Hex} from "../utils/sha256"

/**
 * The apps pin a release's OTA index (public/mentraos/.github/scripts/ota-index.mjs), which names each glasses model's own
 * manifest: `{releaseVersion, mentra_live: {url, sha256}, mentra_live_2: {url, sha256}}`. Both models
 * resolve it the same way: fetch their model's developer override (super mode) or else the release pin, take
 * their model's entry and check its sha256; the glasses get that manifest. Each model has its own override
 * (OTA_MANIFEST_OVERRIDE_SETTING): an index sets the models it names, a model manifest only its model. An index names one model or
 * both and holds nothing else; any other file is a model manifest itself (a release before the index, a self-hosted deployment's, or an
 * override pointing straight at one): Mentra Live 2's carries `product: "mentra-live-2"`, any other
 * is Mentra Live's. Pre-39 Live 1 glasses take their legacy manifest as it is (otaManifestPolicy).
 * `refreshOtaManifestUrl` resolves before each check; the rest read the result. A host's `otaSource` replaces all of
 * this: the manifest is the one it supplies, named by `otaSourceManifestUrl`, and nothing is fetched.
 */
export type OtaManifestModel = "mentra_live" | "mentra_live_2"

/** Each model's developer override (super mode): an index or that model's manifest, empty for the release pin. */
export const OTA_MANIFEST_OVERRIDE_SETTING: Record<OtaManifestModel, string> = {
  mentra_live: "ota_manifest_override_mentra_live",
  mentra_live_2: "ota_manifest_override_mentra_live_2",
}

const MODELS: readonly OtaManifestModel[] = ["mentra_live", "mentra_live_2"]

/**
 * The models an index names, or null when the file is not an index. An index names one model or both and holds
 * nothing else. Releases before the index pinned Mentra Live's manifest with a nested mentra_live_2 pointer: that
 * file, with its firmware keys, is Mentra Live's manifest.
 */
function indexModels(record: Record<string, unknown>): OtaManifestModel[] | null {
  const keys = Object.keys(record)
  const isIndex =
    keys.some((key) => MODELS.includes(key as OtaManifestModel)) &&
    keys.every((key) => key === "releaseVersion" || MODELS.includes(key as OtaManifestModel))
  return isIndex ? MODELS.filter((model) => model in record) : null
}

function asRecord(file: unknown): Record<string, unknown> {
  return file && typeof file === "object" && !Array.isArray(file) ? (file as Record<string, unknown>) : {}
}

/** The models `file` sets as an override: an index the models it names, a model manifest its own model. */
export function otaManifestOverrideModels(file: unknown): OtaManifestModel[] {
  const record = asRecord(file)
  return indexModels(record) ?? [record.product === "mentra-live-2" ? "mentra_live_2" : "mentra_live"]
}

function currentModel(): OtaManifestModel | null {
  const profile = currentOtaModelProfile()
  return profile === "live1_mtk" ? "mentra_live" : profile === "live2_sw5100" ? "mentra_live_2" : null
}

function isLive2(): boolean {
  return currentModel() === "mentra_live_2"
}

/** The name a host's `otaSource` manifest goes by in check results and logs. It is never fetched. */
export function otaSourceManifestUrl(model: OtaManifestModel): string {
  return `ota-source:${model}`
}

function hasOtaSource(): boolean {
  return getConfigValues().otaSource !== undefined
}

let resolved: {model: OtaManifestModel; source: string; url: string | null} | null = null

/** The index (or manifest) this phone's model resolves, or null when the policy names none. */
function modernSource(glassesUrl?: string | null, glassesBuildNumber?: string | null): string | null {
  if (isLive2()) {
    return selectModernOtaManifestPin({
      developerOverride: getOtaManifestOverride("mentra_live_2"),
      hostReleasePin: getHostReleasePin(),
      engineReleasePin: getEmbeddedEngineReleasePin(),
    })
  }
  if (isLegacyOtaManifestSelected(glassesBuildNumber)) return null
  return resolveDeploymentAwareOtaManifestPolicy({
    hostPolicyConfigured: hasDeploymentOtaPolicy(),
    glassesUrl,
    glassesBuildNumber,
    developerOverride: getOtaManifestOverride("mentra_live"),
    hostReleasePin: getHostReleasePin(),
    engineReleasePin: getEmbeddedEngineReleasePin(),
  })
}

/**
 * Why the pinned manifest could not be resolved: "network" is transient (retry), "pin_unavailable"
 * is a pin or manifest that is missing, malformed or not the bytes the index names.
 */
export class OtaManifestResolveError extends Error {
  constructor(
    readonly reason: "network" | "pin_unavailable",
    message: string,
  ) {
    super(message)
    this.name = "OtaManifestResolveError"
  }
}

async function get(url: string, fetchImpl: typeof fetch): Promise<Response> {
  let response: Response
  try {
    response = await fetchImpl(url)
  } catch (error) {
    throw new OtaManifestResolveError("network", `${url}: ${error}`)
  }
  if (response.ok) return response
  // 4xx: the file does not exist for this build, as for any manifest; anything else is transient.
  const reason = response.status >= 400 && response.status < 500 ? "pin_unavailable" : "network"
  throw new OtaManifestResolveError(reason, `${url}: HTTP ${response.status}`)
}

/**
 * The manifest `model` takes from `file` (an index or a model manifest) at `source`, or null when the
 * pin offers that model nothing. Throws OtaManifestResolveError when it can't be resolved.
 */
export async function modelManifestUrl(
  file: unknown,
  source: string,
  model: OtaManifestModel,
  fetchImpl: typeof fetch,
): Promise<string | null> {
  const record = asRecord(file)
  if (!indexModels(record)) {
    const live2Manifest = record.product === "mentra-live-2"
    if (live2Manifest === (model === "mentra_live_2")) return source
    console.log(`OTA: ${source} is not a ${model} manifest`)
    return null
  }
  const entry = record[model] as {url?: unknown; sha256?: unknown} | undefined
  if (entry === undefined) {
    console.log(`OTA: ${source} has no ${model} firmware`)
    return null
  }
  if (
    typeof entry?.url !== "string" ||
    !/^https:\/\//.test(entry.url) ||
    typeof entry.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(entry.sha256)
  ) {
    throw new OtaManifestResolveError("pin_unavailable", `${source} has an invalid ${model} entry`)
  }
  const response = await get(entry.url, fetchImpl)
  let bytes: Uint8Array
  try {
    bytes = new Uint8Array(await response.arrayBuffer())
  } catch (error) {
    throw new OtaManifestResolveError("network", `${entry.url}: ${error}`)
  }
  const sha256 = await sha256Hex(bytes)
  if (sha256 === entry.sha256) return entry.url
  throw new OtaManifestResolveError(
    "pin_unavailable",
    `${model} manifest ${entry.url} has sha256 ${sha256}, not ${entry.sha256}`,
  )
}

/**
 * Resolves the connected model's manifest from the override or release pin. On a network failure
 * the last resolution of the same pin stands; with none, or when the pin itself is unusable, it
 * throws OtaManifestResolveError for the caller to report like any manifest failure.
 */
export async function refreshOtaManifestUrl(
  glassesUrl?: string | null,
  glassesBuildNumber?: string | null,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  const model = currentModel()
  if (model && hasOtaSource()) return otaSourceManifestUrl(model)
  const source = model && modernSource(glassesUrl, glassesBuildNumber)
  if (!model || !source) return resolveOtaManifestUrl(glassesUrl, glassesBuildNumber)
  let url: string | null
  try {
    const response = await get(source, fetchImpl)
    let file: unknown
    try {
      file = await response.json()
    } catch {
      throw new OtaManifestResolveError("pin_unavailable", `${source} is not JSON`)
    }
    url = await modelManifestUrl(file, source, model, fetchImpl)
  } catch (error) {
    console.warn(`OTA: cannot resolve the ${model} manifest from ${source}:`, error)
    const last = resolved?.model === model && resolved.source === source ? resolved : null
    if (last && error instanceof OtaManifestResolveError && error.reason === "network") return last.url
    throw error
  }
  resolved = {model, source, url}
  return url
}

/** For tests. */
export function resetOtaManifestUrl(): void {
  resolved = null
}

/** The dev app's application id (app.config.ts, `VARIANTS.dev`). */
const DEV_APP_ID = "com.mentra.mentra.dev"

function isMentraDevApp(): boolean {
  try {
    // Loaded here, not at the top: only a build with the default set asks.
    const Application = require("expo-application") as typeof import("expo-application")
    return Application.applicationId === DEV_APP_ID
  } catch {
    return false
  }
}

/**
 * Mentra Dev's build-time default for the custom OTA manifest URL (EXPO_PUBLIC_OTA_MANIFEST_URL_OVERRIDE), so a
 * lab build offers the glasses a PR's OTA without anyone setting it in Super Mode. Every other build ignores it.
 */
export function getOtaManifestUrlBuildDefault(): string | null {
  const value = process.env.EXPO_PUBLIC_OTA_MANIFEST_URL_OVERRIDE?.trim()
  if (!value || !/^https?:\/\//.test(value)) return null
  return isMentraDevApp() ? value : null
}

/**
 * The custom OTA manifest URL in effect for `model`: the one the person set for it (honored only while super mode
 * is on, since a wrong OTA manifest can brick glasses), else Mentra Dev's build-time default, an index for both
 * models, else none.
 */
export function getEffectiveOtaManifestUrlOverride(
  model: OtaManifestModel | null,
): {url: string; source: "user" | "build"} | null {
  const settings = useSettingsStore.getState()
  if (model && settings.getSetting(SETTINGS.super_mode.key)) {
    const value = settings.getSetting(OTA_MANIFEST_OVERRIDE_SETTING[model])
    const trimmed = typeof value === "string" ? value.trim() : ""
    if (trimmed) return {url: trimmed, source: "user"}
  }
  const buildDefault = getOtaManifestUrlBuildDefault()
  return buildDefault ? {url: buildDefault, source: "build"} : null
}

function getOtaManifestOverride(model: OtaManifestModel | null): string | null {
  return getEffectiveOtaManifestUrlOverride(model)?.url ?? null
}

function getHostReleasePin(): string | null {
  const configured = getConfigValues().otaManifestUrl
  if (configured !== undefined) return configured?.trim() || null
  const value = process.env.EXPO_PUBLIC_ASG_OTA_VERSION_URL?.trim()
  return value || null
}

function hasDeploymentOtaPolicy(): boolean {
  const config = getConfigValues()
  return config.otaManifestUrl !== undefined && !config.allowLegacyOtaFallback
}

function getEmbeddedEngineReleasePin(): string | null {
  const value = ENGINE_RELEASE_METADATA.otaManifestUrl?.trim()
  return value || null
}

export function hasConfiguredModernOtaManifestPin(): boolean {
  if (hasOtaSource()) return true
  return Boolean(
    selectModernOtaManifestPin({
      developerOverride: getOtaManifestOverride(currentModel()),
      hostReleasePin: getHostReleasePin(),
      engineReleasePin: getEmbeddedEngineReleasePin(),
    }),
  )
}

/** Legacy rescue manifests are intermediate targets before the release pin can be used. */
export function isLegacyOtaManifestSelected(glassesBuildNumber?: string | null): boolean {
  if (isLive2() || hasOtaSource()) return false
  return !hasDeploymentOtaPolicy() && isLegacyAsgOtaStartBuild(glassesBuildNumber)
}

/** An override is set, and these glasses' service app can't take a manifest URL: they are where it took them. */
export function isHeldByOtaOverride(glassesBuildNumber?: string | null): boolean {
  return Boolean(getOtaManifestOverride("mentra_live")) && isLegacyOtaManifestSelected(glassesBuildNumber)
}

/** The manifest the connected glasses get, as last resolved by refreshOtaManifestUrl. */
export function resolveOtaManifestUrl(glassesUrl?: string | null, glassesBuildNumber?: string | null): string | null {
  const model = currentModel()
  if (!model) return null
  if (hasOtaSource()) return otaSourceManifestUrl(model)
  const source = modernSource(glassesUrl, glassesBuildNumber)
  if (source) return resolved?.model === model && resolved.source === source ? resolved.url : null
  // Mentra Live 2 has no legacy manifest: without a pin it gets nothing.
  if (model === "mentra_live_2") return null
  // Pre-39 Live 1 glasses: their legacy manifest as it is, or none while an override holds them.
  return resolveDeploymentAwareOtaManifestPolicy({
    hostPolicyConfigured: hasDeploymentOtaPolicy(),
    glassesUrl,
    glassesBuildNumber,
    developerOverride: getOtaManifestOverride("mentra_live"),
    hostReleasePin: getHostReleasePin(),
    engineReleasePin: getEmbeddedEngineReleasePin(),
  })
}
