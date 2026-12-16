/**
 * `installMiniapp(url)`: the one engine call for every install from a miniapp URL, whichever way it came in (a link,
 * the scanner, the paste box, a system miniapp, a Fleet assignment).
 *
 * 1. Fetch `<url>/miniapp.json`, answering a sign-in challenge. A miniapp already installed from that URL opens.
 * 2. The domain rule: the URL's domain, and the domain it was served from, must own the package name.
 * 3. Register the URL in Core's registry. `archived` and `not_a_miniapp` stop the install; when the registry can't
 *    be reached, or Core refuses the call, the install goes on, as for an entry only the phone can reach.
 * 4. Ask the person, unless the install is headless. First the age gate: a miniapp rated above the host app's own
 *    rating needs the person's declared age to be old enough. A headless install meets the gate when it first opens.
 * 5. Check the phone can run it: `minHostVersion`. `hardwareRequirements` describe the glasses, which
 *    may not be paired yet, so they never refuse an install: the sheet says what the paired glasses lack.
 * 6. Download the ZIP (answering its server's challenge), check its SHA-256, and install it through the shared
 *    installer, which checks the ZIP's own package name and version and applies the signing rule. What the URL
 *    serves replaces what is installed, whatever the two versions are.
 *
 * A development build (spec, "Miniapps served from a developer's computer") installs as the package's dev or local
 * app (`<pkg>@dev`, `<pkg>@local`), beside any release of the name: never registered, with no domain rule, updated
 * from its address only, with its own data, tokens marked as a local build's, and no system privileges
 * ({@link installLocalBuild}). A local address has no domain to own a package name, so whatever it serves is one, over
 * HTTP or HTTPS. Mentra's dev relay serves one to its developer (`mentra dev`, signed in), or with `--share` to anyone,
 * who answers its sign-in challenge. A system miniapp and a Fleet assignment install the release, and never touch either.
 */
import type {FleetInstallFailureReason, RegistryRegisterRequest, RegistryRegisterResponse} from "@mentra/cloud-protocol"
import {
  normalizeMiniappUrl,
  ServedMiniappManifestSchema,
  type ServedMiniappManifest,
} from "@mentra/cloud-protocol/miniapp-url"

import type {HardwareType} from "../types"
import {getConfigValues, isDevMiniappAllowed, isInstalledMiniappAllowed} from "../runtime/bootstrap"
import {MiniappRunningError} from "../utils/storeInstallRuntime"
import appRegistry, {type InstallableReleaseIdentity, type MiniappReleaseIdentity} from "./AppRegistry"
import {cloudClientService} from "./CloudClientService"
import type {ManagedAssignment} from "./fleet/assignmentReconciler"
import {fleetEvents, type FleetInstallEvent} from "./fleet/fleetEvents"
import localMiniappRuntime from "./LocalMiniappRuntime"
import {checkMiniappAge, type AgeGateVerdict, type AgeRatedMiniapp} from "./miniappAgeGate"
import {isPackageNameAllowedForUrl} from "./miniappDomainRule"
import {fetchMiniappBundle, fetchMiniappJson, MiniappFetchError, type MiniappJsonResult} from "./miniappFetch"
import {
  checkMiniappRunsOnPhone,
  missingRequiredHardware,
  type MiniappVersionPolicy,
} from "./miniappInstallCompatibility"
import {installLocalBuild, type LocalBuildInstall} from "./localBuildInstall"
import {selectInstallTarget} from "./miniappInstallTarget"
import {miniappPins, type MiniappPinReader} from "./miniappPins"
import {installMiniappRelease, MiniappInstallCancelledError, type ReleaseInstallOptions} from "./miniappReleaseInstall"
import {miniappAppId, type MiniappAppOrigin} from "./miniappAppId"
import {developmentReloadUrl, miniappUpdateUrl, servedReload} from "./miniappUrlUpdates"
import {isDevelopmentBuildUrl, isDevelopmentRelayUrl} from "./developmentAddress"
import {isSystemMiniappPackage} from "./SystemMiniappPolicy"
import {firstPartyMiniappUrl} from "./systemMiniappTrust"

export type {ManagedAssignment}

/** How the install came in. `confirm` decides whether the person is asked; `assignment` installs for Fleet. */
export type InstallMiniappSource = "link" | "scanner" | "paste" | "system" | "assignment" | "local"

/** What the install sheet shows. */
export interface MiniappInstallPreview {
  /** The miniapp URL, normalized: it ends in `/`. */
  url: string
  host: string
  /** A local-network address: the sheet says "From your local network", with the address. */
  local: boolean
  /** A development build (`<pkg>@dev` or `<pkg>@local`): a link asks too, as it never installs one unasked. */
  development: boolean
  packageName: string
  name: string
  /** The icon `miniapp.json` names, as an absolute HTTPS URL. */
  iconUrl: string | null
  ageRating: string | null
  /** Its server asked for sign-in. */
  private: boolean
  /** The package is installed already, from another source; installing replaces it. */
  alreadyInstalled: boolean
  /** Required hardware the paired glasses lack (all of it with none paired). The sheet says so; the install goes on. */
  missingHardware: HardwareType[]
}

