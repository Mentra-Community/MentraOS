import assert from "node:assert/strict"
import {execFileSync} from "node:child_process"
import fs from "node:fs"
import {createRequire} from "node:module"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import {fileURLToPath} from "node:url"

const require = createRequire(import.meta.url)
const {
  CLIENT_ID,
  ensureIosSdk,
  entitlements,
  infoPlist,
  podfile,
  podfileProperties,
  xcodeProject,
} = require("../modules/entra-auth/plugin/withIntuneIos.js")
const {ios: pin} = require("../modules/entra-auth/intune-sdk.json")

const mobile = fileURLToPath(new URL("..", import.meta.url))
const PODFILE = "platform :ios, '17.0'\ntarget 'Mentra' do\n  use_expo_modules!\nend\n"
const PLIST = {
  CFBundleURLTypes: [{CFBundleURLSchemes: ["com.mentra"]}, {CFBundleURLSchemes: ["msauth.com.mentra.mentra"]}],
  LSApplicationQueriesSchemes: ["msauthv2", "msauthv3"],
  NSCameraUsageDescription: "camera",
}
const ENTITLEMENTS = {
  "keychain-access-groups": [
    "$(AppIdentifierPrefix)com.mentra.mentra",
    "$(AppIdentifierPrefix)com.microsoft.adalcache",
  ],
}
const project = (settings) => ({
  pbxXCBuildConfigurationSection: () => ({
    app: {buildSettings: settings},
    app_comment: "Release",
    project: {buildSettings: {SDKROOT: "iphoneos"}},
  }),
})

test("without the SDK, the iOS project is left as it is", () => {
  assert.equal(podfile(PODFILE, false, "sdk"), PODFILE)
  assert.deepEqual(podfileProperties({"ios.deploymentTarget": "17.0"}, false), {"ios.deploymentTarget": "17.0"})
  assert.deepEqual(infoPlist(PLIST, false, "com.mentra.mentra"), PLIST)
  assert.deepEqual(entitlements(ENTITLEMENTS, false), ENTITLEMENTS)
  assert.deepEqual(entitlements({}, false), {})
})

test("with the SDK, its pod joins the app target once", () => {
  const added = podfile(PODFILE, true, "../.intune-sdk/ios-1.0")
  assert.match(
    added,
    /use_expo_modules!\n# @generated begin entra-auth-intune-pod[^\n]*\n {2}pod 'IntuneMAMSwift', :path => '\.\.\/\.intune-sdk\/ios-1\.0'/,
  )
  assert.equal(podfile(added, true, "../.intune-sdk/ios-1.0"), added)
  assert.throws(() => podfile("target 'Mentra' do\nend\n", true, "sdk"), /use_expo_modules!/)
  assert.deepEqual(podfileProperties({}, true), {mentraIntune: "true"})
})

test("with the SDK, Info.plist has its settings and an -intunemam copy of each scheme", () => {
  const plist = infoPlist(PLIST, true, "com.mentra.mentra")
  assert.deepEqual(plist.CFBundleURLTypes, [
    {CFBundleURLSchemes: ["com.mentra", "com.mentra-intunemam"]},
    {CFBundleURLSchemes: ["msauth.com.mentra.mentra", "msauth.com.mentra.mentra-intunemam"]},
  ])
  for (const scheme of ["msauthv2", "msauthv2-intunemam", "msauthv3-intunemam", "https-intunemam", "intunemam-mtd"]) {
    assert.equal(plist.LSApplicationQueriesSchemes.filter((item) => item === scheme).length, 1, scheme)
  }
  assert.equal(plist.IntuneMAMSettings.ADALClientId, CLIENT_ID)
  assert.equal(plist.IntuneMAMSettings.ADALRedirectUri, "msauth.com.mentra.mentra://auth")
  // Glasses media written while the phone is locked.
  assert.equal(plist.IntuneMAMSettings.MaxFileProtectionLevel, "NSFileProtectionCompleteUntilFirstUserAuthentication")
  // The App Store refuses apps that require a policy to start.
  assert.equal("MAMPolicyRequired" in plist.IntuneMAMSettings, false)
  assert.ok(plist.NSFaceIDUsageDescription)
  assert.deepEqual(infoPlist(plist, true, "com.mentra.mentra"), plist)
})

