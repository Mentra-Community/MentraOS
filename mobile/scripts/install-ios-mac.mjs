#!/usr/bin/env bun
import {createHash} from "node:crypto"
import {execFileSync} from "node:child_process"
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import {homedir} from "node:os"
import path from "node:path"
import {fileURLToPath} from "node:url"
import {parseArgs} from "node:util"
import {acquireAppOwnership, glassesLeaseRoot, heldGlassesLeases} from "./app-ownership.mjs"

const scripts = path.dirname(fileURLToPath(import.meta.url))
const owner = "mentra-ios-mac-v1"
const command = (name, args, options = {}) =>
  execFileSync(name, args, {encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], timeout: 180_000, ...options}).trim()
const exists = async (file) =>
  access(file).then(
    () => true,
    () => false,
  )
const hash = async (file) =>
  createHash("sha256")
    .update(await readFile(file))
    .digest("hex")
// One installation per app, where its PR installer puts it (PRApp in
// ci/pr-ios/mac-installer/InstallerCore.swift): the dev app
// (com.mentra.mentra.dev) beside the Mentra App, and the Bluetooth example app
// under its own product name. Each PR Mac ZIP names its app and installer.
const MAC_APPS = {
  "com.mentra.mentra": {folder: "Mentra E2E", product: "Mentra.app", installer: "Install Mentra.app"},
  "com.mentra.mentra.dev": {folder: "Mentra Dev E2E", product: "Mentra.app", installer: "Install Mentra Dev.app"},
  "com.mentra.bluetoothsdkexample": {
    folder: "Mentra Example E2E",
    product: "MentraBluetoothExample.app",
    installer: "Install Mentra Example.app",
  },
}
const macApp = (bundleId = "com.mentra.mentra") =>
  MAC_APPS[bundleId] ?? {folder: `Mentra E2E ${bundleId}`, product: "Mentra.app"}
export const installationRoot = (bundleId) => path.join(homedir(), "Applications", macApp(bundleId).folder)
/** The installed app's wrapper, which launches it. */
export const installedApp = (bundleId) => path.join(installationRoot(bundleId), macApp(bundleId).product)

function validateLauncherOptions(launcherPath, launcherSha256) {
  if (launcherPath === undefined && launcherSha256 === undefined) return
  if (typeof launcherPath !== "string" || typeof launcherSha256 !== "string")
    throw new Error("Provide --launcher and --launcher-sha256 together")
  if (!path.isAbsolute(launcherPath) || path.normalize(launcherPath) !== launcherPath)
    throw new Error("Preinstalled launcher requires an absolute canonical path")
  if (!/^[a-fA-F0-9]{64}$/.test(launcherSha256)) throw new Error("Invalid preinstalled launcher SHA256")
}

export async function verifyLauncherOverride(launcherPath, launcherSha256) {
  validateLauncherOptions(launcherPath, launcherSha256)
  if (launcherPath === undefined) return undefined
  const info = await lstat(launcherPath)
  if (!info.isFile() || info.isSymbolicLink() || (await realpath(launcherPath)) !== launcherPath)
    throw new Error("Preinstalled launcher must be a regular file at its canonical path, without symlinks")
  const sha256 = await hash(launcherPath)
  if (sha256 !== launcherSha256.toLowerCase()) throw new Error("Preinstalled launcher SHA256 mismatch")
  return {source: "preinstalled", path: launcherPath, sha256}
}

export function parseInstallerArgs(args) {
  const {values} = parseArgs({
    args,
    options: {
      "manifest": {type: "string"},
      "launcher": {type: "string"},
      "launcher-sha256": {type: "string"},
      "no-launch": {type: "boolean"},
    },
  })
  if (!values.manifest)
    throw new Error(
      "Usage: bun scripts/install-ios-mac.mjs --manifest PATH [--launcher PATH --launcher-sha256 HEX] [--no-launch]",
    )
  validateLauncherOptions(values.launcher, values["launcher-sha256"])
  return {
    manifestPath: path.resolve(values.manifest),
    launch: !values["no-launch"],
    launcherPath: values.launcher,
    launcherSha256: values["launcher-sha256"],
  }
}

export function isPortableMacPackage(manifest) {
  const version = manifest.macPackageVersion
  if (version !== undefined && version !== 1 && version !== 2) throw new Error("Unsupported Mac package version")
  if (version === 2) {
    const {product, installer} = macApp(manifest.bundleId)
    if (
      manifest.app !== product ||
      !installer ||
      manifest.macInstaller !== installer ||
      "launcherPath" in manifest ||
      "launcherSha256" in manifest
    )
      throw new Error("Invalid native installer package layout")
    return true
  }
  return Boolean(manifest.launcherPath)
}

