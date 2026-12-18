import BluetoothSdk, {type OtaUpdateInfo} from "@mentra/bluetooth-sdk"
import {otaLocalNetwork} from "@mentra/bluetooth-sdk/ota-transport"
import {otaDeviceSessionRevision} from "./OtaDeviceSession"
import {ENGINE_RELEASE_METADATA} from "../generated/releaseMetadata"
import {getGlassesSystemTimeMs, isGlassesConnected, useGlassesStore, waitForGlassesState} from "../stores/glasses"
import {maybeFixGlassesClockFromVersionInfo} from "./glassesClockSync"
import {
  hasConfiguredModernOtaManifestPin,
  isHeldByOtaOverride,
  isLegacyOtaManifestSelected,
  OtaManifestResolveError,
  refreshOtaManifestUrl,
} from "./otaManifestUrl"
import {resolveOtaReleaseVersion} from "./otaReleaseVersion"
import {isLive2SystemVersion, selectLive2SystemUpdate, selectMtkUpdate} from "./mtkUpdate"
import {currentOtaModelProfile} from "./currentOtaModelProfile"
import {isPhoneOtaProfile, type OtaModelProfile} from "./otaModelProfile"
import {observeManifestNativeErrors} from "./otaNativeNetworkDiagnostics"
import {getConfigValues, type OtaSource} from "../runtime/bootstrap"

export interface VersionInfo {
  versionCode: number
  versionName: string
  downloadUrl: string
  apkSize: number
  sha256: string
  releaseNotes: string
  isRequired?: boolean
}

export interface MtkPatch {
  start_firmware: string
  end_firmware: string
  url: string
  sha256?: string
}

export interface MtkFullOta {
  start_firmware?: never
  end_firmware: string
  url: string
  sha256: string
  size: number
}

export type MtkUpdate = MtkPatch | MtkFullOta

export interface BesFirmware {
  version: string
  url: string
  sha256?: string
}

export interface VersionJson {
  releaseVersion?: string
  apps?: {
    [packageName: string]: VersionInfo
  }
  mtk_patches?: MtkPatch[]
  mtk_full_ota?: MtkFullOta
  /** Added by this app on a downgrade: the older release's manifest predates the newer MTK. */
  mtk_downgrade_patches?: MtkPatch[]
  /** Live 2 downgrade patches the phone found by their records (selectLive2SystemUpdate). */
  sw5100_downgrade_patches?: MtkPatch[]
  bes_firmware?: BesFirmware
  /** Mentra Live 2's SW5100 system (live2-ota-manifest.mjs), in place of Live 1's mtk_* keys. */
  sw5100_patches?: MtkPatch[]
  sw5100_full_ota?: MtkFullOta
  /**
   * Mentra Live 2's ASG APK, keyed like `apps`. Not in `apps`, which its manifest keeps empty: a
   * client from before Live 2 could install APKs takes an `apps` APK before the system, and
   * never gets to the system that brings the installer.
   */
  sw5100_apps?: {
    [packageName: string]: VersionInfo
  }
  versionCode?: number
  versionName?: string
  downloadUrl?: string
  apkSize?: number
  sha256?: string
  releaseNotes?: string
}

export interface OtaCheckResult {
  hasCheckCompleted: boolean
  updateAvailable: boolean
  latestVersionInfo: VersionInfo | null
  updates: string[]
  /** Selected MTK artifact: exact-base incremental, otherwise a newer full OTA. */
  mtkPatch: MtkUpdate | null
  besVersion: string | null
  /** True when the pending APK step installs an OLDER build than the glasses currently run. */
  isApkDowngrade: boolean
  /**
   * Raw manifest JSON (stringified) this check actually fetched, or null when the
   * fetch failed. Lets change-watchers baseline on exactly what the check saw,
   * instead of racing it with a second fetch of the same URL.
   */
  manifestBody: string | null
  /** Coordinated release identity for the selected OTA pin. */
  releaseVersion: string | null
  /**
   * Why the check failed, when it did. "network" is retryable (connection/server
   * trouble); "pin_unavailable" is permanent for this app build (manifest 404/gone,
   * unparseable, or carrying no valid ASG pin) — the remedy is updating the app.
   * "version_info" means fresh device versions or the legacy migration could not be verified.
   * "bes_version" means Mentra Live 2's glasses have not proven their BES version yet (they prove
   * it at link-up and after a BES restart): the check is retried, and nothing is offered meanwhile.
   */
  checkFailureReason?: "network" | "pin_unavailable" | "version_info" | "bes_version"
}

