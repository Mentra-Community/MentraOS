import {
  appRegistry,
  offerRunningUpdate,
  installMiniappRelease,
  markMiniappUpdateDeferred,
  MiniappInstallCancelledError,
  miniappLauncher,
  MiniappRunningError,
  reportChosenRunningUpdateFailed,
  sha256Hex,
} from "@mentra/engine-host-internal"
import {Directory, File, Paths} from "expo-file-system"

import {shouldSkipMiniappInstall} from "./miniappVisibility"
import type {ActiveDeployment, DeploymentManagedMiniapp} from "@/services/deployment"
import {deploymentStore} from "@/services/deployment/store"

import {preflightMiniappZip} from "./miniappZipPreflight"

const LOG_TAG = "DeploymentManagedMiniappSync"
const STATE_FILE_NAME = "deployment-managed-miniapps.json"
// Matches Runtime's managed-bundle ceiling. The archive is hashed in memory,
// so refuse oversized downloads before reading them.
const MAX_BUNDLE_BYTES = 64 * 1024 * 1024

class SupersededSync extends Error {}

interface SyncContext {
  id: number
  signal: AbortSignal
  assertCurrent(): void
}

let nextSyncId = 0
let activeSync: AbortController | undefined
let reconciliation = Promise.resolve()

// Downloads may outlive cancellation in Expo. Stop waiting for them so a new
// workspace can proceed, but keep every registry/state mutation serialized.
async function waitForDownload<T>(download: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cancel = () => reject(new SupersededSync())
    signal.addEventListener("abort", cancel, {once: true})
    if (signal.aborted) cancel()
    download.then(
      (value) => {
        signal.removeEventListener("abort", cancel)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener("abort", cancel)
        reject(error)
      },
    )
  })
}

interface ManagedInstallRecord {
  packageName: string
  version: string
  sha256: string
}

interface ManagedInstallState {
  schemaVersion: 1
  deploymentId: string
  workspaceOrigin: string
  entries: ManagedInstallRecord[]
}

function stateFile(): File {
  return new File(Paths.document, STATE_FILE_NAME)
}

function readState(): ManagedInstallState | null {
  const file = stateFile()
  if (!file.exists) return null
  try {
    const raw = JSON.parse(file.textSync()) as Partial<ManagedInstallState>
    if (
      raw.schemaVersion !== 1 ||
      typeof raw.deploymentId !== "string" ||
      typeof raw.workspaceOrigin !== "string" ||
      !Array.isArray(raw.entries)
    ) {
      return null
    }
    if (
      raw.entries.some(
        (entry) =>
          !entry ||
          typeof entry.packageName !== "string" ||
          typeof entry.version !== "string" ||
          typeof entry.sha256 !== "string",
      )
    ) {
      return null
    }
    return raw as ManagedInstallState
  } catch (error) {
    console.warn(`${LOG_TAG}: ignoring unreadable ownership state`, error)
    return null
  }
}

function writeState(state: ManagedInstallState | null): void {
  const file = stateFile()
  if (!state) {
    if (file.exists) file.delete()
    return
  }
  file.writeSync(JSON.stringify(state))
}

function recordKey(entry: Pick<ManagedInstallRecord, "packageName" | "version">): string {
  return `${entry.packageName}\0${entry.version}`
}

function hasExactOwnership(deploymentId: string, workspaceOrigin: string, entry: ManagedInstallRecord): boolean {
  const identity = appRegistry.getReleaseIdentity(entry.packageName, entry.version)
  return (
    identity?.source === "deployment_manifest" &&
    identity.deploymentId === deploymentId &&
    identity.deploymentOrigin === workspaceOrigin &&
    identity.bundleSha256 === entry.sha256.toLowerCase()
  )
}

function discoverOwnedEntries(deploymentId: string, workspaceOrigin: string): ManagedInstallRecord[] {
  return appRegistry
    .getDeploymentOwnedReleases()
    .filter(({identity}) => identity.deploymentId === deploymentId && identity.deploymentOrigin === workspaceOrigin)
    .flatMap(({packageName, version, identity}) =>
      identity.bundleSha256 ? [{packageName, version, sha256: identity.bundleSha256.toLowerCase()}] : [],
    )
}

