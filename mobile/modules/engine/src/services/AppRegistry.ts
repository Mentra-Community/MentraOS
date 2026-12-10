/**
 * AppRegistry — on-disk install/uninstall registry for local miniapps.
 *
 * Owns the `Documents/lmas/<appId>/<version>/` filesystem layout, the
 * one installer every source uses (QR/manual releases, bundled ZIPs,
 * deployment-managed releases, development builds), and the active-version pointer
 * in MMKV. Every installed app is keyed by its app id (`miniappAppId.ts`): a release by its package name, a
 * package's dev and local-network apps by `<pkg>@dev` and `<pkg>@local`, each installed beside the release with its
 * own versions, pointer and metadata. Where a method below says `packageName`, it takes an app id. It does NOT touch the apps store directly — instead it notifies
 * subscribers when the install set changes, so the host (mobile manager, OEM
 * app) can refresh its own state.
 *
 * Every install validates the archive, applies the publisher signer rule, and
 * activates the bundle and its registry metadata in one serialized,
 * crash-recoverable transaction. Versions are never compared: a release with a
 * lower version than the installed one installs like any other, and becomes
 * the active one. See {@link InstallBundleOptions}.
 *
 * Public surface:
 *   - installFromUrl(url, opts?)            install/replace a miniapp from a URL
 *   - installFromLocalZip(path, opts?)      install/replace from a local zip
 *   - uninstall(packageName, version?)      remove one or all versions
 *   - getInstalledMiniapps()                ClientApp[] derived from disk
 *   - getActiveVersion(packageName)         active version string for a package
 *   - getPublisherKeyFingerprint(pkg)       recorded publisher signer, if any
 *   - getBundleDir / getMiniappManifest     filesystem helpers used by hosts
 *   - subscribe(fn)                         register a refresh listener
 */

import {normalizeMiniappUrl} from "@mentra/cloud-protocol/miniapp-url"
import {fetch as expoFetch} from "expo/fetch"
import {Directory, Paths, File} from "expo-file-system"
import {unzip} from "react-native-zip-archive"
import {createMMKV, type MMKV} from "react-native-mmkv"
import semver from "semver"
import {AsyncResult, type Result, result as Res} from "typesafe-ts"

import type {AppletType, ClientApp} from "../types/applet"
import {type HardwareRequirement, HardwareRequirementLevel, HardwareType} from "../types"
import {readBoundedBody} from "../utils/boundedByteStream"
import {storage} from "../utils/storage/storage"
import {printDirectory} from "../utils/storage/zip"
import {sha256Hex} from "../utils/sha256"
import {
  getConfigValues,
  isDevMiniappAllowed,
  isInstalledMiniappAllowed,
  isLocalMiniappPackageAllowed,
  isMiniappAvailable,
  isOfflineSystemMiniappAllowed,
} from "../runtime/bootstrap"
import {
  type ActivatedInstall,
  type ActivationArtifact,
  type InstallFinalization,
  completeInstallFilesystemTransaction,
  installedVersionDirectoryNames,
  interruptedActivationRecovery,
  isInstallScratchDirectoryName,
  nextInstallOperationId,
  parseActivationArtifact,
  runInstallFilesystemTransaction,
} from "./installOperation"
import {linkedEntry} from "./miniappFiles"
import {checkMiniappRunsOnPhone} from "./miniappInstallCompatibility"
import {normalizeManifestActions} from "./manifestActions"
import {normalizeManifestPermissions} from "./manifestPermissions"
import {isFileUriInside} from "./miniappPaths"
import {miniappInstallIdentityError, type MiniappInstallExpectations} from "./miniappInstallIdentity"
import {isDevelopmentApp, miniappAppId, packageNameOfApp, type MiniappAppOrigin} from "./miniappAppId"
import {isAssignedByCurrentWorkspace, takeLegacyDevelopmentSelections} from "./miniappDataPartition"
import {miniappRunningRegistry} from "./MiniappRunningRegistry"
import {assertPublisherIdentityPolicy} from "./publisherIdentityPolicy"
import {selectReleaseVersionsForGarbageCollection} from "./releaseVersionGc"
import {sameMiniappBundle} from "./sameMiniappBundle"
import {validateInstallBundleArchive} from "./validateInstallBundle"

export {normalizeManifestActions} from "./manifestActions"
export {normalizeManifestPermissions} from "./manifestPermissions"

function normalizeManifestType(raw: unknown): AppletType {
  return raw === "background" || raw === "system_dashboard" || raw === "standard" ? raw : "standard"
}

/**
 * Convert declared hardwareRequirements from a miniapp.json manifest into
 * runtime `HardwareRequirement[]`, always appending `{EXIST, REQUIRED}` so
 * launchers show "Glasses Required" when no glasses are connected.
 *
 * Malformed entries are dropped with a single warning per package so the
 * rest of the manifest still works.
 */
export function buildHardwareRequirements(
  raw: Array<{type: string; level: string; description?: string}> | undefined,
  packageName: string,
): HardwareRequirement[] {
  const out: HardwareRequirement[] = []
  const validTypes = new Set(Object.values(HardwareType) as string[])
  const validLevels = new Set(Object.values(HardwareRequirementLevel) as string[])

  if (!Array.isArray(raw)) {
    if (raw !== undefined) {
      console.warn(`APP_REGISTRY: ${packageName} has invalid hardwareRequirements (not an array); treating as []`)
    }
  } else {
    let warned = false
    for (const r of raw) {
      if (
        !r ||
        typeof r !== "object" ||
        typeof r.type !== "string" ||
        typeof r.level !== "string" ||
        !validTypes.has(r.type) ||
        !validLevels.has(r.level)
      ) {
        if (!warned) {
          console.warn(
            `APP_REGISTRY: ${packageName} has malformed hardwareRequirements entry; skipping invalid entries`,
            r,
          )
          warned = true
        }
        continue
      }
      out.push({
        type: r.type as HardwareType,
        level: r.level as HardwareRequirementLevel,
        ...(typeof r.description === "string" ? {description: r.description} : {}),
      })
    }
  }

  // Every miniapp requires connected glasses.
  out.push({type: HardwareType.EXIST, level: HardwareRequirementLevel.REQUIRED})
  return out
}

interface InstalledInfo {
  name: string
  logoUrl: string
}

interface InstalledLma {
  packageName: string
  versions: Record<string, InstalledInfo>
}

/**
 * Where an installed release came from. `url`: installed from the miniapp's own URL (`sourceUrl`).
 * `direct_download`: a release Fleet installed from a resolved URL, or a release QR on an earlier Mentra App.
 * `bundled_asset`: the ZIP this build ships.
 * `deployment_manifest`: a workspace's deployment manifest. `local`: a build of a package's dev or local app
 * (`<pkg>@dev`, `<pkg>@local`), installed from a local address (`sourceUrl`), such as the URL `mentra dev` prints, or a
 * release QR. It is always a `dev-*` directory, updates from that address only, never gets system privileges, keeps its
 * data apart and gets tokens marked as a local build. `dev_snapshot`: a development build an earlier Mentra App
 * installed without recording its address; read, never written.
 */
export type MiniappReleaseSource =
  | "direct_download"
  | "bundled_asset"
  | "deployment_manifest"
  | "dev_snapshot"
  | "local"
  | "url"

/**
 * Sources only releases that earlier Mentra Apps installed carry: read, never written. `store`: installed by a
 * bundled Store. `system_store`: a bundled package a Store updated. `preinstalled_registry`: installed by Core's
 * retired preinstall registry.
 */
export type RetiredMiniappReleaseSource = "preinstalled_registry" | "store" | "system_store"

export interface MiniappReleaseIdentity {
  source: MiniappReleaseSource | RetiredMiniappReleaseSource
  /** The miniapp URL (`url` and `local` releases): the base that serves `miniapp.json`, ending in `/`. */
  sourceUrl?: string
  /**
   * `local` builds: the console connection of the server that served the build (`development.reload` in its
   * `miniapp.json`, as `mentra dev` serves it). The phone forwards the miniapp's logs there, and checks the build's
   * address again when it connects or signals a new build.
   */
  reloadUrl?: string
  /** `url` releases: the miniapp's server asked for sign-in, for `miniapp.json` or the ZIP. */
  private?: boolean
  bundleSha256?: string
  /** The Store that installed this release, and its release id and channel (`store` / `system_store`, read only). */
  storePackageName?: string
  releaseId?: string
  channel?: string
  deploymentId?: string
  deploymentOrigin?: string
  /**
   * Verified Ed25519 publisher fingerprint from the bundle's
   * `META-INF/MENTRA.SIG`. Set only by the installer after verification.
   */
  publisherKeyFingerprint?: string
}

/** The identity an install records: a current source, and none of the retired Store's fields. */
export type InstallableReleaseIdentity = Omit<
  MiniappReleaseIdentity,
  "source" | "storePackageName" | "releaseId" | "channel"
> & {source: MiniappReleaseSource}

/**
 * Why a package is installed (the provisioning spec's installation reasons). Kept apart from the artifact's
 * provenance, {@link MiniappReleaseIdentity.source}: a package installs once and may hold several reasons, and the
 * `assignment` reason never appears in `source`.
 */
export type MiniappInstallReason = "bundled" | "explicit" | "manifest" | "assignment"
export const MINIAPP_INSTALL_REASONS: readonly MiniappInstallReason[] = [
  "bundled",
  "explicit",
  "manifest",
  "assignment",
]

/** The Fleet assignment behind a package's `assignment` reason. */
export interface MiniappAssignment {
  assignmentId: string
  assignmentRevision: number
  workspaceId: string
  /** The Core and account the assignment was made to. Its data partition belongs to them. */
  coreUrl: string
  mentraUserId: string
  url: string
}

interface StoredInstallReasons {
  reasons: MiniappInstallReason[]
  assignment?: MiniappAssignment
}

/** Options shared by every install entry point. */
export interface InstallBundleOptions {
  /**
   * Install under this version instead of `manifest.version`: a dev or local app's builds are `dev-<ms>`, which sort
   * by install time.
   */
  versionOverride?: string
  /**
   * Install the package's dev or local app (`<pkg>@dev`, `<pkg>@local`) instead of its release. Its version must be a
   * `dev-*` override, and only such an install may have one.
   */
  developmentApp?: Exclude<MiniappAppOrigin, "release">
  /** Recorded with the release. Installs write only current sources. */
  releaseIdentity?: InstallableReleaseIdentity
  /** The archive's manifest must name this package. */
  expectedPackageName?: string
  /** The archive's manifest must declare this version. */
  expectedVersion?: string
  /** Refuse to overwrite a version that is already installed. */
  rejectExistingVersion?: boolean
  /** The downloaded ZIP must have this SHA-256 (the one its `miniapp.json` or manifest names). */
  expectedBundleSha256?: string
  /**
   * Remote installs: fetch the ZIP's bytes this way instead of with an anonymous request, for a miniapp URL whose
   * server may ask for sign-in. It runs before the release identity is read, so it may complete that identity. The
   * installer still checks the size and `expectedBundleSha256` of what it returns.
   */
  downloadBundle?: (url: string) => Promise<Uint8Array>
  onProgress?: (phase: InstallProgressPhase) => void
  /**
   * Runs once the bundle is downloaded, verified, checked against the signer
   * and compatibility rules, and unpacked, before the serialized
   * activation. It may wait (for example for the user's consent) without
   * holding up other installs. Throwing discards the unpacked files. It gets
   * the hardware requirements the staged release's own manifest declares.
   */
  whenStaged?: (staged: {hardwareRequirements: HardwareRequirement[]; permissions?: unknown}) => Promise<void>
  /**
   * Synchronous check run inside the serialized install, after extraction and
   * immediately before installed files change. Throwing aborts the install
   * and leaves the previous installation untouched.
   */
  beforeActivate?: () => void
  /**
   * Add this installation reason in the same metadata commit as the bundle. With `assignment`, `assignment` must
   * name it. Without either, the package's reasons are unchanged.
   */
  installReason?: MiniappInstallReason
  assignment?: MiniappAssignment
}