/**
 * Package the stock glasses client installs as, and the key every apps-shaped manifest pins the
 * ASG APK under. Android forces a distinct package (`.thirdparty` suffix) on any build not signed
 * with Mentra's release key, so a client reporting anything else is a sideloaded build that
 * coexists with the stock system app.
 */
export const STOCK_ASG_PACKAGE = "com.mentra.asg_client"

export type OtaCheckSkippedReason =
  | "disconnected"
  | "missing_build"
  | "dev_build"
  | "unofficial_client"
  | "unsupported_model"

export interface OtaCheckCurrentGlassesResult extends OtaCheckResult {
  updateInfo: OtaUpdateInfo | null
  isRequired: boolean
  skippedReason?: OtaCheckSkippedReason
  manifestUrl?: string
  buildNumber?: string
  /** Glasses client package, when it reported one. Set on an `unofficial_client` skip. */
  packageName?: string
  mtkFirmwareVersion?: string
  besFirmwareVersion?: string
}

export interface OtaCheckCurrentGlassesOptions {
  waitForBuildNumberMs?: number
  waitForBesVersionMs?: number
  waitForMtkVersionMs?: number
  /** During an approved chain, wait for legacy rescue to hand off to the release pin. */
  waitForLegacyMigrationMs?: number
  refreshVersionInfo?: boolean
  fixClockBeforeCheck?: boolean
}

function emptyCheckResult(
  skippedReason?: OtaCheckSkippedReason,
  extra?: Partial<OtaCheckCurrentGlassesResult>,
): OtaCheckCurrentGlassesResult {
  return {
    hasCheckCompleted: false,
    updateAvailable: false,
    latestVersionInfo: null,
    updates: [],
    mtkPatch: null,
    besVersion: null,
    isApkDowngrade: false,
    manifestBody: null,
    releaseVersion: null,
    updateInfo: null,
    isRequired: true,
    skippedReason,
    ...extra,
  }
}

function glassesConnectedNow(): boolean {
  return isGlassesConnected(useGlassesStore.getState().connection)
}

type ManifestFetchResult = {json: VersionJson | null; failureReason?: "network" | "pin_unavailable"}

let manifestFetchSequence = 0

function logManifestNetwork(
  requestId: number,
  stage: "start" | "fetch-failed" | "http-failed" | "body-failed",
  startedAtMs: number,
  status?: number,
): void {
  // Read immediately at the named stage. Native sampledAtMs identifies the actual
  // collection time; Android's separate getters are an observation, not an atomic route lock.
  try {
    const network = otaLocalNetwork.getNetworkDiagnostics()
    // One JSON line survives both React Native logcat and the incident phone log buffer.
    console.log(
      `OTA: manifest network observation ${JSON.stringify({
        requestId,
        stage,
        elapsedMs: Math.max(0, Date.now() - startedAtMs),
        status,
        observation: network ? "collected" : "native-module-unavailable",
        network,
      })}`,
    )
  } catch {
    // Diagnostic failure must not turn a successful update check into a failure.
    console.log(
      `OTA: manifest network observation ${JSON.stringify({requestId, stage, observation: "native-read-failed"})}`,
    )
  }
}

async function fetchVersionInfoDetailed(url: string): Promise<ManifestFetchResult> {
  const requestId = ++manifestFetchSequence
  const startedAtMs = Date.now()
  logManifestNetwork(requestId, "start", startedAtMs)
  const stopNativeObservation = observeManifestNativeErrors(requestId, startedAtMs)
  try {
    const response = await fetch(url)
    if (!response.ok) {
      logManifestNetwork(requestId, "http-failed", startedAtMs, response.status)
      console.warn("Failed to fetch version info:", response.status)
      // 4xx: the manifest does not exist (or is gone) — permanent for this app
      // build, retrying cannot help. Everything else is transient server/network
      // trouble and retryable.
      return {
        json: null,
        failureReason: response.status >= 400 && response.status < 500 ? "pin_unavailable" : "network",
      }
    }
    try {
      return {json: await response.json()}
    } catch (parseError) {
      logManifestNetwork(requestId, "body-failed", startedAtMs, response.status)
      console.warn("OTA: manifest is not valid JSON:", parseError)
      return {json: null, failureReason: "pin_unavailable"}
    }
  } catch (error) {
    logManifestNetwork(requestId, "fetch-failed", startedAtMs)
    console.warn("OTA: Error fetching version info:", error)
    return {json: null, failureReason: "network"}
  } finally {
    stopNativeObservation()
  }
}

