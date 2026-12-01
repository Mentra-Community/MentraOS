import type {FleetAssignmentReason} from "@mentra/cloud-protocol"
import {launchesWithPairedGlasses, useAppStatusStore} from "../stores/apps"
import {installWithRuntimeReload, MiniappRunningError} from "../utils/storeInstallRuntime"
import appRegistry, {
  type InstallBundleOptions,
  type LocalZipInstallOptions,
  type MiniappInstallReason,
} from "./AppRegistry"
import {markMiniappUpdateDeferred} from "./deferredMiniappUpdates"
import {DevelopmentBuildInstalledError} from "./miniappInstallIdentity"
import {miniappLauncher} from "./MiniappLauncher"
import {
  clearRunningUpdateOffer,
  emitRunningUpdateFailed,
  isRunningUpdateChosen,
  offerRunningUpdate,
  refuseRunningUpdate,
} from "./runningUpdateOffer"

/**
 * A release archive: a URL the installer downloads, or a ZIP its caller already
 * downloaded and verified (a workspace's managed release).
 */
export type MiniappReleaseArchive =
  | string
  | ({localZipPath: string} & Pick<LocalZipInstallOptions, "adoptIdenticalInstalledVersion">)

type ArchiveInstaller = (options: InstallBundleOptions) => Promise<void>

function archiveInstaller(archive: MiniappReleaseArchive): ArchiveInstaller {
  return async (options) => {
    const result =
      typeof archive === "string"
        ? await appRegistry.installFromUrl(archive, options)
        : await appRegistry.installFromLocalZip(archive.localZipPath, {
            ...options,
            ...(archive.adoptIdenticalInstalledVersion !== undefined
              ? {adoptIdenticalInstalledVersion: archive.adoptIdenticalInstalledVersion}
              : {}),
          })
    if (result.is_error()) throw result.error
  }
}

export interface ReleaseInstallOptions extends InstallBundleOptions {
  expectedPackageName: string
  expectedVersion: string
  /**
   * An automatic update: replace only an installed miniapp and never stop a
   * running one. It shows nothing: no updating state, and opens are not
   * refused. A running or starting miniapp defers it with
   * {@link MiniappRunningError}; it resumes when the miniapp stops.
   */
  onlyIfStopped?: boolean
  /**
   * With `onlyIfStopped`: when the miniapp is running, offer the update
   * (`runningUpdateOffer`) and defer it without downloading. Once the person
   * chose Update, stage the release and, if it can start with the glasses
   * paired now, close the miniapp, install it and reopen the miniapp.
   */
  offerIfRunning?: boolean
  /**
   * True once the session that requested the install has ended (sign-out or a
   * deployment switch). The release is then never activated, and nothing restarts into the ended session.
   */
  isCancelled?: () => boolean
  /**
   * With `onlyIfStopped`: a package that is not installed may be installed
   * (a managed first install). It is silent: no updating state, no offer.
   * Launches still wait while its files activate. An installed package
   * updates as usual.
   */
  firstInstall?: boolean
}

/** The session that requested an install ended before the release activated. */
export class MiniappInstallCancelledError extends Error {
  constructor(packageName: string) {
    super(`The update of ${packageName} was cancelled because its session ended`)
    this.name = "MiniappInstallCancelledError"
  }
}

/**
 * Shared release installation for QR, URL and workspace callers. The caller
 * authorizes the source; the archive goes through the one AppRegistry installer, which
 * binds it to the expected package and version and applies the signer rule
 * again inside its serialized transaction. A release with a lower version than
 * the installed one installs like any other.
 *
 * - Explicit installs stop a running miniapp, install, and restart it; its
 *   launches wait until the install commits or rolls back.
 * - Automatic updates of an idle miniapp are silent: nothing shows it as
 *   updating, and launches wait only while its files change. A launch before
 *   then wins, and the update waits for the miniapp to stop.
 * - Automatic updates of a running miniapp with `offerIfRunning` are offered
 *   and wait, without downloading, until it stops. Once the person chose
 *   Update, they download, verify and unpack, then, if the staged release's
 *   hardware requirements pass the launch gate with the glasses paired now,
 *   the miniapp closes, the release commits, and the miniapp restarts silently.
 * - A managed first install (`firstInstall`) of a package that is not
 *   installed shows nothing and holds launches only while its files change.
 */