export interface InstallMiniappOptions {
  source: InstallMiniappSource
  /** Show the install sheet; resolve true to install. Omitted: headless. */
  confirm?: (preview: MiniappInstallPreview) => Promise<boolean>
  /** Fleet only: the assignment the install records with the release. */
  assignment?: ManagedAssignment
  /**
   * The package the caller resolved the URL to (Fleet's reconciler). A URL that serves another package by now is
   * `not_a_miniapp`, before anything is registered or downloaded.
   */
  expectedPackageName?: string
  /** True once the install should stop. Nothing commits after that. */
  isCancelled?: () => boolean
  /**
   * Called once the installer knows the package, the release it would replace (null for none) and the version it would
   * install, before anything is downloaded or asked: how Fleet reports the attempt whatever comes after
   * (`installMiniapp`).
   */
  onResolved?: (packageName: string, previousVersion: string | null, version: string) => void
  /**
   * Headless only: called when the update of a running miniapp is staged and waits for the person's answer to its
   * update prompt. The call resolves once they answer: `installed`, or `deferred` for Not now.
   */
  onAsking?: () => void
}

export interface InstallMiniappResult {
  /**
   * `installed`: this release installed. `opened`: nothing installed, because the package is installed from this URL
   * already; the caller opens it, if it opens anything. `deferred`: a headless update of a running miniapp waits for
   * it to stop, or for the person's answer to the update prompt.
   */
  status: "installed" | "opened" | "deferred"
  /** The app to open: the release's package name, or a dev or local app's id (`<pkg>@dev`). */
  packageName: string
  /** The installed version: the new release, or the one that stays. */
  version: string
}

/**
 * Why an install stopped. `age_restricted`: the age gate stopped it, because the person's declared age is below the
 * miniapp's rating, or couldn't be read, kept or asked for. In the first two cases the engine has already told them
 * why, through the host's `showAgeRestricted` seam. `cancelled`: the install was cancelled, or the person declined
 * the sheet or closed the age question.
 */
export type InstallMiniappErrorCode =
  | "not_a_miniapp"
  | "domain_mismatch"
  | "archived"
  | "needs_newer_app"
  | "access_denied"
  | "age_restricted"
  | "network"
  | "cancelled"
  | "integrity"
  | "signature_invalid"
  | "pin_unlisted"
  | "pin_hash_changed"

export class InstallMiniappError extends Error {
  readonly code: InstallMiniappErrorCode

  constructor(code: InstallMiniappErrorCode, message: string, options: {cause?: unknown} = {}) {
    super(message)
    this.name = "InstallMiniappError"
    this.code = code
    if (options.cause !== undefined) (this as {cause?: unknown}).cause = options.cause
  }
}

// ---- The installer ------------------------------------------------------------------------------------------

export interface InstallMiniappDependencies {
  /**
   * `miniapp.json`, answering a sign-in challenge for whichever package the asking URL's domain owns. A local-network
   * address owns no domain: with `local`, a challenge comes back unanswered.
   */
  fetchManifest(url: string, options: {local: boolean}): Promise<MiniappJsonResult>
  /** The ZIP's bytes with this SHA-256, answering a sign-in challenge for this package only (never with `local`). */
  fetchBundle(
    url: string,
    options: {packageName: string; sha256: string; onChallenge: () => void; local?: boolean},
  ): Promise<Uint8Array>
  /** Register every install's URL (the engine's `requireRegistry`). */
  requireRegistry(): boolean
  /** Core's answer (`POST /api/client/registry/register`). Rejects when Core can't be reached or refuses the call. */
  register(request: RegistryRegisterRequest): Promise<RegistryRegisterResponse>
  /** The active installed release of an app (a release's package name, or `<pkg>@dev`), or null. */
  activeRelease(appId: string): {version: string; identity: MiniappReleaseIdentity | null} | null
  /** The pin that holds the package to one version, or null for latest (`miniappPins`). */
  pinFor: MiniappPinReader
  /** The deployment allows development builds of the package, local-network builds included. */
  developmentAllowed(packageName: string): boolean
  /**
   * The Mentra Dev build (`__DEV__` or the dev app, as for system miniapp development): an HTTPS URL whose domain
   * doesn't own the package it serves installs as the package's dev app instead of being refused.
   */
  anyHttpsDevelopment?(): boolean
  /** The URL an installed release updates from, or undefined. */
  updateUrl(packageName: string, identity: MiniappReleaseIdentity | null): string | undefined
  /** The deployment lets this release run once it is installed, for an install that came in this way. */
  allowsRelease(
    packageName: string,
    version: string,
    identity: MiniappReleaseIdentity,
    source: InstallMiniappSource,
  ): boolean
  /**
   * The age gate for an install with a sheet (`miniappAgeGate.ts`): the person may be asked their age, and is told why
   * when the gate stops the install.
   */
  checkAge(miniapp: AgeRatedMiniapp): Promise<AgeGateVerdict>
  /** What the phone can run (its Mentra App and SDK versions), or null when the host configured none. */
  compatibilityPolicy(): MiniappVersionPolicy | null
  /** The required hardware of a release's `miniapp.json` that the paired glasses (or none) lack. */
  missingHardware(release: {hardwareRequirements?: unknown; permissions?: unknown}): HardwareType[]
  install(bundleUrl: string, options: ReleaseInstallOptions): Promise<void>
  /** Install a local build of the package ({@link installLocalBuild}). */
  installLocal(bundleUrl: string, install: LocalBuildInstall): Promise<void>
  /** Keep only these releases of the package. */
  keepVersions(packageName: string, versions: string[]): Promise<void>
  /** Changes when the engine session ends; an install started before then never commits. */
  installSession(): number
  warn(message: string, error?: unknown): void
}