/** The manifest a host's otaSource supplies: anything it can't give or that isn't JSON is unavailable. */
async function readSourceManifest(source: OtaSource, profile: OtaModelProfile): Promise<ManifestFetchResult> {
  const model = profile === "live2_sw5100" ? "mentra_live_2" : "mentra_live"
  try {
    return {json: JSON.parse(await source.manifest(model))}
  } catch (error) {
    console.warn(`OTA: the host's ${model} manifest is unavailable:`, error)
    return {json: null, failureReason: "pin_unavailable"}
  }
}

export async function fetchVersionInfo(url: string): Promise<VersionJson | null> {
  return (await fetchVersionInfoDetailed(url)).json
}

export function checkVersionUpdateAvailable(
  currentBuildNumber: string | undefined,
  versionJson: VersionJson | null,
): boolean {
  return getApkUpdateDirection(currentBuildNumber, versionJson) !== null
}

/**
 * Direction of the pending APK change, or null when the glasses already match the manifest.
 * Every apps-shaped manifest the phone drives is an exact pin, so both directions are
 * actionable (mirroring the glasses-side `DowngradeGate`); the ancient top-level manifest
 * shape stays upgrade-only, and zeroed rescue pins are never actionable.
 */
export function getApkUpdateDirection(
  currentBuildNumber: string | undefined,
  versionJson: VersionJson | null,
): "upgrade" | "downgrade" | null {
  if (!currentBuildNumber || !versionJson) {
    return null
  }

  const currentVersion = parseInt(currentBuildNumber, 10)
  if (isNaN(currentVersion)) {
    return null
  }

  let serverVersion: number | undefined
  let exactPin = false

  const appEntry = asgAppEntry(versionJson)
  if (appEntry) {
    serverVersion = appEntry.versionCode
    exactPin = true
  } else if (versionJson.versionCode) {
    serverVersion = versionJson.versionCode
  }

  if (!serverVersion || isNaN(serverVersion)) {
    return null
  }

  if (serverVersion > currentVersion) {
    return "upgrade"
  }
  // Downgrades require an exact pin.
  if (serverVersion < currentVersion && exactPin) {
    return "downgrade"
  }
  return null
}

/** The manifest's stock ASG client entry: in `apps`, or `sw5100_apps` for Mentra Live 2. */
export function asgAppEntry(versionJson: VersionJson): VersionInfo | undefined {
  return versionJson.apps?.[STOCK_ASG_PACKAGE] ?? versionJson.sw5100_apps?.[STOCK_ASG_PACKAGE]
}

export function getLatestVersionInfo(versionJson: VersionJson | null): VersionInfo | null {
  if (!versionJson) {
    return null
  }

  const appEntry = asgAppEntry(versionJson)
  if (appEntry) {
    return appEntry
  }

  if (versionJson.versionCode) {
    return {
      versionCode: versionJson.versionCode,
      versionName: versionJson.versionName || "",
      downloadUrl: versionJson.downloadUrl || "",
      apkSize: versionJson.apkSize || 0,
      sha256: versionJson.sha256 || "",
      releaseNotes: versionJson.releaseNotes || "",
    }
  }

  return null
}

/**
 * Whether the manifest's BES firmware applies: its version differs from the installed one, in
 * either direction, or, on Mentra Live, the installed one is unknown, mirroring its glasses-side
 * `BesUpdateGate`. Mentra Live 2 never gets here without a proven version (checkForOtaUpdate).
 */
export function checkBesUpdate(besFirmware: BesFirmware | undefined, currentVersion: string | undefined): boolean {
  if (!besFirmware) {
    return false
  }

  if (!currentVersion) {
    console.log(`📱 BES current version unknown - assuming update needed (server: ${besFirmware.version})`)
    return true
  }
  return besFirmware.version !== currentVersion
}