async function regularDirectory(directory) {
  const info = await lstat(directory)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`Expected a real directory: ${directory}`)
}

/** Checks that an app is `bundleId`, signed through Apple and unmodified since. Returns its executable's name. */
async function verifySignedApp(app, bundleId) {
  await regularDirectory(app)
  const plist = path.join(app, "Info.plist")
  const found = command("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleIdentifier", plist])
  const executable = command("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleExecutable", plist])
  if (found !== bundleId || path.basename(executable) !== executable) throw new Error("App identity mismatch")
  command("/usr/bin/codesign", ["--verify", "--deep", "--strict", app])
  // Require Apple-issued signing rather than ad hoc signing. Preserve the
  // original signature and UUID; permission stability is not a reason to resign.
  command("/usr/bin/codesign", ["--verify", "-R", "=anchor apple generic", app])
  return executable
}

export async function verifyApp(app, manifest) {
  const executable = await verifySignedApp(app, manifest.bundleId)
  if ((await hash(path.join(app, executable))) !== manifest.executableSha256)
    throw new Error("Executable hash mismatch")
  if (manifest.javascriptSha256 && (await hash(path.join(app, "main.jsbundle"))) !== manifest.javascriptSha256) {
    throw new Error("JavaScript hash mismatch")
  }
  const codeRequirement = command("/usr/bin/codesign", ["-dr", "-", app])
  // Portable PR downloads must not require Xcode on the receiving Mac.
  const executableUUID = isPortableMacPackage(manifest)
    ? undefined
    : command("/usr/bin/xcrun", ["dwarfdump", "--uuid", path.join(app, executable)])
  if (executableUUID !== undefined && !/^UUID: [A-F0-9-]+ /im.test(executableUUID))
    throw new Error("The executable has no Mach-O UUID")
  return {codeRequirement, ...(executableUUID === undefined ? {} : {executableUUID})}
}

export function validateMacProvisioning(profile, deviceId, now = Date.now()) {
  if (!Number.isFinite(Date.parse(profile.ExpirationDate)) || Date.parse(profile.ExpirationDate) <= now)
    throw new Error("The app provisioning profile has expired; download a fresh PR build")
  if (!deviceId || !profile.ProvisionedDevices?.includes(deviceId))
    throw new Error(
      "This Mac is not in the app provisioning profile. Register its provisioning UDID and re-export the PR build",
    )
}

function verifyMacProvisioning(app) {
  const xml = command("/usr/bin/security", ["cms", "-D", "-i", path.join(app, "embedded.mobileprovision")])
  const profile = {
    ExpirationDate: command("/usr/bin/plutil", ["-extract", "ExpirationDate", "raw", "-o", "-", "--", "-"], {
      input: xml,
    }),
    ProvisionedDevices: JSON.parse(
      command("/usr/bin/plutil", ["-extract", "ProvisionedDevices", "json", "-o", "-", "--", "-"], {input: xml}),
    ),
  }
  const hardware = JSON.parse(command("/usr/sbin/system_profiler", ["SPHardwareDataType", "-json"]))
  validateMacProvisioning(profile, hardware.SPHardwareDataType?.[0]?.provisioning_UDID)
}

export async function archiveBuild(app, manifest, directory) {
  const identity = await verifyApp(app, manifest)
  await mkdir(directory, {recursive: true})
  const temporary = await mkdtemp(path.join(directory, ".archive-"))
  try {
    const zip = path.join(temporary, "build.zip")
    command("/usr/bin/ditto", ["-c", "-k", "--keepParent", app, zip])
    command("/usr/bin/unzip", ["-tq", zip])
    const archiveSha256 = await hash(zip)
    const archivePath = path.join(directory, `${archiveSha256}.zip`)
    if (await exists(archivePath)) {
      if ((await hash(archivePath)) !== archiveSha256) throw new Error("Existing build archive is corrupt")
    } else await rename(zip, archivePath)
    return {archivePath, archiveSha256, archivedAppName: path.basename(app), ...identity}
  } finally {
    await rm(temporary, {recursive: true, force: true})
  }
}

// Never replace an ordinary user installation or a directory owned by another
// tool. The marker is outside the signed app and survives build replacement.
export async function claimInstallation(root, bundleId) {
  await mkdir(path.dirname(root), {recursive: true})
  await regularDirectory(path.dirname(root))
  try {
    await mkdir(root, {mode: 0o700})
    await writeFile(path.join(root, "owner.json"), JSON.stringify({owner, bundleId}) + "\n", {flag: "wx", mode: 0o600})
  } catch (error) {
    if (error.code !== "EEXIST") throw error
  }
  await regularDirectory(root)
  const marker = JSON.parse(await readFile(path.join(root, "owner.json"), "utf8"))
  if (marker.owner !== owner || marker.bundleId !== bundleId)
    throw new Error("Installation directory is not owned by this app installer")
}