/** Build `installMiniapp` over its dependencies. */
export function createMiniappInstaller(
  deps: InstallMiniappDependencies,
): (url: string, options: InstallMiniappOptions) => Promise<InstallMiniappResult> {
  return async (url, options) => {
    if (options.source === "assignment" && !options.assignment) {
      throw new Error("An assignment install must name its assignment")
    }
    const session = deps.installSession()
    const cancelled = () => options.isCancelled?.() === true || deps.installSession() !== session
    const assertCurrent = () => {
      if (cancelled()) throw new InstallMiniappError("cancelled", `The install of ${url} was cancelled`)
    }

    const target = normalizeMiniappUrl(url)
    if (!target) throw new InstallMiniappError("not_a_miniapp", `${url} is not an HTTPS miniapp URL`)
    if (target.kind === "local") {
      assertPersonInstalls(target.url, options)
      const served = await readServedManifest(deps, target.url, true)
      assertCurrent()
      return installDevelopmentBuild(deps, target, served, options, cancelled, assertCurrent)
    }
    // Mentra's dev relay serves the package's dev app (`mentra dev`, signed in) to its developer, or shared to anyone,
    // who signs in.
    if (isDevelopmentRelayUrl(target.url)) {
      assertPersonInstalls(target.url, options)
      const served = await readServedManifest(deps, target.url, false)
      assertCurrent()
      if (!developmentReloadUrl(servedReload(served.manifest), served.url)) {
        throw new InstallMiniappError("not_a_miniapp", `${target.url} serves no development build`)
      }
      if (served.challenge && served.challenge.packageName !== served.manifest.packageName) {
        throw new InstallMiniappError("not_a_miniapp", `${target.url} asked for sign-in as another package`)
      }
      if (!isDevelopmentBuildUrl(served.url, target.url) || !isDevelopmentBuildUrl(served.bundleUrl, target.url)) {
        throw new InstallMiniappError("not_a_miniapp", `${target.url} serves a development build from elsewhere`)
      }
      return installDevelopmentBuild(deps, target, served, options, cancelled, assertCurrent)
    }
    const served = await readServedManifest(deps, target.url, false)
    assertCurrent()
    const {manifest} = served
    const packageName = manifest.packageName
    if (options.expectedPackageName !== undefined && packageName !== options.expectedPackageName) {
      throw new InstallMiniappError(
        "not_a_miniapp",
        `${target.url} serves ${packageName} now, not ${options.expectedPackageName}`,
      )
    }
    // The Mentra Dev build installs what any other HTTPS URL serves as the package's dev app (`<pkg>@dev`) when the
    // URL's domain doesn't own the name, so a build hosted anywhere can be tried. Every other build refuses it below.
    if (
      options.source !== "assignment" &&
      options.source !== "system" &&
      installsAsDevApp(packageName, target.url, served.url, () => deps.anyHttpsDevelopment?.() === true)
    ) {
      if (served.challenge && served.challenge.packageName !== packageName) {
        throw new InstallMiniappError("not_a_miniapp", `${target.url} asked for sign-in as another package`)
      }
      console.log(`installMiniapp: dev build, installing ${packageName} from ${target.url} as ${packageName}@dev`)
      return installDevelopmentBuild(deps, target, served, options, cancelled, assertCurrent, "dev")
    }

    // The build to install: `bundle`, or the version a pin holds the package to.
    const selected = selectInstallTarget(packageName, manifest, deps.pinFor)

    // A miniapp installed from this URL opens. Fleet's reconciler decides for itself what an assignment installs. A
    // dev or local app of the package is another app, which this never touches.
    const active = deps.activeRelease(packageName)
    options.onResolved?.(packageName, active?.version ?? null, selected.ok ? selected.build.version : manifest.version)
    if (options.source !== "assignment" && active) {
      const installedFrom = deps.updateUrl(packageName, active.identity)
      if (installedFrom && normalizeMiniappUrl(installedFrom)?.url === target.url) {
        return {status: "opened", packageName, version: active.version}
      }
    }

    // A pin that can't be met installs nothing, and what is installed stays.
    if (!selected.ok) {
      throw new InstallMiniappError(
        selected.reason,
        `${packageName} is pinned to ${selected.pin.version}, which ${target.url} can't serve (${selected.reason})`,
      )
    }
    const {build} = selected
    const buildUrl = servedFileUrl(build.url, served.url, false)
    if (!buildUrl) throw new InstallMiniappError("not_a_miniapp", `${target.url} names no bundle it may serve`)

    if (!isPackageNameAllowedForUrl(packageName, target.url) || !isPackageNameAllowedForUrl(packageName, served.url)) {
      throw new InstallMiniappError("domain_mismatch", `${target.host} can't serve ${packageName}`)
    }
    if (served.challenge && served.challenge.packageName !== packageName) {
      throw new InstallMiniappError(
        "not_a_miniapp",
        `${target.url} asked for sign-in as ${served.challenge.packageName} but serves ${packageName}`,
      )
    }

    // Core registers the URL while the age check and the sheet run, and while the ZIP downloads: its answer still
    // stops the install before anything installs, without its round trip coming first.
    const registering = deps.requireRegistry() ? register(deps, target.url, manifest) : Promise.resolve()
    registering.catch(() => {})

    const preview: MiniappInstallPreview = {
      url: target.url,
      host: target.host,
      local: false,
      development: false,
      packageName,
      name: manifest.name,
      iconUrl: served.iconUrl,
      ageRating: manifest.ageRating ?? null,
      private: Boolean(served.challenge),
      alreadyInstalled: active !== null,
      missingHardware: deps.missingHardware(manifest),
    }

    // What the URL serves replaces a release installed from elsewhere, whatever version is installed: versions are
    // never compared.
    const identity: InstallableReleaseIdentity = {
      source: "url",
      sourceUrl: target.url,
      bundleSha256: build.sha256,
      ...(served.challenge ? {private: true} : {}),
    }
    if (!deps.allowsRelease(packageName, build.version, identity, options.source)) {
      throw new InstallMiniappError(
        "access_denied",
        `This deployment doesn't allow installing ${packageName} from a URL`,
      )
    }

    if (options.confirm) {
      await askToInstall(deps, options.confirm, preview, assertCurrent)
      assertCurrent()
    }

    // A person's install downloads as soon as the age check and the sheet allow it, while Core may still be answering.
    let earlyChallenged = false
    const earlyDownload = options.confirm
      ? deps.fetchBundle(buildUrl, {
          packageName,
          sha256: build.sha256,
          onChallenge: () => {
            earlyChallenged = true
          },
        })
      : null
    earlyDownload?.catch(() => {})
    // Nobody waits on a headless install (a workspace's assignment), so Core answers before its ZIP downloads: a URL
    // Core refuses downloads nothing.
    if (!options.confirm) {
      await registering
      assertCurrent()
    }

    // The top-level fields describe the latest build; a pinned build's are only in its ZIP, which the installer checks.
    if (!selected.pinned) assertCompatible(deps, manifest)

    const headless = !options.confirm
    try {
      await deps.install(buildUrl, {
        expectedPackageName: packageName,
        expectedVersion: build.version,
        expectedBundleSha256: build.sha256,
        releaseIdentity: identity,
        // The installer reads the identity after the download, so a ZIP whose server alone asked for sign-in is
        // recorded as private too.
        downloadBundle: (bundleUrl) =>
          earlyDownload && bundleUrl === buildUrl
            ? earlyDownload.then((bytes) => {
                if (earlyChallenged) identity.private = true
                return bytes
              })
            : deps.fetchBundle(bundleUrl, {
                packageName,
                sha256: build.sha256,
                onChallenge: () => {
                  identity.private = true
                },
              }),
        installReason: options.assignment ? "assignment" : "explicit",
        ...(options.assignment ? {assignment: options.assignment} : {}),
        isCancelled: cancelled,
        // Core's answer decides before anything activates: the unpacked files are discarded if it refuses the URL.
        whenStaged: async () => {
          await registering
          assertCurrent()
        },
        // A headless install never closes a running miniapp: its update waits, or asks.
        ...(headless ? {onlyIfStopped: true, askIfRunning: true, firstInstall: true} : {}),
        ...(headless && options.onAsking ? {onAsking: options.onAsking} : {}),
      })
    } catch (error) {
      if (error instanceof MiniappRunningError) {
        return {status: "deferred", packageName, version: active?.version ?? build.version}
      }
      // Core refused the URL (archived, not a miniapp, another domain's package) while it installed.
      if (error instanceof InstallMiniappError) throw error
      if (error instanceof MiniappInstallCancelledError || cancelled()) {
        throw new InstallMiniappError("cancelled", `The install of ${packageName} was cancelled`, {cause: error})
      }
      throw installError(error, packageName)
    }

    await deps
      .keepVersions(packageName, [build.version, ...(active ? [active.version] : [])])
      .catch((error) => deps.warn(`Could not remove other releases of ${packageName}`, error))
    return {status: "installed", packageName, version: build.version}
  }
}

