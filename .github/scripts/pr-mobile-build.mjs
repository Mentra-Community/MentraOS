import {createHash} from "node:crypto"
import {execFileSync} from "node:child_process"
import {appendFileSync, readFileSync, writeFileSync} from "node:fs"
import path from "node:path"
import {fileURLToPath} from "node:url"
import {MOBILE_SOURCE_GLOBS, MOBILE_SOURCE_PATHS} from "./mobile-build-inputs.mjs"
import {downloadAsset, mergeAssets, readPublicIndex} from "./release-artifact-storage.mjs"

// Include shared Metro sources and native inputs, not just mobile/. Firmware
// selection and per-run packaging metadata do not change the compiled app.
export const MOBILE_INPUT_PATHS = [
  ...MOBILE_SOURCE_PATHS,
  ".github/workflows/mentra-app-android-build.yml",
  ".github/workflows/mentra-app-ios-build.yml",
  ".github/actions/inject-signing",
  ".github/actions/disk-guard",
  ".github/scripts/ios-build-summary.sh",
  ".github/scripts/ios-build-timeline.py",
  ".github/scripts/ios-xcodebuild-attempt.sh",
  ".github/scripts/pr-mobile-build.mjs",
  ".github/scripts/mobile-build-inputs.mjs",
  ".github/scripts/install-android-sdk.mjs",
  ".github/scripts/prepare-pr-mobile.mjs",
  ".github/scripts/pr_mobile_config.py",
  ".github/scripts/repackage-pr-apk.py",
]
// The build workflows and scripts every PR app compiles with.
const SHARED_BUILD_PATHS = MOBILE_INPUT_PATHS.filter((entry) => !MOBILE_SOURCE_PATHS.includes(entry))

// What compiles into every app of the examples workspace besides its own
// sources: the workspace and the SDK packages it links (the `examples`
// component of the monorepo's component-fingerprints.mjs).
const EXAMPLES_WORKSPACE_PATHS = [
  "examples/package.json",
  "examples/bun.lock",
  "examples/patches",
  "mobile/modules/bluetooth-sdk",
  "mobile/modules/engine",
  "mobile/modules/crust",
  "mobile/modules/jspolyfill",
  "mobile/modules/acs-meeting",
  "mobile/modules/glasses-media",
  "mobile/modules/miniapp",
  "cloud-v2/packages/cloud-client",
  "cloud-v2/packages/protocol",
  "cloud-v2/packages/workspace-contract",
]

// What compiles into the Bluetooth example app.
export const EXAMPLE_INPUT_PATHS = [
  "examples/bluetooth/react-native",
  ...EXAMPLES_WORKSPACE_PATHS,
  // The iOS build script, shared with the Mentra App, whose mobile/ tree includes it.
  "mobile/ci/pr-ios/build.mjs",
  "mobile/ci/pr-ios/xcode-attempt.mjs",
  "mobile/ci/pr-ios/configure-signing.rb",
  "mobile/scripts/release-bundle-config.mjs",
  ...SHARED_BUILD_PATHS,
]

// What compiles into Mentra QC, the Mentra Live 2 factory check, built for Android only.
export const QC_INPUT_PATHS = ["examples/mentra-live-2-qc", ...EXAMPLES_WORKSPACE_PATHS, ...SHARED_BUILD_PATHS]

/**
 * The apps a PR build publishes, by MENTRA_PR_APP: each one's receipts and
 * downloads are named `<prefix>-<platform>-pr-...`, and it is compiled from
 * its `root` with its `inputs`; on iOS, for an app built there, from its
 * `xcodeProject` (workspace, scheme and product), and installed on a Mac by its
 * own `macInstaller`.
 * Everything else (signing, packaging, its OTA pin, reuse, receipts and the
 * notification) is the same for every app. mobile/ci/pr-ios/artifacts.py and
 * the Mac installer (mobile/ci/pr-ios/mac-installer) mirror the iOS values.
 */