export class InstallationRollbackError extends AggregateError {}
/** Mentra was opened, but its ownership could not be handed to its own process: the installer's lease is retained. */
export class LaunchedAppHandoffError extends Error {}

/** Commit an already verified wrapper and its staged manifest as one recoverable replacement. */
export async function commitStagedInstallation({root, staging, lock, product = "Mentra.app"}, move = rename) {
  const destination = path.join(root, product)
  const wrapper = path.join(staging, product)
  const previous = path.join(lock, "previous.app")
  let movedPrevious = false
  let movedNew = false
  try {
    if (await exists(destination)) {
      await move(destination, previous)
      movedPrevious = true
    }
    await move(wrapper, destination)
    movedNew = true
    await move(path.join(staging, "installed-build.json"), path.join(root, "installed-build.json"))
  } catch (error) {
    try {
      if (movedNew) await move(destination, wrapper)
      if (movedPrevious) await move(previous, destination)
    } catch (rollbackError) {
      throw new InstallationRollbackError(
        [error, rollbackError],
        "Installation rollback failed; recovery files retained",
      )
    }
    throw error
  }
}

export async function installBuild(manifestPath, {launch = true, launcherPath, launcherSha256} = {}) {
  if (process.platform !== "darwin") throw new Error("Requires macOS")
  const preinstalledLauncher = await verifyLauncherOverride(launcherPath, launcherSha256)
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"))
  if (!manifest.bundleId || !manifest.executableSha256) throw new Error("Invalid build manifest")
  const portablePackage = isPortableMacPackage(manifest)
  if (manifest.macPackageVersion === 2 && !preinstalledLauncher)
    throw new Error(
      `For this Mac ZIP, open ${manifest.macInstaller}, or provide --launcher and --launcher-sha256 from host provisioning`,
    )
  const releaseApp = await acquireAppOwnership(undefined, {installer: true})
  let preserveRecovery = false
  try {
    // Launching starts the Mac app, which may connect to whichever glasses it is paired with. This installer proves
    // none, so after taking the app lock it does not start while any physical glasses lease is held; a glasses owner
    // reading the lock refuses this installer in turn. A file-only install (--no-launch) starts nothing.
    if (launch) {
      const held = await heldGlassesLeases(glassesLeaseRoot())
      if (held.length > 0)
        throw new Error(
          `Physical glasses are held under ${path.join(glassesLeaseRoot(), held[0])}; installing without --no-launch ` +
            "would start Mentra, which cannot establish its glasses. Finish or recover that owner, or use --no-launch",
        )
    }
    // The launcher returns after opening Mentra, which keeps running. Hand the app lock to that process, identified
    // by the NSRunningApplication PID the launcher reports, so it stays held until the app itself exits.
    const handOff = async (output) => {
      const pid = Number(/\bpid=(\d+)\b/.exec(output)?.[1])
      try {
        await releaseApp.handOff(pid)
      } catch (error) {
        throw new LaunchedAppHandoffError(
          `Mentra was launched, but the launched Mentra process could not take over the app lease (${error.message}); ` +
            "the installer's lease is retained until recovered",
        )
      }
    }
    return await installOwnedBuild(
      manifestPath,
      {manifest, portablePackage, preinstalledLauncher, launch, launcherPath, launcherSha256},
      handOff,
    )
  } catch (error) {
    preserveRecovery = error instanceof InstallationRollbackError || error instanceof LaunchedAppHandoffError
    throw error
  } finally {
    if (!preserveRecovery) await releaseApp()
  }
}

