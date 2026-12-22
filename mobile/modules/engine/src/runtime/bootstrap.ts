/**
 * Bootstrap — the engine's single front door (`engine.configure` / `start` / `stop`).
 *
 * The host hands engine auth + config + analytics in one call; engine owns the
 * runtime construction behind `start()`. Internal services read this holder
 * directly instead of exposing host-facing adapter bags.
 */

import {isTrustedSystemMiniappRelease} from "../services/systemMiniappTrust"
import {packageNameOfApp} from "../services/miniappAppId"
import type {OtaArtifactPlanEntry} from "../services/OtaArtifactDownloader"
import type {OtaManifestModel} from "../services/otaManifestUrl"

export type SubjectTokenType = "supabase" | "authing" | (string & {})

/** A Graph token for the person's work directory, and the account (directory and object ID) it was issued to. */
export interface DirectoryAccess {
  token: string
  tenantId: string
  objectId: string
}

/**
 * `getDirectoryAccess` throws this when the person's company hasn't approved what the directory needs (its admin
 * approved Mentra before the directory permissions were added, say). Sign-in is unaffected; the company's admin
 * reconnects Mentra to approve them.
 */
export class DirectoryNotApprovedError extends Error {
  constructor(message = "The company hasn't approved Mentra's access to its directory") {
    super(message)
    this.name = "DirectoryNotApprovedError"
  }
}

/**
 * `getSubjectToken` throws this when the host's own sign-in has ended: it can't give a subject token until the person
 * signs in to it again (Microsoft needs them to sign in again, or its account is gone from the phone). Engine treats
 * it as Core refusing the sign-in: `cloudClientService.onSignInEnded` hears it, with `code`. Any other error thrown
 * there is retried.
 */
export class SignInEndedError extends Error {
  constructor(
    readonly code: string,
    message = "The sign-in has ended: the person has to sign in again",
  ) {
    super(message)
    this.name = "SignInEndedError"
  }
}

export interface IslandAuth {
  /**
   * The signed-in person's name, as their account has it, for `session.profile` (miniapps that declare PROFILE): a
   * company account's Entra display name, the name Google or Apple gave a Mentra account. `name` is null or omitted
   * for an account with none (email and password); never an email address in its place.
   */
  getProfile?: () => Promise<{name?: string | null} | null | undefined>
  /** Public profile of the selected Entra account, never bearer credentials. */
  getMeetingAccount?: () => Promise<{displayName?: string; email?: string} | undefined>
  /** Host-owned Teams subject token from the selected deployment account. */
  getTeamsToken?: () => Promise<string>
  /**
   * The signed-in work account's directory: a Microsoft Graph token with the directory and presence scopes, and the
   * account it is for. Leave it out for an account with no work directory (a Mentra account): whether it is here is
   * how `session.contacts.getSources` answers without asking Microsoft. Null when nobody is signed in. Engine reads
   * the directory with it for `session.contacts`; it never reaches a miniapp. Asked for when a miniapp first
   * searches, never at sign-in; throws {@link DirectoryNotApprovedError} when the company hasn't approved those scopes.
   */
  getDirectoryAccess?: () => Promise<DirectoryAccess | null>
  /**
   * Returns the host's current (auto-refreshed) subject token for the backend. Throws {@link SignInEndedError} when
   * the host's sign-in has ended and the person has to sign in again.
   */
  getSubjectToken?: () => Promise<{token: string; type: SubjectTokenType}>
  /** Supplies a token issued directly for Runtime in a Core-free deployment. */
  getRuntimeToken?: (opts?: {forceRefresh?: boolean}) => Promise<string>
  /** Stable, deployment-scoped local identity for bundled miniapp storage. */
  getUserId?: () => Promise<string> | string
  /**
   * Optional auth-session listener. Hosts that can emit auth changes should
   * wire this so engine can reconnect backend sessions after restored login
   * state lands post-boot.
   */
  onStateChange?: (callback: (event: string, session: {token?: string | null} | null) => void) => unknown
}