async function uninstallOwnedEntries(state: ManagedInstallState, context: SyncContext): Promise<boolean> {
  const entries = new Map<string, ManagedInstallRecord>()
  for (const entry of [...state.entries, ...discoverOwnedEntries(state.deploymentId, state.workspaceOrigin)]) {
    entries.set(recordKey(entry), entry)
  }
  for (const entry of entries.values()) {
    context.assertCurrent()
    if (!hasExactOwnership(state.deploymentId, state.workspaceOrigin, entry)) {
      console.warn(`${LOG_TAG}: refusing to remove unowned ${entry.packageName}@${entry.version}`)
      continue
    }
    const result = await appRegistry.uninstall(entry.packageName, entry.version)
    if (result.is_error()) {
      console.warn(`${LOG_TAG}: failed to remove ${entry.packageName}@${entry.version}`, result.error)
      return false
    }
  }
  return true
}

function removeCachedBundle(file: File): void {
  try {
    if (file.exists) file.delete()
  } catch {
    // Cache cleanup must never change the outcome of an installation.
  }
}

async function downloadVerifiedBundle(entry: DeploymentManagedMiniapp, context: SyncContext): Promise<string> {
  const downloadDir = new Directory(Paths.cache, "deployment_managed_miniapps")
  if (!downloadDir.exists) downloadDir.create()
  const target = new File(downloadDir, `${context.id}-${entry.packageName}-${entry.version}.zip`)
  if (target.exists) target.delete()

  try {
    const output = await File.downloadFileAsync(entry.bundleUrl, target, {idempotent: true})
    context.assertCurrent()
    const size = output.size
    if (size == null || size > MAX_BUNDLE_BYTES) {
      throw new Error(`bundle exceeds ${MAX_BUNDLE_BYTES} bytes (${size ?? "unknown"})`)
    }
    const bytes = await output.bytes()
    const actualSha256 = await sha256Hex(bytes)
    context.assertCurrent()
    if (actualSha256 !== entry.sha256.toLowerCase()) {
      throw new Error(`bundle SHA-256 mismatch: expected ${entry.sha256}, got ${actualSha256}`)
    }
    preflightMiniappZip(bytes)
    return output.uri
  } catch (error) {
    removeCachedBundle(target)
    throw error
  }
}