async function installOwnedBuild(
  manifestPath,
  {manifest, portablePackage, preinstalledLauncher, launch, launcherPath, launcherSha256},
  afterLaunch = async () => {},
) {
  const root = installationRoot(manifest.bundleId)
  const {product} = macApp(manifest.bundleId)
  const destination = installedApp(manifest.bundleId)
  await claimInstallation(root, manifest.bundleId)
  const lock = path.join(root, ".install-lock")
  await mkdir(lock) // A second installer fails rather than racing the replacement.
  let staging
  let installedNew = false
  let preserveRecovery = false
  let installed
  let launchOutput
  const previous = path.join(lock, "previous.app")
  try {
    staging = await mkdtemp(path.join(root, ".staging-"))
    let source = path.resolve(path.dirname(manifestPath), manifest.app)
    if (manifest.archivePath) {
      if ((await hash(manifest.archivePath)) !== manifest.archiveSha256) throw new Error("Archive hash mismatch")
      const unpacked = path.join(staging, "unpacked")
      await mkdir(unpacked)
      command("/usr/bin/ditto", ["-x", "-k", manifest.archivePath, unpacked])
      if (!manifest.archivedAppName || path.basename(manifest.archivedAppName) !== manifest.archivedAppName)
        throw new Error("Invalid archived app name")
      source = path.join(unpacked, manifest.archivedAppName)
    }
    await verifyApp(source, manifest)
    if (portablePackage) verifyMacProvisioning(source)
    const wrapper = path.join(staging, product)
    const inner = path.join(wrapper, "Wrapper", product)
    await mkdir(path.dirname(inner), {recursive: true})
    command("/bin/cp", ["-cR", source, inner])
    await symlink(`Wrapper/${product}`, path.join(wrapper, "WrappedBundle"))
    const identity = await verifyApp(inner, manifest)
    const launcher = preinstalledLauncher
      ? preinstalledLauncher.path
      : manifest.launcherPath
      ? path.resolve(path.dirname(manifestPath), manifest.launcherPath)
      : path.join(staging, "launch-ios-on-mac")
    if (!preinstalledLauncher && manifest.launcherPath) {
      if (
        path.basename(manifest.launcherPath) !== manifest.launcherPath ||
        (await hash(launcher)) !== manifest.launcherSha256
      )
        throw new Error("Bundled launcher path or hash mismatch")
    } else if (!preinstalledLauncher)
      command("/usr/bin/xcrun", [
        "swiftc",
        "-parse-as-library",
        "-O",
        path.join(scripts, "launch-ios-on-mac.swift"),
        "-o",
        launcher,
      ])
    if (await exists(destination)) {
      await regularDirectory(destination)
      if ((await readlink(path.join(destination, "WrappedBundle"))) !== `Wrapper/${product}`)
        throw new Error("Installed wrapper target changed; refusing replacement")
      // The app itself says whether it's ours to replace: its record may be wrong or missing, and gets written anew.
      await verifySignedApp(path.join(destination, "Wrapper", product), manifest.bundleId)
      // A recoverable ZIP replaces live duplicate .app backups.
      const backup = path.join(staging, "previous-installation.zip")
      command("/usr/bin/ditto", ["-c", "-k", "--keepParent", destination, backup])
      command("/usr/bin/unzip", ["-tq", backup])
      await rename(backup, path.join(root, "previous-installation.zip"))
    }
    const installationLauncher = preinstalledLauncher ?? {
      source: manifest.launcherPath ? "bundled" : "compiled",
      path: launcher,
      sha256: await hash(launcher),
    }
    installed = {
      ...manifest,
      ...identity,
      installationLauncher,
      launchPath: destination,
      installedAt: new Date().toISOString(),
    }
    await writeFile(path.join(staging, "installed-build.json"), JSON.stringify(installed, null, 2) + "\n")
    await verifyLauncherOverride(launcherPath, launcherSha256)
    command(launcher, ["--quit", wrapper])
    await commitStagedInstallation({root, staging, lock, product})
    installedNew = true
    if (launch) {
      await verifyLauncherOverride(launcherPath, launcherSha256)
      let output
      try {
        output = command(launcher, [destination])
      } catch (error) {
        // The launcher may fail after asking macOS to open Mentra (for example its timeout on a pending permission
        // prompt), so the app may still open. Its outcome and PID are unknown: keep the lease for explicit recovery.
        throw new LaunchedAppHandoffError(
          `Mentra's launcher failed after the launch was attempted (${error.message}); whether Mentra opened is ` +
            "unknown, so the installer's app lease is retained until recovered",
          {cause: error},
        )
      }
      console.log(output)
      launchOutput = output
    }
    console.log(`Installed app: ${destination}\nInstalled evidence: ${path.join(root, "installed-build.json")}`)
  } catch (error) {
    // Roll back a failed filesystem replacement. If launching the verified new
    // app times out on a permission prompt, leave it installed for the user.
    preserveRecovery = error instanceof InstallationRollbackError
    throw error
  } finally {
    if (!preserveRecovery) {
      try {
        if (staging) await rm(staging, {recursive: true, force: true})
        if (installedNew || !(await exists(previous))) await rm(lock, {recursive: true, force: true})
        else throw new Error("The prior installation still needs recovery")
      } catch (error) {
        throw new InstallationRollbackError(
          [error],
          `Installation cleanup failed; retain the app lease and recovery files at ${lock}`,
        )
      }
    }
  }
  // Hand the lease to the launched app only after cleanup succeeded; until then the installer keeps its retained
  // lease, so a cleanup failure leaves recoverable custody. The launcher's single output is reused, never relaunched.
  if (launchOutput !== undefined) await afterLaunch(launchOutput)
  return installed
}

if (import.meta.main) {
  const {manifestPath, ...options} = parseInstallerArgs(process.argv.slice(2))
  await installBuild(manifestPath, options)
}