export type InstallProgressPhase = "downloading" | "verifying" | "extracting" | "activating"

export interface UninstallOptions {
  /**
   * Runs inside the serialized uninstall, before anything is removed. Throwing keeps the package as it is: a caller
   * that checked what it may remove checks again here, where no install can change it.
   */
  beforeRemove?: () => void
  /** What Fleet records the removal as started by (Phase 12, `miniapp_install`); the person's own removal by default. */
  fleetSource?: "url" | "assignment" | "manifest" | "local" | "bundled"
}

/** Local ZIP installs may additionally adopt an identical, already installed bundle. */
export interface LocalZipInstallOptions extends InstallBundleOptions {
  /** Host-only migration after the deployment ZIP's digest is verified. */
  adoptIdenticalInstalledVersion?: boolean
}

const MAX_REMOTE_BUNDLE_BYTES = 50 * 1024 * 1024
const REMOTE_BUNDLE_TIMEOUT_MS = 45_000
const INSTALL_METADATA_ROLLBACK_FILE = "metadata-rollback.json"

function releaseIdentityKey(packageName: string, version: string): string {
  return `miniapp_release_identity:${packageName}:${version}`
}

function publisherIdentityKey(packageName: string): string {
  return `miniapp_publisher_identity:${packageName}`
}

function activeVersionKey(packageName: string): string {
  return `${packageName}_active_version`
}

function installReasonsKey(packageName: string): string {
  return `miniapp_install_reasons:${packageName}`
}

function revokedAccessKey(packageName: string): string {
  return `miniapp_access_revoked:${packageName}`
}

interface StorageSnapshot<T> {
  present: boolean
  value?: T
}

/** Written into the pending activation marker before any metadata changes. */
interface InstallMetadataRollbackJournal {
  schemaVersion: 1
  packageName: string
  version: string
  publisher: StorageSnapshot<string>
  release: StorageSnapshot<MiniappReleaseIdentity>
  active: StorageSnapshot<string>
  reasons?: StorageSnapshot<StoredInstallReasons>
}

function snapshotStorage<T>(key: string): StorageSnapshot<T> {
  const loaded = storage.load<T>(key)
  return loaded.is_ok() ? {present: true, value: loaded.value} : {present: false}
}

function restoreStorage<T>(key: string, snapshot: StorageSnapshot<T>): void {
  if (!snapshot.present) {
    const removed = storage.remove(key)
    if (removed.is_error()) throw removed.error
    return
  }
  const restored = storage.save(key, snapshot.value)
  if (restored.is_error()) throw restored.error
}

function isStorageSnapshot(value: unknown, valueType: "object" | "string"): value is StorageSnapshot<unknown> {
  if (!value || typeof value !== "object" || typeof (value as {present?: unknown}).present !== "boolean") return false
  const snapshot = value as {present: boolean; value?: unknown}
  if (!snapshot.present) return true
  return valueType === "string"
    ? typeof snapshot.value === "string"
    : Boolean(snapshot.value && typeof snapshot.value === "object" && !Array.isArray(snapshot.value))
}

function readMetadataRollbackJournal(
  pendingDir: Directory,
  packageName: string,
  version: string,
): InstallMetadataRollbackJournal | null {
  try {
    const file = new File(pendingDir, INSTALL_METADATA_ROLLBACK_FILE)
    if (!file.exists) return null
    const parsed = JSON.parse(file.textSync()) as Partial<InstallMetadataRollbackJournal>
    if (
      parsed.schemaVersion !== 1 ||
      parsed.packageName !== packageName ||
      parsed.version !== version ||
      !isStorageSnapshot(parsed.publisher, "string") ||
      !isStorageSnapshot(parsed.release, "object") ||
      !isStorageSnapshot(parsed.active, "string") ||
      (parsed.reasons !== undefined && !isStorageSnapshot(parsed.reasons, "object"))
    ) {
      console.warn(`APP_REGISTRY: ignoring invalid metadata rollback journal for ${packageName}@${version}`)
      return null
    }
    return parsed as InstallMetadataRollbackJournal
  } catch (error) {
    // Metadata writes start only after this file has been written successfully,
    // so a missing/corrupt journal means there is no partial metadata commit to
    // undo. Filesystem rollback remains safe and authoritative.
    console.warn(`APP_REGISTRY: could not read metadata rollback journal for ${packageName}@${version}`, error)
    return null
  }
}

// Bundle files survive logout; their provenance and publisher must survive with
// them. Keep installation metadata out of the default, session-cleared MMKV store.
let installationMetadata: MMKV | undefined
function getInstallationMetadata(): MMKV {
  return (installationMetadata ??= createMMKV({id: "mentra-miniapp-installations"}))
}

function snapshotInstallationMetadata<T>(key: string): StorageSnapshot<T> {
  const metadata = getInstallationMetadata()
  const stored = metadata.getString(key)
  if (stored) return {present: true, value: JSON.parse(stored) as T}
  // Migrate pre-upgrade metadata from the default store when it still exists.
  const legacy = snapshotStorage<T>(key)
  if (legacy.present) {
    metadata.set(key, JSON.stringify(legacy.value))
    storage.remove(key)
  }
  return legacy
}

function restoreInstallationMetadata<T>(key: string, snapshot: StorageSnapshot<T>): void {
  const metadata = getInstallationMetadata()
  if (snapshot.present) metadata.set(key, JSON.stringify(snapshot.value))
  else metadata.remove(key)
  const removed = storage.remove(key)
  if (removed.is_error()) throw removed.error
}

function restoreInstallMetadata(journal: InstallMetadataRollbackJournal): void {
  if (journal.reasons) restoreInstallationMetadata(installReasonsKey(journal.packageName), journal.reasons)
  restoreStorage(activeVersionKey(journal.packageName), journal.active)
  restoreInstallationMetadata(releaseIdentityKey(journal.packageName, journal.version), journal.release)
  restoreInstallationMetadata(publisherIdentityKey(journal.packageName), journal.publisher)
}

function readStoredInstallReasons(packageName: string): StoredInstallReasons | null {
  try {
    const stored = getInstallationMetadata().getString(installReasonsKey(packageName))
    if (!stored) return null
    const parsed = JSON.parse(stored) as Partial<StoredInstallReasons>
    const reasons = Array.isArray(parsed.reasons)
      ? MINIAPP_INSTALL_REASONS.filter((reason) => parsed.reasons!.includes(reason))
      : []
    const assignment = reasons.includes("assignment") && parsed.assignment ? parsed.assignment : undefined
    return assignment ? {reasons, assignment} : {reasons: reasons.filter((reason) => reason !== "assignment")}
  } catch {
    return null
  }
}

function writeStoredInstallReasons(packageName: string, value: StoredInstallReasons): void {
  getInstallationMetadata().set(installReasonsKey(packageName), JSON.stringify(value))
}

/** A package installed before reasons were recorded holds the reason its provenance implies. */
function inferredInstallReason(identity: MiniappReleaseIdentity | null): MiniappInstallReason {
  switch (identity?.source) {
    case "bundled_asset":
    case "system_store":
    case "preinstalled_registry":
      return "bundled"
    case "deployment_manifest":
      return "manifest"
    default:
      return "explicit"
  }
}

/** The installed signer decides which bundles may replace a package. */
function assertPublisherContinuity(packageName: string, publisherKeyFingerprint: string | undefined): void {
  const installed = snapshotInstallationMetadata<string>(publisherIdentityKey(packageName))
  assertPublisherIdentityPolicy({
    packageName,
    candidateFingerprint: publisherKeyFingerprint,
    installedFingerprint: installed.present ? installed.value : null,
  })
}

function assertInstallCompatibility(manifest: Awaited<ReturnType<typeof validateInstallBundleArchive>>): void {
  const compatibility = checkMiniappRunsOnPhone(manifest, {hostVersion: getConfigValues().hostVersion})
  if (!compatibility.compatible) throw new Error(compatibility.reason)
}

/**
 * Download a miniapp zip from `url` and return its bytes. The response is read
 * through a size ceiling and a deadline, so an attacker-controlled
 * server cannot exhaust memory or hang an install. An expected SHA-256 is
 * checked before any other step reads the bytes.
 */
async function downloadMiniAppZip(
  url: string,
  options: Pick<InstallBundleOptions, "expectedBundleSha256" | "onProgress"> = {},
): Promise<Uint8Array> {
  const abortController = new AbortController()
  const timeout = setTimeout(() => abortController.abort(), REMOTE_BUNDLE_TIMEOUT_MS)
  try {
    options.onProgress?.("downloading")
    // React Native's global fetch polyfill does not expose Response.body.
    // Expo fetch provides the native ReadableStream required for bounded
    // downloads of a response that declares no length (readBoundedBody).
    const requestUrl = new URL(url)
    const response = await expoFetch(url, {signal: abortController.signal})
    if (!response.ok) throw new Error(`bundle download failed with HTTP ${response.status}`)
    if (requestUrl.protocol === "https:" && response.url && new URL(response.url).protocol !== "https:") {
      throw new Error("bundle download redirected away from HTTPS")
    }
    const declaredSize = Number(response.headers.get("content-length"))
    if (Number.isFinite(declaredSize) && declaredSize > MAX_REMOTE_BUNDLE_BYTES) {
      throw new Error(`bundle exceeds ${MAX_REMOTE_BUNDLE_BYTES} bytes`)
    }
    const bytes = await readBoundedBody(response, MAX_REMOTE_BUNDLE_BYTES)
    if (bytes.byteLength === 0) {
      throw new Error(`bundle must be between 1 and ${MAX_REMOTE_BUNDLE_BYTES} bytes`)
    }
    if (options.expectedBundleSha256 !== undefined) {
      const expected = options.expectedBundleSha256.toLowerCase()
      if (!/^[a-f0-9]{64}$/.test(expected)) throw new Error("expected bundle SHA-256 is invalid")
      const actual = await sha256Hex(bytes)
      if (actual !== expected) throw new Error(`bundle SHA-256 mismatch: expected ${expected}, got ${actual}`)
    }
    return bytes
  } catch (error) {
    console.error("ZIP: Error downloading zip file", error)
    if (abortController.signal.aborted) {
      throw new Error(`bundle download timed out after ${REMOTE_BUNDLE_TIMEOUT_MS}ms`)
    }
    throw error instanceof Error ? error : new Error("bundle download failed")
  } finally {
    clearTimeout(timeout)
  }
}