/** Only the person installs a development build: never Fleet or a system miniapp. */
function assertPersonInstalls(url: string, options: InstallMiniappOptions): void {
  if (options.source === "assignment" || options.source === "system") {
    throw new InstallMiniappError(
      "not_a_miniapp",
      `${url} serves a development build, which only the person's own link, scan or paste installs`,
    )
  }
}

/**
 * A development build: the dev app (`<pkg>@dev`) of the package it serves when its server names a console
 * (`mentra dev`), else its local-network app (`<pkg>@local`, a local address only). Nothing registers it or checks
 * its name against a domain. It installs beside any release of that name, and both run; the signing rule applies
 * within the app. When the app is installed from this address already, with the build it serves now, it opens.
 */
async function installDevelopmentBuild(
  deps: InstallMiniappDependencies,
  target: {url: string; host: string; kind: "public" | "local"},
  served: ServedRelease,
  options: InstallMiniappOptions,
  cancelled: () => boolean,
  assertCurrent: () => void,
  /** The app it installs as, whatever its server names: the Mentra Dev build's install from any HTTPS URL. */
  forcedOrigin?: "dev",
): Promise<InstallMiniappResult> {
  const {manifest} = served
  const packageName = manifest.packageName
  // A server that names its console (`mentra dev`) is the package's dev app; a bare ZIP its local-network app.
  const reloadUrl = developmentReloadUrl(servedReload(manifest), served.url)
  const origin: Exclude<MiniappAppOrigin, "release"> = forcedOrigin ?? (reloadUrl ? "dev" : "local")
  const appId = miniappAppId(packageName, origin)
  const installed = deps.activeRelease(appId)
  options.onResolved?.(appId, installed?.version ?? null, manifest.version)
  if (!deps.developmentAllowed(packageName)) {
    throw new InstallMiniappError("access_denied", `This deployment doesn't allow development builds of ${packageName}`)
  }
  if (
    installed?.identity?.source === "local" &&
    installed.identity.sourceUrl === target.url &&
    installed.identity.bundleSha256 === manifest.bundle.sha256
  ) {
    return {status: "opened", packageName: appId, version: installed.version}
  }

  if (options.confirm) {
    await askToInstall(
      deps,
      options.confirm,
      {
        url: target.url,
        host: target.host,
        local: target.kind === "local",
        development: true,
        packageName,
        name: manifest.name,
        iconUrl: served.iconUrl,
        ageRating: manifest.ageRating ?? null,
        private: false,
        alreadyInstalled: installed !== null,
        missingHardware: deps.missingHardware(manifest),
      },
      assertCurrent,
    )
    assertCurrent()
  }

  assertCompatible(deps, manifest)
  try {
    await deps.installLocal(served.bundleUrl, {
      packageName,
      app: origin,
      version: manifest.version,
      sourceUrl: target.url,
      sha256: manifest.bundle.sha256,
      ...(reloadUrl ? {reloadUrl} : {}),
      downloadBundle: (bundleUrl) =>
        deps.fetchBundle(bundleUrl, {packageName, sha256: manifest.bundle.sha256, onChallenge: () => {}, local: true}),
      isCancelled: cancelled,
    })
  } catch (error) {
    if (error instanceof MiniappInstallCancelledError || cancelled()) {
      throw new InstallMiniappError("cancelled", `The install of ${packageName} was cancelled`, {cause: error})
    }
    throw installError(error, packageName)
  }
  return {status: "installed", packageName: appId, version: manifest.version}
}

