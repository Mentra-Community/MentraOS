import {SETTINGS, engine, packageNameOfApp} from "@mentra/engine"
import {appRegistry} from "@mentra/engine-host-internal"

import {
  linkLingoPackageName,
  mentraCallPackageName,
  feedbackPackageName,
  miniappDeveloperPackageName,
  mirrorPackageName,
  notifyPackageName,
  shouldHideMiniapp as shouldHideByPolicy,
} from "@/constants/miniapps"
import {isMiniappDevelopmentAllowed} from "@/services/deployment/miniappDevelopmentPolicy"
import {deploymentStore} from "@/services/deployment/store"
import type {ActiveDeployment} from "@/services/deployment/types"

/** LinkLingo, its dev app included, is available only while the local Super Mode setting is enabled. */
export const isSuperModeMiniappAllowed = (appId: string): boolean =>
  packageNameOfApp(appId) !== linkLingoPackageName || engine.settings.get(SETTINGS.super_mode.key) === true

/**
 * Miniapp Developer is a launcher entry (Home and All Apps) only while its
 * setting is on. Its tools stay reachable from Settings either way. This is a
 * launcher gate, not the Home `hidden` flag: All Apps deliberately ignores
 * `hidden`, so that flag alone left the shortcut in the drawer.
 */
export const isHiddenFromLaunchers = (packageName: string): boolean =>
  OFF_LAUNCHER_PACKAGES.has(packageName) ||
  (packageName === miniappDeveloperPackageName && engine.settings.get(SETTINGS.miniapp_dev_mode.key) !== true)

/**
 * Built-ins that are never launcher entries. Mirror is off Home and All Apps; Notifications and Give Feedback stay in
 * Settings, where forwarding is set up and feedback is sent.
 */
const OFF_LAUNCHER_PACKAGES = new Set([mirrorPackageName, notifyPackageName, feedbackPackageName])

export function isDeploymentManagedCall(deployment: ActiveDeployment = deploymentStore.getActive()): boolean {
  return (
    deployment.kind === "workspace" &&
    deployment.manifest.features.nativeMeetings &&
    deployment.manifest.miniapps.managed.some((entry) => entry.packageName === mentraCallPackageName)
  )
}

/** Installation eligibility must not depend on the bundle already being on disk. */
export const shouldSkipMiniappInstall = (packageName: string): boolean => {
  if (!isSuperModeMiniappAllowed(packageName)) return true
  const deployment = deploymentStore.getActive()
  if (packageName === mentraCallPackageName && deployment.kind === "workspace") {
    return !isDeploymentManagedCall(deployment)
  }
  return shouldHideByPolicy(packageName, undefined, {
    showIosNotify: engine.settings.get(SETTINGS.show_notify_ios.key) === true,
  })
}

/**
 * Also gate cached home/All Apps entries on the verified workspace release. A
 * release-QR install of Call stands in for it where development is allowed,
 * matching the engine's policy. Call's dev app (`<pkg>@dev`) is an app of its
 * own, which the engine shows only where development is allowed.
 */
export const shouldHideMiniapp = (packageName: string, version?: string): boolean => {
  if (shouldSkipMiniappInstall(packageName)) return true
  const deployment = deploymentStore.getActive()
  if (packageName !== mentraCallPackageName || deployment.kind !== "workspace") return false
  const developerBuild =
    version !== undefined && appRegistry.getReleaseIdentity(packageName, version)?.source === "direct_download"
  if (developerBuild) return !isMiniappDevelopmentAllowed(deployment)
  const entry = deployment.manifest.miniapps.managed.find((item) => item.packageName === packageName)
  if (!entry || (version !== undefined && version !== entry.version)) return true
  const identity = appRegistry.getReleaseIdentity(packageName, entry.version)
  return (
    !appRegistry.getInstalledVersions(packageName).includes(entry.version) ||
    identity?.source !== "deployment_manifest" ||
    identity.deploymentId !== deployment.manifest.deploymentId ||
    identity.deploymentOrigin !== deployment.workspaceOrigin ||
    identity.bundleSha256 !== entry.sha256.toLowerCase()
  )
}