export interface IslandConfigValues {
  /** Workspace calls use Runtime credentials and cannot access the public Call backend. */
  privateMeetings?: boolean
  /** cloud-v2 core service base URL (defaults resolved by the cloud client). */
  coreUrl?: string | null
  /** cloud-v2 runtime service base URL. */
  runtimeUrl?: string | null
  /** Host's live manifest/override resolver, also used on automatic reconnects. */
  resolveCloudEndpoints?: () => {core: string; runtime: string}
  /** Scope for debug settings written through engine.dev. */
  cloudDebugScope?: string
  /** Open Runtime's live WebSocket/audio session. Defaults to true. */
  runtimeRealtimeSession?: boolean
  /** Complete allowlist for bundled/local miniapps; null or omitted allows all. */
  localMiniappAllowlist?: readonly string[] | null
  /** Live host access gate, composed with deployment policy at listing and launch. */
  isLocalMiniappAllowed?: (packageName: string) => boolean
  /** Provenance-aware policy for workspace SYSTEM and managed miniapps. */
  localMiniappPolicy?: LocalMiniappPolicy
  /**
   * Host availability per mode: `interactive` for user-facing discovery and
   * launches, `background` for invisible, invocation-scoped action wakes.
   * Omitted allows both.
   */
  isMiniappAvailable?: (packageName: string, mode: MiniappAvailabilityMode) => boolean
  /** User-facing Mentra App version, compared with a release's `minHostVersion`. Defaults to the engine's version. */
  hostVersion?: string
  /**
   * The system miniapps this host build declares, like an Android system image's system apps: the packages it owns,
   * whatever any manifest says. They install and update from `firstPartyMiniappsUrl`.
   */
  systemMiniappPackages?: readonly string[]
  /**
   * Where Mentra hosts its own miniapps for this deployment, for example
   * `https://miniapps.mentraglass.com/`. Each system miniapp installs and updates from
   * `<firstPartyMiniappsUrl><packageName>/`. Null or omitted: none installs, and an installed one keeps its version.
   */
  firstPartyMiniappsUrl?: string | null
  /**
   * Register every miniapp URL the engine installs in Core's registry, and stop an install the registry has
   * archived. On by default, as on iOS and Android. Off, the engine installs any miniapp URL without registering
   * it; the domain rule still applies. A host app that turns it off answers to the app stores' rules itself.
   */
  requireRegistry?: boolean
  /**
   * Whether a URL opens this host app itself: its own URL schemes, and the addresses it claims as app links. A
   * miniapp never opens one through `session.system.openUrl`: it would reach the host's own link handling, such as
   * its install sheet or its sign-in callbacks, which no miniapp may drive. Omitted, nothing more is refused.
   */
  isHostLink?: (url: string) => boolean
  /**
   * The `originWhitelist` patterns of the host app's own URL schemes (for example `"myapp:*"`). A miniapp's
   * `MiniappView` lists them so their links reach `isHostLink`, which refuses them, instead of the WebView handing
   * them to the system, which would open the host app.
   */
  hostLinkPatterns?: readonly string[]
  /**
   * The host app's own App Store age rating, for example `"12+"`. A miniapp whose `ageRating` is above it installs or
   * opens only for a person whose declared age is old enough: the engine asks once through the `askDeclaredAge` seam
   * and keeps the answer on the person's Core account. A miniapp without a rating is never gated. Omitted, nothing is
   * gated; a host app that leaves it out answers to the app stores' rules itself.
   */
  hostAgeRating?: string | null
  /** Optional per-package configuration supplied by the host deployment. */
  miniappConfiguration?: Readonly<Record<string, Readonly<Record<string, unknown>>>>
  /** Deployment-scoped key for the persisted Core refresh token. */
  cloudAuthStorageKey?: string
  /** Deployment-pinned Mentra Live OTA manifest; explicit null disables remote OTA. */
  otaManifestUrl?: string | null
  /** Official deployments retain the legacy-device and embedded release fallback. */
  allowLegacyOtaFallback?: boolean
  /**
   * The Mentra Live update from the host's own files, fully offline (a factory app with no internet). Set, it
   * replaces every network read of the update: no OTA index, no pin, no downgrade records, no downloads.
   */
  otaSource?: OtaSource
  /** Deployment capability policy. Omitted entries preserve consumer behavior. */
  features?: Partial<Record<IslandFeatureName, boolean>>
  /** OEM identifier (Mentra is OEM #0); reserved for OEM auth/telemetry. */
  oemId?: string
  /**
   * LC3 frame size (bytes) the phone's mic encoder emits — announced to the
   * cloud on connect (20 for G1, 40 for G2, …). Defaults to 20 if unset.
   */
  audioFrameSizeBytes?: number
}