/**
 * Download a ZIP with the caller's `downloadBundle`, then hold its bytes to the same limits and expected SHA-256 as
 * the installer's own download.
 */
async function downloadWith(
  download: NonNullable<InstallBundleOptions["downloadBundle"]>,
  url: string,
  options: Pick<InstallBundleOptions, "expectedBundleSha256" | "onProgress">,
): Promise<Uint8Array> {
  options.onProgress?.("downloading")
  const bytes = await download(url)
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_REMOTE_BUNDLE_BYTES) {
    throw new Error(`bundle must be between 1 and ${MAX_REMOTE_BUNDLE_BYTES} bytes`)
  }
  if (options.expectedBundleSha256 !== undefined) {
    const expected = options.expectedBundleSha256.toLowerCase()
    const actual = await sha256Hex(bytes)
    if (actual !== expected) throw new Error(`bundle SHA-256 mismatch: expected ${expected}, got ${actual}`)
  }
  return bytes
}

/**
 * Every build records the SHA-256 of the ZIP it installed, a bundled, release-QR or development install included, so
 * Fleet can report it and the updater can tell whether its URL serves the same bytes.
 */
export async function withReleaseDigest(
  identity: MiniappReleaseIdentity,
  bytes: Uint8Array,
): Promise<MiniappReleaseIdentity> {
  if (identity.bundleSha256) return identity
  return {...identity, bundleSha256: await sha256Hex(bytes)}
}

/**
 * Write validated archive bytes to a unique host-owned cache file. Native
 * extraction reads this private copy, never a caller's path that could change
 * while the install waits in the queue. Startup cleanup removes leftovers.
 */
function writePrivateArchive(bytes: Uint8Array): File {
  const directory = new Directory(Paths.cache, "lma_downloads")
  try {
    if (!directory.exists) directory.create()
  } catch (error) {
    console.error("ZIP: Error creating the archive cache directory", error)
    throw new Error("CREATE_DOWNLOAD_DIR_FAILED")
  }
  // Never derive the name from an untrusted URL or caller path, and never let
  // two simultaneous installs alias the same file.
  const archive = new File(
    directory,
    `bundle-${nextInstallOperationId()}-${Math.random().toString(36).slice(2, 10)}.zip`,
  )
  archive.writeSync(bytes)
  return archive
}

type AdoptExistingBundle = (
  packageName: string,
  version: string,
  extracted: Directory,
  installed: Directory,
) => Promise<boolean>

interface InstalledBundle {
  packageName: string
  version: string
}

interface UnpackOptions {
  onProgress?: InstallBundleOptions["onProgress"]
  whenStaged?: () => Promise<void>
  /** The app the bundle installs as: its package's release, or its dev or local app. */
  origin?: MiniappAppOrigin
}

/**
 * Unpack a local miniapp zip and install it under
 * `lmas/<packageName>/<version>/` inside the serialized install transaction.
 *
 * Zip layout: flat — files at root, `miniapp.json` at the top level. We're
 * strict on shape so we fail loudly on malformed bundles.
 *
 * `validate` runs first inside the queue (after any earlier install
 * committed), `beforeActivate` runs after extraction and before installed
 * files change, and `finalize` writes registry metadata before the atomic
 * commit. Any failure before commit restores the previous installation.
 *
 * With `whenStaged`, extraction happens first, into a private cache directory
 * outside the queue, and the hook may wait before the queue is entered; the
 * queue then activates the already-unpacked files. Without it, extraction stays
 * inside the queue.
 *
 * @param zipPath          file:// URI of the zip on local disk.
 * @param versionOverride  override the manifest's version field (dev snapshots).
 */
async function unpackMiniApp(
  zipPath: string,
  versionOverride: string | undefined,
  expected: MiniappInstallExpectations,
  finalize: (
    installed: InstalledBundle,
    activation: ActivatedInstall<InstalledBundle>,
  ) => InstallFinalization | Promise<InstallFinalization>,
  beforeActivate: () => void,
  validate: () => void,
  adoptExisting?: AdoptExistingBundle,
  options: UnpackOptions = {},
): Promise<InstalledBundle> {
  if (!options.whenStaged) {
    return completeInstallFilesystemTransaction(
      () =>
        withExtractedMiniApp(zipPath, expected, options.onProgress, (extracted) =>
          activateExtractedMiniApp(
            asApp(extracted, options.origin),
            versionOverride,
            expected,
            beforeActivate,
            adoptExisting,
            options.onProgress,
          ),
        ),
      finalize,
      validate,
    )
  }
  const whenStaged = options.whenStaged
  return withExtractedMiniApp(zipPath, expected, options.onProgress, async (extracted) => {
    await whenStaged()
    return completeInstallFilesystemTransaction(
      () =>
        activateExtractedMiniApp(
          asApp(extracted, options.origin),
          versionOverride,
          expected,
          beforeActivate,
          adoptExisting,
          options.onProgress,
        ),
      finalize,
      validate,
    )
  })
}

interface ExtractedMiniApp {
  directory: Directory
  operationId: string
  /** The manifest's package name, until {@link asApp} names the app it installs as. */
  packageName: string
  manifestVersion: string
}

/** Once its manifest checked out, the bundle installs as its package's app of `origin`: under that app id. */
function asApp(extracted: ExtractedMiniApp, origin: MiniappAppOrigin = "release"): ExtractedMiniApp {
  return {...extracted, packageName: miniappAppId(extracted.packageName, origin)}
}

/** Unzip into a private cache directory, run `run`, and always remove the directory afterwards. */
async function withExtractedMiniApp<T>(
  zipPath: string,
  expected: MiniappInstallExpectations,
  onProgress: InstallBundleOptions["onProgress"],
  run: (extracted: ExtractedMiniApp) => Promise<T>,
): Promise<T> {
  const operationId = nextInstallOperationId()
  const unzipDir = new Directory(Paths.cache, `lma_unzip-${operationId}`)
  try {
    unzipDir.create()
  } catch (error) {
    console.error("ZIP: Error creating the unzip directory", error)
    throw new Error("CREATE_CACHE_DIR_FAILED")
  }

  try {
    return await run(await extractMiniApp(zipPath, unzipDir, operationId, expected, onProgress))
  } finally {
    try {
      if (unzipDir.exists) unzipDir.delete()
    } catch (error) {
      console.warn("ZIP: Error cleaning the unzip directory", error)
    }
  }
}

async function extractMiniApp(
  zipPath: string,
  unzipDir: Directory,
  operationId: string,
  expected: MiniappInstallExpectations,
  onProgress: InstallBundleOptions["onProgress"],
): Promise<ExtractedMiniApp> {
  try {
    onProgress?.("extracting")
    console.log("ZIP: unzipping", zipPath)
    await unzip(zipPath, unzipDir.uri)
  } catch (error) {
    console.error("Error unzipping zip file", error)
    throw new Error("UNZIP_FAILED")
  }
  // The validator refuses ZIP entries marked as links, but the native unzipper decides what it writes. Before
  // anything reads the files, every one must be a plain file or directory where it was written: a link could make
  // the miniapp's files point at the Mentra App's own.
  const linked = linkedEntry(unzipDir)
  if (linked !== null) throw new Error(`bundle contains a symbolic link: ${linked}`)

  // Strict zip shape: miniapp.json at unzip root. No tolerance for an
  // enclosing folder or app.json fallback — we own the dev-server emit
  // format, so any deviation indicates a corrupt bundle.
  const appDir = unzipDir
  let packageName: string
  let manifestVersion: string
  try {
    const miniappJsonFile = new File(appDir, "miniapp.json")
    if (!miniappJsonFile.exists) throw new Error("miniapp.json missing at zip root")
    const manifest = JSON.parse(miniappJsonFile.textSync())
    if (!manifest.packageName) throw new Error("miniapp.json missing packageName")
    if (!manifest.version) throw new Error("miniapp.json missing version")
    packageName = manifest.packageName
    manifestVersion = manifest.version
  } catch (error) {
    console.error("Error reading miniapp.json from zip:", error)
    throw new Error("READ_MANIFEST_FAILED")
  }
  // The extracted manifest must be the one that was validated.
  const identityError = miniappInstallIdentityError({packageName, version: manifestVersion}, expected)
  if (identityError) throw new Error(identityError)
  return {directory: unzipDir, operationId, packageName, manifestVersion}
}

