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
 * Mentra Live 2 never installs a Live 1 manifest: every pin and legacy rescue manifest below is
 * Live 1's, and its ASG client reports build 1, which reads as a pre-39 Live 1 client. A release
 * publishes Live 2's own manifest next to Live 1's, which names it in `mentra_live_2: {url, sha256}`
 * (.github/ci/live2-ota-manifest.mjs). Live 2 gets the manifest that pointer names, from the
 * developer override (super mode) or else the release pin; an override without a pointer is used as
 * it is. `refreshLive2OtaManifestUrl` resolves it before each check; the rest read the result.
 */
function isLive2(): boolean {
  return currentOtaModelProfile() === "live2_sw5100"
}

let live2Resolved: {source: string; url: string | null} | null = null

function live2Source(): {url: string; override: boolean} | null {
  const override = getOtaVersionUrlDevOverride()
  if (override) return {url: override, override: true}
  const pin = selectModernOtaManifestPin({hostReleasePin: getHostReleasePin(), engineReleasePin: getEmbeddedEngineReleasePin()})
  return pin ? {url: pin, override: false} : null
}

function live2ManifestUrl(): string | null {
  const source = live2Source()
  if (!source) return null
  if (live2Resolved?.source === source.url) return live2Resolved.url
  return source.override ? source.url : null
}

/**
 * Resolves Mentra Live 2's manifest: fetches the override or release pin and follows its
 * `mentra_live_2` pointer, checking the sha256 of what it names. A release without one has no Live 2
 * firmware (null). On a network failure nothing is cached and the last resolution stands.
 */
export async function refreshLive2OtaManifestUrl(fetchImpl: typeof fetch = fetch): Promise<string | null> {
  if (!isLive2()) return null
  const source = live2Source()
  if (!source) return null
  let manifest: unknown
  try {
    const response = await fetchImpl(source.url)
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    manifest = await response.json()
  } catch (error) {
    console.warn(`OTA: cannot read ${source.url} for Mentra Live 2's manifest:`, error)
    return live2ManifestUrl()
  }
  const pointer = (manifest as {mentra_live_2?: {url?: unknown; sha256?: unknown}} | null)?.mentra_live_2
  let url: string | null = source.override ? source.url : null
  if (pointer !== undefined) {
    url = null
    if (
      typeof pointer?.url === "string" &&
      /^https:\/\//.test(pointer.url) &&
      typeof pointer.sha256 === "string" &&
      /^[0-9a-f]{64}$/.test(pointer.sha256)
    ) {
      try {
        const response = await fetchImpl(pointer.url)
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const bytes = new Uint8Array(await response.arrayBuffer())
        const sha256 = await sha256Hex(bytes)
        if (sha256 === pointer.sha256) url = pointer.url
        else console.warn(`OTA: Mentra Live 2 manifest ${pointer.url} has sha256 ${sha256}, not ${pointer.sha256}`)
      } catch (error) {
        console.warn(`OTA: cannot read Mentra Live 2's manifest ${pointer.url}:`, error)
        return live2ManifestUrl()
      }
    } else {
      console.warn(`OTA: ${source.url} has an invalid mentra_live_2 pointer`)
    }
  } else if (!source.override) {
    console.log(`OTA: ${source.url} has no Mentra Live 2 firmware`)
  }
  live2Resolved = {source: source.url, url}
  return url
}

/** For tests. */
export function resetLive2OtaManifestUrl(): void {
  live2Resolved = null
}

function getOtaVersionUrlDevOverride(): string | null {
  // Super mode only: a wrong OTA manifest can brick glasses, so a saved
  // override is inert unless super mode is currently enabled.
  if (!useSettingsStore.getState().getSetting(SETTINGS.super_mode.key)) {
    return null
  }
  const value = useSettingsStore.getState().getSetting(SETTINGS.ota_version_url.key)
  const trimmed = typeof value === "string" ? value.trim() : ""
  return trimmed || null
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
  if (isLive2()) return Boolean(live2Source())
  return Boolean(
    selectModernOtaManifestPin({
      developerOverride: getOtaVersionUrlDevOverride(),
      hostReleasePin: getHostReleasePin(),
      engineReleasePin: getEmbeddedEngineReleasePin(),
    }),
  )
}

/** Legacy rescue manifests are intermediate targets before the release pin can be used. */
export function isLegacyOtaManifestSelected(glassesBuildNumber?: string | null): boolean {
  if (isLive2()) return false
  return !hasDeploymentOtaPolicy() && isLegacyAsgOtaStartBuild(glassesBuildNumber)
}

/** An override is set, and these glasses' service app can't take a manifest URL: they are where it took them. */
export function isHeldByOtaOverride(glassesBuildNumber?: string | null): boolean {
  return Boolean(getOtaVersionUrlDevOverride()) && isLegacyOtaManifestSelected(glassesBuildNumber)
}

export function resolveOtaManifestUrl(glassesUrl?: string | null, glassesBuildNumber?: string | null): string | null {
  if (isLive2()) return live2ManifestUrl()
  return resolveDeploymentAwareOtaManifestPolicy({
    hostPolicyConfigured: hasDeploymentOtaPolicy(),
    glassesUrl,
    glassesBuildNumber,
    developerOverride: getOtaVersionUrlDevOverride(),
    hostReleasePin: getHostReleasePin(),
    engineReleasePin: getEmbeddedEngineReleasePin(),
  })
}