/**
 * Where the Mentra Live update comes from when it is not the network: the model's manifest (the same JSON as a
 * release's model manifest), and a local file for each artifact it names. The engine checks each file's sha256
 * against the manifest, as it does a download, and installs over the glasses' hotspot only.
 */
export interface OtaSource {
  /** The manifest JSON for `model`. */
  manifest(model: OtaManifestModel): Promise<string>
  /** A readable local file path holding `entry` (the manifest's url and sha256 for one artifact). */
  artifact(entry: OtaArtifactPlanEntry): Promise<string>
}

export interface ManagedMiniappPolicyEntry {
  packageName: string
  version: string
  sha256: string
  deploymentId: string
  deploymentOrigin: string
}

export interface LocalMiniappPolicy {
  systemPackageNames: readonly string[] | null
  managed: readonly ManagedMiniappPolicyEntry[]
}

export type MiniappAvailabilityMode = "interactive" | "background"

export type IslandFeatureName = "managedStreams" | "nativeMeetings" | "cloudSpeech" | "onDeviceSpeech" | "navigation"

export type IslandAnalytics = (event: string, props?: Record<string, unknown>) => void

/**
 * Named host-UI seams: engine dispatches the runtime request, the host owns the
 * screen/navigation/branding. Keep each entry a single narrow purpose — this is
 * a contract of specific UI capabilities, not a generic runtime-hook bag.
 */
export interface IslandUiSeams {
  /**
   * `session.glasses.requestWifiSetup` — open the host's glasses Wi-Fi setup
   * flow. Absent ⇒ miniapps get NOT_IMPLEMENTED for the request.
   */
  requestWifiSetup?: (reason?: string, packageName?: string) => Promise<void> | void
  /** Phone Wi-Fi availability; null when the platform cannot read the radio state. */
  isPhoneWifiEnabled?: () => Promise<boolean | null>
  /**
   * Host prompt + system settings round trip. Keep the requesting miniapp mounted. `purpose:
   * "glasses-photos"` is the engine's own ask before a camera session's photos fall back to
   * Bluetooth: the host words its sheet for that ("Turn on Wi-Fi for fast photos from your glasses").
   */
  requestPhoneWifiEnable?: (
    reason?: string,
    options?: {purpose?: "glasses-photos"},
  ) => Promise<{enabled: boolean | null; cancelled: boolean}>
  /**
   * `session.system.scanCode` — open the phone-camera code scanner over the miniapp. Must NOT
   * clear miniapp foreground: UI_CLOSE on a live call hangs it up. Absent ⇒
   * miniapps get NOT_IMPLEMENTED.
   */
  scanCode?: (options: ScanCodeOptions) => Promise<ScanCodeResult>
  /**
   * A photo with the phone's camera (`camera.takePhoto` from the phone): the host shows the camera
   * full screen over the miniapp, one tap on its shutter takes the photo, and it resolves with the
   * photo's JPEG file in the app's cache folder, upright, or `{cancelled: true}` when the camera is
   * closed. No review step: retaking is the miniapp's. Absent ⇒ phone photos fail with NOT_IMPLEMENTED.
   */
  takePhonePhoto?: (options: PhonePhotoOptions) => Promise<PhonePhotoResult>
  /**
   * Ask the person how old they are, once: a miniapp rated above `hostAgeRating` is installing or opening and their
   * Core account has no declared age yet. Resolve the whole number of years they give, or null when they cancel. The
   * engine keeps the answer, with the date, on their account and never sends it to a miniapp. Absent ⇒ such
   * miniapps don't install or open until the account has a declared age.
   */
  askDeclaredAge?: () => Promise<number | null>
  /** A miniapp the person was installing or opening was stopped by its age rating. The host says why. */
  showAgeRestricted?: (notice: AgeRestrictionNotice) => void
  /**
   * The app's screen as the person sees it now, as a base64 JPEG; rejects when it isn't on screen. Only a development
   * build's DevTools ask for it (`Page.captureScreenshot` from the developer's computer). Absent ⇒ they get an error.
   */
  captureMiniappScreen?: (appId: string) => Promise<string>
}

/** Why the age gate stopped a miniapp the person was installing or opening. */
export interface AgeRestrictionNotice {
  packageName: string
  /** The miniapp's name. */
  name: string
  /** The rating it declares, for example `"18+"`. */
  ageRating: string
  /** `too_young`: their declared age is below its rating. `unavailable`: their age could not be checked (offline). */
  reason: "too_young" | "unavailable"
}