async function activateExtractedMiniApp(
  extracted: ExtractedMiniApp,
  versionOverride: string | undefined,
  expected: MiniappInstallExpectations,
  beforeActivate: () => void,
  adoptExisting: AdoptExistingBundle | undefined,
  onProgress: InstallBundleOptions["onProgress"],
): Promise<ActivatedInstall<InstalledBundle>> {
  const {directory: appDir, operationId, packageName} = extracted
  const version = versionOverride ?? extracted.manifestVersion
  console.log(`ZIP: installing ${packageName} as version ${version}`)

  const basePackageDir = new Directory(Paths.document, "lmas", packageName)
  try {
    if (!basePackageDir.exists) {
      basePackageDir.create({intermediates: true})
    }
  } catch (error) {
    console.error("Error creating the base package directory", error)
    throw new Error("CREATE_PACKAGE_DIR_FAILED")
  }

  const directory = (name: string) => new Directory(basePackageDir, name)
  const stagingName = `.staging-${version}-${operationId}`
  const backupName = `.backup-${version}-${operationId}`
  const hadExisting = directory(version).exists
  let adoptingExisting = false
  if (expected.rejectExistingVersion && hadExisting) {
    // A verified deployment may claim identical bundled bytes without replacing
    // the installed directory. Ownership still commits through the same journal.
    adoptingExisting = Boolean(adoptExisting && (await adoptExisting(packageName, version, appDir, directory(version))))
    if (!adoptingExisting) throw new Error(`Miniapp ${packageName}@${version} is already installed`)
  }
  const activationKind = hadExisting ? "existing" : "new"
  const pendingName = `.pending-${activationKind}-${version}-${operationId}`
  const committedName = `.committed-${activationKind}-${version}-${operationId}`
  try {
    if (!adoptingExisting) directory(stagingName).create()
  } catch (error) {
    console.error("Error creating the staging directory", error)
    throw new Error("CREATE_VERSION_DIR_FAILED")
  }

  try {
    const contents = adoptingExisting ? [] : appDir.list()
    for (const item of contents) {
      item.moveSync(directory(stagingName))
    }
  } catch (error) {
    console.error("Error moving the contents of the folder to the destination directory", error)
    if (directory(stagingName).exists) directory(stagingName).delete()
    throw new Error("INSTALL_CONTENTS_FAILED")
  }

  // Recheck the signer rule (and any caller guard) now that the bundle is
  // staged and no installed file has changed yet.
  try {
    beforeActivate()
  } catch (error) {
    if (directory(stagingName).exists) directory(stagingName).delete()
    throw error
  }

  // Swap only after the complete bundle is staged. If activation fails,
  // restore a previous same-version directory instead of leaving a partial
  // installation behind.
  let movedExisting = false
  onProgress?.("activating")
  try {
    // Move an existing target aside before creating the pending marker. A
    // crash in that first move leaves only a backup, which startup restores.
    // Once the marker exists its name records whether a prior target existed,
    // making recovery idempotent even if it is interrupted itself.
    if (!adoptingExisting && directory(version).exists) {
      directory(version).moveSync(directory(backupName))
      movedExisting = true
    }
    directory(pendingName).create()
    if (!adoptingExisting) directory(stagingName).moveSync(directory(version))
  } catch (error) {
    console.error("Error activating the staged miniapp", error)
    try {
      if (movedExisting) {
        if (directory(version).exists) directory(version).delete()
        if (directory(backupName).exists) directory(backupName).moveSync(directory(version))
      } else if (!hadExisting && directory(version).exists) {
        // No prior install can be harmed; remove a partially moved first
        // install if the filesystem move failed after creating its target.
        directory(version).delete()
      }
      if (directory(stagingName).exists) directory(stagingName).delete()
      if (directory(pendingName).exists) directory(pendingName).delete()
    } catch (rollbackError) {
      console.error("Error restoring the previous miniapp version", rollbackError)
    }
    throw new Error("ACTIVATE_VERSION_FAILED")
  }

  console.log("ZIP: local mini app installed at", directory(version).uri)
  printDirectory(directory(version), 2)
  return {
    value: {packageName, version},
    commit: () => {
      // Renaming the journal is the atomic commit boundary. Recovery keeps a
      // candidate with a committed marker and rolls back one with a pending
      // marker. Cleanup after the rename may be retried on the next launch.
      if (directory(pendingName).exists) directory(pendingName).moveSync(directory(committedName))
      else if (!directory(committedName).exists) throw new Error("activation journal disappeared before commit")
      try {
        if (directory(backupName).exists) directory(backupName).delete()
        if (directory(committedName).exists) directory(committedName).delete()
      } catch (error) {
        console.warn("ZIP: Error cleaning committed miniapp activation artifacts", error)
      }
    },
    rollback: (options?: {preserveRecoveryState?: boolean}) => {
      try {
        if (options?.preserveRecoveryState && directory(committedName).exists) {
          if (directory(pendingName).exists) directory(committedName).delete()
          else directory(committedName).moveSync(directory(pendingName))
        }
        if (!adoptingExisting) {
          if (directory(version).exists) directory(version).delete()
          if (directory(backupName).exists) directory(backupName).moveSync(directory(version))
        }
        if (!options?.preserveRecoveryState) {
          if (directory(pendingName).exists) directory(pendingName).delete()
          if (directory(committedName).exists) directory(committedName).delete()
        }
      } catch (error) {
        console.error("ZIP: Error rolling back miniapp after metadata finalization failed", error)
        throw error
      }
    },
    recordRecoveryState: (serializedState: string) => {
      const file = new File(directory(pendingName), INSTALL_METADATA_ROLLBACK_FILE)
      file.writeSync(serializedState)
    },
  }
}

function directoryNames(directory: Directory): string[] {
  return directory
    .list()
    .filter((entry): entry is Directory => entry instanceof Directory)
    .map((entry) => entry.name)
}

type Listener = () => void

class AppRegistry {
  private cachedApps: ClientApp[] = []
  // Offline apps live in a separate layer so they survive the disk-rebuild
  // path in getInstalledMiniapps (which reassigns cachedApps).
  private offlineApps: ClientApp[] = []
  /** Package names whose start() requires the on-device STT model (host-declared). */
  private sttModelRequired = new Set<string>()
  private refreshNeeded: boolean = true
  private loaded = false
  private listeners = new Set<Listener>()

  /** The development build a running context of the package runs, which garbage collection leaves alone. */
  private runningDevVersion(packageName: string): string | null {
    const active = storage.load<string>(activeVersionKey(packageName))
    return active.is_ok() && active.value.startsWith("dev-") && miniappRunningRegistry.has(packageName)
      ? active.value
      : null
  }

  private removeReleaseIdentity(packageName: string, version: string): void {
    const key = releaseIdentityKey(packageName, version)
    getInstallationMetadata().remove(key)
    storage.remove(key)
  }

  /**
   * Why `packageName` is installed. A package installed before reasons were recorded holds the reason its active
   * release's provenance implies. Empty when it is not installed and holds no recorded reason.
   */
  public getInstallReasons(packageName: string): MiniappInstallReason[] {
    const stored = readStoredInstallReasons(packageName)
    if (stored) return [...stored.reasons]
    const version = this.getActiveReleaseVersion(packageName)
    if (version === null) return []
    return [inferredInstallReason(this.getReleaseIdentity(packageName, version))]
  }

  /**
   * The installed release that stands for the package: the stored active version when it is on disk, else the newest
   * release. Null when no release is installed. Reads only.
   */
  public getActiveReleaseVersion(packageName: string): string | null {
    const versions = this.getInstalledVersions(packageName)
    if (versions.length === 0) return null
    const active = storage.load<string>(activeVersionKey(packageName))
    if (active.is_ok() && versions.includes(active.value)) return active.value
    return versions.filter((candidate) => semver.valid(candidate)).sort(semver.rcompare)[0] ?? versions[0]
  }

  /** True once the installed miniapps have been read from disk (the first `getInstalledMiniapps`). */
  public isLoaded(): boolean {
    return this.loaded
  }

  /** The assignment behind the package's `assignment` reason, or null. */
  public getMiniappAssignment(packageName: string): MiniappAssignment | null {
    return readStoredInstallReasons(packageName)?.assignment ?? null
  }

  /** Every installed package holding an `assignment` reason, whichever account's assignment recorded it. */
  public getAssignedPackages(): string[] {
    return this.getPackageNames().filter((packageName) =>
      readStoredInstallReasons(packageName)?.reasons.includes("assignment"),
    )
  }

  /** Add the `assignment` reason (or replace its assignment), keeping every other reason. */
  public setMiniappAssignment(packageName: string, assignment: MiniappAssignment): void {
    this.recordAssignment(packageName, assignment)
    this.notify()
  }

  /** Remove the `assignment` reason. Returns the reasons that remain. Uninstalls nothing. */
  public clearMiniappAssignment(packageName: string): MiniappInstallReason[] {
    const remaining = this.getInstallReasons(packageName).filter((reason) => reason !== "assignment")
    writeStoredInstallReasons(packageName, {reasons: remaining})
    this.notify()
    return remaining
  }

  /** Add a reason other than `assignment` (which needs {@link setMiniappAssignment}). */
  public addInstallReason(packageName: string, reason: Exclude<MiniappInstallReason, "assignment">): void {
    this.recordInstallReason(packageName, reason)
    this.notify()
  }

  /** The reasons a package holds while `replaced`, the identity of a release being replaced in place, is hidden. */
  private installReasonsReplacing(
    packageName: string,
    replaced: MiniappReleaseIdentity | null,
  ): MiniappInstallReason[] {
    const reasons = this.getInstallReasons(packageName)
    if (reasons.length > 0 || readStoredInstallReasons(packageName) || !replaced) return reasons
    return [inferredInstallReason(replaced)]
  }

  /** Writes without notifying: the install transaction notifies once its files commit. */
  private recordAssignment(
    packageName: string,
    assignment: MiniappAssignment,
    current: MiniappInstallReason[] = this.getInstallReasons(packageName),
  ): void {
    const reasons = new Set(current)
    reasons.add("assignment")
    writeStoredInstallReasons(packageName, {
      reasons: MINIAPP_INSTALL_REASONS.filter((reason) => reasons.has(reason)),
      assignment,
    })
  }

  private recordInstallReason(
    packageName: string,
    reason: Exclude<MiniappInstallReason, "assignment">,
    current: MiniappInstallReason[] = this.getInstallReasons(packageName),
  ): void {
    const stored = readStoredInstallReasons(packageName)
    const reasons = new Set(current)
    reasons.add(reason)
    writeStoredInstallReasons(packageName, {
      reasons: MINIAPP_INSTALL_REASONS.filter((candidate) => reasons.has(candidate)),
      ...(stored?.assignment ? {assignment: stored.assignment} : {}),
    })
  }

  /**
   * Revocation: the miniapp's server stopped admitting this account. Its installed bundles no longer resolve, so it
   * cannot launch, whatever its reasons (a manual install included). Nothing is uninstalled and no data changes.
   */
  public revokeMiniappAccess(packageName: string): void {
    if (this.isMiniappAccessRevoked(packageName)) return
    getInstallationMetadata().set(revokedAccessKey(packageName), JSON.stringify(true))
    this.refreshNeeded = true
    this.notify()
  }

  public restoreMiniappAccess(packageName: string): void {
    if (!this.isMiniappAccessRevoked(packageName)) return
    getInstallationMetadata().remove(revokedAccessKey(packageName))
    this.refreshNeeded = true
    this.notify()
  }

  public isMiniappAccessRevoked(packageName: string): boolean {
    return getInstallationMetadata().getString(revokedAccessKey(packageName)) !== undefined
  }

  private static instance: AppRegistry | null = null

  private constructor() {
    this.cleanupInterruptedInstallCache()
    this.recoverInterruptedActivations()
    migrateDevelopmentRecords(this)
    migrateDevelopmentApps(this)
  }

  /**
   * For the one migration of development records ({@link migrateDevelopmentRecords}): record that the package's
   * newest development build updates from `serverUrl`, the development server an earlier Mentra App kept it current
   * from, and connects to its console on `consolePort`. False when no development build of the package is on disk, or
   * the address isn't a local one.
   */
  public adoptDevelopmentServer(packageName: string, serverUrl: string, consolePort?: number): boolean {
    const version = this.getInstalledVersions(packageName)
      .filter((candidate) => candidate.startsWith("dev-"))
      .sort()
      .reverse()[0]
    const address = normalizeMiniappUrl(serverUrl.endsWith("/") ? serverUrl : `${serverUrl}/`)
    if (!version || address?.kind !== "local") return false
    const identity = this.getReleaseIdentity(packageName, version)
    const host = new URL(address.url).hostname
    const adopted: MiniappReleaseIdentity = {
      ...(identity ?? {}),
      source: "local",
      sourceUrl: address.url,
      ...(consolePort ? {reloadUrl: `ws://${host}:${consolePort}/__mentra_dev`} : {}),
    }
    getInstallationMetadata().set(releaseIdentityKey(packageName, version), JSON.stringify(adopted))
    this.refreshNeeded = true
    return true
  }