/**
 * Compare a manifest with the glasses. For Live 2 (`live2_sw5100`) the system update follows the
 * Live 2 build-incremental rules (selectLive2SystemUpdate). Its ASG client is part of the system
 * image, so an update that changes the system installs no APK: the APK alone is the update when
 * the system is current, in either direction, as the manifest pins it. The phone installs Live 2's
 * BES and the glasses the system or the APK, side by side.
 */
function failedCheck(checkFailureReason: NonNullable<OtaCheckResult["checkFailureReason"]>): OtaCheckResult {
  return {
    hasCheckCompleted: false,
    updateAvailable: false,
    latestVersionInfo: null,
    updates: [],
    mtkPatch: null,
    besVersion: null,
    isApkDowngrade: false,
    manifestBody: null,
    releaseVersion: null,
    checkFailureReason,
  }
}

export async function checkForOtaUpdate(
  otaVersionUrl: string,
  currentBuildNumber: string,
  currentMtkVersion?: string,
  currentBesVersion?: string,
  profile: OtaModelProfile = "live1_mtk",
): Promise<OtaCheckResult> {
  const live2 = profile === "live2_sw5100"
  // A host's otaSource is the whole update, offline: its manifest, and no downgrade records to look up.
  const otaSource = getConfigValues().otaSource
  try {
    console.log("OTA: Checking for OTA update - URL: " + otaVersionUrl + ", current build: " + currentBuildNumber)
    const fetched = otaSource
      ? await readSourceManifest(otaSource, profile)
      : await fetchVersionInfoDetailed(otaVersionUrl)
    const versionJson = fetched.json
    if (!versionJson) {
      return {
        hasCheckCompleted: false,
        updateAvailable: false,
        latestVersionInfo: null,
        updates: [],
        mtkPatch: null,
        besVersion: null,
        isApkDowngrade: false,
        manifestBody: null,
        releaseVersion: null,
        checkFailureReason: fetched.failureReason ?? "network",
      }
    }
    const latestVersionInfo = getLatestVersionInfo(versionJson)

    // A manifest whose ASG pin is missing/zeroed cannot verify anything for modern
    // glasses (zeroed pins are only legitimate in the frozen legacy rescue manifests
    // that pre-39 glasses are checked against). Report the check as FAILED rather
    // than silently completing as "up to date" — an unverifiable state must never
    // present as a verified one. A host's otaSource manifest is exactly what the host installs:
    // one without an ASG entry leaves the ASG client as it is.
    const currentVersionNumber = parseInt(currentBuildNumber, 10)
    const pinnedEntry = versionJson ? asgAppEntry(versionJson) : undefined
    const pinnedVersion = pinnedEntry?.versionCode ?? versionJson?.versionCode
    if (
      !live2 &&
      !otaSource &&
      versionJson &&
      Number.isFinite(currentVersionNumber) &&
      currentVersionNumber >= 39 &&
      !(typeof pinnedVersion === "number" && pinnedVersion > 0)
    ) {
      console.error(
        `OTA: manifest at ${otaVersionUrl} has no valid ASG pin (versionCode=${String(
          pinnedVersion,
        )}) - treating check as failed`,
      )
      return failedCheck("pin_unavailable")
    }

    // Mentra Live 2 compares exact BES versions: a manifest BES without a version can't be
    // installed and verified, and glasses that have not proven their BES yet can't be compared.
    if (live2 && versionJson.bes_firmware) {
      if (!versionJson.bes_firmware.version) {
        console.error(`OTA: manifest at ${otaVersionUrl} has a BES firmware without a version - treating check as failed`)
        return failedCheck("pin_unavailable")
      }
      if (!currentBesVersion) {
        console.log("OTA: the glasses have not proven their BES version yet - checking again later")
        return failedCheck("bes_version")
      }
    }

    const mtkPatch = live2
      ? await selectLive2SystemUpdate(versionJson, currentMtkVersion, otaSource ? null : undefined)
      : await selectMtkUpdate(versionJson, currentMtkVersion, otaSource ? null : undefined)
    const mtkUpdateAvailable = mtkPatch !== null
    if (!currentMtkVersion && versionJson?.mtk_patches?.length) {
      console.log(`OTA: MTK current version unknown - skipping MTK patch check`)
    }
    console.log(
      `OTA: MTK patch available: ${mtkUpdateAvailable ? "yes" : "no"} (current MTK: ${currentMtkVersion || "unknown"})`,
    )

    const direction = getApkUpdateDirection(currentBuildNumber, versionJson)
    const apkDirection =
      live2 && (!versionJson.sw5100_apps?.[STOCK_ASG_PACKAGE] || mtkUpdateAvailable)
        ? null
        : direction
    const apkUpdateAvailable = apkDirection !== null
    console.log(
      `OTA: APK update available: ${apkUpdateAvailable} (current: ${currentBuildNumber}, direction: ${
        apkDirection ?? "none"
      })`,
    )

    const besUpdateAvailable = checkBesUpdate(versionJson?.bes_firmware, currentBesVersion)
    console.log(`OTA: BES update available: ${besUpdateAvailable} (current BES: ${currentBesVersion || "unknown"})`)

    const updates: string[] = []
    if (apkUpdateAvailable) updates.push("apk")
    if (mtkUpdateAvailable) updates.push("mtk")
    if (besUpdateAvailable) updates.push("bes")

    console.log(`OTA: OTA check result - updates available: ${updates.length > 0}, updates: [${updates.join(", ")}]`)

    return {
      hasCheckCompleted: true,
      updateAvailable: updates.length > 0,
      latestVersionInfo,
      updates,
      mtkPatch,
      besVersion: versionJson?.bes_firmware?.version || null,
      // Mentra Live 2 installs whatever client the manifest pins, older or newer, the same way,
      // keeping the glasses' data: there is no downgrade to tell apart.
      isApkDowngrade: !live2 && apkDirection === "downgrade",
      manifestBody: versionJson ? JSON.stringify(versionJson) : null,
      releaseVersion: resolveOtaReleaseVersion({
        manifestReleaseVersion: versionJson.releaseVersion,
        manifestUrl: otaVersionUrl,
        packagedManifestUrl: ENGINE_RELEASE_METADATA.otaManifestUrl,
        packagedReleaseIdentity: ENGINE_RELEASE_METADATA.releaseIdentity,
      }),
    }
  } catch (error) {
    console.error("Error checking for OTA update:", error)
    return {
      hasCheckCompleted: false,
      updateAvailable: false,
      latestVersionInfo: null,
      updates: [],
      mtkPatch: null,
      besVersion: null,
      isApkDowngrade: false,
      manifestBody: null,
      releaseVersion: null,
      checkFailureReason: "network",
    }
  }
}