/** A kind of code the phone's scanner reads; the names are expo-camera's `BarcodeType`. */
export type CodeType =
  | "qr"
  | "aztec"
  | "datamatrix"
  | "pdf417"
  | "ean13"
  | "ean8"
  | "upc_a"
  | "upc_e"
  | "code39"
  | "code93"
  | "code128"
  | "itf14"
  | "codabar"

export interface ScanCodeOptions {
  /** The kinds of code to read: at least one. */
  types: CodeType[]
  title?: string
  hint?: string
}

export type ScanCodeResult = {data: string; type: CodeType} | {cancelled: true}

export interface PhonePhotoOptions {
  /** The photo's longest side in pixels at most; absent for the camera's full size. */
  maxLongSide?: number
}

export type PhonePhotoResult = {fileUri: string; width: number; height: number; size: number} | {cancelled: true}

/** Where a file the person brings into a miniapp comes from, for the company's open-from policy. */
export type DataOpenLocation = "files" | "camera"

/**
 * The company's protection of work data in the host app (in the Mentra App, Intune app protection): the checks the
 * operating system can't make by itself. Copy and paste, screen capture, sharing to other apps and the app's PIN
 * are the host's own. Each check is asked when it applies, so it follows the policy as it changes. Absent ⇒
 * nothing is restricted.
 */
export interface IslandDataProtection {
  /** Whether work data may go to the phone's photo library now ("Save copies of org data"). */
  canSaveToPhotoLibrary(): Promise<boolean>
  /** Whether a file may come into the app from `location` now ("Open data into org documents"). */
  canOpenFrom(location: DataOpenLocation): Promise<boolean>
  /** Tell the person that their company's policy kept a file from being saved or opened. */
  showBlocked(): Promise<void> | void
}

export interface IslandConfigureOptions {
  /** REQUIRED — the only must-have seam. The host owns login; engine owns the rest. */
  auth: IslandAuth
  config?: IslandConfigValues
  analytics?: IslandAnalytics
  ui?: IslandUiSeams
  dataProtection?: IslandDataProtection
}

/*
 * The deployment's policy is about packages. Each check below takes an app id (`miniappAppId.ts`) or a package name and
 * decides for the package: a dev app (`<pkg>@dev`) runs where its package may, while development is allowed.
 */

/** Whether the host currently offers this miniapp for user launches or invisible maintenance. */
export function isMiniappAvailable(appId: string, mode: MiniappAvailabilityMode = "interactive"): boolean {
  return options?.config?.isMiniappAvailable?.(packageNameOfApp(appId), mode) ?? true
}

/** What, besides a release's provenance, decides whether a package or release may run. */
export interface InstalledMiniappContext {
  /**
   * The account's current workspace assigned the package through Fleet, or the install is that assignment's. It
   * admits the package under a workspace policy, and a release of it installed from a URL.
   */
  assigned?: boolean
}

/**
 * The deployment lets this package run at all: launches check it before its release. Under a workspace policy, a
 * package its system list or its manifest names, or one the account's current workspace assigned through Fleet that
 * isn't one of this build's system packages (a system package follows the system list).
 */
export function isLocalMiniappPackageAllowed(appId: string, context: InstalledMiniappContext = {}): boolean {
  const packageName = packageNameOfApp(appId)
  if (options?.config?.isLocalMiniappAllowed?.(packageName) === false) return false
  const policy = options?.config?.localMiniappPolicy
  if (policy) {
    return (
      policy.systemPackageNames === null ||
      policy.systemPackageNames.includes(packageName) ||
      policy.managed.some((entry) => entry.packageName === packageName) ||
      (context.assigned === true && !options?.config?.systemMiniappPackages?.includes(packageName))
    )
  }
  const allowlist = options?.config?.localMiniappAllowlist
  return allowlist == null || allowlist.includes(packageName)
}

export function isOfflineSystemMiniappAllowed(appId: string): boolean {
  const packageName = packageNameOfApp(appId)
  if (options?.config?.isLocalMiniappAllowed?.(packageName) === false) return false
  const policy = options?.config?.localMiniappPolicy
  if (!policy) return isLocalMiniappPackageAllowed(packageName)
  return policy.systemPackageNames === null || policy.systemPackageNames.includes(packageName)
}