  /** Remove cache artifacts left behind when the process died mid-install. */
  private cleanupInterruptedInstallCache(): void {
    try {
      for (const item of Paths.cache.list()) {
        if (item instanceof Directory && isInstallScratchDirectoryName(item.name)) item.delete()
      }

      const downloadDir = new Directory(Paths.cache, "lma_downloads")
      if (downloadDir.exists) {
        for (const item of downloadDir.list()) item.delete()
      }
    } catch (error) {
      console.warn("APP_REGISTRY: interrupted install cache cleanup failed", error)
    }
  }

  /**
   * Recover an activation interrupted by process death. Pending markers roll
   * back both durable metadata and the filesystem; their encoded prior-target
   * state makes that rollback idempotent. A committed marker is the opposite:
   * metadata and the candidate are authoritative and only cleanup remains.
   * Unjournaled backups are restored when their target is absent. Staging
   * directories are always inert and removable.
   */
  private recoverInterruptedActivations(): void {
    try {
      const lmasDir = new Directory(Paths.document, "lmas")
      if (!lmasDir.exists) return
      for (const packageDir of lmasDir.list()) {
        if (!(packageDir instanceof Directory)) continue
        const artifacts = packageDir
          .list()
          .filter((item): item is Directory => item instanceof Directory)
          .map((directory) => ({directory, parsed: parseActivationArtifact(directory.name)}))
          .filter((item): item is {directory: Directory; parsed: ActivationArtifact} => item.parsed !== null)

        const committed = artifacts
          .filter((item) => item.parsed.kind === "committed")
          .sort((left, right) => right.parsed.timestamp - left.parsed.timestamp)
        for (const {directory, parsed} of committed) {
          const matchingBackup = artifacts.find(
            (item) =>
              item.parsed.kind === "backup" &&
              item.parsed.version === parsed.version &&
              item.parsed.timestamp === parsed.timestamp,
          )?.directory
          if (matchingBackup?.exists) matchingBackup.delete()
          if (directory.exists) directory.delete()
        }

        const pending = artifacts
          .filter((item) => item.parsed.kind === "pending")
          .sort((left, right) => right.parsed.timestamp - left.parsed.timestamp)
        for (const {directory, parsed} of pending) {
          const target = new Directory(packageDir, parsed.version)
          const matchingBackup = artifacts.find(
            (item) =>
              item.parsed.kind === "backup" &&
              item.parsed.version === parsed.version &&
              item.parsed.timestamp === parsed.timestamp,
          )?.directory
          const metadataJournal = readMetadataRollbackJournal(directory, packageDir.name, parsed.version)
          if (metadataJournal) restoreInstallMetadata(metadataJournal)

          const recovery = interruptedActivationRecovery({
            hasBackup: matchingBackup?.exists === true,
            hadExisting: parsed.hadExisting === true,
          })
          if (recovery === "restore-backup") {
            if (target.exists) target.delete()
            new Directory(packageDir, matchingBackup!.name).moveSync(target)
          } else if (recovery === "remove-target" && target.exists) {
            target.delete()
          }
          if (directory.exists) directory.delete()
        }

        const backups = artifacts
          .filter((item) => item.parsed.kind === "backup")
          .sort((left, right) => right.parsed.timestamp - left.parsed.timestamp)
        for (const {directory, parsed} of backups) {
          const target = new Directory(packageDir, parsed.version)
          if (!directory.exists) continue
          if (target.exists) directory.delete()
          else new Directory(packageDir, directory.name).moveSync(target)
        }
        for (const {directory, parsed} of artifacts) {
          if (
            (parsed.kind === "staging" || parsed.kind === "pending" || parsed.kind === "committed") &&
            directory.exists
          ) {
            directory.delete()
          }
        }
      }
    } catch (error) {
      console.warn("APP_REGISTRY: interrupted activation recovery failed", error)
    }
  }

  public static getInstance(): AppRegistry {
    if (!AppRegistry.instance) {
      AppRegistry.instance = new AppRegistry()
    }
    return AppRegistry.instance
  }

  /** Subscribe to install/uninstall events. Listener fires after refreshNeeded flips. */
  public subscribe(fn: Listener): () => void {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }

  private notify(): void {
    for (const fn of this.listeners) {
      try {
        fn()
      } catch (e) {
        console.warn("AppRegistry: listener threw", e)
      }
    }
  }

  /**
   * On-disk path for a given miniapp bundle version.
   */
  public getBundleDir(packageName: string, version: string): string {
    const bundleDir = new Directory(Paths.document, "lmas", packageName, version)
    return bundleDir.uri
  }

