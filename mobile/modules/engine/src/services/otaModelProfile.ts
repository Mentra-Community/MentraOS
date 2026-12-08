import {DeviceTypes} from "../types/enums"

/**
 * Which OTA artifact family a glasses model installs. Live 1 takes the ASG APK plus MTK packages
 * and BES firmware from `firmware_live.json`. Live 2 (SW5100 + BES2700) takes SW5100 images,
 * which the phone cannot deliver yet, so it is refused rather than sent Live 1 MTK packages.
 */
export type OtaModelProfile = "live1_mtk" | "live2_sw5100_unsupported" | "unsupported"

function normalizedModel(value: string | null | undefined): string {
  return typeof value === "string" ? value.trim().toLowerCase() : ""
}

/** The glasses report a board name such as K900. That name is shared by Live 1 and Live 2. */
function isSharedHardwareName(name: string): boolean {
  return name.startsWith("k900")
}

/**
 * Which firmware family the phone may offer. Only a positively identified Mentra Live may receive
 * Live 1 packages. Mentra Live 2 is refused. An empty, conflicting, or unrecognized identity is
 * refused too: K900 alone cannot tell the products apart, and a Live 1 manifest must not be fetched
 * for it. A developer manifest override does not bypass this.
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
  if (reportedLive2 || pairedLive2) return "live2_sw5100_unsupported"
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