/** The built-in system miniapp that holds the Miniapp Developer tools. */
const MINIAPP_DEVELOPER_PACKAGE_NAME = "com.mentra.miniappdev"

/**
 * Whether this deployment allows miniapp development: builds from a local
 * address (a developer's server, a release QR or the authoring link), of any package. It follows the
 * deployment's approval of the Miniapp Developer tools; Super Mode never
 * overrides it.
 */
export function isMiniappDevelopmentAllowed(): boolean {
  return isOfflineSystemMiniappAllowed(MINIAPP_DEVELOPER_PACKAGE_NAME)
}

/** Refuse to register or install a developer build where development is off. */
export function assertMiniappDevelopmentAllowed(): void {
  if (!isMiniappDevelopmentAllowed()) throw new Error("This deployment does not allow miniapp development")
}

export function isInstalledMiniappAllowed(
  packageName: string,
  version: string | undefined,
  releaseIdentity: {
    source: string
    storePackageName?: string
    sourceUrl?: string
    bundleSha256?: string
    deploymentId?: string
    deploymentOrigin?: string
  } | null,
  context: InstalledMiniappContext = {},
): boolean {
  if (options?.config?.isLocalMiniappAllowed?.(packageName) === false) return false
  const policy = options?.config?.localMiniappPolicy
  if (!policy) return isLocalMiniappPackageAllowed(packageName)

  const systemApproved = policy.systemPackageNames === null || policy.systemPackageNames.includes(packageName)
  if (systemApproved && releaseIdentity?.source === "bundled_asset") return true
  // An approved system package from Mentra's own host (or, for an older
  // install, the retired Mentra Store) has the visibility of the bundled
  // release builds before 3.5 shipped.
  if (isTrustedSystemMiniappRelease(options?.config ?? {}, packageName, releaseIdentity)) return true
  // An explicit install: from the scanner's release QR, or from a miniapp URL. A system package of this build follows
  // the system policy above whatever URL it came from: a deployment that leaves it out doesn't get it from a URL.
  if (releaseIdentity?.source === "direct_download") return isMiniappDevelopmentAllowed()
  if (releaseIdentity?.source === "url") {
    if (options?.config?.systemMiniappPackages?.includes(packageName)) return false
    // A workspace's Fleet assignment is its admins' deployment, not development: it runs where the developer tools
    // are off. It rewrites no deployment trust, so a package the deployment's manifest pins stays the manifest's.
    if (context.assigned && !policy.managed.some((entry) => entry.packageName === packageName)) return true
    return isMiniappDevelopmentAllowed()
  }
  return isDeploymentManagedRelease(packageName, version, releaseIdentity)
}

/**
 * Whether this install is the exact release the current deployment's manifest
 * manages: its package, version and digest, installed from that deployment.
 */
export function isDeploymentManagedRelease(
  packageName: string,
  version: string | undefined,
  releaseIdentity: {source: string; bundleSha256?: string; deploymentId?: string; deploymentOrigin?: string} | null,
): boolean {
  const policy = options?.config?.localMiniappPolicy
  if (!policy || !version || releaseIdentity?.source !== "deployment_manifest") return false

  return policy.managed.some(
    (entry) =>
      entry.packageName === packageName &&
      entry.version === version &&
      entry.sha256 === releaseIdentity.bundleSha256?.toLowerCase() &&
      entry.deploymentId === releaseIdentity.deploymentId &&
      entry.deploymentOrigin === releaseIdentity.deploymentOrigin,
  )
}

/**
 * A dev or local app of a package (`<pkg>@dev`, `<pkg>@local`), from a local address: where development is allowed, it
 * installs and runs beside any release of the package, managed or not.
 */
export function isDevMiniappAllowed(appId: string): boolean {
  if (options?.config?.isLocalMiniappAllowed?.(packageNameOfApp(appId)) === false) return false
  return isMiniappDevelopmentAllowed()
}

/** Read a defensive package-scoped configuration snapshot. */
export function getMiniappConfiguration(appId: string): Record<string, unknown> {
  const configuration = options?.config?.miniappConfiguration?.[packageNameOfApp(appId)]
  return configuration ? {...configuration} : {}
}

export function isFeatureEnabled(feature: IslandFeatureName): boolean {
  return options?.config?.features?.[feature] !== false
}

let options: IslandConfigureOptions | null = null