let versionInfoRefresh: {revision: number; promise: Promise<void>} | null = null
const checkedDevices = new WeakMap<OtaCheckCurrentGlassesResult, number>()

/** Reject a checked offer after its paired device was replaced or forgotten. */
export function isOtaCheckForCurrentDevice(result: OtaCheckCurrentGlassesResult): boolean {
  const checkedRevision = checkedDevices.get(result)
  return checkedRevision === undefined || checkedRevision === otaDeviceSessionRevision()
}

const VERSION_INFO_ATTEMPTS = 2

function isRequestTimeout(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as {code?: unknown}).code === "request_timeout"
}

/**
 * The glasses can answer just after the native deadline: right after a BES restart their
 * outbound queue held a version reply for 12 s, and it reached the phone as the request
 * expired. Ask once more while the same glasses stay connected, rather than report their
 * versions unreadable while the reply is on its way.
 */
async function requestVersionInfoAgainAfterTimeout(revision: number) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await BluetoothSdk.requestVersionInfo()
    } catch (error) {
      if (
        attempt >= VERSION_INFO_ATTEMPTS ||
        !isRequestTimeout(error) ||
        revision !== otaDeviceSessionRevision() ||
        !glassesConnectedNow()
      )
        throw error
      console.warn("OTA: the glasses did not answer the version request in time - asking again")
    }
  }
}