async function installEntry(
  deploymentId: string,
  workspaceOrigin: string,
  entry: DeploymentManagedMiniapp,
  previous: ManagedInstallRecord | undefined,
  context: SyncContext,
): Promise<boolean> {
  context.assertCurrent()
  const installedVersions = appRegistry.getInstalledVersions(entry.packageName)
  const desiredIdentity = appRegistry.getReleaseIdentity(entry.packageName, entry.version)
  const desiredOwnedByDeployment =
    installedVersions.includes(entry.version) &&
    desiredIdentity?.source === "deployment_manifest" &&
    desiredIdentity.deploymentId === deploymentId &&
    desiredIdentity.deploymentOrigin === workspaceOrigin &&
    desiredIdentity.bundleSha256 === entry.sha256.toLowerCase()
  if (previous?.version === entry.version) {
    if (previous.sha256.toLowerCase() !== entry.sha256.toLowerCase()) {
      console.warn(`${LOG_TAG}: refusing changed digest for immutable ${entry.packageName}@${entry.version}`)
      return false
    }
    if (desiredOwnedByDeployment) {
      appRegistry.setActiveVersion(entry.packageName, entry.version)
      return true
    }
    if (desiredIdentity?.source === "deployment_manifest") {
      console.warn(`${LOG_TAG}: refusing unverified existing ${entry.packageName}@${entry.version}`)
      return false
    }
    // An older logout may have erased provenance while leaving this state and
    // the files intact. Re-download and verify before recovering ownership.
  } else if (desiredOwnedByDeployment) {
    // The install completed but ownership state was not persisted (for
    // example, the app stopped between those two operations). Recover it.
    appRegistry.setActiveVersion(entry.packageName, entry.version)
    return true
  } else if (installedVersions.includes(entry.version) && desiredIdentity?.source === "deployment_manifest") {
    console.warn(`${LOG_TAG}: refusing to replace existing unowned ${entry.packageName}@${entry.version}`)
    return false
  }

  const isUpdate = installedVersions.length > 0 && !installedVersions.includes(entry.version)
  if (isUpdate && miniappLauncher.isRunning(entry.packageName) && !updateChosen(entry.packageName, entry.version)) {
    // Like a Store release, an open miniapp's update is offered and not
    // downloaded: it waits until the miniapp closes or the person chooses Update.
    markMiniappUpdateDeferred(entry.packageName)
    console.log(`${LOG_TAG}: ${entry.packageName}@${entry.version} waits until the open miniapp closes`)
    return false
  }

  let zipPath: string | undefined
  try {
    zipPath = await waitForDownload(downloadVerifiedBundle(entry, context), context.signal)
    context.assertCurrent()
    if (shouldSkipMiniappInstall(entry.packageName)) return false
    const adoptIdenticalInstalledVersion = desiredIdentity?.source !== "deployment_manifest"
    const release = {
      expectedPackageName: entry.packageName,
      expectedVersion: entry.version,
      rejectExistingVersion: true,
      releaseIdentity: {
        source: "deployment_manifest" as const,
        deploymentId,
        deploymentOrigin: workspaceOrigin,
        bundleSha256: entry.sha256.toLowerCase(),
      },
    }
    if (isUpdate) {
      // A new version of an installed miniapp updates like a Store release: an
      // idle one at once, an open one once the person chose Update on its offer.
      await installMiniappRelease(
        {localZipPath: zipPath, adoptIdenticalInstalledVersion},
        {...release, onlyIfStopped: true, offerIfRunning: true, isCancelled: () => context.signal.aborted},
      )
      return true
    }
    const result = await appRegistry.installFromLocalZip(zipPath, {...release, adoptIdenticalInstalledVersion})
    if (result.is_error()) throw result.error
    return true
  } catch (error) {
    if (error instanceof SupersededSync) throw error
    if (error instanceof MiniappInstallCancelledError) throw new SupersededSync()
    if (error instanceof MiniappRunningError) {
      console.log(`${LOG_TAG}: ${entry.packageName}@${entry.version} waits until the open miniapp closes`)
      return false
    }
    // AppRegistry owns rollback of the directory it creates. A pre-download
    // existence snapshot cannot establish ownership of a later installation.
    console.warn(`${LOG_TAG}: failed to install ${entry.packageName}@${entry.version}`, error)
    // A download that failed after the person chose Update says so, as the installer does for its own failures.
    if (isUpdate) await reportChosenRunningUpdateFailed(entry.packageName)
    return false
  } finally {
    if (zipPath) {
      removeCachedBundle(new File(zipPath))
    }
  }
}

/** An open miniapp's update is offered first, only to one the user sees: true once they chose Update for `version`. */
function updateChosen(packageName: string, version: string): boolean {
  return miniappLauncher.isProjectedRunning(packageName) && offerRunningUpdate({packageName, version})
}