export const PR_APPS = Object.freeze({
  mentra: {
    name: "Mentra App",
    prefix: "mentra",
    packageId: "com.mentra.mentra",
    root: "mobile",
    inputs: MOBILE_INPUT_PATHS,
    xcodeProject: "Mentra",
    macInstaller: {name: "Install Mentra.app", bundleId: "com.mentra.mac-installer", scheme: "mentra-install"},
  },
  example: {
    name: "Bluetooth example app",
    prefix: "mentra-example",
    packageId: "com.mentra.bluetoothsdkexample",
    root: "examples/bluetooth/react-native",
    inputs: EXAMPLE_INPUT_PATHS,
    xcodeProject: "MentraBluetoothExample",
    macInstaller: {
      name: "Install Mentra Example.app",
      bundleId: "com.mentra.mac-installer.example",
      scheme: "mentra-example-install",
    },
  },
  qc: {
    name: "Mentra QC",
    prefix: "mentra-qc",
    packageId: "com.mentra.qc",
    root: "examples/mentra-live-2-qc",
    inputs: QC_INPUT_PATHS,
  },
})

// The dev app (com.mentra.mentra.dev, the monorepo's
// design_docs/platform/releases/dev-app-track/spec.md): the Mentra App built
// under its own identity, when MENTRA_APP_TRACK is dev. A build is one or the
// other, so its downloads keep the Mentra App's names.
const MENTRA_DEV = Object.freeze({
  name: "Mentra Dev app",
  packageId: "com.mentra.mentra.dev",
  macInstaller: {name: "Install Mentra Dev.app", bundleId: "com.mentra.mac-installer.dev", scheme: "mentra-dev-install"},
})

/** The app a build makes: the dev app for the Mentra App on the dev track. */
export function prApp(key = "mentra", track = process.env.MENTRA_APP_TRACK) {
  const app = PR_APPS[key]
  if (!app) throw new Error(`Unknown PR app ${JSON.stringify(key)}`)
  return key === "mentra" && track === "dev" ? {...app, ...MENTRA_DEV} : app
}

/** The identity of a published build of `key` from the package it records, if it is one. */
export const recordedPrApp = (key, packageId) =>
  [prApp(key, "staging"), prApp(key, "dev")].find((candidate) => candidate.packageId === packageId)

export const MOBILE_PR_PATHS = [
  ...MOBILE_SOURCE_GLOBS,
  "asg_client/**",
  ".github/workflows/mentra-app-android-build.yml",
  ".github/workflows/mentra-asg-client-build.yml",
  ".github/actions/inject-signing/**",
  ".github/scripts/pr-mobile-build*",
  ".github/scripts/mobile-build-inputs*",
  ".github/scripts/ensure-android-ndk*",
  ".github/scripts/install-android-sdk*",
  ".github/scripts/pr_mobile_config.py",
  ".github/scripts/prepare-pr-mobile*",
  ".github/scripts/resolve-android-version-code*",
  ".github/scripts/repackage-pr-apk*",
  ".github/scripts/test_repackage_pr_apk.py",
  ".github/scripts/notify-pr-builds*",
  ".github/workflows/mentra-app-ios-build.yml",
  ".github/workflows/reusable-pr-build-notification.yml",
  ".github/scripts/pr-ios-artifacts*",
  ".github/scripts/ios-*",
  ".github/actions/disk-guard/**",
  ".github/scripts/pr-android-artifacts*",
  ".github/scripts/select-pr-asg.mjs",
  ".github/scripts/compute-asg-build-identity.mjs",
  ".github/scripts/allocate-asg-version.mjs",
  ".github/scripts/build-bluetooth-sdk-ota-manifest.mjs",
]

const packagingKeys = new Set(["EXPO_PUBLIC_ASG_OTA_VERSION_URL"])

// What turns a compiled app into a PR publication: its packaging, installer
// and receipt. A receipt records their fingerprint, and a later head reuses the
// whole publication only when they are unchanged.
export const PACKAGING_PATHS = {
  android: [
    ".github/scripts/pr-android-artifacts.mjs",
    ".github/scripts/pr-android-artifacts-diagnostic.mjs",
    ".github/scripts/repackage-pr-apk.py",
    ".github/scripts/qc-update-bundle.mjs",
    ".github/scripts/pr_mobile_config.py",
  ],
  ios: [
    ".github/scripts/pr-ios-artifacts.mjs",
    ".github/scripts/pr-ios-artifacts-install.mjs",
    ".github/scripts/pr_mobile_config.py",
    "mobile/ci/pr-ios",
  ],
}

