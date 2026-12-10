import {DeviceTypes} from "../types/enums"

/**
 * Which OTA artifact family a glasses model installs. Live 1 takes the ASG APK plus MTK packages
 * and BES firmware from `firmware_live.json`. Live 2 (SW5100 + BES2700) takes a firmware-only
 * manifest: the SW5100 system in `mtk_full_ota`/`mtk_patches`, versioned by the build's
 * incremental (such as 37863) rather than a date, and BES in `bes_firmware`. Its ASG client is part
 * of the system image, so the phone never offers it an APK. Live 2 never reads a Live 1 manifest:
 * it follows the `mentra_live_2` pointer in the release pin or the developer override
 * (otaManifestUrl.ts).
 */
export type OtaModelProfile = "live1_mtk" | "live2_sw5100" | "unsupported"

/** Whether the phone may check for and start an OTA on glasses with this profile. */
export function isPhoneOtaProfile(profile: OtaModelProfile): boolean {
  return profile === "live1_mtk" || profile === "live2_sw5100"
}

function normalizedModel(value: string | null | undefined): string {
  return typeof value === "string" ? value.trim().toLowerCase() : ""
}

/** The glasses report a board name such as K900. That name is shared by Live 1 and Live 2. */
function isSharedHardwareName(name: string): boolean {
  return name.startsWith("k900")
}

/**
 * Which firmware family the phone may offer. Only a positively identified Mentra Live may receive
 * Live 1 packages, and Mentra Live 2 only the Live 2 manifest. An empty, conflicting, or
 * unrecognized identity is refused: K900 alone cannot tell the products apart, and a Live 1
 * manifest must not be fetched for it. A developer manifest override does not bypass this. Because
 * a K900 paired as Live 2 may still be Live 1 hardware, the update check also requires Live 2
 * glasses to report a non-date system version (isLive2SystemVersion).
 */
export function getOtaModelProfile(
  model: string | null | undefined,
  pairedModel?: string | null,
): OtaModelProfile {
  const reported = normalizedModel(model)
  const paired = normalizedModel(pairedModel)
  const live = DeviceTypes.LIVE.toLowerCase()
  const live2 = DeviceTypes.LIVE_2.toLowerCase()
  const reportedLive = reported === live
  const pairedLive = paired === live
  const reportedLive2 = reported === live2
  const pairedLive2 = paired === live2
  if ((reportedLive && pairedLive2) || (reportedLive2 && pairedLive)) return "unsupported"
  if (reportedLive2 || pairedLive2) return "live2_sw5100"
  if (pairedLive && (reported === "" || reportedLive || isSharedHardwareName(reported))) return "live1_mtk"
  if (reportedLive && (paired === "" || pairedLive || isSharedHardwareName(paired))) return "live1_mtk"
  return "unsupported"
}

/**
 * Shape reserved for SW5100 images in the OTA manifest. Nothing reads or installs it yet; it only
 * fixes the field so a later manifest can carry the image next to `mtk_patches`/`mtk_full_ota`
 * without Live 1 phones, which ignore unknown keys, misreading it.
 */
export interface Sw5100Image {
  /** Image version the glasses report once installed. */
  version: string
  url: string
  sha256: string
  size: number
  /** SW5100 version this image can be applied to, or absent for a full image. */
  start_version?: string
}

/**
 * The hotspot OTA version the phone acts on. Mentra Live 2 always takes an update over its own
 * hotspot (SoftAP), but its ASG client reports 0: it detects the Veda as generic Android, not K900.
 * So Live 2 counts as hotspot-capable (version 1 at least). Every other profile, Mentra Live 1
 * included, keeps exactly what its glasses report.
 */
export function hotspotOtaVersionFor(profile: OtaModelProfile, reported: number | null | undefined): number {
  const version = reported ?? 0
  return profile === "live2_sw5100" ? Math.max(version, 1) : version
}