export async function installMiniappRelease(
  archive: MiniappReleaseArchive,
  options: ReleaseInstallOptions,
): Promise<void> {
  const {onlyIfStopped, offerIfRunning, isCancelled, firstInstall, ...requestedOptions} = options
  const packageName = options.expectedPackageName
  const install = archiveInstaller(archive)
  const assertCurrent = () => {
    if (isCancelled?.()) throw new MiniappInstallCancelledError(packageName)
  }
  // An explicit install is the user's choice; an automatic update changes no reason.
  const installReason =
    requestedOptions.installReason ?? (onlyIfStopped ? undefined : explicitInstallReason(requestedOptions))
  const reasonOptions: InstallBundleOptions = installReason ? {...requestedOptions, installReason} : requestedOptions
  // Only the activation hook is wrapped: a `whenStaged` hook moves unpacking
  // out of the serialized install queue, so it is never added here.
  const installOptions: InstallBundleOptions = isCancelled
    ? {
        ...reasonOptions,
        beforeActivate: () => {
          assertCurrent()
          reasonOptions.beforeActivate?.()
        },
      }
    : reasonOptions
  assertCurrent()

  if (!onlyIfStopped) {
    await useAppStatusStore
      .getState()
      .runUpdate(packageName, () =>
        installWithRuntimeReload(miniappLauncher, packageName, () => install(installOptions)),
      )
    await useAppStatusStore.getState().refresh()
    return
  }

  const installsFirst = firstInstall === true && appRegistry.getInstalledVersions(packageName).length === 0
  if (!installsFirst) assertStillInstalled(packageName)
  try {
    if (installsFirst) {
      await installFirstWhenIdle(install, installOptions, packageName)
    } else if (offerIfRunning && miniappLauncher.isProjectedRunning(packageName)) {
      await installRunningUpdate(install, installOptions, packageName, options.expectedVersion, isCancelled)
    } else {
      await installIdleUpdate(install, installOptions, packageName)
    }
  } catch (error) {
    if (error instanceof MiniappRunningError) markMiniappUpdateDeferred(packageName)
    throw error
  }
  // The offered update has installed: a later one is offered afresh.
  clearRunningUpdateOffer(packageName)
  await useAppStatusStore.getState().refresh()
}

/** Automatic updates replace an installed miniapp; they never bring back one the user removed. */
function assertStillInstalled(packageName: string): void {
  if (appRegistry.getInstalledVersions(packageName).length === 0) {
    throw new Error(`${packageName} is no longer installed`)
  }
}

function explicitInstallReason(options: InstallBundleOptions): Exclude<MiniappInstallReason, "assignment"> {
  switch (options.releaseIdentity?.source) {
    case "bundled_asset":
      return "bundled"
    case "deployment_manifest":
      return "manifest"
    default:
      return "explicit"
  }
}

/** A managed first install shows nothing: no updating state and no offer. A launch waits only while it activates. */
function installFirstWhenIdle(
  install: ArchiveInstaller,
  options: InstallBundleOptions,
  packageName: string,
): Promise<void> {
  return miniappLauncher.installWhenIdle(packageName, (reserveActivation) =>
    install({
      ...options,
      beforeActivate: () => {
        options.beforeActivate?.()
        reserveActivation()
      },
    }),
  )
}

/**
 * A background update shows nothing. Uninstall is serialized with the
 * installer, and the launcher holds launches only while files change.
 */