/**
 * Ask the person to install: first the age gate, so nobody is offered a miniapp they're too young for, then the install
 * sheet. A headless install meets the age gate when the miniapp first opens (`MiniappLauncher`).
 */
async function askToInstall(
  deps: InstallMiniappDependencies,
  confirm: (preview: MiniappInstallPreview) => Promise<boolean>,
  preview: MiniappInstallPreview,
  assertCurrent: () => void,
): Promise<void> {
  const {packageName, name, ageRating} = preview
  const verdict = await deps.checkAge({packageName, name, ageRating})
  assertCurrent()
  if (verdict === "cancelled") {
    throw new InstallMiniappError("cancelled", `The age question for ${packageName} was closed`)
  }
  if (verdict !== "allowed") {
    throw new InstallMiniappError("age_restricted", `${packageName} is rated ${String(ageRating)} (${verdict})`)
  }
  await confirmInstall(confirm, preview)
}

/** Show the install sheet. A sheet that fails, or that the person declines, cancels the install. */
async function confirmInstall(
  confirm: (preview: MiniappInstallPreview) => Promise<boolean>,
  preview: MiniappInstallPreview,
): Promise<void> {
  let accepted: boolean
  try {
    accepted = await confirm(preview)
  } catch (error) {
    throw new InstallMiniappError("cancelled", `The install sheet for ${preview.packageName} failed`, {cause: error})
  }
  if (!accepted) throw new InstallMiniappError("cancelled", `The install of ${preview.packageName} was declined`)
}

/** Refuses, before the download, a miniapp whose served manifest this phone can't run. The installer checks the ZIP's. */
function assertCompatible(deps: InstallMiniappDependencies, manifest: ServedMiniappManifest): void {
  const policy = deps.compatibilityPolicy()
  if (!policy) return
  const compatibility = checkMiniappRunsOnPhone(manifest, policy)
  if (!compatibility.compatible) {
    throw new InstallMiniappError(
      "needs_newer_app",
      `${manifest.name} can't run on this phone: ${compatibility.reason}`,
    )
  }
}

interface ServedRelease {
  manifest: ServedMiniappManifest
  /** Where `miniapp.json` was served from, after redirects. */
  url: string
  bundleUrl: string
  iconUrl: string | null
  /** The sign-in challenge its server answered with. */
  challenge?: {packageName: string}
}

/**
 * `<url>/miniapp.json`: fetched, valid, and naming a ZIP over HTTPS (or, from a local-network address, over HTTP on the
 * local network too).
 */
async function readServedManifest(
  deps: Pick<InstallMiniappDependencies, "fetchManifest">,
  url: string,
  local: boolean,
): Promise<ServedRelease> {
  const manifestUrl = new URL("miniapp.json", url).href
  let response: MiniappJsonResult
  try {
    response = await deps.fetchManifest(manifestUrl, {local})
  } catch (error) {
    if (error instanceof MiniappFetchError) {
      switch (error.code) {
        case "challenge_domain":
          throw new InstallMiniappError("domain_mismatch", error.message, {cause: error})
        case "challenge_package":
        case "too_large":
          throw new InstallMiniappError("not_a_miniapp", error.message, {cause: error})
        default:
          throw new InstallMiniappError("network", error.message, {cause: error})
      }
    }
    throw new InstallMiniappError("network", `Could not fetch ${manifestUrl}`, {cause: error})
  }
  const {status} = response
  if (status === 401 || status === 403) {
    throw new InstallMiniappError("access_denied", `${manifestUrl} answered ${status}`)
  }
  if (status === 404) throw new InstallMiniappError("not_a_miniapp", `${manifestUrl} answered 404`)
  if (status === 410) throw new InstallMiniappError("archived", `${manifestUrl} answered 410`)
  if (status < 200 || status >= 300 || response.body === undefined) {
    throw new InstallMiniappError("network", `${manifestUrl} answered ${status}`)
  }
  // Nothing checks a local build's name against a domain, so it must come from the local network.
  if (local && !isDevelopmentBuildUrl(response.url, url)) {
    throw new InstallMiniappError("not_a_miniapp", `${manifestUrl} redirected off the local network`)
  }
  let raw: unknown
  try {
    raw = JSON.parse(response.body)
  } catch {
    throw new InstallMiniappError("not_a_miniapp", `${manifestUrl} is not JSON`)
  }
  const parsed = ServedMiniappManifestSchema.safeParse(raw)
  if (!parsed.success) throw new InstallMiniappError("not_a_miniapp", `${manifestUrl} is not a valid miniapp.json`)
  const manifest = parsed.data
  const bundleUrl = servedFileUrl(manifest.bundle.url, response.url, local)
  if (!bundleUrl) throw new InstallMiniappError("not_a_miniapp", `${manifestUrl} names no bundle it may serve`)
  return {
    manifest,
    url: response.url,
    bundleUrl,
    iconUrl: manifest.icon ? servedFileUrl(manifest.icon, response.url, local) : null,
    ...(response.challenge ? {challenge: response.challenge} : {}),
  }
}

