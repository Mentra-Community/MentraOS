import type {MtkPatch, MtkUpdate, VersionJson} from "./OtaUpdateCheckService"

/** Each published downgrade patch's record, by its two versions (scripts/release_mtk_ota.py in mentra_live/mtk). */
export const MTK_DOWNGRADE_RECORD_BASE_URL = "https://mtkfirmware.mentraglass.com/"

export function normalizeMtkVersion(version: string): string {
  return version.trim().split("_").pop() ?? ""
}

const mtkVersionPattern = /^\d{8}(?:\.\d{1,9})?$/

/** The MTK this manifest pins: its full OTA's version, or else the one version its patches all end at. */
export function mtkTarget(manifest: VersionJson | undefined): string | null {
  if (typeof manifest?.mtk_full_ota?.end_firmware === "string") return normalizeMtkVersion(manifest.mtk_full_ota.end_firmware)
  let target: string | null = null
  for (const patch of manifest?.mtk_patches ?? []) {
    const end = typeof patch?.end_firmware === "string" ? normalizeMtkVersion(patch.end_firmware) : ""
    if (target !== null && target !== end) return null
    target = end
  }
  return target
}

/** A package to `target`: a patch from exactly `start`, or with null, the full OTA. Its download checks the rest. */
function isMtkPackage(entry: unknown, start: string | null, target: string): entry is MtkUpdate {
  const value = entry as Partial<MtkPatch> | null
  return (
    !!value &&
    (start === null
      ? value.start_firmware === undefined
      : typeof value.start_firmware === "string" && normalizeMtkVersion(value.start_firmware) === start) &&
    typeof value.end_firmware === "string" &&
    normalizeMtkVersion(value.end_firmware) === target
  )
}

export function mtkDowngradeRecordUrl(currentVersion: string, target: string): string {
  return `${MTK_DOWNGRADE_RECORD_BASE_URL}mtk_ota_downgrade_${normalizeMtkVersion(currentVersion)}_${normalizeMtkVersion(target)}.json`
}

/**
 * The MTK change the manifest asks for when the glasses run another MTK, in either direction: the
 * patch from this MTK, listed or else its published record (an older release's manifest predates
 * the newer MTK), which this adds to the manifest so the glasses get it on the hotspot; without
 * one (a development build has none), the full OTA, which installs over any build.
 */
export async function selectMtkUpdate(
  manifest: VersionJson | undefined,
  currentVersion: string | undefined,
  fetchRecord: (url: string) => Promise<unknown> = fetchMtkDowngradeRecord,
): Promise<MtkUpdate | null> {
  const target = mtkTarget(manifest)
  const current = currentVersion ? normalizeMtkVersion(currentVersion) : ""
  if (!manifest || !target || !mtkVersionPattern.test(current) || current === target) return null
  const listed = [...(manifest.mtk_patches ?? []), ...(manifest.mtk_downgrade_patches ?? [])]
  const patch = listed.find((entry) => isMtkPackage(entry, current, target))
  if (patch) return patch
  const url = mtkDowngradeRecordUrl(current, target)
  try {
    const record = await fetchRecord(url)
    if (isMtkPackage(record, current, target)) {
      manifest.mtk_downgrade_patches = [...(manifest.mtk_downgrade_patches ?? []), record as MtkPatch]
      return record
    }
  } catch (error) {
    console.log(`OTA: no MTK patch ${current} -> ${target} at ${url}`, error)
  }
  return isMtkPackage(manifest.mtk_full_ota, null, target) ? manifest.mtk_full_ota! : null
}

/** A Live 2 (SW5100) system version: the build's incremental, as the glasses' VelaOtaPolicy reads it. */
const live2VersionPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/

/**
 * Whether the glasses report a Live 2 system version. A Live 1 MTK version is a date, so a K900
 * paired as Live 2 that reports one is Live 1 hardware and must not get Live 2 firmware.
 */
export function isLive2SystemVersion(version: string | undefined | null): boolean {
  const value = version?.trim() ?? ""
  return live2VersionPattern.test(value) && !mtkVersionPattern.test(normalizeMtkVersion(value))
}

/**
 * The Live 2 system package the glasses would install, mirroring the ASG client's VelaOtaPolicy
 * (sw5100_patches and sw5100_full_ota in Live 2's manifest):
 * a patch from exactly this build, or else the full OTA, when the manifest pins another build. The
 * glasses also check device, platform, the package's metadata and that the target is newer; the
 * phone cannot see the build time, so it leaves that to them. Live 1's downgrade records are never
 * fetched for Live 2.
 */
export function selectLive2SystemUpdate(manifest: VersionJson | undefined, currentVersion: string | undefined): MtkUpdate | null {
  const current = currentVersion?.trim() ?? ""
  if (!manifest || !isLive2SystemVersion(current)) return null
  const differs = (entry: Partial<MtkPatch> | null | undefined): boolean =>
    !!entry && typeof entry.end_firmware === "string" && live2VersionPattern.test(entry.end_firmware) && entry.end_firmware !== current
  const patch = (manifest.sw5100_patches ?? []).find((entry) => differs(entry) && entry.start_firmware === current)
  if (patch) return patch
  const full = manifest.sw5100_full_ota
  return differs(full) && full!.start_firmware === undefined ? full! : null
}

async function fetchMtkDowngradeRecord(url: string): Promise<unknown> {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return response.json()
}