function installIdleUpdate(
  install: ArchiveInstaller,
  options: InstallBundleOptions,
  packageName: string,
): Promise<void> {
  return miniappLauncher.installWhenIdle(packageName, (reserveActivation) =>
    install({
      ...options,
      beforeActivate: () => {
        options.beforeActivate?.()
        assertStillInstalled(packageName)
        reserveActivation()
      },
    }),
  )
}

async function installRunningUpdate(
  install: ArchiveInstaller,
  options: InstallBundleOptions,
  packageName: string,
  version: string,
  isCancelled: (() => boolean) | undefined,
): Promise<void> {
  const assertCurrent = () => {
    if (isCancelled?.()) throw new MiniappInstallCancelledError(packageName)
  }
  // Until the person chooses Update, the update is only offered: it waits for the miniapp to stop, undownloaded.
  if (!offerRunningUpdate({packageName, version})) throw new MiniappRunningError(packageName)
  const displayName =
    useAppStatusStore.getState().apps.find((app) => app.packageName === packageName)?.name ?? packageName
  const installedVersion = (await appRegistry.getActiveVersion(packageName)) ?? ""

  let accepted = false
  let refused = false
  let committed = false
  let endUpdate: (() => void) | undefined
  let resumeLaunches: (() => void) | undefined
  let stopped: {reopen: boolean} | undefined
  let failure: unknown
  try {
    await install({
      ...options,
      whenStaged: async (staged) => {
        assertCurrent()
        await options.whenStaged?.(staged)
        // The download, signer and compatibility checks have passed
        // and the files are unpacked; nothing is reserved yet. If the user
        // closed the miniapp meanwhile, it updates like an idle one.
        if (miniappLauncher.isRunning(packageName)) {
          // Close it only if the restart can start the new release with the
          // glasses paired now; otherwise it installs once the miniapp stops.
          if (!launchesWithPairedGlasses(staged.hardwareRequirements, packageName)) {
            refuseRunningUpdate(packageName)
            refused = true
            throw new MiniappRunningError(packageName)
          }
          accepted = true
        }
        endUpdate = useAppStatusStore.getState().beginUpdate(packageName)
        resumeLaunches = await miniappLauncher.pauseLaunches(packageName)
        if (miniappLauncher.isRunning(packageName)) {
          // Started again without the user's consent to close it: defer.
          if (!accepted) throw new MiniappRunningError(packageName)
          const state = useAppStatusStore.getState()
          stopped = {reopen: state.foregroundedPackage === packageName}
          if (stopped.reopen) state.clearForeground()
          await state.stop(packageName)
          if (miniappLauncher.isRunning(packageName)) await miniappLauncher.stop(packageName)
        }
      },
      beforeActivate: () => {
        options.beforeActivate?.()
        assertStillInstalled(packageName)
        if (miniappLauncher.isRunning(packageName)) throw new Error(`${packageName} did not stop for its update`)
      },
    })
    committed = true
  } catch (error) {
    failure = error
  } finally {
    resumeLaunches?.()
    endUpdate?.()
  }

  // Reopen what the user had: the new release after a commit, otherwise the
  // version that is still installed. Nothing restarts into an ended session.
  // The restart is automatic: refused silently when its glasses aren't connected.
  const cancelled = isCancelled?.() === true
  if (stopped && !cancelled) await restartAfterUpdate(packageName, stopped.reopen)
  // The person chose Update: any failure but a deferral is reported, a download's as much as an activation's.
  if (!committed && !cancelled && !refused && !(failure instanceof MiniappRunningError)) {
    emitRunningUpdateFailed({packageName, displayName, installedVersion})
  }
  // Update was chosen and didn't install: a later attempt offers it again rather than closing the miniapp unasked.
  if (!committed && !refused) clearRunningUpdateOffer(packageName)
  if (!committed) throw failure
}

/**
 * An update the person chose on a running miniapp failed before it reached the installer (a workspace sync downloads
 * the ZIP first): report it as the installer would, and offer it again later.
 */