/**
 * A path relative to where `miniapp.json` was served from, or an absolute URL: HTTPS, or for a local-network build,
 * HTTP on the local network too.
 */
function servedFileUrl(path: string, base: string, local: boolean): string | null {
  try {
    const resolved = new URL(path.trim(), base)
    if (resolved.protocol === "https:") return resolved.href
    return local && resolved.protocol === "http:" && isDevelopmentBuildUrl(resolved.href, base) ? resolved.href : null
  } catch {
    return null
  }
}

const REGISTRY_RESULTS = new Set(["accepted", "accepted_unverified", "not_a_miniapp", "archived"])

/** Register the URL. Only Core's own answer can stop the install; without one, it goes on. */
async function register(deps: InstallMiniappDependencies, url: string, manifest: ServedMiniappManifest): Promise<void> {
  let answer: RegistryRegisterResponse
  try {
    answer = await deps.register({
      url,
      reported: {
        packageName: manifest.packageName,
        name: manifest.name,
        version: manifest.version,
        ...(manifest.ageRating ? {ageRating: manifest.ageRating} : {}),
      },
    })
  } catch (error) {
    deps.warn(`Could not register ${url}; installing it as only this phone can reach it`, error)
    return
  }
  if (!answer || typeof answer !== "object" || !REGISTRY_RESULTS.has(answer.result)) {
    deps.warn(`The registry's answer for ${url} is not usable; installing it as only this phone can reach it`)
    return
  }
  if (answer.result === "archived") throw new InstallMiniappError("archived", `${url} is archived`)
  if (answer.result === "not_a_miniapp") {
    if (answer.reason === "domain_mismatch") {
      throw new InstallMiniappError("domain_mismatch", `Core found ${url} can't serve ${manifest.packageName}`)
    }
    throw new InstallMiniappError("not_a_miniapp", `Core found ${url} is not a miniapp (${String(answer.reason)})`)
  }
}

/** Map an installer or download failure to its code. Never the error text. */
function installError(error: unknown, packageName: string): InstallMiniappError {
  const message = error instanceof Error ? error.message : String(error)
  const fail = (code: InstallMiniappErrorCode) =>
    new InstallMiniappError(code, `${packageName} did not install: ${message}`, {cause: error})
  if (error instanceof MiniappFetchError) {
    switch (error.code) {
      case "integrity":
        return fail("integrity")
      case "challenge_domain":
        return fail("domain_mismatch")
      case "challenge_package":
      case "too_large":
        return fail("not_a_miniapp")
      case "http":
        return fail(error.status === 401 || error.status === 403 ? "access_denied" : "network")
      default:
        return fail("network")
    }
  }
  if (/SHA-256 mismatch|bundle (package|version) mismatch/i.test(message)) return fail("integrity")
  if (/does not allow miniapp development/i.test(message)) return fail("access_denied")
  if (/signature|signer|unsigned bundle|publisher/i.test(message)) return fail("signature_invalid")
  if (
    /Requires Mentra App|Built for SDK|Invalid minimum Mentra App version|Invalid Mentra Miniapp SDK version/i.test(
      message,
    )
  )
    return fail("needs_newer_app")
  if (/^bundle |miniapp\.json|UNZIP_FAILED|READ_MANIFEST_FAILED|invalid miniapp version/i.test(message)) {
    return fail("not_a_miniapp")
  }
  return fail("network")
}

/** A miniapp URL at a local address: it installs as a local build (see the module comment). */
export function isLocalNetworkMiniappUrl(url: string): boolean {
  return normalizeMiniappUrl(url)?.kind === "local"
}

// ---- A link the person is looking at ------------------------------------------------------------------------------
//
// Search reads a pasted link's `miniapp.json` to show the miniapp, and starts downloading its ZIP, so that pressing it
// only installs. Nothing here installs or runs anything: the install that follows takes these answers instead of
// asking the network again, and still checks everything it checks (the ZIP's SHA-256 included, in fetchMiniappBundle).

/** How long a read link stays warm for the install that follows it. */
const WARM_MS = 2 * 60_000
/** ZIPs kept in memory at most, newest first. */
const WARM_BUNDLES = 2

const warmManifests = new Map<string, {at: number; result: Promise<MiniappJsonResult>}>()
const warmBundles = new Map<string, {at: number; bytes: Promise<Uint8Array>; challenged: boolean}>()

function takeWarmManifest(url: string): Promise<MiniappJsonResult> | null {
  const warm = warmManifests.get(url)
  warmManifests.delete(url)
  return warm && Date.now() - warm.at < WARM_MS ? warm.result : null
}

function takeWarmBundle(sha256: string): {bytes: Promise<Uint8Array>; challenged: boolean} | null {
  const key = sha256.toLowerCase()
  const warm = warmBundles.get(key)
  warmBundles.delete(key)
  return warm && Date.now() - warm.at < WARM_MS ? warm : null
}