/** The engine's release family version, the same at this depth under src/ and build/. */
const ENGINE_VERSION = (require("../../package.json") as {version: string}).version
let started = false

/**
 * Hand engine its auth + config + analytics. Call once, before `start()`.
 *
 * Reconfiguring a RUNNING runtime is not supported: services capture pieces of
 * this config as they build (e.g. the cloud client's endpoints), so swapping the
 * options mid-run would split-brain the runtime (`getAuth()`/`getConfigValues()`
 * report values the running services never consumed). Ignored with a warning
 * while started; after `stop()`, `configure()` + `start()` begin a fresh cycle.
 */
export function configure(opts: IslandConfigureOptions): void {
  if (started) {
    console.warn("engine.configure() called after engine.start(); ignored — stop() the runtime before reconfiguring")
    return
  }
  const config = {
    ...opts.config,
    hostVersion: opts.config?.hostVersion ?? ENGINE_VERSION,
  }
  options = {...opts, config: {...config, ...frozenMiniappPolicy(config)}}
}

function frozenMiniappPolicy(
  config: Pick<IslandConfigValues, "localMiniappAllowlist" | "localMiniappPolicy">,
): Pick<IslandConfigValues, "localMiniappAllowlist" | "localMiniappPolicy"> {
  const {localMiniappAllowlist, localMiniappPolicy} = config
  return {
    localMiniappAllowlist: Array.isArray(localMiniappAllowlist)
      ? Object.freeze([...localMiniappAllowlist])
      : localMiniappAllowlist,
    localMiniappPolicy: localMiniappPolicy
      ? Object.freeze({
          systemPackageNames: Array.isArray(localMiniappPolicy.systemPackageNames)
            ? Object.freeze([...localMiniappPolicy.systemPackageNames])
            : null,
          managed: Object.freeze(
            localMiniappPolicy.managed.map((entry) => Object.freeze({...entry, sha256: entry.sha256.toLowerCase()})),
          ),
        })
      : undefined,
  }
}

/** A workspace's miniapp catalog: the releases it manages, its allowlist and miniapp configuration. */
export type MiniappPolicy = Pick<
  IslandConfigValues,
  "localMiniappAllowlist" | "localMiniappPolicy" | "miniappConfiguration"
>

/**
 * Replace the workspace's miniapp catalog on a running runtime, as
 * `updateUiSeams` does for UI seams. Installs, launches and miniapp
 * configuration read it when they run. Everything else stays as configured:
 * endpoints, auth and feature switches belong to the started session.
 */
export function updateMiniappPolicy(policy: MiniappPolicy): void {
  if (!options?.config) {
    console.warn("engine.updateMiniappPolicy() called before engine.configure(); ignored")
    return
  }
  options = {
    ...options,
    config: {...options.config, ...frozenMiniappPolicy(policy), miniappConfiguration: policy.miniappConfiguration},
  }
}

/**
 * Merge host-UI seams after configure/start. UI capabilities (scan overlay,
 * wifi setup) are looked up per request, so this is safe on a running runtime.
 * Used so Metro reloads can attach seams that missed the original configure().
 */
export function updateUiSeams(ui: IslandUiSeams): void {
  if (!options) {
    console.warn("engine.updateUiSeams() called before engine.configure(); ignored")
    return
  }
  options = {...options, ui: {...options.ui, ...ui}}
}

/** Mark the runtime started. Idempotent. */
export async function start(): Promise<void> {
  if (started) return
  if (!options) {
    throw new Error("engine.start() called before engine.configure()")
  }
  started = true
}

/** Tear down. Idempotent. */
export async function stop(): Promise<void> {
  started = false
}

export function isStarted(): boolean {
  return started
}

/** Test-only: wipe configure state so suites can start from a cold host. */
export function resetForTests(): void {
  options = null
  started = false
}

/** The host-supplied auth provider, or null if not configured yet. */
export function getAuth(): IslandAuth | null {
  return options?.auth ?? null
}

export function getConfigValues(): IslandConfigValues {
  return options?.config ?? {}
}

export function getAnalytics(): IslandAnalytics | null {
  return options?.analytics ?? null
}

/** The host's data protection, or null when it restricts nothing. */
export function getDataProtection(): IslandDataProtection | null {
  return options?.dataProtection ?? null
}

/** The host-supplied UI seams ({} until configure() provides them). */
export function getUiSeams(): IslandUiSeams {
  return options?.ui ?? {}
}