export async function reportChosenRunningUpdateFailed(packageName: string): Promise<void> {
  if (!isRunningUpdateChosen(packageName)) return
  clearRunningUpdateOffer(packageName)
  const displayName =
    useAppStatusStore.getState().apps.find((app) => app.packageName === packageName)?.name ?? packageName
  const installedVersion = (await appRegistry.getActiveVersion(packageName)) ?? ""
  emitRunningUpdateFailed({packageName, displayName, installedVersion})
}

async function restartAfterUpdate(packageName: string, reopen: boolean): Promise<void> {
  try {
    await useAppStatusStore.getState().refresh()
    const app = useAppStatusStore.getState().apps.find((candidate) => candidate.packageName === packageName)
    if (!app) return
    // The update just installed, or was put back: the restart doesn't wait for another check.
    const started = await useAppStatusStore
      .getState()
      .start(app, {skipNavigation: true, trigger: "automatic", checkForUpdate: false})
    if (started && reopen) await useAppStatusStore.getState().setForeground(packageName)
  } catch (error) {
    // A launch error is reported by the runtime; it does not undo a committed release.
    console.warn(`Miniapp ${packageName} could not restart after its update`, error)
  }
}

// ---- Managed (Fleet) installs -----------------------------------------------------------------------------------

/** Why a managed install did not commit: an assignment reason, or it waits (`running`) or was superseded. */
export type ManagedInstallFailure = FleetAssignmentReason | "running" | "cancelled"

/** Map an installer error to a stable reason. Never error text. */
export function classifyManagedInstallError(error: unknown): {kind: ManagedInstallFailure; retryable: boolean} {
  if (error instanceof MiniappRunningError) return {kind: "running", retryable: true}
  if (error instanceof MiniappInstallCancelledError) return {kind: "cancelled", retryable: true}
  // The person's development build holds the package: only they replace it.
  if (error instanceof DevelopmentBuildInstalledError) return {kind: "development_build", retryable: false}
  const message = error instanceof Error ? error.message : String(error)
  if (/ENOSPC|no space|not enough space|disk is full|storage (is )?full|quota/i.test(message))
    return {kind: "storage_full", retryable: true}
  if (/signature|signer|unsigned bundle|publisher/i.test(message)) return {kind: "signature_invalid", retryable: false}
  if (/Requires Mentra App|Built for SDK|Mentra App version|Miniapp SDK version|not compatible/i.test(message))
    return {kind: "incompatible_host", retryable: false}
  if (/bundle version mismatch|SHA-256 mismatch/i.test(message)) return {kind: "download_failed", retryable: true}
  if (
    /package mismatch|miniapp\.json|UNZIP_FAILED|READ_MANIFEST_FAILED|invalid miniapp version|bundle (exceeds|must be|contains)/i.test(
      message,
    )
  )
    return {kind: "not_a_miniapp", retryable: false}
  return {kind: "download_failed", retryable: true}
}

/** Uninstall a withdrawn miniapp. Its data stays in its partition for a later reinstall. */
export async function uninstallManagedMiniapp(packageName: string): Promise<void> {
  const result = await useAppStatusStore.getState().uninstall(packageName, undefined, {fleetSource: "assignment"})
  if (result.is_error()) throw result.error
}

/**
 * The miniapp's server stopped admitting this account: block its launch and stop its running code now, whatever
 * its reasons. Not deferred like an update. Nothing is uninstalled.
 */
export async function stopMiniappForRevocation(packageName: string): Promise<void> {
  appRegistry.revokeMiniappAccess(packageName)
  const state = useAppStatusStore.getState()
  if (state.foregroundedPackage === packageName) state.clearForeground()
  await state.stop(packageName)
  if (miniappLauncher.isRunning(packageName)) await miniappLauncher.stop(packageName)
  await useAppStatusStore.getState().refresh()
}