/** `fetchMiniappJson`, kept warm for the install that may follow. */
function fetchManifestWarm(url: string, {local}: {local: boolean}): Promise<MiniappJsonResult> {
  if (local) return fetchMiniappJson(url, {})
  const result = fetchMiniappJson(url, {packageForChallenge: true})
  warmManifests.set(url, {at: Date.now(), result})
  result.catch(() => warmManifests.delete(url))
  return result
}

function warmBundle(url: string, packageName: string, sha256: string): void {
  const key = sha256.toLowerCase()
  if (warmBundles.has(key)) return
  const entry: {at: number; bytes: Promise<Uint8Array>; challenged: boolean} = {
    at: Date.now(),
    bytes: Promise.resolve(new Uint8Array()),
    challenged: false,
  }
  entry.bytes = fetchMiniappBundle(url, {
    packageName,
    sha256,
    onChallenge: () => {
      entry.challenged = true
    },
  })
  entry.bytes.catch(() => warmBundles.delete(key))
  warmBundles.set(key, entry)
  while (warmBundles.size > WARM_BUNDLES) warmBundles.delete(warmBundles.keys().next().value as string)
}

/**
 * Read a link the person pasted or typed: its miniapp, as {@link readMiniappListing} reads it, and start downloading the
 * miniapp's ZIP in the background so that opening it only installs. Throws {@link InstallMiniappError}.
 */
export async function prepareMiniappLink(url: string): Promise<MiniappListing> {
  const target = normalizeMiniappUrl(url)
  if (!target || target.kind === "local") {
    throw new InstallMiniappError("not_a_miniapp", `${url} is not an HTTPS miniapp URL`)
  }
  const served = await readServedManifest({fetchManifest: fetchManifestWarm}, target.url, false)
  const {manifest} = served
  if (
    isPackageNameAllowedForUrl(manifest.packageName, target.url) &&
    !appRegistry.getActiveReleaseVersion(manifest.packageName)
  ) {
    // Only a miniapp this person may install downloads ahead: the age check answers from what it knows, asking nothing.
    const miniapp = {packageName: manifest.packageName, name: manifest.name, ageRating: manifest.ageRating}
    void checkMiniappAge(miniapp, {interactive: false})
      .then((verdict) => {
        if (verdict === "allowed") warmBundle(served.bundleUrl, manifest.packageName, manifest.bundle.sha256)
      })
      .catch(() => {})
  }
  const devApp = installsAsDevApp(
    manifest.packageName,
    target.url,
    served.url,
    () => engineDependencies.anyHttpsDevelopment?.() === true,
  )
  return {
    packageName: manifest.packageName,
    appId: miniappAppId(manifest.packageName, devApp ? "dev" : "release"),
    name: manifest.name,
    iconUrl: served.iconUrl,
    version: manifest.version,
    missingHardware: engineDependencies.missingHardware(manifest),
  }
}

// ---- The engine's installer -----------------------------------------------------------------------------------

const engineDependencies: InstallMiniappDependencies = {
  fetchManifest: (url, {local}) =>
    (local ? null : takeWarmManifest(url)) ?? fetchMiniappJson(url, local ? {} : {packageForChallenge: true}),
  fetchBundle: (url, {packageName, sha256, onChallenge, local}) => {
    const warm = local ? null : takeWarmBundle(sha256)
    if (warm) {
      return warm.bytes.then((bytes) => {
        if (warm.challenged) onChallenge()
        return bytes
      })
    }
    return fetchMiniappBundle(url, {packageName, sha256, onChallenge, ...(local ? {answerChallenge: false} : {})})
  },
  requireRegistry: () => getConfigValues().requireRegistry !== false,
  register: (request) => cloudClientService.core.registry.register(request),
  activeRelease: (packageName) => {
    const version = appRegistry.getActiveReleaseVersion(packageName)
    return version ? {version, identity: appRegistry.getReleaseIdentity(packageName, version)} : null
  },
  pinFor: miniappPins.pinFor,
  developmentAllowed: (packageName) => isDevMiniappAllowed(packageName),
  // Loaded here, not at the top: it reads the settings store, which the installer's tests don't load.
  anyHttpsDevelopment: () =>
    (require("./systemMiniappDevelopment") as typeof import("./systemMiniappDevelopment")).systemMiniappDevelopmentAvailable(),
  updateUrl: (packageName, identity) =>
    miniappUpdateUrl(packageName, identity, {
      isSystemPackage: isSystemMiniappPackage,
      firstPartyUrl: (name) => firstPartyMiniappUrl(getConfigValues(), name),
    }),
  // A Fleet assignment is its workspace's administration, which the deployment's policy weighs apart from development.
  allowsRelease: (packageName, version, identity, source) =>
    isInstalledMiniappAllowed(packageName, version, identity, {assigned: source === "assignment"}),
  checkAge: (miniapp) => checkMiniappAge(miniapp, {interactive: true}),
  compatibilityPolicy: () => ({hostVersion: getConfigValues().hostVersion}),
  missingHardware: (release) => {
    const capabilities = localMiniappRuntime.currentInstallCompatibilityPolicy()?.hardwareCapabilities
    return capabilities ? missingRequiredHardware(release, capabilities) : []
  },
  install: (bundleUrl, options) => installMiniappRelease(bundleUrl, options),
  installLocal: (bundleUrl, install) => installLocalBuild(bundleUrl, install),
  keepVersions: (packageName, versions) => appRegistry.gcReleaseVersions(packageName, versions),
  installSession: () => localMiniappRuntime.installSession(),
  warn: (message, error) => console.warn(`installMiniapp: ${message}`, error ?? ""),
}

let engineInstaller: ((url: string, options: InstallMiniappOptions) => Promise<InstallMiniappResult>) | null = null