test("with the SDK, Intune's keychain group comes after the app's own", () => {
  const managed = entitlements(ENTITLEMENTS, true)
  assert.deepEqual(managed["keychain-access-groups"], [
    ...ENTITLEMENTS["keychain-access-groups"],
    "$(AppIdentifierPrefix)com.microsoft.intune.mam",
  ])
  assert.deepEqual(entitlements(managed, true), managed)
  assert.throws(() => entitlements({}, true), /own keychain group/)
})

test("with the SDK, the app keeps its Swift symbols", () => {
  const settings = {PRODUCT_BUNDLE_IDENTIFIER: "com.mentra.mentra"}
  xcodeProject(project(settings), true)
  assert.equal(settings.STRIP_SWIFT_SYMBOLS, "NO")
  xcodeProject(project(settings), false)
  assert.deepEqual(settings, {PRODUCT_BUNDLE_IDENTIFIER: "com.mentra.mentra"})
})

test("a prebuild in place without the SDK removes what one with it added", () => {
  assert.equal(podfile(podfile(PODFILE, true, "sdk"), false, "sdk"), PODFILE)
  assert.deepEqual(podfileProperties(podfileProperties({}, true), false), {})
  assert.deepEqual(infoPlist(infoPlist(PLIST, true, "com.mentra.mentra"), false, "com.mentra.mentra"), PLIST)
  assert.deepEqual(entitlements(entitlements(ENTITLEMENTS, true), false), ENTITLEMENTS)
  const faceId = {...PLIST, NSFaceIDUsageDescription: "the app's own"}
  assert.deepEqual(infoPlist(infoPlist(faceId, true, "a"), false, "a"), faceId)
})

test("the SDK asks for its tokens with the app the built-in manifest names", () => {
  const manifest = fs.readFileSync(path.join(mobile, "src/services/deployment/officialManifest.ts"), "utf8")
  assert.match(manifest, new RegExp(`MENTRA_MICROSOFT_APP_CLIENT_ID = "${CLIENT_ID}"`))
})

test("the SDK is fetched once, whole, and laid out as a pod", () => {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "intune-ios-sdk-"))
  const pinned = {...pin, version: "1.0", commit: "abc"}
  let fetched = 0
  const fetch = (directory, {frameworks}) => {
    fetched++
    for (const name of frameworks) fs.mkdirSync(path.join(directory, name))
  }
  const directory = ensureIosSdk(projectRoot, fetch, pinned)
  const spec = fs.readFileSync(path.join(directory, "IntuneMAMSwift.podspec"), "utf8")
  assert.match(spec, /s\.vendored_frameworks = 'IntuneMAMSwift\.xcframework', 'IntuneMAMSwiftStub\.xcframework'/)
  ensureIosSdk(projectRoot, fetch, pinned)
  assert.equal(fetched, 1)
  // Another commit is another SDK, and one that lacks a framework is refused and not kept.
  assert.throws(() => ensureIosSdk(projectRoot, () => {}, {...pinned, commit: "def"}), /has no IntuneMAMSwift/)
  ensureIosSdk(projectRoot, fetch, {...pinned, commit: "def"})
  assert.equal(fetched, 2)
})

test("the pinned SDK is Microsoft's repository at a full commit", () => {
  assert.equal(pin.repository, "https://github.com/microsoftconnect/ms-intune-app-sdk-ios.git")
  assert.match(pin.commit, /^[0-9a-f]{40}$/)
})

/** The deployment target `app.config.ts` gives Expo. */
function deploymentTarget(env) {
  const script =
    'const c = require("./app.config.ts")({config: {}}); console.log(c.plugins.find((p) => p[0] === "expo-build-properties")[1].ios.deploymentTarget)'
  return execFileSync(process.execPath, ["--require", "tsx/cjs", "--eval", script], {
    cwd: mobile,
    encoding: "utf8",
    env: {
      ...process.env,
      EXPO_PUBLIC_MAPBOX_ACCESS_TOKEN: "ci-dummy-not-a-real-token",
      MENTRAOS_PINNED_BUILD_NUMBER: "303000123",
      MENTRA_INTUNE_SDK: "",
      ...env,
    },
  }).trim()
}

test("only a build with the SDK needs iOS 18", () => {
  assert.equal(deploymentTarget({}), "17.0")
  assert.equal(deploymentTarget({MENTRA_INTUNE_SDK: "1"}), pin.deploymentTarget)
})