async function refreshGlassesVersionInfo(): Promise<void> {
  // The background checker and mounted flow may check together. The native SDK
  // allows one version request at a time, so share its fresh response.
  const revision = otaDeviceSessionRevision()
  // Native permits only one request across all devices. Wait for an old pair's
  // request to release that slot, without using its response or failure for B.
  while (versionInfoRefresh && versionInfoRefresh.revision !== revision) {
    await versionInfoRefresh.promise.catch(() => {})
    if (revision !== otaDeviceSessionRevision()) return
  }
  if (versionInfoRefresh?.revision === revision) return versionInfoRefresh.promise
  const refresh = {revision, promise: Promise.resolve()}
  refresh.promise = requestVersionInfoAgainAfterTimeout(revision)
    .then((versionInfo) => {
      if (revision === otaDeviceSessionRevision()) useGlassesStore.getState().setGlassesInfo(versionInfo)
    })
    .finally(() => {
      if (versionInfoRefresh === refresh) versionInfoRefresh = null
    })
  versionInfoRefresh = refresh
  return refresh.promise
}

export async function checkCurrentGlassesForUpdate(
  options: OtaCheckCurrentGlassesOptions = {},
): Promise<OtaCheckCurrentGlassesResult> {
  const deviceRevision = otaDeviceSessionRevision()
  const deviceChanged = () => deviceRevision !== otaDeviceSessionRevision()
  const {
    waitForBuildNumberMs = 0,
    waitForBesVersionMs = 5000,
    waitForMtkVersionMs = 2000,
    waitForLegacyMigrationMs = 0,
    refreshVersionInfo = true,
    fixClockBeforeCheck = true,
  } = options

  if (deviceChanged() || !glassesConnectedNow()) {
    return emptyCheckResult("disconnected")
  }

  // Only a positively identified Mentra Live may read a Live 1 manifest, and only Mentra Live 2 a
  // Live 2 one (the developer override, see otaManifestUrl.ts). A future product and an unknown or
  // conflicting identity are refused before any fetch, including a developer manifest override.
  const profile = currentOtaModelProfile()
  const live2 = profile === "live2_sw5100"
  if (!isPhoneOtaProfile(profile)) {
    console.log("OTA: check skipped - phone OTA is not supported yet for this glasses model")
    useGlassesStore.getState().setOtaUpdateAvailable(null)
    return emptyCheckResult("unsupported_model")
  }

  if (!hasConfiguredModernOtaManifestPin()) {
    console.log("OTA: check skipped - this app or Engine package has no embedded OTA manifest pin")
    return emptyCheckResult("dev_build")
  }

  if (refreshVersionInfo) {
    try {
      await refreshGlassesVersionInfo()
      if (deviceChanged()) return emptyCheckResult("disconnected")
    } catch (error) {
      console.warn("OTA: Failed to request version_info from glasses:", error)
      return emptyCheckResult(undefined, {checkFailureReason: "version_info"})
    }
  }

  let buildNumber = useGlassesStore.getState().buildNumber
  if (!buildNumber && waitForBuildNumberMs > 0) {
    await waitForGlassesState("buildNumber", (value) => !!value, waitForBuildNumberMs)
    if (deviceChanged()) return emptyCheckResult("disconnected")
    buildNumber = useGlassesStore.getState().buildNumber
  }

  if (!buildNumber || !(parseInt(buildNumber, 10) > 0)) {
    // Covers absent, non-numeric, and zero build numbers: a glasses version we
    // cannot parse means nothing is verifiable, so skip rather than ghost an
    // "up to date" result from a comparison that never really ran.
    return emptyCheckResult("missing_build")
  }

  // A sideloaded ASG client installs under its own package (Android forces the `.thirdparty`
  // suffix on any build not signed with Mentra's release key) and coexists with the stock system
  // app. Its build number is therefore not comparable to the manifest's pin, and installing the
  // manifest APK would replace the stock package while the sideloaded client keeps holding the
  // link and reporting its own unchanged version — an update prompt that can never be satisfied.
  // Absent means the glasses predate the field: assume stock, preserving existing behavior.
  // Live 2 glasses on Thundercomm's image run its `.thirdparty` build: they still take the system
  // update, which brings the stock client, but no APK.
  const packageName = useGlassesStore.getState().packageName
  const otherClient = !!packageName && packageName !== STOCK_ASG_PACKAGE
  if (!live2 && otherClient) {
    console.log(`OTA: check skipped - glasses run an unofficial client (${packageName})`)
    return emptyCheckResult("unofficial_client", {buildNumber, packageName})
  }

  if (deviceChanged() || !glassesConnectedNow()) {
    return emptyCheckResult("disconnected")
  }

  // Mentra Live 2's BES reports its version in its hello as the link starts, or none is known
  // yet: no wait, and no guess (checkForOtaUpdate).
  let besFirmwareVersion = useGlassesStore.getState().besFirmwareVersion
  if (!live2 && !besFirmwareVersion && waitForBesVersionMs > 0) {
    console.log("OTA: BES version still unknown - waiting up to 5s for it to arrive...")
    await waitForGlassesState("besFirmwareVersion", (value) => !!value, waitForBesVersionMs)
    besFirmwareVersion = useGlassesStore.getState().besFirmwareVersion
    if (besFirmwareVersion) {
      console.log(`OTA: BES version arrived: ${besFirmwareVersion}`)
    } else {
      console.log("OTA: BES version still unknown after extended wait - will assume BES update if published")
    }
  }

  if (deviceChanged() || !glassesConnectedNow()) {
    return emptyCheckResult("disconnected")
  }

  let mtkFirmwareVersion = useGlassesStore.getState().mtkFirmwareVersion
  if (!mtkFirmwareVersion && waitForMtkVersionMs > 0) {
    await waitForGlassesState("mtkFirmwareVersion", (value) => !!value, waitForMtkVersionMs)
    mtkFirmwareVersion = useGlassesStore.getState().mtkFirmwareVersion
  }

  if (deviceChanged() || !glassesConnectedNow()) {
    return emptyCheckResult("disconnected")
  }

  // A K900 paired as Live 2 may be Live 1 hardware: only glasses reporting a Live 2 system version
  // (a build incremental, not a Live 1 date) may get Live 2 firmware.
  if (live2 && !isLive2SystemVersion(mtkFirmwareVersion)) {
    console.log(`OTA: check skipped - glasses paired as Live 2 report system version "${mtkFirmwareVersion || ""}"`)
    useGlassesStore.getState().setOtaUpdateAvailable(null)
    return emptyCheckResult("unsupported_model")
  }

  if (fixClockBeforeCheck) {
    const systemTimeMs = getGlassesSystemTimeMs()
    await maybeFixGlassesClockFromVersionInfo(systemTimeMs > 0 ? systemTimeMs : undefined).catch((error) => {
      console.warn("OTA: clock fix attempt failed; continuing OTA check", error)
    })
  }

  if (deviceChanged()) return emptyCheckResult("disconnected")
  let manifestUrl: string | null
  try {
    manifestUrl = await refreshOtaManifestUrl(useGlassesStore.getState().otaVersionUrl, buildNumber)
  } catch (error) {
    if (!(error instanceof OtaManifestResolveError)) throw error
    if (deviceChanged()) return emptyCheckResult("disconnected")
    // Reported like a manifest that could not be fetched (checkForOtaUpdate): retryable or unavailable.
    return emptyCheckResult(undefined, {
      checkFailureReason: error.reason,
      buildNumber,
      mtkFirmwareVersion,
      besFirmwareVersion,
    })
  }
  if (deviceChanged()) return emptyCheckResult("disconnected")
  if (!manifestUrl && isHeldByOtaOverride(buildNumber)) {
    // The override took these glasses to its set and they can't follow it further: up to date there.
    console.log("OTA: glasses are at the developer override's set; nothing to install until it is cleared")
    return {...emptyCheckResult(), hasCheckCompleted: true}
  }
  if (!manifestUrl) {
    console.log("OTA: check skipped - no OTA manifest pin resolved")
    return emptyCheckResult("dev_build")
  }
  const result = await checkForOtaUpdate(manifestUrl, buildNumber, mtkFirmwareVersion, besFirmwareVersion, profile)

  if (deviceChanged()) return emptyCheckResult("disconnected")
  if (!result.hasCheckCompleted) {
    return {
      ...result,
      updateInfo: null,
      isRequired: true,
      manifestUrl,
      buildNumber,
      mtkFirmwareVersion,
      besFirmwareVersion,
    }
  }

  const mtkUpdatedThisSession = useGlassesStore.getState().mtkUpdatedThisSession
  let filteredUpdates = result.updates
  if (otherClient && filteredUpdates.includes("apk")) {
    console.log(`OTA: no APK for the glasses' own client (${packageName})`)
    filteredUpdates = filteredUpdates.filter((update) => update !== "apk")
  }
  if (mtkUpdatedThisSession && filteredUpdates.includes("mtk")) {
    console.log("OTA: Filtering out MTK - already updated this session (pending reboot)")
    filteredUpdates = filteredUpdates.filter((update) => update !== "mtk")
  }

  // Pre-migration parity: an update is only surfaced when the manifest also
  // carries APK version metadata. A firmware-only manifest (mtk_patches /
  // bes_firmware with no APK entry) is therefore dropped here — same as the
  // legacy host check. Loud-log it so the case is visible in the field;
  // surfacing firmware-only updates is a deliberate behavior change to make
  // separately, not silently inside the boundary migration. Live 2 surfaces a
  // firmware-only manifest: its system image carries an ASG client. So does a host's
  // otaSource, whose manifest is exactly what the host installs (a QC app's BES-only update).
  const firmwareOnlyAllowed = live2 || !!getConfigValues().otaSource
  if (!firmwareOnlyAllowed && filteredUpdates.length > 0 && !result.latestVersionInfo) {
    console.warn(
      `OTA: manifest lists updates [${filteredUpdates.join(", ")}] but has no APK version metadata - ` +
        "reporting no update (legacy behavior)",
    )
  }
  const updateAvailable = filteredUpdates.length > 0 && (firmwareOnlyAllowed || !!result.latestVersionInfo)

  if (!updateAvailable && waitForLegacyMigrationMs > 0 && isLegacyOtaManifestSelected(buildNumber)) {
    // The legacy MTK rescue can boot ASG 37 before its bundled ASG 39 takes over.
    // Having no remaining updates (including MTK filtered while awaiting reboot)
    // does not verify the app's selected release. Keep the approved flow open
    // until the device reports the modern client, then refresh all versions
    // and check the release pin before declaring success.
    console.log("OTA: Legacy rescue finished - waiting for the release-manifest handoff")
    const migrated = await waitForGlassesState(
      "buildNumber",
      (value) => Number.parseInt(value, 10) >= 39,
      waitForLegacyMigrationMs,
    )
    if (deviceChanged() || !glassesConnectedNow()) return emptyCheckResult("disconnected")
    if (!migrated) {
      console.warn("OTA: Legacy rescue did not hand off to the release manifest")
      return emptyCheckResult(undefined, {checkFailureReason: "version_info"})
    }
    const recheck = await checkCurrentGlassesForUpdate({
      ...options,
      waitForLegacyMigrationMs: 0,
      refreshVersionInfo: true,
    })
    if (recheck.hasCheckCompleted && isLegacyOtaManifestSelected(recheck.buildNumber)) {
      return emptyCheckResult(undefined, {checkFailureReason: "version_info"})
    }
    return recheck
  }

  const isApkDowngrade = result.isApkDowngrade && filteredUpdates.includes("apk")
  const updateInfo = updateAvailable
    ? {
        available: true,
        versionCode: result.latestVersionInfo?.versionCode || 0,
        versionName: result.latestVersionInfo?.versionName || "",
        updates: filteredUpdates,
        totalSize: 0,
        ...(filteredUpdates.includes("bes") && result.besVersion ? {besVersion: result.besVersion} : {}),
        isDowngrade: isApkDowngrade,
      }
    : null

  useGlassesStore.getState().setOtaUpdateAvailable(updateInfo)

  const checkedResult: OtaCheckCurrentGlassesResult = {
    ...result,
    updateAvailable,
    updates: filteredUpdates,
    isApkDowngrade,
    updateInfo,
    // Required-update policy: an EXPLICIT isRequired in the manifest is the
    // release-engineering escape hatch and wins in both directions. When absent,
    // upgrades keep the historical forced default, but downgrades are always
    // skippable — a version change that resets glasses settings must be
    // declinable unless someone explicitly forced it.
    isRequired:
      result.latestVersionInfo?.isRequired === true
        ? true
        : result.latestVersionInfo?.isRequired === false
          ? false
          : !isApkDowngrade,
    manifestUrl,
    buildNumber,
    mtkFirmwareVersion,
    besFirmwareVersion,
  }
  checkedDevices.set(checkedResult, deviceRevision)
  return checkedResult
}