/** Fleet's install reason for an install that stopped (Phase 12): `assignment_outcome`'s reasons where they apply. */
const FLEET_INSTALL_REASON: Record<InstallMiniappErrorCode, FleetInstallFailureReason> = {
  not_a_miniapp: "not_a_miniapp",
  domain_mismatch: "not_a_miniapp",
  archived: "archived",
  needs_newer_app: "incompatible_host",
  access_denied: "access_denied",
  age_restricted: "access_denied",
  network: "network",
  cancelled: "user_cancelled",
  integrity: "download_failed",
  signature_invalid: "signature_invalid",
  pin_unlisted: "pin_unlisted",
  pin_hash_changed: "pin_hash_changed",
}

/**
 * Install the miniapp at a miniapp URL (see the module comment). Throws {@link InstallMiniappError}.
 *
 * Every attempt whose package the installer resolved is reported to Fleet (`miniapp_install`): an update when it
 * replaces an installed release, an install otherwise; installed, deferred, or failed with its reason. One the person
 * declined is deferred, not failed. An attempt that stopped before its package was known (an unreachable URL) cannot be
 * attributed, and is not reported.
 */
export function installMiniapp(url: string, options: InstallMiniappOptions): Promise<InstallMiniappResult> {
  engineInstaller ??= withFleetReport(createMiniappInstaller(engineDependencies))
  return engineInstaller(url, options)
}

/**
 * Whether a person's install of what an HTTPS miniapp URL serves installs as the package's dev app (`<pkg>@dev`): on
 * the Mentra Dev build, when the URL's domain (or the one `miniapp.json` was served from) doesn't own the name.
 */
export function installsAsDevApp(
  packageName: string,
  targetUrl: string,
  servedUrl: string,
  anyHttpsDevelopment: () => boolean,
): boolean {
  return (
    (!isPackageNameAllowedForUrl(packageName, targetUrl) || !isPackageNameAllowedForUrl(packageName, servedUrl)) &&
    anyHttpsDevelopment()
  )
}

/** What a miniapp URL's `miniapp.json` says about the miniapp, for showing it before it is installed. */
export interface MiniappListing {
  packageName: string
  /**
   * The app a person's install from the link installs as (`prepareMiniappLink`): the package name, or `<pkg>@dev`
   * when it installs as the package's dev app ({@link installsAsDevApp}). Absent: the package name.
   */
  appId?: string
  name: string
  /** The icon `miniapp.json` names, as an absolute HTTPS URL. */
  iconUrl: string | null
  version: string
  /** Hardware the miniapp requires that the connected glasses lack (empty when none are connected). */
  missingHardware?: HardwareType[]
}

/**
 * Read the miniapp at an HTTPS miniapp URL without installing it: its `miniapp.json`, with a sign-in challenge
 * answered as an install answers it. Nothing is registered, downloaded or installed. Throws {@link InstallMiniappError}.
 */
export async function readMiniappListing(
  url: string,
  deps: Pick<InstallMiniappDependencies, "fetchManifest"> = engineDependencies,
): Promise<MiniappListing> {
  const target = normalizeMiniappUrl(url)
  if (!target || target.kind === "local") {
    throw new InstallMiniappError("not_a_miniapp", `${url} is not an HTTPS miniapp URL`)
  }
  const {manifest, iconUrl} = await readServedManifest(deps, target.url, false)
  return {packageName: manifest.packageName, name: manifest.name, iconUrl, version: manifest.version}
}

/** `installer`, reporting each attempt to Fleet as `installMiniapp` describes. Exported for tests. */
export function withFleetReport(
  installer: (url: string, options: InstallMiniappOptions) => Promise<InstallMiniappResult>,
): (url: string, options: InstallMiniappOptions) => Promise<InstallMiniappResult> {
  return (url, options) => reportAttempt(installer, url, options)
}

async function reportAttempt(
  installer: (url: string, options: InstallMiniappOptions) => Promise<InstallMiniappResult>,
  url: string,
  options: InstallMiniappOptions,
): Promise<InstallMiniappResult> {
  // A local address installs a local build, whichever way it came in.
  const local = normalizeMiniappUrl(url)?.kind === "local"
  const source = options.source === "assignment" ? "assignment" : local ? "local" : "url"
  // What the installer resolved: the package and the release it replaces, for an update and for a failure.
  type Attempt = {packageName: string; previousVersion: string | null; version: string}
  let attempt: Attempt | null = null
  const resolved: InstallMiniappOptions = {
    ...options,
    onResolved: (packageName, previousVersion, version) => {
      attempt = {packageName, previousVersion, version}
      options.onResolved?.(packageName, previousVersion, version)
    },
  }
  // Every report names the version the attempt was installing, whatever is installed when it is made.
  const report = (fields: Pick<FleetInstallEvent, "outcome" | "reason">) => {
    const known = attempt as Attempt | null
    if (known === null) return
    fleetEvents.install({
      packageName: known.packageName,
      operation: known.previousVersion ? "update" : "install",
      source,
      ...(known.previousVersion ? {fromVersion: known.previousVersion} : {}),
      toVersion: known.version,
      ...fields,
    } as FleetInstallEvent)
  }
  try {
    const result = await installer(url, resolved)
    if (result.status === "installed") report({outcome: "succeeded"})
    else if (result.status === "deferred") report({outcome: "deferred", reason: "unknown"})
    return result
  } catch (error) {
    const reason = error instanceof InstallMiniappError ? FLEET_INSTALL_REASON[error.code] : "unknown"
    report({outcome: reason === "user_cancelled" ? "deferred" : "failed", reason})
    throw error
  }
}