export function packagingFingerprint(platform, exec = execFileSync) {
  const tree = exec("git", ["ls-tree", "-r", "HEAD", "--", ...PACKAGING_PATHS[platform]], {
    cwd: fileURLToPath(new URL("../..", import.meta.url)),
    encoding: "utf8",
  })
  if (!tree.trim()) throw new Error(`No ${platform} packaging sources in HEAD`)
  return hash(JSON.stringify({schemaVersion: 1, platform, tree}))
}

/** A PR into staging uses staging services; every other PR keeps dev. A PR into
 * main is the production promotion, which has no PR build.
 * The backend is compiled in and fingerprinted, so reuse never crosses backends. */
export const prBackend = (baseRef) => (baseRef === "staging" ? "staging" : "dev")
const hash = (value) => createHash("sha256").update(value).digest("hex")
const transientNetworkCodes = new Set(["ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "ECONNRESET", "EAI_AGAIN"])

function transientCacheFailure(error) {
  // fetch reports a network failure's code on its cause.
  const code = error?.code ?? error?.cause?.code
  if (transientNetworkCodes.has(code)) return code
  if (error?.name === "TimeoutError") return "timeout"
  const status = error?.status
  if ([429, 500, 502, 503, 504].includes(status)) return `HTTP ${status}`
  return null
}

export function fingerprintMobile({tree, env, tools}) {
  const embeddedEnv = Object.fromEntries(
    Object.entries(env)
      .filter(
        ([key]) =>
          !packagingKeys.has(key) &&
          (key.startsWith("EXPO_PUBLIC_") ||
            ["MENTRAOS_BUILD_NAME", "MENTRAOS_NATIVE_MARKETING_VERSION", "NODE_ENV", "MENTRA_NIMO_DIAGNOSTIC"].includes(key)),
      )
      .sort(([a], [b]) => a.localeCompare(b)),
  )
  return hash(JSON.stringify({schemaVersion: 1, tree, embeddedEnv, tools}))
}

// An Android publication's receipt-named APK; mobile-pr-* copies were published before it carried the fingerprint.
export function candidateAssets(assets, fingerprint, platform = "android", app = "mentra") {
  const {prefix} = prApp(app)
  const name =
    platform === "ios"
      ? new RegExp(`^${prefix}-ios-iphone-pr-\\d+-[a-f0-9]{40}-\\d+-\\d+\\.ipa$`)
      : new RegExp(`^(?:${prefix}-android-pr-\\d+-[a-f0-9]{40}-\\d+-\\d+${app === "mentra" ? "|mobile-pr-\\d+-[a-f0-9]{7}" : ""})\\.apk$`)
  return assets
    .filter(
      (asset) => name.test(asset.name) && new RegExp(`^mobile-v1:${fingerprint}:[a-f0-9]{64}$`).test(asset.label ?? ""),
    )
    .sort(
      (a, b) =>
        Date.parse(b.updated_at || b.created_at || 0) - Date.parse(a.updated_at || a.created_at || 0) ||
        Number(b.id) - Number(a.id),
    )
}

export async function selectMobile({
  github,
  context,
  core,
  platform = "android",
  env = process.env,
  exec = execFileSync,
  download = downloadAsset,
  readIndex = readPublicIndex,
}) {
  const fingerprint = env.MENTRA_MOBILE_FINGERPRINT
  const candidate = platform === "ios" ? "pr-mobile-candidate.ipa" : "pr-mobile-candidate.apk"
  const repo = context.repo
  const {data: release} = await github.rest.repos.getReleaseByTag({...repo, tag: "pr-builds"})
  const legacy = await github.paginate(github.rest.repos.listReleaseAssets, {
    ...repo,
    release_id: release.id,
    per_page: 100,
  })
  const repository = `${repo.owner}/${repo.repo}`
  let indexed = []
  try {
    indexed = (await readIndex(repository, "pr-builds")).assets
  } catch (error) {
    const transient = transientCacheFailure(error)
    if (!transient) throw error
    // Reuse is optional. Do not hide credential/configuration/integrity errors,
    // and leave publication's required upload and verification unchanged.
    core.warning(`Reuse index temporarily unavailable (${transient}); checking GitHub candidates or building the app.`)
  }
  const assets = mergeAssets(legacy, indexed)
  for (const asset of candidateAssets(assets, fingerprint, platform, env.MENTRA_PR_APP || "mentra")) {
    try {
      if (String(asset.id).startsWith("r2:")) {
        await download(repository, asset, candidate)
      } else {
        const response = await github.rest.repos.getReleaseAsset({
          ...repo,
          asset_id: asset.id,
          headers: {accept: "application/octet-stream"},
        })
        const bytes = Buffer.from(response.data)
        if (hash(bytes) !== asset.label.split(":")[2]) throw new Error("APK checksum mismatch")
        writeFileSync(candidate, bytes)
      }
      if (hash(readFileSync(candidate)) !== asset.label.split(":")[2]) throw new Error("Candidate checksum mismatch")
      // Both platforms verify embedded provenance and the current signing identity.
      exec(
        "python3",
        [
          platform === "ios" ? "mobile/ci/pr-ios/repackage.py" : ".github/scripts/repackage-pr-apk.py",
          "verify-base",
          candidate,
          fingerprint,
        ],
        {stdio: "inherit", env},
      )
      core.setOutput("reused", "true")
      core.info(`Reusing signed ${platform} app ${asset.name}`)
      return
    } catch (error) {
      core.warning(`Cannot reuse ${asset.name}: ${error.message}`)
    }
  }
  core.setOutput("reused", "false")
  core.info("No valid matching signed app remains; building the app.")
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const platform = process.argv[2] || "android"
  if (!["android", "ios"].includes(platform)) throw new Error("Expected android or ios")
  const app = prApp(process.env.MENTRA_PR_APP || "mentra")
  // The Mentra App's backend configuration; the examples' apps have none.
  if (app.root === "mobile") process.loadEnvFile("mobile/.env")
  // A release compiles other outputs (every ABI for Google Play) and signs for the stores, so a release
  // compile and a PR compile never match (.github/ci/release-compile.mjs).
  const release = process.argv[3] === "release"
  if (process.argv[3] && !release) throw new Error("Expected release or nothing after the platform")
  const tree = execFileSync("git", ["ls-tree", "-r", "HEAD", "--", ...app.inputs], {encoding: "utf8"})
  // A repository that builds this tree inside a larger one (the Mentra
  // monorepo) fingerprints the inputs it adds outside it: the miniapps it
  // packs into the app and its own build workflows.
  const host = process.env.MENTRA_PR_HOST_FINGERPRINT
  if (host && !/^[a-f0-9]{64}$/.test(host)) throw new Error("Invalid MENTRA_PR_HOST_FINGERPRINT")
  const fingerprint = fingerprintMobile({
    tree,
    env: process.env,
    tools: {
      target: platform,
      node: process.versions.node,
      bun: execFileSync("bun", ["--version"], {encoding: "utf8"}).trim(),
      ...(platform === "ios"
        ? {
            xcode: execFileSync("xcodebuild", ["-version"], {encoding: "utf8"}).trim(),
            sdk: execFileSync("xcrun", ["--sdk", "iphoneos", "--show-sdk-build-version"], {encoding: "utf8"}).trim(),
          }
        : {
            java: execFileSync("java", ["--version"], {encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]}).trim(),
            androidBuildTools: "36.0.0",
            abi: release ? "apk arm64-v8a, aab arm64-v8a armeabi-v7a x86 x86_64" : "arm64-v8a",
          }),
      ...(release ? {build: "release", signing: platform === "ios" ? "app-store" : "upload"} : {}),
      platform: process.platform,
      arch: process.arch,
      ...(host ? {host} : {}),
    },
  })
  // The commit of the tree it fingerprinted: an explicit routine PR builds a merge revision, not the workflow's ref.
  const commit = execFileSync("git", ["rev-parse", "HEAD"], {encoding: "utf8"}).trim()
  appendFileSync(process.env.GITHUB_ENV, `MENTRA_MOBILE_FINGERPRINT=${fingerprint}\nMENTRA_MOBILE_SOURCE_COMMIT=${commit}\n`)
  console.log(`Mobile build fingerprint: ${fingerprint}`)
}