async function syncWorkspace(
  deployment: Extract<ActiveDeployment, {kind: "workspace"}>,
  context: SyncContext,
): Promise<void> {
  let state = readState()
  if (
    state &&
    (state.deploymentId !== deployment.manifest.deploymentId || state.workspaceOrigin !== deployment.workspaceOrigin)
  ) {
    if (!(await uninstallOwnedEntries(state, context))) return
    context.assertCurrent()
    state = null
    writeState(null)
  }

  const recoveredEntries = discoverOwnedEntries(deployment.manifest.deploymentId, deployment.workspaceOrigin)
  const currentEntries = new Map<string, ManagedInstallRecord>()
  for (const entry of [...(state?.entries ?? []), ...recoveredEntries]) currentEntries.set(recordKey(entry), entry)
  const nextEntries = new Map(currentEntries)
  const desiredNames = new Set(
    deployment.manifest.miniapps.managed
      .filter((entry) => !shouldSkipMiniappInstall(entry.packageName))
      .map((entry) => entry.packageName),
  )

  for (const entry of deployment.manifest.miniapps.managed) {
    context.assertCurrent()
    if (shouldSkipMiniappInstall(entry.packageName)) {
      console.log(`${LOG_TAG}: skipping platform-hidden ${entry.packageName}@${entry.version}`)
      continue
    }
    const previous = [...currentEntries.values()].find(
      (candidate) => candidate.packageName === entry.packageName && candidate.version === entry.version,
    )
    if (!(await installEntry(deployment.manifest.deploymentId, deployment.workspaceOrigin, entry, previous, context)))
      continue

    const next = {packageName: entry.packageName, version: entry.version, sha256: entry.sha256.toLowerCase()}
    nextEntries.set(recordKey(next), next)
    // Persist the new ownership before cleaning older versions. If cleanup
    // fails or the app stops, both owned releases remain discoverable.
    writeState({
      schemaVersion: 1,
      deploymentId: deployment.manifest.deploymentId,
      workspaceOrigin: deployment.workspaceOrigin,
      entries: [...nextEntries.values()],
    })
    // An unzip already committing when cancelled must finish before the next
    // reconciliation. Record its ownership so that reconciliation can remove
    // it; no newer workspace can have written state while we hold the queue.
    context.assertCurrent()
    for (const old of [...nextEntries.values()]) {
      context.assertCurrent()
      if (old.packageName !== entry.packageName || old.version === entry.version) continue
      if (!hasExactOwnership(deployment.manifest.deploymentId, deployment.workspaceOrigin, old)) {
        nextEntries.delete(recordKey(old))
        continue
      }
      const uninstall = await appRegistry.uninstall(old.packageName, old.version)
      if (uninstall.is_error()) {
        console.warn(`${LOG_TAG}: installed update but could not remove ${old.packageName}@${old.version}`)
        continue
      }
      nextEntries.delete(recordKey(old))
    }
    context.assertCurrent()
    writeState({
      schemaVersion: 1,
      deploymentId: deployment.manifest.deploymentId,
      workspaceOrigin: deployment.workspaceOrigin,
      entries: [...nextEntries.values()],
    })
  }

  for (const previous of [...nextEntries.values()]) {
    context.assertCurrent()
    if (desiredNames.has(previous.packageName)) continue
    if (!hasExactOwnership(deployment.manifest.deploymentId, deployment.workspaceOrigin, previous)) {
      nextEntries.delete(recordKey(previous))
      continue
    }
    if (miniappLauncher.isRunning(previous.packageName)) {
      // The workspace removed a miniapp that is open: it goes when it closes.
      markMiniappUpdateDeferred(previous.packageName)
      continue
    }
    const uninstall = await appRegistry.uninstall(previous.packageName, previous.version)
    if (uninstall.is_error()) {
      console.warn(`${LOG_TAG}: failed to remove ${previous.packageName}@${previous.version}`, uninstall.error)
      continue
    }
    nextEntries.delete(recordKey(previous))
    context.assertCurrent()
    writeState({
      schemaVersion: 1,
      deploymentId: deployment.manifest.deploymentId,
      workspaceOrigin: deployment.workspaceOrigin,
      entries: [...nextEntries.values()],
    })
  }

  context.assertCurrent()
  writeState({
    schemaVersion: 1,
    deploymentId: deployment.manifest.deploymentId,
    workspaceOrigin: deployment.workspaceOrigin,
    entries: [...nextEntries.values()],
  })
}

export const deploymentManagedMiniappSync = {
  cancel(): Promise<void> {
    activeSync?.abort()
    return reconciliation
  },

  sync(deployment: ActiveDeployment): Promise<void> {
    if (deploymentStore.getActive() !== deployment) return Promise.resolve()
    activeSync?.abort()
    const controller = new AbortController()
    activeSync = controller
    const context: SyncContext = {
      id: ++nextSyncId,
      signal: controller.signal,
      assertCurrent: () => {
        if (controller.signal.aborted || deploymentStore.getActive() !== deployment) throw new SupersededSync()
      },
    }
    const unsubscribe = deploymentStore.subscribe(() => {
      if (deploymentStore.getActive() !== deployment) controller.abort()
    })
    reconciliation = reconciliation.then(async () => {
      try {
        context.assertCurrent()
        if (deployment.kind === "workspace") {
          await syncWorkspace(deployment, context)
          return
        }

        const state = readState()
        if (state) {
          if (await uninstallOwnedEntries(state, context)) {
            context.assertCurrent()
            writeState(null)
          }
          return
        }
        // Recover installs created before the ownership state file was flushed.
        const orphaned = appRegistry.getDeploymentOwnedReleases()
        for (const {packageName, version} of orphaned) {
          context.assertCurrent()
          const result = await appRegistry.uninstall(packageName, version)
          if (result.is_error())
            console.warn(`${LOG_TAG}: failed to remove orphan ${packageName}@${version}`, result.error)
        }
      } catch (error) {
        if (!(error instanceof SupersededSync)) console.warn(`${LOG_TAG}: reconciliation failed`, error)
      } finally {
        unsubscribe()
        if (activeSync === controller) activeSync = undefined
      }
    })
    return reconciliation
  },
}