  /**
   * Resolve the two-layer entry paths for an installed miniapp version.
   * Returns absolute file:// URIs for `background` and (when present) `ui`,
   * the bundle's root directory, and the UI entry's path relative to that
   * root. The screen loads from the package's own origin, which serves the
   * root (`miniappOriginUrl(packageName, uiPath, platform)`), so hosts use
   * `rootDir` and `uiPath` rather than the `ui` file.
   *
   * Legacy single-layer bundles (no `entry` object in manifest) fall back
   * to `index.html` discovery so the WebView host keeps working unchanged.
   * Two-layer bundles ship `entry.background` and optional `entry.ui`
   * paths relative to the bundle root.
   *
   * Returns null if neither shape resolves to existing files on disk.
   */
  public getMiniappEntryPaths(
    packageName: string,
    version: string,
  ): {background: string | null; ui: string | null; rootDir: string; uiPath: string | null} | null {
    if (this.isMiniappAccessRevoked(packageName)) return null
    const manifest = this.getMiniappManifest(packageName, version) as {
      entry?: {background?: string; ui?: string}
    } | null
    const bundleDir = this.getBundleDir(packageName, version)
    const resolve = (rel: string): {uri: string; path: string} | null => {
      const trimmed = rel.replace(/^\.?\/+/, "")
      const file = new File(bundleDir, trimmed)
      // The manifest is the miniapp's: an entry outside its own bundle (`../`) is not one.
      return isFileUriInside(bundleDir, file.uri) && file.exists ? {uri: file.uri, path: trimmed} : null
    }
    if (manifest?.entry) {
      const bg = manifest.entry.background ? resolve(manifest.entry.background) : null
      const ui = manifest.entry.ui ? resolve(manifest.entry.ui) : null
      if (bg || ui) {
        return {background: bg?.uri ?? null, ui: ui?.uri ?? null, rootDir: bundleDir, uiPath: ui?.path ?? null}
      }
    }
    // Legacy single-bundle fallback — `index.html` at the bundle root.
    const legacy = new File(new Directory(bundleDir.replace(/^file:\/\//, "")), "index.html")
    return {
      background: null,
      ui: legacy.exists ? legacy.uri : null,
      rootDir: bundleDir,
      uiPath: legacy.exists ? "index.html" : null,
    }
  }


  /**
   * Read and parse the miniapp manifest (miniapp.json with app.json fallback)
   * from a given bundle directory.
   */
  public getMiniappManifest(packageName: string, version: string): any {
    const bundleDir = new Directory(Paths.document, "lmas", packageName, version)
    try {
      const miniappJsonFile = new File(bundleDir, "miniapp.json")
      if (miniappJsonFile.exists) {
        return JSON.parse(miniappJsonFile.textSync())
      }
    } catch (e) {
      console.warn("AppRegistry: Error reading miniapp.json, trying app.json fallback", e)
    }
    try {
      const appJsonFile = new File(bundleDir, "app.json")
      if (appJsonFile.exists) {
        return JSON.parse(appJsonFile.textSync())
      }
    } catch (e) {
      console.warn("AppRegistry: Error reading app.json fallback", e)
    }
    return null
  }

  /**
   * The deployment lets this package run at all ({@link isLocalMiniappPackageAllowed}), a package the account's
   * current workspace assigned included. Launches check it before the release.
   */
  public isPackageAllowed(packageName: string): boolean {
    return isLocalMiniappPackageAllowed(packageName, {assigned: isAssignedByCurrentWorkspace(packageName)})
  }

  /**
   * The deployment lets this installed release run ({@link isInstalledMiniappAllowed}): listing, launch precedence
   * and launches ask this. A release installed from a URL runs as a Fleet assignment while the account's current
   * workspace assigned the package.
   */
  public isReleaseAllowed(
    packageName: string,
    version: string | undefined,
    identity: MiniappReleaseIdentity | null = version ? this.getReleaseIdentity(packageName, version) : null,
  ): boolean {
    return isInstalledMiniappAllowed(packageName, version, identity, {
      assigned: identity?.source === "url" && isAssignedByCurrentWorkspace(packageName),
    })
  }

  /**
   * Download and install a miniapp bundle from a URL. The URL must serve a
   * zip whose root contains `miniapp.json` plus the bundle entry files.
   * The bundle goes through the same validated transaction as every other
   * install source; see {@link InstallBundleOptions}.
   */
  public installFromUrl(url: string, opts?: InstallBundleOptions): AsyncResult<void, Error> {
    return Res.try_async(async () => {
      const bytes = opts?.downloadBundle
        ? await downloadWith(opts.downloadBundle, url, opts)
        : await downloadMiniAppZip(url, {
            expectedBundleSha256: opts?.expectedBundleSha256,
            onProgress: opts?.onProgress,
          })
      console.log("ZIP: done downloading, starting unzip")
      await this.installArchive(bytes, opts, false)
      console.log("APP_REGISTRY: Downloaded and installed mini app")
    })
  }

  /**
   * Install a miniapp from a zip already on local disk (e.g. a bundled asset
   * copied into cache). Skips the HTTP download path that `installFromUrl`
   * uses; otherwise identical, including every installation check.
   *
   * @param zipPath  file:// URI of the local zip.
   */
  public installFromLocalZip(
    zipPath: string,
    opts?: LocalZipInstallOptions,
  ): AsyncResult<{packageName: string; version: string}, Error> {
    return Res.try_async(async () => {
      if (
        opts?.adoptIdenticalInstalledVersion &&
        (opts.releaseIdentity?.source !== "deployment_manifest" ||
          !opts.expectedPackageName ||
          !opts.expectedVersion ||
          opts.versionOverride ||
          !opts.rejectExistingVersion)
      )
        throw new Error("Bundle adoption requires a verified deployment release with an exact identity")
      // Read the caller's file once. Validation and extraction both use this
      // snapshot, so replacing the file afterwards cannot change what installs.
      const bytes = await new File(zipPath).bytes()
      if (opts?.expectedBundleSha256 !== undefined) {
        const expected = opts.expectedBundleSha256.toLowerCase()
        const actual = await sha256Hex(bytes)
        if (actual !== expected) throw new Error(`bundle SHA-256 mismatch: expected ${expected}, got ${actual}`)
      }
      const installed = await this.installArchive(
        bytes,
        opts,
        true,
        opts?.adoptIdenticalInstalledVersion
          ? async (pkg, ver, extracted, installedDir) => {
              const identity = this.getReleaseIdentity(pkg, ver)
              return identity?.source !== "deployment_manifest" && (await sameMiniappBundle(extracted, installedDir))
            }
          : undefined,
      )
      console.log("APP_REGISTRY: Installed mini app from local zip")
      return installed
    })
  }

  /**
   * The one installer. Validates the archive bytes, then extracts and
   * activates them in the serialized filesystem transaction. The signer rule
   * is checked before extraction and again inside the queue immediately
   * before any installed file changes, so a competing install that commits
   * first cannot make this one's earlier decision valid. Installs of one
   * package commit in the order they reach the queue: the last one is the
   * active release, whatever its version.
   */
  private async installArchive(
    bytes: Uint8Array,
    opts: InstallBundleOptions | undefined,
    localZip: boolean,
    adoptExisting?: AdoptExistingBundle,
  ): Promise<InstalledBundle> {
    const expected = {packageName: opts?.expectedPackageName, version: opts?.expectedVersion}
    if (opts?.installReason === "assignment" && !opts.assignment)
      throw new Error("An assignment install must name its assignment")
    opts?.onProgress?.("verifying")
    const manifest = await validateInstallBundleArchive(bytes, expected)
    // The artifact must be the package and version its source selected.
    const identityError = miniappInstallIdentityError(manifest, expected)
    if (identityError) throw new Error(identityError)
    // Every install, whatever its source, refuses a bundle this host can't run: the bundle's own manifest decides,
    // not the catalog that offered it. Hardware is the glasses' business, and never refuses an install.
    assertInstallCompatibility(manifest)
    const version = opts?.versionOverride ?? manifest.version
    const origin = opts?.developmentApp ?? "release"
    if ((origin !== "release") !== version.startsWith("dev-")) {
      throw new Error("Only a dev or local app installs a dev-* version, and it installs no other")
    }
    // The signer rule holds within one app: a dev app's builds follow it among themselves, apart from the release.
    const appId = miniappAppId(manifest.packageName, origin)
    // The publisher fingerprint only ever comes from signature verification.
    const {publisherKeyFingerprint: _callerFingerprint, ...callerIdentity} = opts?.releaseIdentity ?? {
      source: origin !== "release" ? "local" : localZip ? "bundled_asset" : "direct_download",
    }
    const releaseIdentity: MiniappReleaseIdentity = {
      ...(await withReleaseDigest(callerIdentity, bytes)),
      ...(manifest.publisherKeyFingerprint ? {publisherKeyFingerprint: manifest.publisherKeyFingerprint} : {}),
    }
    const validateTrust = () => assertPublisherContinuity(appId, manifest.publisherKeyFingerprint)
    // Fail fast before extraction; the transaction checks again under the queue.
    validateTrust()
    // Extract exactly the bytes that were validated.
    const archive = writePrivateArchive(bytes)
    try {
      return await unpackMiniApp(
        archive.uri,
        opts?.versionOverride,
        {
          packageName: manifest.packageName,
          version: manifest.version,
          rejectExistingVersion: opts?.rejectExistingVersion,
        },
        ({packageName, version: installedVersion}, activation) =>
          this.finalizeInstall(
            packageName,
            installedVersion,
            releaseIdentity,
            (state) => activation.recordRecoveryState(state),
            opts?.installReason,
            opts?.assignment,
          ),
        () => {
          validateTrust()
          opts?.beforeActivate?.()
        },
        validateTrust,
        adoptExisting,
        {
          onProgress: opts?.onProgress,
          origin,
          whenStaged:
            opts?.whenStaged &&
            (() =>
              opts.whenStaged!({hardwareRequirements: manifest.hardwareRequirements, permissions: manifest.permissions})),
        },
      )
    } finally {
      try {
        if (archive.exists) archive.delete()
      } catch (error) {
        console.warn("ZIP: Error removing the private archive copy", error)
      }
    }
  }

  /**
   * Registry metadata for an activation, applied before the atomic commit:
   * the verified publisher (recorded the first time a signed bundle installs),
   * the release identity and the active-version pointer. A rollback journal is
   * written first so a crash before commit restores all of it.
   */
  private finalizeInstall(
    packageName: string,
    version: string,
    releaseIdentity: MiniappReleaseIdentity,
    recordRecoveryState: (serializedState: string) => void,
    installReason?: MiniappInstallReason,
    assignment?: MiniappAssignment,
  ): InstallFinalization {
    const publisherKey = publisherIdentityKey(packageName)
    const releaseKey = releaseIdentityKey(packageName, version)
    const activeKey = activeVersionKey(packageName)
    const publisherBefore = snapshotInstallationMetadata<string>(publisherKey)
    const previousRelease = this.getReleaseIdentity(packageName, version)
    const releaseBefore: StorageSnapshot<MiniappReleaseIdentity> = previousRelease
      ? {present: true, value: previousRelease}
      : {present: false}
    const activeBefore = snapshotStorage<string>(activeKey)
    const reasonsKey = installReasonsKey(packageName)
    const reasonsBefore = installReason ? snapshotInstallationMetadata<StoredInstallReasons>(reasonsKey) : undefined
    // The pending activation hides a replaced same-version release from inference: take the reasons it held.
    const reasonsAtActivation = installReason ? this.installReasonsReplacing(packageName, previousRelease) : []

    const rollbackJournal: InstallMetadataRollbackJournal = {
      schemaVersion: 1,
      packageName,
      version,
      publisher: publisherBefore,
      release: releaseBefore,
      active: activeBefore,
      ...(reasonsBefore ? {reasons: reasonsBefore} : {}),
    }
    recordRecoveryState(JSON.stringify(rollbackJournal))

    const rollbackMetadata = () => {
      let firstError: unknown
      for (const restore of [
        () => restoreStorage(activeKey, activeBefore),
        () => restoreInstallationMetadata(releaseKey, releaseBefore),
        () => restoreInstallationMetadata(publisherKey, publisherBefore),
        () => {
          if (reasonsBefore) restoreInstallationMetadata(reasonsKey, reasonsBefore)
        },
      ]) {
        try {
          restore()
        } catch (rollbackError) {
          console.error("APP_REGISTRY: failed to restore install metadata after finalization error", rollbackError)
          firstError ??= rollbackError
        }
      }
      if (firstError !== undefined) throw firstError
    }

    return {
      apply: () => {
        // Every signed install records its publisher, a dev app's builds
        // included: from here on only bundles signed with the same key replace
        // this app, until an uninstall clears the record.
        if (releaseIdentity.publisherKeyFingerprint) {
          getInstallationMetadata().set(publisherKey, JSON.stringify(releaseIdentity.publisherKeyFingerprint))
        }
        getInstallationMetadata().set(releaseKey, JSON.stringify(releaseIdentity))
        if (installReason === "assignment") this.recordAssignment(packageName, assignment!, reasonsAtActivation)
        else if (installReason) this.recordInstallReason(packageName, installReason, reasonsAtActivation)
        // Do not notify until the pending filesystem marker has committed.
        // A subscriber scanning here would exclude the pending version and
        // could replace this pointer with the previous installed release.
        const activated = storage.save(activeKey, version)
        if (activated.is_error()) throw activated.error
      },
      rollback: rollbackMetadata,
      afterCommit: () => {
        this.refreshNeeded = true
        this.notify()
      },
    }
  }

  public getReleaseIdentity(packageName: string, version: string): MiniappReleaseIdentity | null {
    if (!version) return null
    try {
      const snapshot = snapshotInstallationMetadata<MiniappReleaseIdentity>(releaseIdentityKey(packageName, version))
      return snapshot.present ? snapshot.value! : null
    } catch {
      return null
    }
  }

  /**
   * A miniapp installed from its URL moved (a permanent redirect within its domain): record the URL this release
   * updates from now. Only `sourceUrl` changes. Answers false, and changes nothing, unless the release is a `url`
   * release that still records `fromUrl`, so a move can't overwrite a release an install just replaced.
   */
  public setReleaseSourceUrl(packageName: string, version: string, fromUrl: string, sourceUrl: string): boolean {
    const identity = this.getReleaseIdentity(packageName, version)
    if (identity?.source !== "url" || identity.sourceUrl !== fromUrl) return false
    getInstallationMetadata().set(releaseIdentityKey(packageName, version), JSON.stringify({...identity, sourceUrl}))
    return true
  }

  /** The publisher key a package is pinned to, or null when it is unsigned or not installed. */
  public getPublisherKeyFingerprint(packageName: string): string | null {
    try {
      const snapshot = snapshotInstallationMetadata<string>(publisherIdentityKey(packageName))
      return snapshot.present ? snapshot.value! : null
    } catch {
      return null
    }
  }

  /** Enumerate installed releases carrying deployment ownership metadata. */
  public getDeploymentOwnedReleases(): Array<{
    packageName: string
    version: string
    identity: MiniappReleaseIdentity
  }> {
    const releases: Array<{packageName: string; version: string; identity: MiniappReleaseIdentity}> = []
    for (const packageName of this.getPackageNames()) {
      for (const version of this.getInstalledVersions(packageName)) {
        const identity = this.getReleaseIdentity(packageName, version)
        if (identity?.source === "deployment_manifest") releases.push({packageName, version, identity})
      }
    }
    return releases
  }

  /**
   * Garbage-collect older `dev-*` builds of this package, keeping the latest `keep` (by name, which sorts by install
   * time: `dev-<ms>`). Releases are left alone, and so is the build a running context of the package runs.
   */
  public gcDevVersions(packageName: string, keep: number): void {
    try {
      const pkgDir = new Directory(Paths.document, "lmas", packageName)
      if (!pkgDir.exists) return
      const dirs = pkgDir
        .list()
        .filter((d): d is Directory => d instanceof Directory && d.name.startsWith("dev-"))
        .sort((a, b) => (a.name < b.name ? 1 : -1))
      const running = this.runningDevVersion(packageName)
      for (let i = keep; i < dirs.length; i++) {
        if (dirs[i].name === running) continue
        try {
          dirs[i].delete()
          this.removeReleaseIdentity(packageName, dirs[i].name)
        } catch (e) {
          console.warn(`APP_REGISTRY: failed to delete ${dirs[i].name}:`, e)
        }
      }
      if (dirs.length > keep) this.refreshNeeded = true
    } catch (e) {
      console.warn(`APP_REGISTRY: gcDevVersions error for ${packageName}:`, e)
    }
  }

  /**
   * Remove obsolete release directories after a Store update committed. Keeps
   * the given versions (the new release and the one it replaced), the active
   * selection, organization-owned releases and every dev snapshot. Runs in the
   * install queue so it never touches a version another install is activating.
   */
  public gcReleaseVersions(packageName: string, keepVersions: readonly string[]): Promise<void> {
    return runInstallFilesystemTransaction(async () => {
      const keep = new Set(keepVersions.filter(Boolean))
      const active = storage.load<string>(activeVersionKey(packageName))
      if (active.is_ok()) keep.add(active.value)
      for (const version of this.getInstalledVersions(packageName)) {
        if (this.getReleaseIdentity(packageName, version)?.source === "deployment_manifest") keep.add(version)
      }
      const obsolete = selectReleaseVersionsForGarbageCollection(this.getInstalledVersions(packageName), keep)
      for (const version of obsolete) {
        try {
          const directory = new Directory(Paths.document, "lmas", packageName, version)
          if (directory.exists) directory.delete()
          this.removeReleaseIdentity(packageName, version)
        } catch (error) {
          console.warn(`APP_REGISTRY: failed to garbage-collect ${packageName}@${version}:`, error)
        }
      }
      if (obsolete.length > 0) {
        this.refreshNeeded = true
        this.notify()
      }
    }).catch((error) => {
      console.warn(`APP_REGISTRY: release garbage collection failed for ${packageName}:`, error)
    })
  }

  public uninstall(packageName: string, version?: string, options: UninstallOptions = {}): AsyncResult<void, Error> {
    // Serialize with installs: an uninstall must not delete a package tree
    // while another operation is staging or activating inside it.
    return Res.try_async(() =>
      runInstallFilesystemTransaction(async () => {
        options.beforeRemove?.()
        if (version) {
          const lmaDir = new Directory(Paths.document, "lmas", packageName, version)
          if (lmaDir.exists) lmaDir.delete()
          this.removeReleaseIdentity(packageName, version)
          console.log("APP_REGISTRY: Uninstalled mini app version", version)
          const packageDir = new Directory(Paths.document, "lmas", packageName)
          if (packageDir.exists && packageDir.list().length === 0) {
            packageDir.delete()
          }
        } else {
          for (const installedVersion of this.getInstalledVersions(packageName)) {
            this.removeReleaseIdentity(packageName, installedVersion)
          }
          const packageDir = new Directory(Paths.document, "lmas", packageName)
          if (packageDir.exists) {
            packageDir.delete()
          }
          console.log("APP_REGISTRY: Uninstalled all versions of mini app", packageName)
        }
        // Removing the last installed version clears the recorded signer, so
        // any build of the package (an unsigned or dev build included) may
        // install again. Android's uninstall-then-install, for the same reason.
        if (this.getInstalledVersions(packageName).length === 0) {
          restoreInstallationMetadata(publisherIdentityKey(packageName), {present: false})
          getInstallationMetadata().remove(installReasonsKey(packageName))
          // Clear the revocation flag too: it blocks getMiniappEntryPaths and
          // launch, so leaving it set would make a later QR/store/manual
          // reinstall of the same package permanently unusable on this device.
          getInstallationMetadata().remove(revokedAccessKey(packageName))
        }
        this.refreshNeeded = true
        this.notify()
      }),
    )
  }

  public getPackageNames(): string[] {
    try {
      const lmasDir = new Directory(Paths.document, "lmas")
      if (!lmasDir.exists) return []
      return lmasDir
        .list()
        .filter(
          (lma): lma is Directory =>
            lma instanceof Directory && installedVersionDirectoryNames(directoryNames(lma)).length > 0,
        )
        .map((lma) => lma.name)
    } catch (error) {
      console.error("APP_REGISTRY: Error getting locally installed package names", error)
      return []
    }
  }

  /**
   * Committed version directories of a package. Install transaction artifacts
   * (staging, backup and journal directories) and a candidate whose pending
   * activation has not committed are never versions.
   */
  public getInstalledVersions(packageName: string): string[] {
    try {
      const lmaDir = new Directory(Paths.document, "lmas", packageName)
      // Not installed yet is an expected state (e.g. preinstall sync probing
      // versions before first install) — return [] without the error noise.
      if (!lmaDir.exists) {
        return []
      }
      return installedVersionDirectoryNames(directoryNames(lmaDir))
    } catch (error) {
      console.error("APP_REGISTRY: Error getting local applet versions", error)
      return []
    }
  }

  /** A dev or local app's build, or a release a developer installed from a release QR. */
  private isDeveloperVersion(packageName: string, version: string): boolean {
    return isDevelopmentApp(packageName) || this.getReleaseIdentity(packageName, version)?.source === "direct_download"
  }

  public async getActiveVersion(packageName: string): Promise<string | undefined> {
    const {version, remember} = this.chooseActiveVersion(packageName)
    if (remember) this.setActiveVersion(packageName, remember)
    return version
  }

  /** The version a launch would run now (as `getActiveVersion` chooses it), read without storing anything. */
  public peekActiveVersion(packageName: string): string | undefined {
    return this.chooseActiveVersion(packageName).version
  }

  /** The version a launch of the app runs, and the active pointer to store for it (null to leave it). */
  private chooseActiveVersion(packageName: string): {version: string | undefined; remember: string | null} {
    let versions = this.getInstalledVersions(packageName)
    // A developer's build only runs while the deployment allows development. A dev or local app has no other: it
    // isn't there until development is allowed again.
    const devAllowed = isDevMiniappAllowed(packageName)
    if (isDevelopmentApp(packageName) && !devAllowed) return {version: undefined, remember: null}
    // Treat MMKV as a hint, not authority. A stored version may have been
    // GC'd off disk without this pointer being updated.
    const res = storage.load<string>(`${packageName}_active_version`)
    if (
      res.is_ok() &&
      versions.includes(res.value) &&
      (devAllowed || !this.isDeveloperVersion(packageName, res.value))
    ) {
      return {version: res.value, remember: null}
    }
    // A dev or local app runs its newest build.
    if (isDevelopmentApp(packageName)) {
      const newest = versions.filter((v) => v.startsWith("dev-")).sort().reverse()[0]
      return {version: newest, remember: newest ?? null}
    }
    versions = versions.filter((v) => semver.valid(v))
    versions.sort((a, b) => semver.rcompare(a, b))
    if (!versions.length) return {version: undefined, remember: null}
    // The newest release the deployment allows, e.g. a workspace's managed
    // release over a newer release-QR or Store install that it does not.
    const active = versions.find((v) => this.isReleaseAllowed(packageName, v)) ?? versions[0]
    return {version: active, remember: active}
  }

  public setActiveVersion(packageName: string, version: string): Result<void, Error> {
    const key = `${packageName}_active_version`
    const previous = storage.load<string>(key)
    const result = storage.save(key, version)
    if (result.is_ok() && (previous.is_error() || previous.value !== version)) {
      // Selecting an already-installed workspace pin must update cached app
      // metadata and subscribers just like a new installation does.
      this.refreshNeeded = true
      this.notify()
    }
    return result
  }

  public getMetadata(packageName: string, version: string): InstalledInfo {
    try {
      const lmaDir = new Directory(Paths.document, "lmas", packageName, version)
      const miniappJsonFile = new File(lmaDir, "miniapp.json")
      const manifest = JSON.parse(miniappJsonFile.textSync())
      const iconPath = typeof manifest.icon === "string" && manifest.icon.trim() ? manifest.icon : "icon.png"
      const safeRelativeIcon =
        !/^[a-z]+:/i.test(iconPath) && !iconPath.startsWith("/") && !iconPath.split("/").includes("..")
      const declaredIcon = safeRelativeIcon ? new File(lmaDir, iconPath) : null
      const logoUrl = declaredIcon?.exists ? declaredIcon.uri : new File(lmaDir, "icon.png").uri
      return {name: manifest.name, logoUrl: logoUrl}
    } catch (error) {
      console.error("APP_REGISTRY: Error getting local miniapp metadata", error)
      return {name: "error", logoUrl: ""}
    }
  }

  public getInstalledInfo(): InstalledLma[] {
    const packageNames = this.getPackageNames()
    const out: InstalledLma[] = []
    for (const packageName of packageNames) {
      const versionStrings = this.getInstalledVersions(packageName)
      const installedVersion: InstalledLma = {packageName, versions: {}}
      for (const versionString of versionStrings) {
        installedVersion.versions[versionString] = this.getMetadata(packageName, versionString)
      }
      out.push(installedVersion)
    }
    return out
  }

  /**
   * Merge disk-derived apps with the offline layer, de-duping by packageName.
   * Native offline apps keep top priority.
   */
  private mergeProjectedApps(diskApps: ClientApp[], includeBackgroundOnly = false): ClientApp[] {
    const offline = this.projectOfflineApps().filter((app) => isOfflineSystemMiniappAllowed(app.packageName))
    const offlinePackages = new Set(offline.map((app) => app.packageName))
    const installed = diskApps.filter(
      (app) =>
        (isDevelopmentApp(app.packageName)
          ? isDevMiniappAllowed(app.packageName)
          : this.isReleaseAllowed(app.packageName, app.version)) && !offlinePackages.has(app.packageName),
    )
    // A background-only miniapp (a Store) never appears in user-facing lists;
    // only the host's own maintenance asks for it.
    return [...installed, ...offline].filter((app) =>
      isMiniappAvailable(app.packageName, includeBackgroundOnly ? "background" : "interactive"),
    )
  }

  public async getInstalledMiniapps({includeBackgroundOnly = false}: {includeBackgroundOnly?: boolean} = {}): Promise<
    ClientApp[]
  > {
    if (!this.refreshNeeded && this.cachedApps.length > 0) {
      // Cache hit: re-project running from the registry. The cached array
      // IS the disk-derived truth; running comes from the mount registry.
      return this.mergeProjectedApps(
        this.cachedApps.map((a) => ({
          ...a,
          running: miniappRunningRegistry.has(a.packageName),
        })),
        includeBackgroundOnly,
      )
    }

    try {
      const installedInfo = this.getInstalledInfo()
      const out: ClientApp[] = []
      for (const lmaInfo of installedInfo) {
        const versionString = await this.getActiveVersion(lmaInfo.packageName)
        if (!versionString) continue
        const versionInfo = lmaInfo.versions[versionString]

        const manifest = this.getMiniappManifest(lmaInfo.packageName, versionString) as {
          permissions?: Array<string | {type: string; required?: boolean; description?: string}>
          hardwareRequirements?: Array<{type: string; level: string; description?: string}>
          type?: string
          description?: unknown
          actions?: Array<{
            id?: unknown
            description?: unknown
            parameters?: unknown
            outputSchema?: unknown
            lifecycle?: unknown
            audience?: unknown
            route?: unknown
          }>
        } | null

        const permissions = normalizeManifestPermissions(manifest?.permissions)
        const hardwareRequirements = buildHardwareRequirements(manifest?.hardwareRequirements, lmaInfo.packageName)
        const appType = normalizeManifestType(manifest?.type)

        // Declared actions (for session.miniapps.list + invoke gating).
        const actions = normalizeManifestActions(manifest?.actions)

        // A package's dev and local apps (`<pkg>@dev`) are apps of their own, beside its release.
        const isMiniappDev = isDevelopmentApp(lmaInfo.packageName)

        out.push({
          packageName: lmaInfo.packageName,
          version: versionString,
          running: miniappRunningRegistry.has(lmaInfo.packageName),
          local: true,
          healthy: true,
          loading: false,
          offline: false,
          hidden: false,
          offlineRoute: "",
          name: versionInfo.name,
          webviewUrl: "",
          logoUrl: versionInfo.logoUrl,
          type: appType,
          permissions,
          hardwareRequirements,
          // Always project actions (even []) so the invoke gate can enforce
          // declared-action membership unconditionally — an app with no declared
          // actions must reject every invoke, not bypass the check.
          actions,
          ...(typeof manifest?.description === "string" && manifest.description.trim()
            ? {description: manifest.description.trim()}
            : {}),
          ...(isMiniappDev ? {isMiniappDev: true} : {}),
          onStart: () => saveLocalAppRunningState(lmaInfo.packageName, true),
          onStop: () => saveLocalAppRunningState(lmaInfo.packageName, false),
        })
      }

      this.cachedApps = out
      this.refreshNeeded = false
      if (!this.loaded) {
        this.loaded = true
        this.notify()
      }
      return this.mergeProjectedApps(this.cachedApps, includeBackgroundOnly)
    } catch (error) {
      console.error("APP_REGISTRY: Error getting local applets", error)
      return this.mergeProjectedApps(
        this.cachedApps.map((a) => ({
          ...a,
          running: miniappRunningRegistry.has(a.packageName),
        })),
        includeBackgroundOnly,
      )
    }
  }

  /** Force the next getInstalledMiniapps() to re-derive from disk + records. */
  public markRefreshNeeded(): void {
    this.refreshNeeded = true
    this.notify()
  }

  private projectOfflineApps(): ClientApp[] {
    // Offline apps don't go through miniappRunningRegistry (that's for
    // MiniappHost-mounted webviews). Their running flag is persisted to
    // MMKV by saveLocalAppRunningState — read it back here so refreshes
    // don't blow away the active flag.
    return this.offlineApps.map((a) => {
      const running = getLocalAppRunningState(a.packageName)
      const screenshot = getLocalAppScreenshot(a.packageName)

      return {...a, running, screenshot}
    })
  }

  // Register an offline (locally-routed) app. Survives disk rebuilds.
  public installOfflineApp(app: ClientApp, opts?: {requiresLocalSttModel?: boolean}): void {
    if (opts?.requiresLocalSttModel) {
      this.sttModelRequired.add(app.packageName)
    }
    this.offlineApps.push({
      ...app,
      onStart: () => saveLocalAppRunningState(app.packageName, true),
      onStop: () => saveLocalAppRunningState(app.packageName, false),
    })
    this.refreshNeeded = true
    this.notify()
  }

  /**
   * Update whether a registered offline app is projected into launcher UIs.
   *
   * Offline apps are registered once at host startup, so settings-backed
   * visibility changes need to update the projection without reinstalling or
   * duplicating the app. No-op when the app is missing or already matches.
   */
  public setOfflineAppHidden(packageName: string, hidden: boolean): void {
    const app = this.offlineApps.find((candidate) => candidate.packageName === packageName)
    if (!app || app.hidden === hidden) return

    app.hidden = hidden
    this.refreshNeeded = true
    this.notify()
  }

  /**
   * Registered as needing the on-device STT model before it can start (the
   * host declares this per offline app; the apps store gates start() on it).
   */
  public requiresLocalSttModel(packageName: string): boolean {
    return this.sttModelRequired.has(packageName)
  }

  public getMiniappHtml(packageName: string, version: string): Result<string, Error> {
    return Res.try(() => {
      const lmaDir = new Directory(Paths.document, "lmas", packageName, version)
      const htmlFile = new File(lmaDir, "index.html")
      return htmlFile.textSync()
    })
  }
}

/**
 * Persist the running flag for a local miniapp (read on next cold boot so
 * autostart picks the right set of apps). Exported for hosts that want to
 * track running state independently.
 */
export function saveLocalAppRunningState(packageName: string, status: boolean): void {
  storage.save(`${packageName}_running`, status)
}

export function getLocalAppRunningState(packageName: string): boolean {
  const res = storage.load<boolean>(`${packageName}_running`)
  if (res.is_ok()) return res.value
  return false
}

export function getLocalAppScreenshot(packageName: string): string | undefined {
  const key = `${packageName}_screenshot`
  const res = storage.load<string>(key)
  if (res.is_error()) return undefined

  const uri = res.value
  if (uri.startsWith("file://")) {
    try {
      if (!new File(uri).exists) {
        storage.remove(key)
        return undefined
      }
    } catch {
      storage.remove(key)
      return undefined
    }
  }

  return uri
}

// ---- Development records from before builds updated from their address --------------------------------------------

/** Set once the records below have been migrated, in the installation metadata store. */
const DEVELOPMENT_RECORDS_MIGRATED_KEY = "miniapp_development_records_migrated:v1"
/** The keys an earlier Mentra App kept a development server's record in, per package, in the default store. */
const LEGACY_DEVELOPMENT_KEY_SUFFIXES = [
  "_dev_meta",
  "_dev_url",
  "_dev_port",
  "_dev_mdns",
  "_dev_last_reachable",
  "_dev_selected_snapshot",
] as const
const LEGACY_DEVELOPMENT_INDEX_KEY = "dev_apps_index"
const LEGACY_DEVELOPMENT_ICONS_DIR = "dev-miniapp-icons"

function isLegacyDevelopmentKey(key: string): boolean {
  return key === LEGACY_DEVELOPMENT_INDEX_KEY || LEGACY_DEVELOPMENT_KEY_SUFFIXES.some((suffix) => key.endsWith(suffix))
}

/**
 * Once, at startup: an earlier Mentra App kept a record of each development server (`<pkg>_dev_url`, its console
 * port, and per account and workspace copies of them) beside the build it downloaded from it, and kept that build
 * current itself. Now the build records its address and updates from it like any miniapp. Each package's newest
 * development build takes its record's address and console connection, so it keeps updating without a rescan; then
 * every record goes. A record whose build is gone leaves nothing behind: that server is scanned again. The registry
 * runs this as it is created; it is exported for its tests.
 */
export function migrateDevelopmentRecords(registry: AppRegistry): void {
  try {
    const metadata = getInstallationMetadata()
    if (metadata.getString(DEVELOPMENT_RECORDS_MIGRATED_KEY)) return
    const live: Record<string, unknown> = {}
    for (const key of storage.getAllKeys()) {
      if (!isLegacyDevelopmentKey(key)) continue
      const loaded = storage.load<unknown>(key)
      if (loaded.is_ok()) live[key] = loaded.value
    }
    // The live record is the current account's; another account's or workspace's comes after it.
    const adopted = new Set<string>()
    for (const selection of [live, ...takeLegacyDevelopmentSelections()]) {
      for (const [key, value] of Object.entries(selection)) {
        if (!key.endsWith("_dev_url") || typeof value !== "string") continue
        const packageName = key.slice(0, -"_dev_url".length)
        if (adopted.has(packageName)) continue
        const port = selection[`${packageName}_dev_port`]
        if (registry.adoptDevelopmentServer(packageName, value, typeof port === "number" ? port : undefined)) {
          adopted.add(packageName)
        }
      }
    }
    for (const key of Object.keys(live)) storage.remove(key)
    const icons = new Directory(Paths.document, LEGACY_DEVELOPMENT_ICONS_DIR)
    if (icons.exists) icons.delete()
    if (adopted.size > 0) console.log(`APP_REGISTRY: development builds now update from their address: ${[...adopted]}`)
    metadata.set(DEVELOPMENT_RECORDS_MIGRATED_KEY, "1")
  } catch (error) {
    // Tried again at the next start.
    console.warn("APP_REGISTRY: could not migrate the development records", error)
  }
}

// ---- Development builds that stood in for their release -----------------------------------------------------------

/** Set once the builds below have become apps of their own, in the installation metadata store. */
const DEVELOPMENT_APPS_MIGRATED_KEY = "miniapp_development_apps_migrated:v1"

/**
 * Once, at startup: an earlier Mentra App kept a package's development builds (`dev-*`) in the release's directory,
 * where the newest stood in for the release. Each becomes a build of the package's dev app (`<pkg>@dev`, when it
 * recorded a development server's console) or local app (`<pkg>@local`), with its release identity, beside the release.
 * The release's active pointer stops naming it, so the release runs its newest allowed release again. A package left
 * with no release hands its publisher record and running state to its dev or local app. Data stays where it is: a
 * development build's data already lives in its account's `.local` partition under the package's name. The registry
 * runs this as it is created; it is exported for its tests.
 */
export function migrateDevelopmentApps(registry: AppRegistry): void {
  try {
    const metadata = getInstallationMetadata()
    if (metadata.getString(DEVELOPMENT_APPS_MIGRATED_KEY)) return
    const moved: string[] = []
    for (const packageName of registry.getPackageNames()) {
      if (isDevelopmentApp(packageName)) continue
      const builds = registry.getInstalledVersions(packageName).filter((version) => version.startsWith("dev-"))
      if (builds.length === 0) continue
      const active = storage.load<string>(activeVersionKey(packageName))
      let newestApp: string | null = null
      const apps = new Set<string>()
      for (const version of builds.sort()) {
        const identity = registry.getReleaseIdentity(packageName, version)
        const appId = miniappAppId(packageName, identity?.reloadUrl ? "dev" : "local")
        const appDir = new Directory(Paths.document, "lmas", appId)
        if (!appDir.exists) appDir.create({intermediates: true})
        const target = new Directory(appDir, version)
        const source = new Directory(Paths.document, "lmas", packageName, version)
        if (target.exists) source.delete()
        else source.move(target)
        if (identity) metadata.set(releaseIdentityKey(appId, version), JSON.stringify(identity))
        metadata.remove(releaseIdentityKey(packageName, version))
        storage.remove(releaseIdentityKey(packageName, version))
        storage.save(activeVersionKey(appId), version)
        apps.add(appId)
        newestApp = appId
      }
      if (active.is_ok() && active.value.startsWith("dev-")) storage.remove(activeVersionKey(packageName))
      // Each app keeps the signer its builds were installed under: the package's.
      const publisher = metadata.getString(publisherIdentityKey(packageName))
      if (publisher) for (const appId of apps) metadata.set(publisherIdentityKey(appId), publisher)
      if (newestApp && registry.getInstalledVersions(packageName).length === 0) {
        metadata.remove(publisherIdentityKey(packageName))
        metadata.remove(installReasonsKey(packageName))
        if (getLocalAppRunningState(packageName)) saveLocalAppRunningState(newestApp, true)
        storage.remove(`${packageName}_running`)
        const packageDir = new Directory(Paths.document, "lmas", packageName)
        if (packageDir.exists) packageDir.delete()
      }
      moved.push(packageNameOfApp(newestApp ?? packageName))
    }
    if (moved.length > 0) console.log(`APP_REGISTRY: development builds are now apps beside their release: ${moved}`)
    metadata.set(DEVELOPMENT_APPS_MIGRATED_KEY, "1")
  } catch (error) {
    // Tried again at the next start; a build already moved is not found in the release's directory again.
    console.warn("APP_REGISTRY: could not move the development builds beside their releases", error)
  }
}

const appRegistry = AppRegistry.getInstance()
export default appRegistry

/** Whether a Fleet assignment is one of the reasons `packageName` is installed. */
export function hasAssignmentReason(packageName: string): boolean {
  return appRegistry.getInstallReasons(packageName).includes("assignment")
}
